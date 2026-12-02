'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MEDIA_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'media-player.js'), 'utf8');
const CONTROLLER_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'player-controller.js'), 'utf8');
const UI_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'player-ui.js'), 'utf8');

function makeEl(id, tagName) {
  const listeners = {};
  const attrs = {};
  const classes = new Set();
  const el = {
    id: id || '',
    tagName: (tagName || 'div').toUpperCase(),
    hidden: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    value: '',
    title: '',
    currentTime: 0,
    duration: 100,
    volume: 1,
    muted: false,
    playbackRate: 1,
    paused: true,
    ended: false,
    style: {},
    children: [],
    dataset: {},
    isContentEditable: false,
    classList: {
      add(...n) { n.forEach((x) => classes.add(x)); },
      remove(...n) { n.forEach((x) => classes.delete(x)); },
      contains(n) { return classes.has(n); },
      toggle(n, force) { if (force === undefined) force = !classes.has(n); if (force) classes.add(n); else classes.delete(n); return force; }
    },
    addEventListener(type, fn, opts) { (listeners[type] || (listeners[type] = [])).push({ fn, opts }); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((e) => e.fn !== fn); },
    dispatch(type, evt) {
      const event = Object.assign({ type, target: el, preventDefault() { event.prevented = true; }, stopPropagation() { event.stopped = true; } }, evt || {});
      (listeners[type] || []).slice().forEach((entry) => entry.fn(event));
      return event;
    },
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; },
    removeChild(child) { this.children = this.children.filter((c) => c !== child); return child; },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    querySelectorAll(selector) {
      const m = /^\.([\w-]+)$/.exec(selector);
      if (!m) return [];
      return this.children.filter((c) => c.classList && c.classList.contains(m[1]));
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    closest(selector) {
      if (selector === 'button, input, select, textarea, a, .pv-settings, .pv-timeline, .pv-volume, [role="slider"], [data-open]') {
        if (['BUTTON','INPUT','SELECT','TEXTAREA','A'].includes(this.tagName)) return this;
        if (this.classList.contains('pv-timeline') || this.classList.contains('pv-settings') || this.classList.contains('pv-volume')) return this;
        return null;
      }
      if (selector.startsWith('.')) {
        const cls = selector.slice(1).split('[')[0];
        if (this.classList.contains(cls)) return this;
      }
      if (selector.includes('[data-index]') && this.getAttribute('data-index') !== null) return this;
      return null;
    },
    contains(node) {
      if (this === node) return true;
      for (const c of this.children) { if (c === node || (c.contains && c.contains(node))) return true; }
      return false;
    },
    getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 200 }; },
    focus() { this._focused = true; },
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() {},
    removeAttribute() {},
    requestFullscreen() { return Promise.resolve(); }
  };
  Object.defineProperty(el, 'className', { get() { return Array.from(classes).join(' '); }, set(v) { classes.clear(); String(v||'').split(/\s+/).filter(Boolean).forEach((x)=>classes.add(x)); } });
  return el;
}

function createBase(options) {
  options = options || {};
  const elements = new Map();
  const doc = {
    fullscreenElement: null,
    body: makeEl('body', 'body'),
    documentElement: makeEl('html', 'html'),
    head: makeEl('head', 'head'),
    activeElement: null,
    getElementById(id) { if (!elements.has(id)) elements.set(id, makeEl(id)); return elements.get(id); },
    createElement(tag) { return makeEl('', tag); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    addEventListener() {},
    removeEventListener() {},
    exitFullscreen() { return Promise.resolve(); }
  };
  const ids = ['playerModal','playerStage','playerVideo','playerStateLoading','playerStateVideo','playerStateError','playerErrorMsg','playerTitle','qualityBadge','playerCenter','centerPlayBtn','playerSpinner','playPauseBtn','skipBackBtn','skipForwardBtn','volumeBtn','volumeSlider','fullscreenBtn','playerClose','playerErrorClose','playerSettingsBtn','settingsMenu','settingsClose','settingsBack','subtitleToggle','rememberQuality','qualityList','audioList','subtitleLanguageList','subtitleSizeOptions','subtitleBgOptions','speedList','settingsMain','timeCurrent','timeDuration','timelinePlayed','timelineBuffered','timelineThumb','timeline','timelinePreview','playerToast','qualitySummary','audioSummary','subtitleSummary','speedSummary','audioMenuRow','seekFeedback','seekFeedbackIcon','seekFeedbackText','floatingSeek','floatSkipBackBtn','floatSkipForwardBtn','settingsTitle','lockBtn','unlockBtn','playerLockOverlay'];
  ids.forEach((id) => doc.getElementById(id));
  const modal = doc.getElementById('playerModal');
  const modalClasses = new Set();
  modal.classList = { add(...n){n.forEach(x=>modalClasses.add(x));}, remove(...n){n.forEach(x=>modalClasses.delete(x));}, contains(n){return modalClasses.has(n);}, toggle(n,f){if(f===undefined)f=!modalClasses.has(n); if(f)modalClasses.add(n); else modalClasses.delete(n); return f;} };
  const stage = doc.getElementById('playerStage');
  const stageClasses = new Set();
  stage.classList = { add(...n){n.forEach(x=>stageClasses.add(x));}, remove(...n){n.forEach(x=>stageClasses.delete(x));}, contains(n){return stageClasses.has(n);}, toggle(n,f){if(f===undefined)f=!stageClasses.has(n); if(f)stageClasses.add(n); else stageClasses.delete(n); return f;} };
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 200 });

  const sandbox = {
    console,
    document: doc,
    window: { addEventListener() {}, removeEventListener() {}, location: { href: 'https://x/' } },
    navigator: { userAgent: 'test', connection: { effectiveType: '4g', downlink: 10 } },
    localStorage: { _d: {}, getItem(k){ return Object.prototype.hasOwnProperty.call(this._d,k)?this._d[k]:null; }, setItem(k,v){ this._d[k]=String(v); }, removeItem(k){ delete this._d[k]; } },
    URLSearchParams, URL, AbortController, setTimeout, clearTimeout, setImmediate, performance: { now: () => 0 },
    Subtitles: { attach(){ return { destroy(){} }; }, languages:[{code:'en',label:'English'}], applyStyle(){ return {size:'medium',background:'dark'}; } },
    fetch: options.fetch || (() => Promise.reject(new Error('no fetch'))),
  };
  vm.createContext(sandbox);
  vm.runInContext(MEDIA_SOURCE, sandbox, { filename: 'media-player.js' });
  vm.runInContext(CONTROLLER_SOURCE, sandbox, { filename: 'player-controller.js' });
  vm.runInContext(UI_SOURCE, sandbox, { filename: 'player-ui.js' });
  return { sandbox, doc };
}

async function flush() { await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 0)); }

(async () => {
  // Autoplay restriction fallback
  {
    const { sandbox, doc } = createBase();
    const video = doc.getElementById('playerVideo');
    video.play = () => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    const player = sandbox.PlayerController.create({ video });
    const ui = sandbox.PlayerUI.create(player, {});
    ui.open();
    await player.open([{ quality: '360p', url: 'https://cdn.example/a.mp4' }], 'Movie', { type: 'movie', armUserPlayback: true });
    await flush();
    const s = player.getState();
    assert.strictEqual(s.autoplayBlocked, true);
    assert.match(s.notice, /blocked|Tap play/i);
    assert.strictEqual(doc.getElementById('playerCenter').hidden, false);
    console.log('PASS autoplay restriction fallback shows clear play prompt');
  }

  // Seek buttons hidden/disabled for non-seekable live streams
  {
    const { sandbox, doc } = createBase();
    const video = doc.getElementById('playerVideo');
    video.duration = Infinity;
    video.seekable = { length: 0, start() { return 0; }, end() { return 0; } };
    video.play = () => Promise.resolve();
    const player = sandbox.PlayerController.create({ video });
    const ui = sandbox.PlayerUI.create(player, {});
    ui.open();
    await player.open([{ quality: 'ORG', url: 'https://live.example/stream.m3u8' }], 'Live', { type: 'live', armUserPlayback: true });
    await flush();
    video.dispatch('timeupdate');
    ui.render();
    assert.strictEqual(player.getState().seekable, false);
    assert.strictEqual(doc.getElementById('skipBackBtn').disabled, true);
    assert.strictEqual(doc.getElementById('skipForwardBtn').disabled, true);
    assert.strictEqual(doc.getElementById('floatSkipBackBtn').disabled, true);
    assert.strictEqual(doc.getElementById('floatSkipForwardBtn').disabled, true);
    assert.strictEqual(doc.getElementById('floatingSeek').hidden, true);
    console.log('PASS seek controls disabled for non-seekable streams');
  }

  // Forward/backward 10s
  {
    const { sandbox, doc } = createBase();
    const video = doc.getElementById('playerVideo');
    video.duration = 100;
    video.currentTime = 50;
    video.seekable = { length: 1, start() { return 0; }, end() { return 100; } };
    const player = sandbox.PlayerController.create({ video });
    const ui = sandbox.PlayerUI.create(player, {});
    ui.open();
    video.dispatch('loadedmetadata', { type: 'loadedmetadata', target: video });
    video.dispatch('timeupdate', { type: 'timeupdate', target: video });
    await flush();
    assert.strictEqual(player.getState().seekable, true);
    player.skip(10);
    assert.strictEqual(video.currentTime, 60);
    player.skip(-10);
    assert.strictEqual(video.currentTime, 50);

    ui.render();
    assert.strictEqual(doc.getElementById('floatingSeek').hidden, false);
    const beforePlay = video.calls ? video.calls.play : undefined;
    doc.getElementById('floatSkipForwardBtn').dispatch('click', { target: doc.getElementById('floatSkipForwardBtn') });
    assert.strictEqual(video.currentTime, 60);
    doc.getElementById('floatSkipBackBtn').dispatch('click', { target: doc.getElementById('floatSkipBackBtn') });
    assert.strictEqual(video.currentTime, 50);
    if (beforePlay !== undefined) assert.strictEqual(video.calls.play, beforePlay);

    video.currentTime = 5;
    doc.getElementById('floatSkipBackBtn').dispatch('click', { target: doc.getElementById('floatSkipBackBtn') });
    assert.strictEqual(video.currentTime, 0, 'rewind must clamp at the start');
    video.currentTime = 95;
    doc.getElementById('floatSkipForwardBtn').dispatch('click', { target: doc.getElementById('floatSkipForwardBtn') });
    assert.strictEqual(video.currentTime, 99.75, 'forward must clamp before the media end');
    console.log('PASS forward/backward controls seek exactly 10 seconds');
  }

  // Double-tap seeking and single tap controls toggle
  {
    const { sandbox, doc } = createBase();
    const video = doc.getElementById('playerVideo');
    video.duration = 100;
    video.currentTime = 50;
    video.seekable = { length: 1, start() { return 0; }, end() { return 100; } };
    const player = sandbox.PlayerController.create({ video });
    const ui = sandbox.PlayerUI.create(player, {});
    ui.open();
    video.dispatch('loadedmetadata', { type: 'loadedmetadata', target: video });
    video.dispatch('timeupdate', { type: 'timeupdate', target: video });
    await flush();
    ui.render();

    const stage = doc.getElementById('playerStage');
    // dblclick right side -> forward 10
    stage.dispatch('dblclick', { clientX: 260, clientY: 100, target: stage });
    assert.strictEqual(video.currentTime, 60);
    // dblclick left side -> rewind 10
    stage.dispatch('dblclick', { clientX: 40, clientY: 100, target: stage });
    assert.strictEqual(video.currentTime, 50);
    // center dblclick should not seek
    stage.dispatch('dblclick', { clientX: 150, clientY: 100, target: stage });
    assert.strictEqual(video.currentTime, 50);
    console.log('PASS double-tap left/right seeks 10s and center does not seek');
  }

  // Single tap toggles controls visibility (no play/pause)
  {
    const { sandbox, doc } = createBase();
    const video = doc.getElementById('playerVideo');
    video.paused = false;
    const player = sandbox.PlayerController.create({ video });
    const ui = sandbox.PlayerUI.create(player, {});
    ui.open();
    const stage = doc.getElementById('playerStage');
    stage.classList.remove('controls-hidden');
    stage.dispatch('click', { detail: 1, target: stage, clientX: 150, clientY: 100 });
    assert.strictEqual(stage.classList.contains('controls-hidden'), false); // click handler shows controls
    ui.showControls();
    // hideControls only hides while playing/buffering and not locked/settings
    player.getState().status = 'playing';
    stage.classList.add('controls-hidden');
    stage.dispatch('click', { detail: 1, target: stage, clientX: 150, clientY: 100 });
    assert.strictEqual(stage.classList.contains('controls-hidden'), false);
    // ensure play/pause wasn't toggled by single tap
    assert.strictEqual(video.paused, false);
    console.log('PASS single tap shows controls and does not toggle play/pause');
  }

  // Seek gestures not activated on menus/buttons
  {
    const { sandbox, doc } = createBase();
    const video = doc.getElementById('playerVideo');
    video.duration = 100; video.currentTime = 50;
    video.seekable = { length: 1, start() { return 0; }, end() { return 100; } };
    const player = sandbox.PlayerController.create({ video });
    sandbox.PlayerUI.create(player, {}).open();
    player.getState().seekable = true; player.getState().duration = 100;
    const stage = doc.getElementById('playerStage');
    const btn = doc.getElementById('skipForwardBtn');
    stage.dispatch('dblclick', { clientX: 260, clientY: 100, target: btn });
    assert.strictEqual(video.currentTime, 50);
    console.log('PASS double-tap on controls does not trigger seek gesture');
  }

  // Lock behavior
  {
    const { sandbox, doc } = createBase();
    const video = doc.getElementById('playerVideo');
    video.duration = 100; video.currentTime = 50;
    video.seekable = { length: 1, start() { return 0; }, end() { return 100; } };
    const player = sandbox.PlayerController.create({ video });
    const ui = sandbox.PlayerUI.create(player, {});
    ui.open();
    player.getState().seekable = true; player.getState().duration = 100;
    ui.render();

    doc.getElementById('lockBtn').dispatch('click', { target: doc.getElementById('lockBtn') });
    assert.strictEqual(doc.getElementById('playerStage').classList.contains('is-locked'), true);
    assert.strictEqual(doc.getElementById('playerLockOverlay').hidden, false);

    // accidental taps while locked should not seek
    const stage = doc.getElementById('playerStage');
    stage.dispatch('dblclick', { clientX: 260, clientY: 100, target: stage });
    assert.strictEqual(video.currentTime, 50);
    doc.getElementById('floatSkipForwardBtn').dispatch('click', { target: doc.getElementById('floatSkipForwardBtn') });
    assert.strictEqual(video.currentTime, 50, 'locked floating seek must not move playback');

    // unlock works
    doc.getElementById('unlockBtn').dispatch('click', { target: doc.getElementById('unlockBtn') });
    assert.strictEqual(doc.getElementById('playerStage').classList.contains('is-locked'), false);
    assert.strictEqual(doc.getElementById('playerLockOverlay').hidden, true);
    console.log('PASS lock overlay blocks accidental taps and unlock restores controls');
  }

  console.log('player startup/seek/lock tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
