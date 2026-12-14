/* Tunisia MSE playback adapter.
 *
 * This adapter plays the progressive fMP4 stream exposed by TunReplay:
 *   GET /api/watch/{id}/manifest
 *   GET /api/watch/{id}/init
 *   GET /api/watch/{id}/parts?from=N&count=8
 *
 * The manifest contains part metadata only. The parts endpoint returns the
 * short-lived CDN URLs. Fragments are fetched into a bounded in-memory cache,
 * appended in order to one MSP SourceBuffer, and old buffered media is evicted.
 *
 * It mirrors the MediaPlayer adapter surface used by PlayerController:
 *   create(video, handlers) -> { load, destroy, resync, kind, ...audio no-ops }
 * plus estimateNetworkTier / chooseDefault / fallbackFor.
 *
 * The adapter is intentionally self-contained and is only installed while a
 * Tunisia title is open. It does not touch the existing Movies/Series player.
 */
var TunisiaMSE = (function () {
  'use strict';

  var DIRECT_ORIGIN = 'https://cdn154.thechessroom.site';
  var GROUP_SIZE = 8;
  var BUFFER_AHEAD_SECONDS = 60;
  var KEEP_BEHIND_SECONDS = 30;
  var MAX_CACHED_PARTS = 6;
  var FETCH_ATTEMPTS = 3;
  var SOURCE_OPEN_TIMEOUT_MS = 20000;
  var APPEND_TIMEOUT_MS = 20000;
  var PART_TIMEOUT_MS = 60000;
  var MANIFEST_TIMEOUT_MS = 25000;

  /* Captured before the Tunisia adapter replaces window.MediaPlayer. */
  var baseMediaPlayer = window.MediaPlayer || null;
  var lastAdapter = null;

  function wait(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function isCrossOrigin(url) {
    try {
      return new URL(url, window.location.href).origin !== window.location.origin;
    } catch (e) {
      return true;
    }
  }

  function parseWatchId(url) {
    var match = /\/watch\/(\d+)(?:[\/?#]|$)/.exec(String(url || ''));
    return match ? match[1] : '';
  }

  function sourcePageFor(url) {
    var id = parseWatchId(url);
    return id ? DIRECT_ORIGIN + '/watch/' + id : '';
  }

  /* Tunisia-only: js/tunisia-worker-config.js resolves the optional Worker
   * URL into this global. No URL is hardcoded here. */
  function workerBaseUrl() {
    try {
      var value = String(window.KTV_TUNISIA_WORKER_URL || '').trim().replace(/\/+$/, '');
      if (!value) return '';
      var parsed = new URL(value, window.location.href);
      var loopback = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(parsed.hostname);
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) return '';
      return parsed.href.replace(/\/+$/, '');
    } catch (e) {
      return '';
    }
  }

  function getApiOverride() {
    /* The Worker is the normal Tunisia playback path when configured. */
    var worker = workerBaseUrl();
    if (worker) return worker;
    var value = '';
    try {
      if (window.__TUNISIA_API_BASE__) value = String(window.__TUNISIA_API_BASE__);
      else value = new URLSearchParams(window.location.search).get('tunisia_api') || '';
    } catch (e) {
      value = '';
    }
    value = value.trim();
    if (!value) return '';
    /* A same-origin path is used by the local test harness. */
    if (value.charAt(0) === '/' && value.charAt(1) !== '/') {
      return window.location.origin + value.replace(/\/+$/, '');
    }
    /* Absolute overrides are restricted to loopback hosts for local testing. */
    if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(value)) {
      return value.replace(/\/+$/, '');
    }
    return '';
  }

  function apiRootFor(id) {
    var override = getApiOverride();
    if (override) return override + '/watch/' + encodeURIComponent(id);
    return DIRECT_ORIGIN + '/api/watch/' + encodeURIComponent(id);
  }

  function resolveEndpoint(root, value) {
    if (!value) return '';
    value = String(value);
    if (/^https?:\/\//i.test(value)) return value;
    var match = /^\/api\/watch\/[^/]+\/(.+)$/.exec(value);
    if (match) return root.replace(/\/+$/, '') + '/' + match[1];
    return root.replace(/\/+$/, '') + '/' + value.replace(/^\/+/, '');
  }

  function looksLikeFmp4(buffer) {
    try {
      var bytes = new Uint8Array(buffer);
      if (bytes.byteLength < 8) return false;
      var type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
      return ['ftyp', 'styp', 'moof', 'moov', 'sidx', 'free', 'mdat'].indexOf(type) !== -1;
    } catch (e) {
      return false;
    }
  }

  function hexToBytes(hex) {
    if (typeof hex !== 'string' || !/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) {
      throw new Error('The stream returned an invalid decryption key.');
    }
    var out = new Uint8Array(hex.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  async function decryptPart(keyHex, buffer) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error('WebCrypto is unavailable, so this encrypted stream cannot be played.');
    }
    var bytes = new Uint8Array(buffer);
    if (bytes.byteLength < 28) throw new Error('Encrypted stream part is too short.');
    var iv = bytes.subarray(0, 12);
    var tag = bytes.subarray(12, 28);
    var cipher = bytes.subarray(28);
    var combined = new Uint8Array(cipher.byteLength + 16);
    combined.set(cipher, 0);
    combined.set(tag, cipher.byteLength);
    var key = await window.crypto.subtle.importKey(
      'raw', hexToBytes(keyHex), { name: 'AES-GCM' }, false, ['decrypt']
    );
    return window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv, tagLength: 128 }, key, combined
    );
  }

  function friendlyError(err, source, workerMode) {
    var message = (err && err.message) || String(err || 'Playback failed.');
    var http = /HTTP\s+(\d{3})/i.exec(message);
    if (http) {
      var status = Number(http[1]);
      if (status === 403) return 'The stream proxy refused this request (HTTP 403).';
      if (status === 404) return 'This movie or stream part is unavailable (HTTP 404).';
      if (status === 429) return 'The stream server is rate limiting requests. Try again shortly (HTTP 429).';
      if (status >= 500) return 'The stream server is temporarily unavailable (HTTP ' + status + ').';
      return 'The stream request failed (HTTP ' + status + ').';
    }
    if (/FRAGMENT_SIGNING_KEY|not configured/i.test(message)) {
      return 'The Tunisia streaming Worker is not configured yet. See the deployment instructions.';
    }
    if (/Failed to fetch|NetworkError|Load failed/i.test(message)) {
      if (workerMode) {
        return 'Could not reach the Tunisia streaming Worker. Check the Worker URL and deployment.'
          + (source ? ' Open the source player for this title: ' + source : '');
      }
      if (window.__TUNISIA_LAST_CORS__) {
        return 'The stream API blocked this browser request (CORS). The catalog still works, '
          + 'but this origin cannot read the stream.'
          + (source ? ' Open the source player for this title: ' + source : '');
      }
      return 'Could not reach the stream server. Check the connection and try again.';
    }
    return message;
  }

  function makeError(message, fatal) {
    return { message: message, fatal: !!fatal };
  }

  function create(video, handlers) {
    handlers = handlers || {};

    var state = {
      video: video,
      handlers: handlers,
      token: 0,
      url: '',
      id: '',
      apiRoot: '',
      sourcePage: '',
      manifest: null,
      mimeType: '',
      duration: 0,
      mediaSource: null,
      sourceBuffer: null,
      objectUrl: '',
      parts: [],
      partsByIndex: new Map(),
      partUrls: new Map(),
      partErrors: new Map(),
      partBuffers: new Map(),
      bufferOrder: [],
      partFetches: new Map(),
      groupPromises: new Map(),
      controllers: new Set(),
      appendChain: Promise.resolve(),
      generation: 0,
      nextIndex: 0,
      active: false,
      destroyed: false,
      ready: false,
      sourceOpen: false,
      initAppended: false,
      autoplay: true,
      playingNotified: false,
      playAttempted: false,
      lastError: '',
      corsBlocked: false,
      workerMode: false,
      sourceOpenTimer: null,
      decryptionKey: null,
      keyPromise: null,
      selecting: false,
      internalSeek: false,
      lastSeekTarget: null,
      lastStatus: ''
    };

    function friendly(err) {
      return friendlyError(err, state.sourcePage, state.workerMode);
    }

    function reportStatus(kind) {
      state.lastStatus = kind || '';
      if (state.handlers.onStatus) {
        try { state.handlers.onStatus(state.lastStatus); } catch (e) {}
      }
    }

    function reportError(message, fatal) {
      if (!state.active && !fatal) return;
      state.lastError = message || 'Playback failed.';
      /* Always expose the original source player as a Tunisia-only fallback
       * when streaming fails for any reason. */
      if (fatal && state.sourcePage && state.lastError.indexOf(state.sourcePage) === -1) {
        state.lastError += ' Open the source player for this title: ' + state.sourcePage;
      }
      if (fatal) {
        state.active = false;
        state.generation += 1;
        abortControllers();
      }
      if (state.handlers.onError) {
        try { state.handlers.onError(state.lastError, !!fatal); } catch (e) {}
      }
    }

    function abortControllers() {
      state.controllers.forEach(function (controller) {
        try { controller.abort(); } catch (e) {}
      });
      state.controllers.clear();
    }

    function clearVideo() {
      try { video.pause(); } catch (e) {}
      try { video.removeAttribute('src'); } catch (e) {}
      try { video.load(); } catch (e) {}
    }

    function resetPipeline() {
      state.generation += 1;
      abortControllers();
      if (state.sourceOpenTimer) {
        clearTimeout(state.sourceOpenTimer);
        state.sourceOpenTimer = null;
      }
      if (state.sourceBuffer) {
        try { state.sourceBuffer.abort(); } catch (e) {}
        state.sourceBuffer = null;
      }
      if (state.mediaSource) {
        try {
          if (state.mediaSource.readyState === 'open') state.mediaSource.endOfStream();
        } catch (e) {}
        state.mediaSource = null;
      }
      if (state.objectUrl) {
        try { URL.revokeObjectURL(state.objectUrl); } catch (e) {}
        state.objectUrl = '';
      }
      clearVideo();
      state.parts = [];
      state.partsByIndex.clear();
      state.partUrls.clear();
      state.partErrors.clear();
      state.partBuffers.clear();
      state.partFetches.clear();
      state.bufferOrder = [];
      state.groupPromises.clear();
      state.appendChain = Promise.resolve();
      state.ready = false;
      state.sourceOpen = false;
      state.initAppended = false;
      state.nextIndex = 0;
      state.playingNotified = false;
      state.playAttempted = false;
      state.lastError = '';
      state.corsBlocked = false;
      state.manifest = null;
      state.mimeType = '';
      state.duration = 0;
      state.decryptionKey = null;
      state.keyPromise = null;
      state.selecting = false;
      state.internalSeek = false;
      state.lastSeekTarget = null;
    }

    function fetchWithRetry(url, options) {
      options = options || {};
      var attempts = options.noRetry ? 1 : (options.attempts || FETCH_ATTEMPTS);
      var controllers = options.controllers || state.controllers;
      var lastError = null;

      return (async function () {
        for (var i = 0; i < attempts; i++) {
          var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          var timer = null;
          if (controller) controllers.add(controller);
          if (controller && options.timeoutMs) {
            timer = setTimeout(function () { try { controller.abort(); } catch (e) {} }, options.timeoutMs);
          }
          try {
            var headers = { 'Accept': options.accept || '*/*' };
            if (options.headers) {
              Object.keys(options.headers).forEach(function (key) { headers[key] = options.headers[key]; });
            }
            var response = await fetch(url, {
              method: 'GET',
              mode: 'cors',
              credentials: 'omit',
              cache: 'no-store',
              headers: headers,
              signal: controller ? controller.signal : undefined
            });
            if (timer) { clearTimeout(timer); timer = null; }
            if (controller) controllers.delete(controller);
            if (response.ok || response.status === 206) return response;

            var httpError = new Error('HTTP ' + response.status + ' from the stream server.');
            httpError.status = response.status;
            if (response.status >= 400 && response.status < 500 &&
                response.status !== 408 && response.status !== 429) {
              throw httpError;
            }
            lastError = httpError;
          } catch (err) {
            if (timer) { clearTimeout(timer); timer = null; }
            if (controller) controllers.delete(controller);
            lastError = err && err.name === 'AbortError'
              ? new Error('The stream request timed out.')
              : err;
            if (err && err.name === 'TypeError' && isCrossOrigin(url)) {
              state.corsBlocked = true;
              window.__TUNISIA_LAST_CORS__ = true;
              break;
            }
            if (options.noRetry) break;
          }
          if (i < attempts - 1) await wait(350 * (i + 1));
        }
        throw lastError || new Error('The stream request failed.');
      })();
    }

    async function fetchJSON(url, token, options) {
      var response = await fetchWithRetry(url, Object.assign({}, options || {}, {
        accept: 'application/json, */*',
        timeoutMs: MANIFEST_TIMEOUT_MS
      }));
      if (token !== state.token || !state.active) throw new Error('Playback was cancelled.');
      return response.json();
    }

    async function fetchArrayBuffer(url, token, options) {
      var response = await fetchWithRetry(url, Object.assign({}, options || {}, {
        timeoutMs: PART_TIMEOUT_MS
      }));
      if (token !== state.token || !state.active) throw new Error('Playback was cancelled.');
      return response.arrayBuffer();
    }

    function bufferedEndTime() {
      var buffered = video.buffered;
      if (!buffered || !buffered.length) return 0;
      var end = 0;
      for (var i = 0; i < buffered.length; i++) end = Math.max(end, buffered.end(i));
      return end;
    }

    function bufferedStartTime() {
      var buffered = video.buffered;
      if (!buffered || !buffered.length) return 0;
      return buffered.start(0);
    }

    function isBuffered(time) {
      var buffered = video.buffered;
      if (!buffered) return false;
      for (var i = 0; i < buffered.length; i++) {
        if (buffered.start(i) <= time + 0.05 && buffered.end(i) >= time + 0.2) return true;
      }
      return false;
    }

    function partIndexForTime(time) {
      var best = -1;
      var keyframe = -1;
      for (var i = 0; i < state.parts.length; i++) {
        var part = state.parts[i];
        if (Number(part.start) <= time + 0.001) {
          best = i;
          if (part.seek) keyframe = i;
        } else {
          break;
        }
      }
      if (keyframe >= 0) return keyframe;
      return Math.max(0, best);
    }

    function dropCachedPart(index) {
      state.partBuffers.delete(index);
      var position = state.bufferOrder.indexOf(index);
      if (position !== -1) state.bufferOrder.splice(position, 1);
    }

    function evictOldestCachedPart() {
      while (state.bufferOrder.length > 0 && state.partBuffers.size >= MAX_CACHED_PARTS) {
        var oldest = state.bufferOrder.shift();
        state.partBuffers.delete(oldest);
      }
    }

    function waitForUpdate(sourceBuffer, timeoutMs) {
      return new Promise(function (resolve, reject) {
        if (!sourceBuffer) return resolve();
        if (!sourceBuffer.updating) return resolve();
        var timer = setTimeout(function () {
          cleanup();
          reject(new Error('The media buffer stopped responding.'));
        }, timeoutMs || APPEND_TIMEOUT_MS);
        function cleanup() {
          clearTimeout(timer);
          sourceBuffer.removeEventListener('updateend', onEnd);
          sourceBuffer.removeEventListener('error', onError);
        }
        function onEnd() { cleanup(); resolve(); }
        function onError() { cleanup(); reject(new Error('The media buffer reported an error.')); }
        sourceBuffer.addEventListener('updateend', onEnd);
        sourceBuffer.addEventListener('error', onError);
      });
    }

    async function evictBuffer(aggressive) {
      var sourceBuffer = state.sourceBuffer;
      if (!sourceBuffer || sourceBuffer.updating) return;
      var buffered = sourceBuffer.buffered;
      if (!buffered || !buffered.length) return;
      var current = Number(video.currentTime) || 0;
      var keep = aggressive ? 10 : KEEP_BEHIND_SECONDS;
      var cut = current - keep;
      var start = buffered.start(0);
      if (cut <= start + 0.5) return;
      try {
        sourceBuffer.remove(start, Math.min(cut, buffered.end(buffered.length - 1)));
        await waitForUpdate(sourceBuffer);
      } catch (e) {
        /* Eviction is best-effort; never fail playback because of it. */
      }
    }

    function rawAppend(data, token, quotaRetry) {
      return new Promise(function (resolve, reject) {
        if (token !== state.token || !state.active || !state.sourceBuffer) {
          return reject(new Error('Playback was cancelled.'));
        }
        var sourceBuffer = state.sourceBuffer;
        if (sourceBuffer.updating) {
          sourceBuffer.addEventListener('updateend', function onEnd() {
            sourceBuffer.removeEventListener('updateend', onEnd);
            rawAppend(data, token, quotaRetry).then(resolve, reject);
          }, { once: true });
          return;
        }

        var timer = setTimeout(function () {
          cleanup();
          reject(new Error('The media buffer timed out while appending data.'));
        }, APPEND_TIMEOUT_MS);

        function cleanup() {
          clearTimeout(timer);
          sourceBuffer.removeEventListener('updateend', onEnd);
          sourceBuffer.removeEventListener('error', onError);
        }
        function onEnd() { cleanup(); resolve(); }
        function onError() { cleanup(); reject(new Error('The media buffer rejected this stream part.')); }

        sourceBuffer.addEventListener('updateend', onEnd, { once: true });
        sourceBuffer.addEventListener('error', onError, { once: true });
        try {
          sourceBuffer.appendBuffer(data);
        } catch (err) {
          cleanup();
          if (err && err.name === 'QuotaExceededError') {
            if (quotaRetry) {
              reject(new Error('The browser media buffer is full, even after clearing old video.'));
              return;
            }
            evictBuffer(true)
              .then(function () { return rawAppend(data, token, true); })
              .then(resolve, reject);
          } else {
            reject(err);
          }
        }
      });
    }

    function appendBuffer(data, token) {
      var next = state.appendChain.then(
        function () { return rawAppend(data, token); },
        function () { return rawAppend(data, token); }
      );
      state.appendChain = next.catch(function () {});
      return next;
    }

    async function fetchDecryptionKey(token) {
      try {
        var response = await fetchWithRetry(state.apiRoot + '/decryption-key', {
          accept: 'application/json, */*',
          timeoutMs: 15000,
          noRetry: true
        });
        if (token !== state.token || !state.active) return null;
        var data = await response.json();
        state.decryptionKey = data && typeof data.key === 'string' ? data.key : null;
        return state.decryptionKey;
      } catch (e) {
        state.decryptionKey = null;
        return null;
      }
    }

    async function fetchPartPayload(url, payloadOffset, token) {
      var offset = Number(payloadOffset) || 0;
      var headers = {};
      if (offset > 0) headers.Range = 'bytes=' + offset + '-';
      var response = await fetchWithRetry(url, {
        headers: headers,
        timeoutMs: PART_TIMEOUT_MS
      });
      if (token !== state.token || !state.active) throw new Error('Playback was cancelled.');
      var buffer = await response.arrayBuffer();
      if (offset > 0 && response.status !== 206) {
        buffer = buffer.slice(offset);
      }
      return buffer;
    }

    async function resolveGroup(groupStart, token) {
      var existing = state.groupPromises.get(groupStart);
      if (existing) return existing;
      var promise = (async function () {
        var url = state.apiRoot + '/parts?from=' + groupStart + '&count=' + GROUP_SIZE;
        var data = await fetchJSON(url, token);
        if (token !== state.token || !state.active) throw new Error('Playback was cancelled.');
        var parts = (data && data.parts) || [];
        parts.forEach(function (part) {
          var index = Number(part.index);
          if (!isFinite(index)) return;
          var meta = state.partsByIndex.get(index);
          if (meta) {
            if (part.start != null) meta.start = Number(part.start);
            if (part.duration != null) meta.duration = Number(part.duration);
            if (part.seek != null) meta.seek = !!part.seek;
            if (part.size != null) meta.size = Number(part.size);
            if (part.payloadOffset != null) meta.payloadOffset = Number(part.payloadOffset);
          }
          if ((part.url || (part.urls && part.urls.length)) && !part.error) {
            state.partUrls.set(index, part);
            state.partErrors.delete(index);
          } else {
            state.partErrors.set(index, part.error || 'No CDN URL was returned.');
          }
        });
        return parts;
      })();
      state.groupPromises.set(groupStart, promise);
      promise.then(function () {}, function () {
        state.groupPromises.delete(groupStart);
      });
      return promise;
    }

    function invalidateGroup(groupStart) {
      state.groupPromises.delete(groupStart);
      for (var i = groupStart; i < groupStart + GROUP_SIZE; i++) {
        state.partUrls.delete(i);
        state.partErrors.delete(i);
      }
    }

    async function resolvePart(index, token) {
      var resolved = state.partUrls.get(index);
      if (resolved) return resolved;
      var groupStart = GROUP_SIZE * Math.floor(index / GROUP_SIZE);
      await resolveGroup(groupStart, token);
      resolved = state.partUrls.get(index);
      if (!resolved) {
        var reason = state.partErrors.get(index);
        invalidateGroup(groupStart);
        await resolveGroup(groupStart, token);
        resolved = state.partUrls.get(index);
        if (!resolved) {
          throw new Error(reason || ('Stream part ' + index + ' is unavailable.'));
        }
      }
      return resolved;
    }

    async function getPartBuffer(part, token) {
      var index = Number(part.index);
      var cached = state.partBuffers.get(index);
      if (cached) return cached;
      var existing = state.partFetches.get(index);
      if (existing) return existing;

      var promise = (async function () {
        var resolved = await resolvePart(index, token);
        if (token !== state.token || !state.active) throw new Error('Playback was cancelled.');
        var urls = resolved.urls && resolved.urls.length ? resolved.urls.slice() : [resolved.url];
        urls = urls.filter(function (url) { return typeof url === 'string' && url; });
        if (!urls.length) throw new Error('Stream part ' + index + ' has no CDN URL.');

        var lastError = null;
        for (var i = 0; i < urls.length; i++) {
          try {
            var buffer = await fetchPartPayload(urls[i], resolved.payloadOffset, token);
            if (token !== state.token || !state.active) throw new Error('Playback was cancelled.');
            if (!buffer || buffer.byteLength === 0) throw new Error('The stream returned an empty part.');
            if (!looksLikeFmp4(buffer)) {
              /* Unencrypted parts start with a box header. Only ask for the
               * key when the payload does not, which keeps unencrypted streams
               * free of pointless 404 requests. */
              if (!state.keyPromise) state.keyPromise = fetchDecryptionKey(token);
              var key = await state.keyPromise;
              if (token !== state.token || !state.active) throw new Error('Playback was cancelled.');
              if (!key) throw new Error('This stream is encrypted, but no decryption key is available.');
              try {
                buffer = await decryptPart(key, buffer);
              } catch (decryptError) {
                if (!looksLikeFmp4(buffer)) {
                  throw new Error('This stream part could not be decrypted.');
                }
              }
            }
            if (state.partBuffers.size >= MAX_CACHED_PARTS) evictOldestCachedPart();
            state.partBuffers.set(index, buffer);
            state.bufferOrder.push(index);
            return buffer;
          } catch (err) {
            lastError = err;
          }
        }
        throw lastError || new Error('Could not download stream part ' + index + '.');
      })();

      state.partFetches.set(index, promise);
      promise.then(function () {
        state.partFetches.delete(index);
      }, function () {
        state.partFetches.delete(index);
      });
      return promise;
    }

    async function prefetchPart(index, token) {
      if (!state.active || index < 0 || index >= state.parts.length) return;
      var part = state.parts[index];
      if (!part || state.partBuffers.has(Number(part.index)) || state.partFetches.has(Number(part.index))) return;
      await getPartBuffer(part, token);
    }

    async function appendInit(token) {
      var initUrl = resolveEndpoint(
        state.apiRoot,
        state.manifest && state.manifest.initUrl
          ? state.manifest.initUrl
          : '/api/watch/' + state.id + '/init'
      );
      var data = await fetchArrayBuffer(initUrl, token, { attempts: 2 });
      if (token !== state.token || !state.active) throw new Error('Playback was cancelled.');
      await appendBuffer(data, token);
      state.initAppended = true;
    }

    async function resetSourceBuffer(token) {
      var sourceBuffer = state.sourceBuffer;
      var mediaSource = state.mediaSource;
      if (!sourceBuffer || !mediaSource) throw new Error('The media buffer is unavailable.');
      try { sourceBuffer.abort(); } catch (e) {}
      if (sourceBuffer.buffered && sourceBuffer.buffered.length) {
        var end = mediaSource.duration;
        if (!isFinite(end) || end <= 0) end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
        try { sourceBuffer.remove(0, end); } catch (e) {}
        await waitForUpdate(sourceBuffer);
      }
      state.initAppended = false;
      await appendInit(token);
    }

    async function maybeFinish() {
      var mediaSource = state.mediaSource;
      var sourceBuffer = state.sourceBuffer;
      if (!mediaSource || mediaSource.readyState !== 'open') return;
      if (sourceBuffer && sourceBuffer.updating) await waitForUpdate(sourceBuffer);
      try { mediaSource.endOfStream(); } catch (e) {}
    }

    function safePlay() {
      if (!state.active || !state.autoplay) return;
      try {
        var promise = video.play();
        if (promise && typeof promise.catch === 'function') {
          promise.catch(function () {
            if (state.handlers.onAutoplayBlocked) {
              try { state.handlers.onAutoplayBlocked(); } catch (e) {}
            }
          });
        }
      } catch (e) {
        if (state.handlers.onAutoplayBlocked) {
          try { state.handlers.onAutoplayBlocked(); } catch (e2) {}
        }
      }
    }

    async function runPump(generation, startIndex) {
      state.nextIndex = Math.max(0, startIndex | 0);
      while (state.active && !state.destroyed && generation === state.generation) {
        if (!state.ready || !state.sourceBuffer) {
          await wait(120);
          continue;
        }
        if (state.nextIndex >= state.parts.length) {
          await maybeFinish();
          return;
        }

        var current = Number(video.currentTime) || 0;
        var end = bufferedEndTime();
        if (end > 0 && end - current >= BUFFER_AHEAD_SECONDS) {
          await evictBuffer(false);
          await wait(350);
          continue;
        }

        var part = state.parts[state.nextIndex];
        if (!part) {
          state.nextIndex += 1;
          continue;
        }

        try {
          var data = await getPartBuffer(part, state.token);
          if (generation !== state.generation || !state.active) return;
          await appendBuffer(data, state.token);
          if (generation !== state.generation || !state.active) return;
          dropCachedPart(Number(part.index));
          state.nextIndex = Math.max(state.nextIndex + 1, Number(part.index) + 1);

          if (state.nextIndex % 3 === 0) await evictBuffer(false);

          if (!state.playAttempted) {
            state.playAttempted = true;
            safePlay();
          }

          prefetchPart(state.nextIndex, state.token).catch(function () {});
          prefetchPart(state.nextIndex + 1, state.token).catch(function () {});
        } catch (err) {
          if (generation !== state.generation || !state.active) return;
          part.__tunisiaRetries = (part.__tunisiaRetries || 0) + 1;
          if (part.__tunisiaRetries <= 2) {
            invalidateGroup(GROUP_SIZE * Math.floor(Number(part.index) / GROUP_SIZE));
            reportStatus('retrying');
            await wait(700 * part.__tunisiaRetries);
            continue;
          }
          throw err;
        }
      }
    }

    async function runSeek(generation, target) {
      if (generation !== state.generation || !state.active) return;
      var index = partIndexForTime(target);
      var part = state.parts[index];
      if (!part) throw new Error('That seek position is outside this stream.');

      var bufferedStart = bufferedStartTime();
      var bufferedEnd = bufferedEndTime();
      var current = Number(video.currentTime) || 0;
      var needsReset = false;
      if (!isBuffered(target)) {
        if (target < current - 1 && target < bufferedStart + 0.5) needsReset = true;
        else if (bufferedEnd > 0 && target < bufferedEnd) needsReset = true;
      }

      try { await state.appendChain; } catch (e) {}
      if (generation !== state.generation || !state.active) return;

      if (needsReset) {
        await resetSourceBuffer(state.token);
        if (generation !== state.generation || !state.active) return;
      }

      var data = await getPartBuffer(part, state.token);
      if (generation !== state.generation || !state.active) return;
      await appendBuffer(data, state.token);
      if (generation !== state.generation || !state.active) return;
      dropCachedPart(Number(part.index));
      state.nextIndex = Math.max(Number(part.index) + 1, 0);

      if (isBuffered(target) || (target >= Number(part.start) && target <= Number(part.start) + Number(part.duration))) {
        if (Math.abs((Number(video.currentTime) || 0) - target) > 0.3) {
          state.internalSeek = true;
          try {
            video.currentTime = target;
            if (!video.seeking) state.internalSeek = false;
          } catch (e) {
            state.internalSeek = false;
          }
        }
      }

      state.playAttempted = true;
      if (state.autoplay) safePlay();
      runPump(generation, state.nextIndex).catch(function (err) {
        if (generation === state.generation) reportError(friendly(err), true);
      });
    }

    function handleSeek() {
      if (state.internalSeek) return;
      if (!state.active || !state.ready || !state.sourceBuffer) return;
      var target = Number(video.currentTime);
      if (!isFinite(target) || target < 0) return;

      var index = partIndexForTime(target);
      var next = Math.max(index + 1, 0);

      if (isBuffered(target)) {
        state.nextIndex = next;
        var bufferedGeneration = state.generation + 1;
        state.generation = bufferedGeneration;
        runPump(bufferedGeneration, state.nextIndex).catch(function (err) {
          if (bufferedGeneration === state.generation) reportError(friendly(err), true);
        });
        return;
      }

      state.lastSeekTarget = target;
      state.selecting = true;
      var generation = state.generation + 1;
      state.generation = generation;
      runSeek(generation, target).catch(function (err) {
        if (generation === state.generation) reportError(friendly(err), true);
      }).then(function () {
        state.selecting = false;
      });
    }

    function onPlaying() {
      if (!state.active || state.playingNotified) return;
      state.playingNotified = true;
      if (state.handlers.onPlaying) {
        try { state.handlers.onPlaying({ url: state.url, kind: 'mse' }); } catch (e) {}
      }
    }

    function onSeeked() {
      state.internalSeek = false;
    }

    function onVideoError() {
      if (!state.active || state.destroyed) return;
      var code = video.error && video.error.code;
      var messages = {
        1: 'Playback was aborted.',
        2: 'A network error stopped the stream.',
        3: 'This video could not be decoded on this device.',
        4: 'This browser does not support the video format.'
      };
      reportError(messages[code] || 'Video playback failed.', true);
    }

    async function loadManifest(token) {
      var data = await fetchJSON(state.apiRoot + '/manifest', token);
      if (token !== state.token || !state.active) return null;
      if (!data) throw new Error('The stream server returned an empty manifest.');
      if (data.format && String(data.format).toLowerCase() !== 'fmp4') {
        throw new Error('Unsupported stream format: ' + data.format);
      }
      if (!data.mimeType) throw new Error('The stream manifest did not include a MIME type.');
      state.manifest = data;
      state.mimeType = data.mimeType;
      state.duration = Number(data.duration) || 0;
      state.parts = Array.isArray(data.parts) ? data.parts.slice().sort(function (a, b) {
        return Number(a.index) - Number(b.index);
      }) : [];
      if (!state.parts.length) throw new Error('The stream manifest did not include any media parts.');
      state.parts.forEach(function (part) {
        part.index = Number(part.index);
        part.start = Number(part.start) || 0;
        part.duration = Number(part.duration) || 0;
        part.seek = !!part.seek;
        state.partsByIndex.set(part.index, part);
      });
      if (data.encrypted === true || data.encryption === true) {
        state.keyPromise = fetchDecryptionKey(token);
      }
      return data;
    }

    function setupMediaSource(token) {
      return new Promise(function (resolve, reject) {
        var MediaSourceClass = window.ManagedMediaSource || window.MediaSource;
        if (!MediaSourceClass) {
          return reject(new Error('MediaSource is not supported in this browser.'));
        }
        var supported = false;
        try { supported = MediaSourceClass.isTypeSupported(state.mimeType); } catch (e) {}
        if (!supported) {
          var compact = String(state.mimeType).replace(/\s+/g, '');
          try { supported = MediaSourceClass.isTypeSupported(compact); } catch (e) {}
          if (supported) state.mimeType = compact;
        }
        if (!supported) {
          return reject(new Error('This browser cannot decode the stream codec (' + state.mimeType + ').'));
        }

        var mediaSource;
        try { mediaSource = new MediaSourceClass(); } catch (e) {
          return reject(new Error('Could not create a browser media source.'));
        }
        state.mediaSource = mediaSource;
        state.objectUrl = URL.createObjectURL(mediaSource);

        state.sourceOpenTimer = setTimeout(function () {
          if (token === state.token && !state.sourceOpen) {
            reject(new Error('The browser media source did not open in time.'));
          }
        }, SOURCE_OPEN_TIMEOUT_MS);

        mediaSource.addEventListener('sourceopen', function onOpen() {
          mediaSource.removeEventListener('sourceopen', onOpen);
          if (state.sourceOpenTimer) {
            clearTimeout(state.sourceOpenTimer);
            state.sourceOpenTimer = null;
          }
          if (token !== state.token || !state.active) {
            try { mediaSource.endOfStream(); } catch (e) {}
            return;
          }
          state.sourceOpen = true;
          (async function () {
            if (state.duration > 0 && isFinite(state.duration)) {
              try { mediaSource.duration = state.duration; } catch (e) {}
            }
            var sourceBuffer;
            try { sourceBuffer = mediaSource.addSourceBuffer(state.mimeType); } catch (e) {
              throw new Error('The browser refused the stream codec.');
            }
            state.sourceBuffer = sourceBuffer;
            try { sourceBuffer.mode = 'segments'; } catch (e) {}
            await appendInit(token);
            if (token !== state.token || !state.active) return;
            state.ready = true;
            var generation = state.generation + 1;
            state.generation = generation;
            runPump(generation, state.nextIndex).catch(function (err) {
              if (generation === state.generation) reportError(friendly(err), true);
            });
          })().then(resolve, reject);
        });

        if ('disableRemotePlayback' in video) {
          try { video.disableRemotePlayback = true; } catch (e) {}
        }
        video.src = state.objectUrl;
        try { video.load(); } catch (e) {}
      });
    }

    async function start(token) {
      reportStatus('mse');
      await loadManifest(token);
      if (token !== state.token || !state.active) return;
      await setupMediaSource(token);
    }

    function load(url, options) {
      options = options || {};
      state.token += 1;
      var token = state.token;
      state.active = false;
      state.destroyed = false;
      resetPipeline();
      state.url = url || '';
      state.id = parseWatchId(state.url);
      state.workerMode = !!workerBaseUrl();
      state.apiRoot = state.id ? apiRootFor(state.id) : '';
      state.sourcePage = sourcePageFor(state.url);
      state.autoplay = options.autoplay !== false;
      state.active = true;
      adapter.state = state;

      if (!state.id) {
        reportError('This is not a supported TunReplay stream link.', true);
        return;
      }

      window.__TUNISIA_LAST_CORS__ = false;
      window.__TUNISIA_LAST_SOURCE__ = state.sourcePage;
      start(token).catch(function (err) {
        if (token !== state.token || !state.active) return;
        reportError(friendly(err), true);
      });
    }

    function destroy() {
      state.token += 1;
      state.active = false;
      state.destroyed = true;
      resetPipeline();
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('error', onVideoError);
      video.removeEventListener('seeking', handleSeek);
      video.removeEventListener('seeked', onSeeked);
      state.handlers = {};
      if (lastAdapter === adapter) {
        adapter.lastDebug = adapter.debug();
        lastAdapter = null;
      }
    }

    function resync() {
      if (!state.active || !state.ready) return;
      var generation = state.generation + 1;
      state.generation = generation;
      runPump(generation, state.nextIndex).catch(function (err) {
        if (generation === state.generation) reportError(friendly(err), true);
      });
    }

    function debug() {
      var ranges = [];
      try {
        for (var i = 0; i < video.buffered.length; i++) {
          ranges.push([Number(video.buffered.start(i).toFixed(2)), Number(video.buffered.end(i).toFixed(2))]);
        }
      } catch (e) {}
      return {
        active: state.active,
        ready: state.ready,
        sourceOpen: state.sourceOpen,
        initAppended: state.initAppended,
        id: state.id,
        url: state.url,
        mimeType: state.mimeType,
        duration: Number((state.duration || 0).toFixed(2)),
        currentTime: Number((video.currentTime || 0).toFixed(2)),
        readyState: video.readyState,
        paused: !!video.paused,
        buffered: ranges,
        nextIndex: state.nextIndex,
        parts: state.parts.length,
        cachedParts: state.partBuffers.size,
        pendingFetches: state.partFetches.size,
        sourceBufferUpdating: !!(state.sourceBuffer && state.sourceBuffer.updating),
        corsBlocked: !!state.corsBlocked,
        lastError: state.lastError
      };
    }

    var adapter = {
      load: load,
      destroy: destroy,
      resync: resync,
      kind: function () { return 'mse'; },
      getAudioTracks: function () { return []; },
      getCurrentAudioTrack: function () { return -1; },
      setAudioTrack: function () { return false; },
      onAudioTracksChanged: function () { return function () {}; },
      debug: debug
    };

    video.addEventListener('playing', onPlaying);
    video.addEventListener('error', onVideoError);
    video.addEventListener('seeking', handleSeek);
    video.addEventListener('seeked', onSeeked);
    lastAdapter = adapter;
    return adapter;
  }

  return {
    create: create,
    estimateNetworkTier: function () {
      if (baseMediaPlayer && typeof baseMediaPlayer.estimateNetworkTier === 'function') {
        return baseMediaPlayer.estimateNetworkTier();
      }
      return Promise.resolve('unknown');
    },
    chooseDefault: function () { return 0; },
    fallbackFor: function () { return ''; },
    isTypeSupported: function (mimeType) {
      var MediaSourceClass = window.ManagedMediaSource || window.MediaSource;
      try { return !!(MediaSourceClass && MediaSourceClass.isTypeSupported(mimeType)); } catch (e) {
        return false;
      }
    },
    parseWatchId: parseWatchId,
    sourcePageFor: sourcePageFor,
    debug: function () { return lastAdapter ? lastAdapter.debug() : null; }
  };
})();
