'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dnsCallback = require('node:dns');
const { validateUrl } = require('../security/validate-url');
const { config } = require('../config');
const { proxyError } = require('../utils/errors');
const { safeLog } = require('../utils/redact');
const { createIdleGuard } = require('./idle-timeout');

function transportFor(protocol) {
  return protocol === 'https:' ? https : http;
}

function redirectMethod(status, method) {
  if (status === 303 && method !== 'HEAD') return 'GET';
  return method || 'GET';
}

function clientClosedError() {
  var error = proxyError(499, 'CLIENT_CLOSED', 'The client closed the request.');
  error.expose = false;
  return error;
}

// Keep the public `code` backward compatible with deployed frontends. The new
// `classifiedCode` distinguishes the actual connection phase without exposing
// private addresses or raw socket details in user-facing messages.
var LEGACY_CLASSIFICATION = {
  DNS_TIMEOUT: 'DNS_LOOKUP_FAILED',
  CONNECT_TIMEOUT: 'TCP_CONNECT_TIMEOUT',
  TLS_TIMEOUT: 'TLS_HANDSHAKE_TIMEOUT',
  UPSTREAM_TIMEOUT: 'UPSTREAM_HEADERS_TIMEOUT'
};

var RETRY_LIMITS = {
  sameIpRetries: { fallback: 2, min: 0, max: 4 },
  maxConnectionAttempts: { fallback: 8, min: 1, max: 32 },
  retryBackoffMs: { fallback: 500, min: 0, max: 5000 },
  dnsReResolveRetries: { fallback: 1, min: 0, max: 3 }
};

var RETRYABLE_CODES = {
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
  UPSTREAM_UNREACHABLE: true
};

var DNS_ERROR_CODES = {
  ENOTFOUND: true,
  EAI_AGAIN: true,
  ENODATA: true,
  EAI_NONAME: true
};

var CONNECT_ERROR_CODES = {
  ECONNREFUSED: true,
  ENETUNREACH: true,
  EHOSTUNREACH: true,
  EHOSTDOWN: true,
  ENETDOWN: true,
  EACCES: true,
  EPERM: true
};

var RESET_ERROR_CODES = {
  ECONNRESET: true,
  ECONNABORTED: true,
  EPIPE: true,
  ENETRESET: true
};

var TLS_ERROR_CODES = {
  CERT_HAS_EXPIRED: true,
  DEPTH_ZERO_SELF_SIGNED_CERT: true,
  SELF_SIGNED_CERT_IN_CHAIN: true,
  ERR_TLS_CERT_ALTNAME_INVALID: true,
  ERR_TLS_CERT_MISSING: true,
  EPROTO: true,
  ERR_SSL_WRONG_VERSION_NUMBER: true,
  ERR_SSL_PROTOCOL_ERROR: true,
  ERR_TLS_PARSER_ARGUMENT: true
};

function classifyError(error, classifiedCode, socketCode) {
  if (!error) return error;
  error.legacyCode = error.legacyCode || error.code || classifiedCode;
  error.classifiedCode = classifiedCode || error.classifiedCode || error.code;
  error.socketCode = socketCode || null;
  error.retryable = !error.noRetry && !!RETRYABLE_CODES[error.classifiedCode];
  return error;
}

function timedError(code, message) {
  return classifyError(proxyError(504, code, message),
    LEGACY_CLASSIFICATION[code] || code);
}

function classifiedProxyError(status, legacyCode, message, classifiedCode, socketCode) {
  return classifyError(proxyError(status, legacyCode, message), classifiedCode, socketCode);
}

function retryCode(error) {
  if (!error) return '';
  return String(error.classifiedCode || error.legacyCode || error.code || '');
}

function shouldRetry(error) {
  return !!error && !error.noRetry && !!RETRYABLE_CODES[retryCode(error)];
}

function mapRequestError(err, phase) {
  var socketCode = (err && err.code) || '';
  if (DNS_ERROR_CODES[socketCode]) {
    return classifiedProxyError(502, 'DNS_FAILURE',
      'The stream host could not be resolved.', 'DNS_LOOKUP_FAILED', socketCode);
  }
  if (socketCode === 'ETIMEDOUT' || socketCode === 'ERR_SOCKET_TIMEOUT') {
    return classifiedProxyError(504, 'CONNECT_TIMEOUT',
      'The connection to the stream host timed out.', 'TCP_CONNECT_TIMEOUT', socketCode);
  }
  if (socketCode === 'NO_VALIDATED_ADDRESS') {
    var invalid = classifiedProxyError(502, 'UPSTREAM_UNREACHABLE',
      'No validated stream address was available.', 'DNS_LOOKUP_FAILED', socketCode);
    invalid.noRetry = true;
    invalid.retryable = false;
    return invalid;
  }
  if (TLS_ERROR_CODES[socketCode] || (phase === 'tls' && RESET_ERROR_CODES[socketCode])) {
    return classifiedProxyError(502, 'UPSTREAM_UNREACHABLE',
      'The secure handshake with the stream host failed.', 'TLS_HANDSHAKE_FAILED', socketCode);
  }
  if (RESET_ERROR_CODES[socketCode]) {
    return classifiedProxyError(502, 'UPSTREAM_UNREACHABLE',
      'The upstream connection was reset.', 'TCP_CONNECTION_RESET', socketCode);
  }
  if (CONNECT_ERROR_CODES[socketCode]) {
    return classifiedProxyError(502, 'UPSTREAM_UNREACHABLE',
      'The upstream stream refused the connection.', 'TCP_CONNECT_FAILED', socketCode);
  }
  return classifiedProxyError(502, 'UPSTREAM_UNREACHABLE',
    'The upstream stream could not be reached.', 'UPSTREAM_UNREACHABLE', socketCode);
}

function sleep(ms, signal) {
  return new Promise(function (resolve, reject) {
    if (signal && signal.aborted) { reject(clientClosedError()); return; }
    if (!ms || ms <= 0) { resolve(); return; }
    var timer = null;
    var onAbort = null;
    function cleanup() {
      if (timer) clearTimeout(timer);
      if (signal && onAbort && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    }
    timer = setTimeout(function () { cleanup(); resolve(); }, ms);
    if (signal) {
      onAbort = function () { cleanup(); reject(clientClosedError()); };
      if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort);
      else signal.onabort = onAbort;
    }
  });
}

function addressKey(address) {
  return Number(address.family || 0) + ':' + String(address.address);
}

function boundedInt(value, limit) {
  if (value === undefined || value === null || value === '') return limit.fallback;
  var parsed = Number(value);
  if (!isFinite(parsed)) return limit.fallback;
  parsed = Math.floor(parsed);
  if (parsed < limit.min || parsed > limit.max) return limit.fallback;
  return parsed;
}

function buildAttemptPlan(addresses, sameIpRetries, maxAttempts) {
  var plan = [];
  if (!Array.isArray(addresses) || !addresses.length) return plan;
  var retries = boundedInt(sameIpRetries, RETRY_LIMITS.sameIpRetries);
  var attempts = boundedInt(maxAttempts, RETRY_LIMITS.maxConnectionAttempts);
  for (var round = 0; round <= retries && plan.length < attempts; round += 1) {
    for (var index = 0; index < addresses.length && plan.length < attempts; index += 1) {
      plan.push({ address: addresses[index], retry: round });
    }
  }
  return plan;
}

function invalidRetryConfigError() {
  var error = proxyError(500, 'INVALID_CONNECTION_RETRY_CONFIG',
    'The proxy connection retry settings are invalid.');
  error.noRetry = true;
  error.retryable = false;
  return error;
}

function normalLookup(hostname, dnsOptions, callback) {
  dnsCallback.lookup(hostname, dnsOptions, callback);
}

// Node may call a custom lookup with { all: true }. In that case the callback
// must receive an array, otherwise the request fails with ERR_INVALID_IP_ADDRESS.
function pinnedLookup(target) {
  var entries = (Array.isArray(target) ? target : [target]).map(function (entry) {
    return {
      address: String(entry.address),
      family: Number(entry.family) || net.isIP(entry.address)
    };
  }).filter(function (entry) { return !!entry.address && !!entry.family; });

  return function (hostname, dnsOptions, callback) {
    if (!entries.length) {
      callback(new Error('NO_VALIDATED_ADDRESS'));
      return;
    }
    if (dnsOptions && dnsOptions.all) {
      callback(null, entries.map(function (entry) {
        return { address: entry.address, family: entry.family };
      }));
    } else {
      callback(null, entries[0].address, entries[0].family);
    }
  };
}

function describeAttempt(attempt) {
  if (!attempt) return 'connection attempt recorded';
  var parts = ['attempt ' + attempt.attempt + ' IPv' + attempt.family];
  parts.push('dns ' + attempt.dnsMs + 'ms/' + attempt.addressCount + ' address(es)');
  parts.push('tcp ' + (attempt.tcpMs === null ? 'n/a' : attempt.tcpMs + 'ms'));
  parts.push('tls ' + (attempt.tlsMs === null ? 'n/a' : attempt.tlsMs + 'ms'));
  parts.push('headers ' + (attempt.headersMs === null ? 'n/a' : attempt.headersMs + 'ms'));
  parts.push('error ' + (attempt.errorCode || 'none'));
  if (attempt.classifiedCode && attempt.classifiedCode !== attempt.errorCode) {
    parts.push('class ' + attempt.classifiedCode);
  }
  return parts.join(', ');
}

function attachDiagnostics(error, connection) {
  if (!error) return error;
  error.diagnostics = connection;
  error.details = connection.attempts.length
    ? connection.attempts.map(describeAttempt)
    : ['DNS ' + connection.dnsMs + 'ms, ' + connection.addressCount +
       ' validated address(es), no socket attempt completed.'];
  return error;
}

function attemptConnect(rawUrl, options, validated, address, attemptNumber, dnsMs, addressCount) {
  var method = options.method || 'GET';
  var signal = options.signal;
  var target = validated.url;
  var transport = transportFor(target.protocol);
  var requestStart = Date.now();
  var tcpAt = null;
  var timings = {
    attempt: attemptNumber,
    family: address.family,
    dnsMs: dnsMs,
    addressCount: addressCount,
    tcpMs: null,
    tlsMs: null,
    headersMs: null,
    errorCode: null,
    classifiedCode: null,
    socketCode: null
  };

  return new Promise(function (resolve, reject) {
    var settled = false;
    var phase = 'tcp';
    var connectTimer = null;
    var tlsTimer = null;
    var headerTimer = null;
    var deadlineTimer = null;
    var idleGuard = null;
    var responseRef = null;
    var onAbort = null;
    var socketRef = null;
    var socketConnectListener = null;
    var socketSecureListener = null;

    function clearConnect() {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    }
    function clearTls() {
      if (tlsTimer) { clearTimeout(tlsTimer); tlsTimer = null; }
    }
    function clearHeader() {
      if (headerTimer) { clearTimeout(headerTimer); headerTimer = null; }
    }
    function clearDeadline() {
      if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
    }
    function clearIdle() {
      if (idleGuard) { idleGuard.dispose(); idleGuard = null; }
    }
    function clearSocketListeners() {
      if (socketRef && socketConnectListener) {
        socketRef.removeListener('connect', socketConnectListener);
      }
      if (socketRef && socketSecureListener) {
        socketRef.removeListener('secureConnect', socketSecureListener);
      }
      socketRef = null;
      socketConnectListener = null;
      socketSecureListener = null;
    }
    function removeAbort() {
      if (!signal || !onAbort) return;
      if (typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      } else {
        signal.onabort = null;
      }
      onAbort = null;
    }
    function cleanupAll() {
      clearConnect();
      clearTls();
      clearHeader();
      clearDeadline();
      clearIdle();
      clearSocketListeners();
      removeAbort();
    }

    function closeConnection(error) {
      try {
        if (request && !request.destroyed) request.destroy(error);
      } catch (e) {}
      if (socketRef && typeof socketRef.destroy === 'function' && !socketRef.destroyed) {
        try { socketRef.destroy(); } catch (e) {}
      }
      if (responseRef && typeof responseRef.destroy === 'function' && !responseRef.destroyed) {
        try { responseRef.destroy(); } catch (e) {}
      }
    }

    function fail(error) {
      if (settled) return;
      settled = true;
      timings.errorCode = (error && (error.legacyCode || error.code)) || 'UNKNOWN';
      timings.classifiedCode = (error && error.classifiedCode) || timings.errorCode;
      timings.socketCode = (error && error.socketCode) || null;
      if (error) error.attemptInfo = timings;
      closeConnection(error);
      cleanupAll();
      reject(error);
    }

    function destroyWith(error) {
      fail(error);
    }

    if (signal) {
      onAbort = function () {
        if (!settled) fail(clientClosedError());
        else {
          closeConnection();
          cleanupAll();
        }
      };
      if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort);
      } else {
        signal.onabort = onAbort;
      }
    }

    var requestOptions = {
      method: method,
      headers: options.headers || {},
      agent: false,
      // The URL hostname is unchanged, so Host and TLS SNI stay correct.
      lookup: validated.pinned ? pinnedLookup(address) : normalLookup
    };
    if (target.protocol === 'https:' && options.rejectUnauthorized === false) {
      // Test-only escape hatch for local self-signed fixtures.
      requestOptions.rejectUnauthorized = false;
    }

    var request = transport.request(target, requestOptions, function (response) {
      responseRef = response;
      timings.headersMs = Date.now() - requestStart;
      phase = 'stream';
      clearConnect();
      clearTls();
      clearHeader();
      clearDeadline();
      clearSocketListeners();

      if (settled) {
        try { response.destroy(); } catch (e) {}
        return;
      }

      response.on('error', function () {});
      response.once('close', function () {
        clearIdle();
        removeAbort();
      });

      var status = response.statusCode || 0;
      var location = response.headers && response.headers.location;
      if (status >= 300 && status < 400 && location) {
        response.resume();
        if (redirectsExceeded(options)) {
          fail(proxyError(502, 'TOO_MANY_REDIRECTS', 'The stream redirected too many times.'));
          return;
        }
        var nextUrl;
        try {
          nextUrl = new URL(location, target).href;
        } catch (e) {
          fail(proxyError(502, 'INVALID_REDIRECT', 'The stream redirect was invalid.'));
          return;
        }
        var redirectOptions = Object.assign({}, options, {
          redirects: (options.redirects || 0) + 1,
          method: redirectMethod(status, method)
        });
        // Single-host address injections must never be reused for another host.
        if (new URL(nextUrl).hostname !== target.hostname) {
          delete redirectOptions.addresses;
        }
        // A localhost-only test allowance must never apply to redirect hops.
        if (!options.allowPrivateRedirects) redirectOptions.allowPrivate = false;
        openUpstream(nextUrl, redirectOptions).then(function (opened) {
          removeAbort();
          resolve(opened);
        }, fail);
        return;
      }

      idleGuard = createIdleGuard(response, options.idleTimeoutMs || config.idleTimeoutMs,
        function () {
          var error = timedError('STREAM_IDLE_TIMEOUT',
            'The upstream stream stopped sending data.');
          try { response.destroy(error); } catch (e) {}
        });

      settled = true;
      resolve({
        response: response,
        request: request,
        url: target.href,
        validated: validated,
        method: method,
        status: status,
        idleGuard: idleGuard,
        attemptTimings: timings
      });
    });

    request.on('socket', function (socket) {
      if (!socket || settled) return;
      socketRef = socket;
      phase = 'tcp';

      if (!socket.connecting) {
        tcpAt = Date.now();
        timings.tcpMs = 0;
        clearConnect();
        phase = 'headers';
        if (target.protocol === 'https:' && socket.encrypted) {
          timings.tlsMs = 0;
          clearTls();
        }
        return;
      }

      connectTimer = setTimeout(function () {
        timings.tcpMs = Date.now() - requestStart;
        destroyWith(timedError('CONNECT_TIMEOUT',
          'The connection to the stream host timed out.'));
      }, options.connectTimeoutMs || config.connectTimeoutMs);

      socketConnectListener = function () {
        tcpAt = Date.now();
        timings.tcpMs = tcpAt - requestStart;
        clearConnect();
        if (socketRef !== socket) return;

        // TLS timing starts only after TCP connect, not at socket assignment.
        if (target.protocol === 'https:') {
          phase = 'tls';
          tlsTimer = setTimeout(function () {
            timings.tlsMs = tcpAt ? Date.now() - tcpAt : null;
            destroyWith(timedError('TLS_TIMEOUT',
              'The secure handshake with the stream host timed out.'));
          }, options.tlsTimeoutMs || config.tlsTimeoutMs);
          socketSecureListener = function () {
            timings.tlsMs = tcpAt ? Date.now() - tcpAt : null;
            phase = 'headers';
            clearTls();
          };
          socket.once('secureConnect', socketSecureListener);
        } else {
          phase = 'headers';
          clearTls();
        }
      };
      socket.once('connect', socketConnectListener);
    });

    request.on('error', function (err) {
      if (err && err.status) { fail(err); return; }
      safeLog('upstream', 'connection failed', rawUrl);
      fail(mapRequestError(err, phase));
    });

    request.setNoDelay && request.setNoDelay(true);

    // Overall headers cap. Connect and TLS have their own shorter timers so a
    // slow provider is not reported as a generic timeout.
    headerTimer = setTimeout(function () {
      timings.headersMs = Date.now() - requestStart;
      destroyWith(timedError('UPSTREAM_TIMEOUT',
        'The upstream stream did not respond in time.'));
    }, options.headersTimeoutMs || config.headersTimeoutMs);

    var remaining = Number(options.connectionRemainingMs);
    if (isFinite(remaining) && remaining > 0) {
      deadlineTimer = setTimeout(function () {
        var error = timedError('CONNECTION_DEADLINE_EXCEEDED',
          'The connection deadline was reached before the stream responded.');
        error.noRetry = true;
        error.retryable = false;
        destroyWith(error);
      }, remaining);
    }

    request.end();
  });
}

function redirectsExceeded(options) {
  return (options.redirects || 0) >= (options.maxRedirects || config.maxRedirects);
}

function connectionDeadlineError(message) {
  var error = timedError('CONNECTION_DEADLINE_EXCEEDED', message);
  error.noRetry = true;
  error.retryable = false;
  return error;
}

async function openUpstream(rawUrl, options) {
  options = options || {};
  var signal = options.signal;
  if (signal && signal.aborted) throw clientClosedError();

  var dnsStart = Date.now();
  var validated = await validateUrl(rawUrl, options);
  var dnsMs = Date.now() - dnsStart;
  if (signal && signal.aborted) throw clientClosedError();

  var addresses = (validated.addresses && validated.addresses.length)
    ? validated.addresses
    : [{ address: validated.address, family: validated.family || 4 }];
  var maxAddresses = Math.min(addresses.length,
    options.maxAddressAttempts || config.maxAddressAttempts);
  var sameIpRetries = boundedInt(
    options.sameIpRetries !== undefined ? options.sameIpRetries : config.sameIpRetries,
    RETRY_LIMITS.sameIpRetries);
  var maxConnectionAttempts = boundedInt(
    options.maxConnectionAttempts !== undefined
      ? options.maxConnectionAttempts : config.maxConnectionAttempts,
    RETRY_LIMITS.maxConnectionAttempts);
  var retryBackoffMs = boundedInt(
    options.retryBackoffMs !== undefined ? options.retryBackoffMs : config.retryBackoffMs,
    RETRY_LIMITS.retryBackoffMs);
  var dnsReResolveRetries = boundedInt(
    options.dnsReResolveRetries !== undefined
      ? options.dnsReResolveRetries : config.dnsReResolveRetries,
    RETRY_LIMITS.dnsReResolveRetries);
  var deadlineMs = options.connectionDeadlineMs || config.connectionDeadlineMs;
  var deadlineStart = Date.now();
  var attempts = [];
  var tried = Object.create(null);
  var lastError = null;
  var attemptCount = 0;
  var reResolves = 0;

  while (true) {
    var remainingBeforeValidation = deadlineMs - (Date.now() - deadlineStart);
    if (remainingBeforeValidation <= 0) {
      lastError = connectionDeadlineError(
        'The connection deadline was reached before a validated address responded.');
      break;
    }

    var available = addresses.slice(0, maxAddresses).filter(function (address) {
      return !tried[addressKey(address)];
    });
    if (!available.length) break;

    var plan = buildAttemptPlan(available, sameIpRetries,
      Math.max(0, maxConnectionAttempts - attemptCount));
    if (!plan.length) throw invalidRetryConfigError();
    var stop = false;

    for (var index = 0; index < plan.length; index += 1) {
      if (signal && signal.aborted) throw clientClosedError();
      var remaining = deadlineMs - (Date.now() - deadlineStart);
      if (remaining <= 0) {
        lastError = connectionDeadlineError(
          'The connection deadline was reached before a validated address responded.');
        stop = true;
        break;
      }
      if (attemptCount >= maxConnectionAttempts) { stop = true; break; }

      // Fresh sockets are created by attemptConnect(); a short exponential
      // delay avoids hammering one IP while staying inside the original budget.
      var backoff = index === 0 ? 0 : Math.min(
        retryBackoffMs * Math.pow(2, index - 1), 2000);
      if (backoff > 0) {
        if (backoff >= remaining) {
          lastError = connectionDeadlineError(
            'The connection deadline was reached before another attempt could start.');
          stop = true;
          break;
        }
        await sleep(backoff, signal);
        remaining = deadlineMs - (Date.now() - deadlineStart);
        if (remaining <= 0) {
          lastError = connectionDeadlineError(
            'The connection deadline was reached before another attempt could start.');
          stop = true;
          break;
        }
      }

      var chosen = plan[index].address;
      tried[addressKey(chosen)] = true;
      attemptCount += 1;

      try {
        var opened = await attemptConnect(rawUrl,
          Object.assign({}, options, { connectionRemainingMs: remaining }),
          validated, chosen, attemptCount, dnsMs, addresses.length);
        attempts.push(opened.attemptTimings || null);
        opened.attempts = attempts.filter(Boolean);
        opened.connection = {
          dnsMs: dnsMs,
          addressCount: addresses.length,
          attempts: opened.attempts,
          reResolves: reResolves
        };
        opened.diagnostics = opened.attempts.map(describeAttempt);
        return opened;
      } catch (err) {
        if (err && err.attemptInfo) attempts.push(err.attemptInfo);
        lastError = err;
        if (!shouldRetry(err) || (signal && signal.aborted)) { stop = true; break; }
      }
    }

    if (stop || attemptCount >= maxConnectionAttempts ||
        (lastError && !shouldRetry(lastError))) break;
    if (reResolves >= dnsReResolveRetries) break;

    var refreshRemaining = deadlineMs - (Date.now() - deadlineStart);
    if (refreshRemaining <= 0) break;
    var refreshStart = Date.now();
    var refreshOptions = Object.assign({}, options, {
      dnsTimeoutMs: Math.max(1, Math.min(
        options.dnsTimeoutMs || config.dnsTimeoutMs, refreshRemaining)),
      dnsRetries: 0
    });
    try {
      validated = await validateUrl(rawUrl, refreshOptions);
      dnsMs += Date.now() - refreshStart;
      reResolves += 1;
      addresses = (validated.addresses && validated.addresses.length)
        ? validated.addresses
        : [{ address: validated.address, family: validated.family || 4 }];
    } catch (err) {
      lastError = err;
      break;
    }
    if (signal && signal.aborted) throw clientClosedError();
  }

  if (!lastError) {
    lastError = proxyError(502, 'UPSTREAM_UNREACHABLE',
      'The upstream stream could not be reached.');
    classifyError(lastError, 'UPSTREAM_UNREACHABLE');
  }
  var connection = {
    dnsMs: dnsMs,
    addressCount: addresses.length,
    attempts: attempts.filter(Boolean),
    reResolves: reResolves
  };
  throw attachDiagnostics(lastError, connection);
}

module.exports = { openUpstream, pinnedLookup, buildAttemptPlan };
