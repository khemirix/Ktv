/* Configuration for the Tunisia Movies streaming Worker only.
 *
 * There is intentionally NO hardcoded worker URL. Production must set one of:
 *   1. ?tunisia_worker=https://<worker-host>   (explicit per-page override)
 *   2. window.__KTV_TUNISIA_WORKER_URL__ or
 *      window.KTV_TUNISIA_WORKER_URL_OVERRIDE  (set before this script loads)
 *   3. <meta name="ktv-tunisia-worker" content="https://<worker-host>">
 *
 * ?tunisia_worker=off disables the Worker explicitly. Unset means the player
 * keeps its original direct TunReplay behavior and shows the source link.
 * This file is loaded before js/tunisia-mse.js and does not touch Live TV.
 */
(function (global) {
  'use strict';

  var LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/i;
  var raw = '';
  var source = 'unset';

  try {
    var params = new URLSearchParams(global.location.search || '');
    if (params.has('tunisia_worker')) {
      raw = params.get('tunisia_worker') || '';
      source = 'query';
    } else if (global.__KTV_TUNISIA_WORKER_URL__) {
      raw = String(global.__KTV_TUNISIA_WORKER_URL__);
      source = 'global';
    } else if (global.KTV_TUNISIA_WORKER_URL_OVERRIDE) {
      raw = String(global.KTV_TUNISIA_WORKER_URL_OVERRIDE);
      source = 'global';
    } else if (global.KTV_TUNISIA_WORKER_URL) {
      raw = String(global.KTV_TUNISIA_WORKER_URL);
      source = 'global';
    } else {
      var meta = global.document && global.document.querySelector(
        'meta[name="ktv-tunisia-worker"]'
      );
      if (meta && meta.getAttribute('content')) {
        raw = meta.getAttribute('content');
        source = 'meta';
      }
    }
  } catch (e) {
    raw = '';
    source = 'unset';
  }

  var value = String(raw || '').trim().replace(/\/+$/, '');
  if (/^(off|0|false|none|disabled)$/i.test(value)) {
    value = '';
    source = 'off';
  }
  if (value) {
    try {
      var parsed = new URL(value, global.location.href);
      var loopback = LOOPBACK.test(parsed.hostname);
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
        value = '';
        source = 'invalid';
      } else {
        value = parsed.href.replace(/\/+$/, '');
      }
    } catch (e) {
      value = '';
      source = 'invalid';
    }
  }

  global.KTV_TUNISIA_WORKER_URL = value;
  global.KTV_TUNISIA_WORKER_SOURCE = source;
})(typeof window !== 'undefined' ? window : globalThis);
