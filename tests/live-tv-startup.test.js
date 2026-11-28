'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'tv.html'), 'utf8');
const inlineScript = Array.from(html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g))
  .map(match => match[1])
  .find(source => source.includes('function playChannel'));

if (!inlineScript) throw new Error('Live TV inline startup script was not found');

const CHANNEL_A = { name: 'Channel A', stream: 'http://example.test/a.m3u8', logo: 'a.png' };
const CHANNEL_B = { name: 'Channel B', stream: 'http://example.test/b.m3u8', logo: 'b.png' };

function element() {
  return {
    className: '',
    textContent: '',
    innerHTML: '',
    src: '',
    value: '',
    disabled: false,
    title: '',
    classList: { add() {}, remove() {} },
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    removeEventListener() {},
    pause() {},
    load() {},
    removeAttribute() {},
    canPlayType() { return ''; }
  };
}

function detected(stream) {
  return {
    engine: 'native',
    format: 'mp4',
    mediaUrl: 'https://ktv-nu.vercel.app/api/stream?url=' + encodeURIComponent(stream),
    originalUrl: stream,
    via: 'smart-proxy',
    message: 'Detected mp4',
    warnings: []
  };
}

function createTvContext() {
  const elements = {};
  const readyListeners = [];
  const detectCalls = [];
  const playCalls = [];
  let modalShows = 0;
  let destroyedPlayers = 0;

  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    location: { protocol: 'https:' },
    localStorage: { getItem() { return null; }, setItem() {} },
    URL,
    Date,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
    setImmediate,
    fetch: async () => ({ json: async () => [] }),
    document: {
      getElementById(id) {
        if (!elements[id]) elements[id] = element();
        return elements[id];
      },
      querySelectorAll() { return []; },
      addEventListener(type, fn) {
        if (type === 'DOMContentLoaded') readyListeners.push(fn);
      }
    },
    bootstrap: {
      Modal: function () {
        return {
          show() { modalShows += 1; },
          hide() {}
        };
      }
    },
    SmartProxyClient: {
      normalizeBase(value) { return String(value || '').replace(/\/$/, ''); },
      detect(url, options) {
        const entry = { url, options, aborted: false, resolve: null, reject: null };
        if (options && options.signal) {
          options.signal.addEventListener('abort', () => { entry.aborted = true; });
          if (options.signal.aborted) entry.aborted = true;
        }
        detectCalls.push(entry);
        return new Promise((resolve, reject) => {
          entry.resolve = resolve;
          entry.reject = reject;
        });
      }
    },
    StreamDetector: {
      detect() { throw new Error('direct detection must not run for HTTP streams on HTTPS'); }
    },
    LivePlayer: {
      play(options) {
        playCalls.push(options);
        return {
          destroy() { destroyedPlayers += 1; },
          setQuality() { return 'auto'; }
        };
      }
    }
  };

  sandbox.window = sandbox;
  sandbox.addEventListener = function (type, fn) {
    if (type === 'DOMContentLoaded') readyListeners.push(fn);
  };
  sandbox.KTV_SMART_PROXY_URL = 'https://ktv-nu.vercel.app';
  sandbox.KTV_SMART_PROXY_FALLBACK = 'https://ktv-86d0f.containers.snapdeploy.app';
  sandbox.KTV_SMART_PROXY_FAILOVER_ALLOWED = true;

  vm.createContext(sandbox);
  vm.runInContext(inlineScript, sandbox, { filename: 'tv.html startup' });
  readyListeners.forEach(fn => fn());

  return {
    sandbox,
    elements,
    detectCalls,
    playCalls,
    get modalShows() { return modalShows; },
    get destroyedPlayers() { return destroyedPlayers; }
  };
}

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

test('duplicate Play taps for the same channel do not create duplicate detection or players', async () => {
  const ctx = createTvContext();

  ctx.sandbox.openChannel(JSON.stringify(CHANNEL_A));
  ctx.sandbox.openChannel(JSON.stringify(CHANNEL_A));

  assert.equal(ctx.detectCalls.length, 1, 'repeated taps must reuse the pending startup');
  assert.equal(ctx.modalShows, 1);

  ctx.detectCalls[0].resolve(detected(CHANNEL_A.stream));
  await flush();

  assert.equal(ctx.playCalls.length, 1, 'only one player may be created');
});

test('switching channels cancels the old startup and stale results cannot start playback', async () => {
  const ctx = createTvContext();

  ctx.sandbox.openChannel(JSON.stringify(CHANNEL_A));
  ctx.sandbox.openChannel(JSON.stringify(CHANNEL_B));

  assert.equal(ctx.detectCalls.length, 2);
  assert.equal(ctx.detectCalls[0].aborted, true, 'channel switch aborts the old request');
  assert.equal(ctx.detectCalls[1].aborted, false, 'new channel is not blocked by the old request');

  ctx.detectCalls[0].resolve(detected(CHANNEL_A.stream));
  await flush();
  assert.equal(ctx.playCalls.length, 0, 'stale detection must not start the old channel');

  ctx.detectCalls[1].resolve(detected(CHANNEL_B.stream));
  await flush();
  assert.equal(ctx.playCalls.length, 1);
  assert.equal(ctx.playCalls[0].originalUrl, CHANNEL_B.stream);
});

test('a failed startup releases the single-flight lock so manual retry works', async () => {
  const ctx = createTvContext();

  ctx.sandbox.openChannel(JSON.stringify(CHANNEL_A));
  ctx.detectCalls[0].reject(new Error('temporary upstream failure'));
  await flush();

  assert.equal(ctx.elements.playerStatus.textContent, 'ERROR');

  ctx.sandbox.openChannel(JSON.stringify(CHANNEL_A));
  assert.equal(ctx.detectCalls.length, 2, 'manual retry must be allowed after failure');

  ctx.detectCalls[1].resolve(detected(CHANNEL_A.stream));
  await flush();
  assert.equal(ctx.playCalls.length, 1);
});
