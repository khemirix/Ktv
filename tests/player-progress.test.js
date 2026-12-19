// Controller-level progress/resume integration: 35-minute resume, episode
// resume, completed items, throttled/non-blocking writes, and lifecycle saves.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CONTROLLER_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'player-controller.js'), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeEl(id, tag) {
  const listeners = {};
  const el = {
    id: id || '', tagName: (tag || 'div').toUpperCase(), hidden: false, textContent: '',
    className: '', value: '', title: '', style: { setProperty() {} }, dataset: {},
    children: [], listeners, currentTime: 0, duration: 0, volume: 1, muted: false,
    paused: true, textTracks: [],
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
    },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { this.children = this.children.filter((c) => c !== child); return child; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
    contains() { return false; },
    getBoundingClientRect() { return { left: 0, width: 100, top: 0, height: 10 }; },
    focus() {},
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() {}
  };
  return el;
}

function createContext(options) {
  options = options || {};
  const video = makeEl('playerVideo', 'video');
  const elements = new Map([['playerVideo', video]]);
  const storage = new Map();
  const docListeners = {};
  const winListeners = {};
  const progressSaves = [];
  const historyUpserts = [];
  const subtitleAttachOptions = [];
  let saveGate = null;

  const docStub = {
    documentElement: makeEl('html'), head: makeEl('head'), body: makeEl('body'),
    fullscreenElement: null, activeElement: null,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    createElement(tag) { return makeEl('', tag); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    addEventListener(type, fn) { (docListeners[type] || (docListeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn);
    },
    exitFullscreen() { return Promise.resolve(); }
  };

  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    document: docStub,
    window: {
      location: { href: 'https://site.example/index.html' },
      addEventListener(type, fn) { (winListeners[type] || (winListeners[type] = [])).push(fn); },
      removeEventListener(type, fn) {
        winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn);
      },
      TMDB: { getImdbId: () => Promise.resolve('tt1234567') }
    },
    navigator: { userAgent: 'node', connection: { effectiveType: '4g', downlink: 10 } },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    setTimeout, clearTimeout, setImmediate,
    fetch: () => Promise.reject(new Error('offline')),
    URLSearchParams, URL, AbortController,
    MediaPlayer: {
      isHls: () => false,
      qualityRank: () => 0,
      networkTier: () => 'wifi',
      estimateNetworkTier: () => Promise.resolve('wifi'),
      chooseDefault: (links) => 0,
      fallbackFor: (links) => (links[0] && links[0].url) || '',
      create() {
        return {
          load() {}, destroy() {}, resync() {}, kind: () => 'stub',
          getAudioTracks: () => [], getCurrentAudioTrack: () => -1,
          setAudioTrack: () => false,
          onAudioTracksChanged() { return function () {}; }
        };
      }
    },
    Subtitles: {
      applyStyle() { return { size: 'medium', background: 'dark' }; },
      attach(video, meta, onStatus, options) {
        subtitleAttachOptions.push(options);
        return {
          setEnabled() {}, setLanguage() { return true; }, selectSubtitle() { return true; },
          setSize() {}, setBackground() {}, resync() {}, forceReload() {},
          getState: () => ({ status: 'none', languages: [], enabled: true, language: 'ar' }),
          destroy() {}
        };
      }
    },
    WatchProgressRepository: {
      save(record) {
        progressSaves.push(JSON.parse(JSON.stringify(record)));
        if (saveGate) return saveGate();
        return Promise.resolve(true);
      },
      get: () => Promise.resolve(null), list: () => Promise.resolve([]),
      remove: () => Promise.resolve(true), clear: () => Promise.resolve(true)
    },
    WatchHistoryRepository: {
      upsert(record) { historyUpserts.push(JSON.parse(JSON.stringify(record))); return Promise.resolve(true); },
      get: () => Promise.resolve(null), list: () => Promise.resolve([]),
      remove: () => Promise.resolve(true), clearAll: () => Promise.resolve(true)
    }
  };
  sandbox.TMDB = sandbox.window.TMDB;
  sandbox.window.WatchProgressRepository = sandbox.WatchProgressRepository;
  sandbox.window.WatchHistoryRepository = sandbox.WatchHistoryRepository;
  vm.createContext(sandbox);
  vm.runInContext(CONTROLLER_SOURCE, sandbox, { filename: 'player-controller.js' });

  const controller = sandbox.PlayerController.create({ video, fullscreenElement: video });
  return {
    sandbox, controller, video, storage, docListeners, winListeners,
    progressSaves, historyUpserts, subtitleAttachOptions,
    setSaveGate(gate) { saveGate = gate; },
    fireVideo(type) { (video.listeners[type] || []).slice().forEach((fn) => fn()); },
    fireWindow(type) { (winListeners[type] || []).slice().forEach((fn) => fn()); },
    fireDoc(type) { (docListeners[type] || []).slice().forEach((fn) => fn()); }
  };
}

const LINKS = [
  { quality: '1080p', url: 'https://hls.example/main-1080.m3u8' },
  { quality: '720p', url: 'https://hls.example/main-720.m3u8' }
];

async function openMovie(ctx, resumeAt, extra) {
  const opts = Object.assign({
    type: 'movie', tmdbId: 603, title: 'The Matrix', year: '1999',
    poster: 'https://example.com/p.jpg', imdbId: 'tt0133093'
  }, extra || {});
  if (resumeAt != null) opts.resumeAt = resumeAt;
  const result = await ctx.controller.open(LINKS, 'The Matrix', opts);
  await flush();
  await flush();
  return result;
}

test('resumes a movie at 35 minutes once media is ready', async () => {
  const ctx = createContext();
  await openMovie(ctx, 2100);
  ctx.video.duration = 7200;
  ctx.fireVideo('loadedmetadata');
  assert.equal(ctx.video.currentTime, 2100);
  assert.match(ctx.controller.getState().notice || '', /Resumed/);
  ctx.controller.destroy();
});

test('resumes an episode using its stable season/episode content id', async () => {
  const ctx = createContext();
  await ctx.controller.open(LINKS, 'Friends · S01E04', {
    type: 'tv', tmdbId: 1668, title: 'Friends', seriesTitle: 'Friends',
    season: 1, episode: 4, resumeAt: 900, imdbId: 'tt0108778'
  });
  await flush();
  ctx.video.duration = 1200;
  ctx.fireVideo('loadedmetadata');
  assert.equal(ctx.video.currentTime, 900);
  ctx.video.currentTime = 1000;
  ctx.fireVideo('pause');
  await flush();
  assert.ok(ctx.progressSaves.length, 'progress was saved');
  assert.equal(ctx.progressSaves[0].contentId, 'tmdb:tv:1668:s1e4');
  assert.equal(ctx.progressSaves[0].season, 1);
  assert.equal(ctx.progressSaves[0].episode, 4);
  assert.equal(ctx.historyUpserts[0].contentId, 'tmdb:tv:1668:s1e4');
  ctx.controller.destroy();
});

test('completed positions near the end are never resumed', async () => {
  const ctx = createContext();
  await openMovie(ctx, 7198);
  ctx.video.duration = 7200;
  ctx.fireVideo('loadedmetadata');
  ctx.fireVideo('canplay');
  assert.equal(ctx.video.currentTime, 0, 'no resume at the final seconds');
  ctx.controller.destroy();
});

test('progress writes are throttled and forced on pause, seek and pagehide', async () => {
  const ctx = createContext();
  await openMovie(ctx);
  ctx.video.duration = 3600;
  ctx.video.currentTime = 600;
  ctx.fireVideo('timeupdate');
  const afterFirst = ctx.progressSaves.length;
  for (let i = 0; i < 20; i++) {
    ctx.video.currentTime = 600 + i;
    ctx.fireVideo('timeupdate');
  }
  assert.equal(ctx.progressSaves.length, afterFirst, 'frequent timeupdates are throttled');

  ctx.video.currentTime = 1200;
  ctx.fireVideo('seeked');
  assert.equal(ctx.progressSaves.length, afterFirst + 1, 'seek saves immediately');
  ctx.fireVideo('pause');
  assert.equal(ctx.progressSaves.length, afterFirst + 2, 'pause saves immediately');
  ctx.fireWindow('beforeunload');
  assert.equal(ctx.progressSaves.length, afterFirst + 3, 'abrupt close saves immediately');
  ctx.controller.destroy();
});

test('zero-progress opens do not create history noise', async () => {
  const ctx = createContext();
  await openMovie(ctx);
  ctx.video.duration = 3600;
  ctx.video.currentTime = 0;
  ctx.fireVideo('timeupdate');
  ctx.fireVideo('pause');
  assert.equal(ctx.progressSaves.length, 0);
  assert.equal(ctx.historyUpserts.length, 0);
  ctx.controller.destroy();
});

test('storage writes never block playback or the open path', async () => {
  const ctx = createContext();
  ctx.setSaveGate(() => new Promise(() => {}));
  const started = Date.now();
  await openMovie(ctx);
  ctx.video.duration = 3600;
  ctx.video.currentTime = 300;
  ctx.fireVideo('timeupdate');
  ctx.fireVideo('seeked');
  assert.ok(Date.now() - started < 1000, 'playback path is not awaiting IndexedDB');
  assert.equal(ctx.progressSaves.length, 2);
  ctx.controller.destroy();
});

test('saved Off language is passed through to the subtitle manager', async () => {
  const ctx = createContext();
  ctx.storage.set('ktv_sub_lang', 'off');
  await openMovie(ctx);
  assert.equal(ctx.subtitleAttachOptions.length, 1);
  assert.equal(ctx.subtitleAttachOptions[0].enabled, false);
  ctx.controller.destroy();
});

test('close and lifecycle handlers are unregistered on destroy', async () => {
  const ctx = createContext();
  await openMovie(ctx);
  ctx.controller.destroy();
  assert.equal(ctx.winListeners.beforeunload.length, 0);
  assert.equal(ctx.docListeners.pagehide.length, 0);
  assert.equal(ctx.video.listeners.seeked.length, 0);
});
