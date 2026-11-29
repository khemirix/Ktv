/* Khemirix Smart Proxy — thin frontend client for Live TV only.
 * This file contains no backend logic and no hardcoded proxy URL.
 * The primary URL comes from js/smart-proxy-config.js
 * (window.KTV_SMART_PROXY_URL / KTV_SMART_PROXY_FALLBACK).
 */
(function (global) {
  'use strict';

  var DEFAULT_TIMEOUT_MS = 30000;
  var STREAM_VERIFY_TIMEOUT_MS = 8000;
  var MAX_STREAM_ERROR_BYTES = 8192;

  // Legacy codes are kept for older proxies; classifiedCode comes from the
  // connection-phase-aware backend and is preferred when present.
  var RETRYABLE = {
    DNS_FAILURE: true,
    DNS_TIMEOUT: true,
    DNS_LOOKUP_FAILED: true,
    CONNECT_TIMEOUT: true,
    TCP_CONNECT_TIMEOUT: true,
    TCP_CONNECT_FAILED: true,
    TCP_CONNECTION_RESET: true,
    TLS_TIMEOUT: true,
    TLS_HANDSHAKE_TIMEOUT: true,
    TLS_HANDSHAKE_FAILED: true,
    UPSTREAM_TIMEOUT: true,
    UPSTREAM_HEADERS_TIMEOUT: true,
    UPSTREAM_UNREACHABLE: true,
    TOO_MANY_STREAMS: true,
    RATE_LIMITED: true,
    DETECTION_TIMEOUT: true
  };
  var TRANSIENT_HTTP_STATUS = {
    502: true,
    503: true,
    504: true
  };
  // A 401/403/409 is a stream or security decision, not proxy availability.
  // Never retry or fail over on those statuses, even if a generic error body
  // claims otherwise.
  var TERMINAL_HTTP_STATUS = {
    401: true,
    403: true,
    409: true
  };
  var FAILOVER_CODES = {
    DNS_FAILURE: true,
    DNS_TIMEOUT: true,
    DNS_LOOKUP_FAILED: true,
    CONNECT_TIMEOUT: true,
    TCP_CONNECT_TIMEOUT: true,
    TCP_CONNECT_FAILED: true,
    TCP_CONNECTION_RESET: true,
    TLS_TIMEOUT: true,
    TLS_HANDSHAKE_TIMEOUT: true,
    TLS_HANDSHAKE_FAILED: true,
    UPSTREAM_TIMEOUT: true,
    UPSTREAM_HEADERS_TIMEOUT: true,
    UPSTREAM_UNRECOVERABLE_EARLY_EOF: true,
    UPSTREAM_UNREACHABLE: true,
    TOO_MANY_STREAMS: true,
    RATE_LIMITED: true,
    DETECTION_TIMEOUT: true,
    INVALID_PROXY_RESPONSE: true,
    PROXY_UNAVAILABLE: true,
    PROXY_DETECTION_FAILED: true,
    STREAM_PROXY_FAILED: true,
    STREAM_PROXY_NETWORK: true
  };
  var NON_RETRYABLE_CODES = {
    BLOCKED_ADDRESS: true,
    INVALID_URL: true,
    INVALID_PROTOCOL: true,
    INVALID_REDIRECT: true,
    TOO_MANY_REDIRECTS: true,
    UNSUPPORTED_FORMAT: true,
    AUTH_FAILED: true,
    UNAUTHORIZED: true,
    FORBIDDEN: true,
    INVALID_STREAM_PARAMETERS: true,
    CLIENT_CLOSED: true
  };
  var NON_FAILOVER_CODES = Object.assign({}, NON_RETRYABLE_CODES);
  var FRIENDLY = {
    DNS_FAILURE: 'The stream host could not be resolved. The provider link may have expired.',
    DNS_TIMEOUT: 'The stream host lookup timed out. Please try again shortly.',
    DNS_LOOKUP_FAILED: 'The stream host could not be resolved. The provider link may have expired.',
    CONNECT_TIMEOUT: 'The proxy could not connect to the stream host in time.',
    TCP_CONNECT_TIMEOUT: 'The proxy could not connect to the stream host in time.',
    TCP_CONNECT_FAILED: 'The proxy could not connect to the stream host.',
    TCP_CONNECTION_RESET: 'The stream connection was reset. Reconnecting...',
    TLS_TIMEOUT: 'The secure connection to the stream host timed out.',
    TLS_HANDSHAKE_TIMEOUT: 'The secure connection to the stream host timed out.',
    TLS_HANDSHAKE_FAILED: 'The secure connection to the stream host failed.',
    UPSTREAM_TIMEOUT: 'The stream server did not respond in time.',
    UPSTREAM_HEADERS_TIMEOUT: 'The stream server did not respond in time.',
    STREAM_IDLE_TIMEOUT: 'The stream stopped sending data.',
    UPSTREAM_UNREACHABLE: 'The proxy could not reach the stream server.',
    BLOCKED_ADDRESS: 'The proxy blocked this stream address for safety.',
    INVALID_URL: 'The stream URL is not valid.',
    INVALID_PROTOCOL: 'Only HTTP and HTTPS streams are supported.',
    TOO_MANY_STREAMS: 'The proxy is busy with other streams. Try again shortly.',
    RATE_LIMITED: 'The proxy is busy. Try again in a moment.',
    DETECTION_TIMEOUT: 'The proxy did not respond in time. It may be waking up; try again.',
    INVALID_PROXY_RESPONSE: 'The proxy returned an invalid response.',
    PROXY_UNAVAILABLE: 'The proxy is unavailable or waking up.',
    PROXY_DETECTION_FAILED: 'The proxy could not identify this stream.',
    STREAM_PROXY_FAILED: 'The proxy stream endpoint failed.',
    STREAM_PROXY_NETWORK: 'The proxy stream endpoint could not be reached.'
  };

  function normalizeBase(value) {
    if (typeof value !== 'string') return '';
    return value.trim().replace(/\/+$/, '');
  }

  // Some deployments return a playbackUrl built from a stale public base URL.
  // Rebase only the origin onto the selected proxy; path and query stay intact.
  function rebaseToProxy(value, base) {
    if (typeof value !== 'string' || !base) return value;
    try {
      var parsed = new URL(value);
      var proxy = new URL(base);
      if (parsed.origin === proxy.origin) return value;
      parsed.protocol = proxy.protocol;
      parsed.host = proxy.host;
      return parsed.href;
    } catch (e) {
      return value;
    }
  }

  // A sleeping container can leave a cached "waking up" HTML page on a repeated
  // proxy URL. A unique cache-buster keeps detect/stream requests fresh
  // without caching live media or exposing credentials in new places.
  function withCacheBuster(value) {
    if (typeof value !== 'string' || !value) return value;
    var stamp = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8);
    try {
      var parsed = new URL(value);
      parsed.searchParams.set('_cb', stamp);
      return parsed.href;
    } catch (e) {
      return value + (value.indexOf('?') === -1 ? '?' : '&') + '_cb=' + encodeURIComponent(stamp);
    }
  }

  function isEnabled(base) {
    return !!normalizeBase(base || (global && global.KTV_SMART_PROXY_URL));
  }

  // Prefer the backend's classifiedCode; older proxies only supply `code`.
  function errorCode(err) {
    if (!err) return '';
    return String(err.classifiedCode || err.code || err.legacyCode || '');
  }

  function friendlyMessage(err) {
    if (!err) return '';
    var code = errorCode(err);
    if (code === 'UPSTREAM_HTTP_ERROR') return err.message || '';
    var mapped = FRIENDLY[code] || FRIENDLY[err.code] || FRIENDLY[err.legacyCode];
    if (!mapped) return err.message || '';
    if (err.details && err.details.length) {
      return mapped + ' (' + err.details.join(' ') + ')';
    }
    return mapped;
  }

  function isFailoverError(err) {
    if (!err) return false;
    var code = errorCode(err);
    if (code === 'CLIENT_CLOSED' || err.code === 'CLIENT_CLOSED' ||
        err.legacyCode === 'CLIENT_CLOSED') return false;
    if (err.noRetry === true) return false;
    if (err.retryable === false) return false;
    if (TERMINAL_HTTP_STATUS[Number(err.status)]) return false;
    if (NON_FAILOVER_CODES[code] || NON_FAILOVER_CODES[err.code] ||
        NON_FAILOVER_CODES[err.legacyCode]) return false;
    if (err.failover === true) return true;
    if (TRANSIENT_HTTP_STATUS[Number(err.status)] === true ||
        Number(err.status) >= 500) return true;
    if (FAILOVER_CODES[code] || FAILOVER_CODES[err.code] ||
        FAILOVER_CODES[err.legacyCode]) return true;
    if (err.name === 'TypeError' || err.name === 'NetworkError') return true;
    return /fetch failed|failed to fetch|network|timeout|unavailable/i.test(err.message || '');
  }

  function isRetryableError(err) {
    if (!err) return false;
    var code = errorCode(err);
    if (code === 'CLIENT_CLOSED' || err.code === 'CLIENT_CLOSED' ||
        err.legacyCode === 'CLIENT_CLOSED') return false;
    if (err.noRetry === true) return false;
    if (NON_RETRYABLE_CODES[code] || NON_RETRYABLE_CODES[err.code] ||
        NON_RETRYABLE_CODES[err.legacyCode]) return false;
    if (err.retryable === false) return false;
    if (TERMINAL_HTTP_STATUS[Number(err.status)]) return false;
    if (TRANSIENT_HTTP_STATUS[Number(err.status)] === true) return true;
    if (RETRYABLE[code] === true || RETRYABLE[err.code] === true ||
        RETRYABLE[err.legacyCode] === true) return true;
    return err.retryable === true;
  }

  function buildMessage(result) {
    if (!result.proxyStreamingSupported) {
      return 'Smart Proxy could not identify a playable format (' + result.format + ').';
    }
    if (result.confidence === 'low') {
      return 'Smart Proxy detected ' + result.format + ' with low confidence; playback will still use ' + result.engine + '.';
    }
    return 'Smart Proxy detected ' + result.format + ' via ' + result.reason + '.';
  }

  function abortError() {
    var err = new Error('The request was cancelled.');
    err.name = 'AbortError';
    err.code = 'CLIENT_CLOSED';
    return err;
  }

  function delay(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) { reject(abortError()); return; }
      var timer = setTimeout(function () {
        if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort);
        reject(abortError());
      }
      if (signal && signal.addEventListener) signal.addEventListener('abort', onAbort);
    });
  }

  function requestOnce(url, options) {
    var base = normalizeBase(options.baseUrl || (global && global.KTV_SMART_PROXY_URL));
    var query = '?url=' + encodeURIComponent(url);
    var hint = options.metadata && (options.metadata.format || options.metadata.type);
    if (hint) query += '&format=' + encodeURIComponent(hint);
    query += '&_cb=' + encodeURIComponent(String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8));

    var external = options.signal || null;
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var onExternal = null;
    var timedOut = false;
    var timer = null;

    if (controller && external) {
      onExternal = function () { try { controller.abort(); } catch (e) {} };
      if (external.aborted) onExternal();
      else if (external.addEventListener) external.addEventListener('abort', onExternal);
    }

    var startedAt = Date.now();
    var init = { headers: { Accept: 'application/json' } };
    if (controller) init.signal = controller.signal;
    else if (external) init.signal = external;

    if (controller) {
      timer = setTimeout(function () {
        timedOut = true;
        try { controller.abort(); } catch (e) {}
      }, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
    }

    function cleanup() {
      if (timer) clearTimeout(timer);
      if (external && onExternal && external.removeEventListener) {
        external.removeEventListener('abort', onExternal);
      }
    }

    return fetch(base + '/api/detect' + query, init).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        cleanup();
        if (external && external.aborted) throw abortError();
        if (!response.ok || !body.ok) {
          var code = (body.error && body.error.code) ||
            (Number(response.status) >= 500 ? 'PROXY_UNAVAILABLE' : 'PROXY_DETECTION_FAILED');
          var error = new Error((body.error && body.error.message) ||
            ('Smart Proxy detection failed (HTTP ' + response.status + ').'));
          error.code = code;
          error.status = (body.error && body.error.status) || response.status;
          error.details = (body.error && body.error.details) || [];
          if (body.error && body.error.classifiedCode) {
            error.classifiedCode = body.error.classifiedCode;
          }
          error.legacyCode = (body.error && body.error.legacyCode) || code;
          if (typeof (body.error || {}).retryable === 'boolean') {
            error.retryable = body.error.retryable;
          }
          if ((body.error || {}).noRetry === true) error.noRetry = true;
          throw error;
        }
        if (!body.playbackUrl || !body.format || !body.engine) {
          var incomplete = new Error('Smart Proxy returned an incomplete response.');
          incomplete.code = 'INVALID_PROXY_RESPONSE';
          incomplete.status = response.status;
          throw incomplete;
        }

        return {
          originalUrl: url,
          mediaUrl: withCacheBuster(rebaseToProxy(body.playbackUrl, base)),
          format: body.format,
          engine: body.engine,
          via: 'smart-proxy',
          detectMs: Math.max(1, Date.now() - startedAt),
          detectedBytes: Number(body.detectedBytes) || 0,
          message: buildMessage(body),
          warnings: body.diagnostics || [],
          raw: body
        };
      });
    }).catch(function (err) {
      cleanup();
      if (timedOut) {
        var timeoutError = new Error('The proxy did not respond in time.');
        timeoutError.code = 'DETECTION_TIMEOUT';
        throw timeoutError;
      }
      if (external && external.aborted) throw abortError();
      throw err;
    });
  }

  // Keep copied diagnostics small and free of raw URLs or query credentials.
  function safeDetail(value) {
    var text = String(value === null || value === undefined ? '' : value).slice(0, 300);
    return text
      .replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"')]+/g, '<url>')
      .replace(/([?&])([^=\s&]+)=([^\s&]+)/g, '$1<redacted>');
  }

  function copyDetails(values) {
    if (!Array.isArray(values)) return [];
    return values.slice(0, 6).map(safeDetail).filter(Boolean);
  }

  function textFromChunks(chunks) {
    if (typeof TextDecoder !== 'undefined') {
      var decoder = new TextDecoder();
      var text = '';
      for (var i = 0; i < chunks.length; i += 1) {
        text += typeof chunks[i] === 'string'
          ? chunks[i] : decoder.decode(chunks[i], { stream: true });
      }
      return text + decoder.decode();
    }
    var plain = '';
    for (var j = 0; j < chunks.length; j += 1) {
      if (typeof chunks[j] === 'string') { plain += chunks[j]; continue; }
      var chunk = chunks[j] || [];
      for (var k = 0; k < chunk.length; k += 1) {
        plain += String.fromCharCode(chunk[k]);
      }
    }
    return plain;
  }

  // Reads only the small structured error body a proxy sends. Live media is
  // never consumed here; the reader is cancelled as soon as the bounded prefix
  // is available.
  function readErrorSnippet(response) {
    if (!response || !response.body || typeof response.body.getReader !== 'function') {
      return Promise.resolve('');
    }
    var reader = response.body.getReader();
    var chunks = [];
    var total = 0;
    var readCount = 0;
    var cancelled = false;

    function cancelReader() {
      if (cancelled) return;
      cancelled = true;
      try {
        var pending = reader.cancel();
        if (pending && typeof pending.catch === 'function') pending.catch(function () {});
      } catch (e) {}
    }

    function step() {
      if (total >= MAX_STREAM_ERROR_BYTES || readCount >= 8) {
        cancelReader();
        return Promise.resolve(textFromChunks(chunks));
      }
      return reader.read().then(function (read) {
        readCount += 1;
        if (read.done || !read.value) {
          cancelReader();
          return textFromChunks(chunks);
        }
        var chunk = read.value;
        if (typeof chunk !== 'string' && chunk.length > MAX_STREAM_ERROR_BYTES - total) {
          chunk = chunk.subarray
            ? chunk.subarray(0, MAX_STREAM_ERROR_BYTES - total) : chunk;
        }
        chunks.push(chunk);
        total += typeof chunk === 'string' ? chunk.length : (chunk.length || 0);
        return step();
      }, function () {
        cancelReader();
        return textFromChunks(chunks);
      });
    }

    return step();
  }

  function parseProxyError(snippet) {
    var text = String(snippet || '').trim();
    if (!text || text.charAt(0) !== '{') return null;
    var body;
    try { body = JSON.parse(text); } catch (e) { return null; }
    var info = body && body.error;
    if (!info || typeof info !== 'object' || !info.code) return null;
    return info;
  }

  function structuredStreamError(info, response, status) {
    var code = String(info.code || info.classifiedCode || 'UPSTREAM_HTTP_ERROR');
    var error = new Error(safeDetail(info.message) || 'The proxy stream endpoint failed.');
    error.code = code;
    error.classifiedCode = String(info.classifiedCode || code);
    if (info.legacyCode) error.legacyCode = String(info.legacyCode);
    error.status = Number(info.status) || response.status || status || 500;
    var details = copyDetails(info.details);
    if (details.length) error.details = details;
    if (Array.isArray(info.diagnostics)) error.diagnostics = copyDetails(info.diagnostics);
    if (typeof info.retryable === 'boolean') error.retryable = info.retryable;
    if (info.noRetry === true) error.noRetry = true;
    return error;
  }

  // An unstructured response is classified conservatively: 4xx is a stream
  // problem and never fails over; unstructured 5xx may be proxy unavailability
  // and gets only the existing bounded failover attempt.
  function genericStreamError(response, status, contentType, snippet) {
    var structured = parseProxyError(snippet);
    if (structured) return structuredStreamError(structured, response, status);

    if (status >= 500) {
      var error = new Error('The proxy stream endpoint returned HTTP ' + status + '.');
      error.code = /text\/html/.test(contentType) ? 'PROXY_UNAVAILABLE' : 'STREAM_PROXY_FAILED';
      error.status = status;
      error.failover = true;
      return error;
    }
    var httpError = new Error('The proxy stream endpoint returned HTTP ' + status + '.');
    httpError.code = 'UPSTREAM_HTTP_ERROR';
    httpError.status = status;
    httpError.retryable = false;
    return httpError;
  }

  // Verify the real /api/stream endpoint before playback. Detection has already
  // read a bounded media prefix, so this is a header-level reachability check:
  // it catches wake pages and proxy errors without waiting for a second live
  // stream's first byte or consuming playback data.
  function verifyStream(result, options) {
    if (options.verifyStream === false || typeof fetch !== 'function') {
      return Promise.resolve(result);
    }

    var external = options.signal || null;
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var onExternal = null;
    var timedOut = false;
    var timer = null;

    if (controller && external) {
      onExternal = function () { try { controller.abort(); } catch (e) {} };
      if (external.aborted) onExternal();
      else if (external.addEventListener) external.addEventListener('abort', onExternal);
    }

    var init = {
      method: 'GET',
      headers: { Accept: '*/*', Range: 'bytes=0-0' }
    };
    if (controller) init.signal = controller.signal;
    else if (external) init.signal = external;

    if (controller) {
      timer = setTimeout(function () {
        timedOut = true;
        try { controller.abort(); } catch (e) {}
      }, Number(options.streamVerifyTimeoutMs) || STREAM_VERIFY_TIMEOUT_MS);
    }

    function cleanup() {
      if (timer) clearTimeout(timer);
      if (external && onExternal && external.removeEventListener) {
        external.removeEventListener('abort', onExternal);
      }
    }

    function cancelBody(response) {
      try {
        if (response && response.body && typeof response.body.cancel === 'function') {
          var pending = response.body.cancel();
          if (pending && typeof pending.catch === 'function') pending.catch(function () {});
        }
      } catch (e) {}
    }

    return fetch(result.mediaUrl, init).then(function (response) {
      if (external && external.aborted) throw abortError();
      var status = response.status || 0;
      var contentType = response.headers && typeof response.headers.get === 'function'
        ? String(response.headers.get('content-type') || '').toLowerCase() : '';

      if (!response.ok && status !== 416) {
        return readErrorSnippet(response).then(function (snippet) {
          cancelBody(response);
          cleanup();
          if (external && external.aborted) throw abortError();
          throw genericStreamError(response, status, contentType, snippet);
        }, function (err) {
          cancelBody(response);
          cleanup();
          throw err;
        });
      }

      if (status !== 416 && contentType.indexOf('text/html') !== -1) {
        cancelBody(response);
        cleanup();
        var wake = new Error('The proxy returned a wake page instead of a stream.');
        wake.code = 'PROXY_UNAVAILABLE';
        wake.status = status || 503;
        wake.failover = true;
        throw wake;
      }

      // A 416 only says this upstream will not honour the one-byte range; the
      // endpoint is reachable and LivePlayer uses a normal GET afterwards.
      cancelBody(response);
      cleanup();
      if (external && external.aborted) throw abortError();
      return result;
    }).catch(function (err) {
      cleanup();
      if (external && external.aborted) throw abortError();
      if (err && err.status && err.code) throw err;
      if (err && err.code === 'CLIENT_CLOSED') throw err;
      if (timedOut) {
        var timeoutError = new Error('The proxy stream endpoint did not respond in time.');
        timeoutError.code = 'STREAM_PROXY_NETWORK';
        timeoutError.failover = true;
        throw timeoutError;
      }
      var networkError = new Error('The proxy stream endpoint could not be reached.');
      networkError.code = 'STREAM_PROXY_NETWORK';
      networkError.failover = true;
      throw networkError;
    });
  }

  function candidateBases(options) {
    var primary = normalizeBase(options.baseUrl || (global && global.KTV_SMART_PROXY_URL));
    var fallback = normalizeBase(options.fallbackBaseUrl || (global && global.KTV_SMART_PROXY_FALLBACK));
    var bases = primary ? [primary] : [];
    if (options.allowFallback !== false && fallback && bases.indexOf(fallback) === -1) {
      bases.push(fallback);
    }
    return bases;
  }

  function detect(url, options) {
    options = options || {};
    var bases = candidateBases(options);
    if (!bases.length || !url) return Promise.resolve(null);
    var index = 0;
    var earlierFailures = [];
    var overallMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS;
    var verifyMs = Number(options.streamVerifyTimeoutMs) || STREAM_VERIFY_TIMEOUT_MS;
    var deadline = Date.now() + overallMs;

    function remainingMs() {
      return Math.max(0, deadline - Date.now());
    }

    function deadlineError() {
      var error = new Error('The proxy did not respond in time.');
      error.code = 'DETECTION_TIMEOUT';
      error.noRetry = true;
      return error;
    }

    function attemptBase(base, retriesUsed) {
      var attemptOptions = {};
      Object.keys(options).forEach(function (key) { attemptOptions[key] = options[key]; });
      attemptOptions.baseUrl = base;
      if (remainingMs() <= 0) throw deadlineError();
      attemptOptions.timeoutMs = Math.max(1, Math.min(overallMs, remainingMs()));

      return requestOnce(url, attemptOptions)
        .then(function (detected) {
          if (remainingMs() <= 0) throw deadlineError();
          attemptOptions.streamVerifyTimeoutMs = Math.max(1, Math.min(verifyMs, remainingMs()));
          return verifyStream(detected, attemptOptions);
        })
        .catch(function (err) {
          if (options.signal && options.signal.aborted) throw err;
          if (remainingMs() <= 0) throw deadlineError();
          var allowRetry = retriesUsed < (Math.max(0, Number(options.retries) || 0)) &&
            isRetryableError(err);
          if (allowRetry) {
            var wait = Math.min(350 * (retriesUsed + 1), remainingMs());
            if (wait >= remainingMs()) throw deadlineError();
            return delay(wait, options.signal)
              .then(function () { return attemptBase(base, retriesUsed + 1); });
          }
          throw err;
        });
    }

    function attemptNext() {
      var currentBase = bases[index];
      return attemptBase(currentBase, 0).then(function (detected) {
        detected.baseUrl = currentBase;
        detected.failoverUsed = index > 0;
        detected.triedBases = bases.slice(0, index + 1);
        if (detected.failoverUsed) {
          detected.warnings = (detected.warnings || []).concat(
            'Switched to the backup proxy after the primary proxy failed.');
        }
        return detected;
      }).catch(function (err) {
        if (!isFailoverError(err) || index >= bases.length - 1 ||
            (options.signal && options.signal.aborted)) {
          err.message = friendlyMessage(err) || err.message;
          if (earlierFailures.length) {
            var last = earlierFailures[earlierFailures.length - 1];
            err.message += ' Backup proxy also failed: ' + (friendlyMessage(last) || last.message);
          }
          err.triedBases = bases.slice();
          throw err;
        }
        earlierFailures.push(err);
        index += 1;
        return attemptNext();
      });
    }

    return attemptNext();
  }

  global.SmartProxyClient = {
    isEnabled: isEnabled,
    detect: detect,
    normalizeBase: normalizeBase,
    candidateBases: candidateBases
  };
})(typeof window !== 'undefined' ? window : globalThis);
