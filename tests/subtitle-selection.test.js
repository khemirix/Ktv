// Verifies multilingual subtitle discovery, dynamic language buttons,
// manual selection, and no automatic subtitle download.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'subtitles.js'), 'utf8');
const PREFERENCES_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'preferences.js'), 'utf8');

function makeEl(tag, id) {
  const el = {
    tagName: tag,
    id: id || '',
    children: [],
    listeners: {},
    attributes: {},
    style: { setProperty() {} },
    hidden: false,
    textContent: '',
    get className() { return this.attributes.class || ''; },
    set className(value) { this.attributes.class = value; },
    set innerHTML(value) {
      this._innerHTML = String(value);
      if (value === '') this.children = [];
    },
    get innerHTML() { return this._innerHTML || ''; },
    appendChild(child) {
      this.children.push(child);
      child.parentNode = this;
      if (this.tagName === 'video' && child.tagName === 'track') {
        if (!child.track) child.track = makeEl('textTrack');
        if (!Array.isArray(this.textTracks)) this.textTracks = [];
        this.textTracks.push(child.track);
      }
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      child.parentNode = null;
      if (this.tagName === 'video' && child.tagName === 'track' && child.track) {
        this.textTracks = (this.textTracks || []).filter((track) => track !== child.track);
      }
      return child;
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] || null; },
    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    }
  };
  return el;
}

function createContext(fetchImpl) {
  const elements = new Map();
  const storage = new Map();
  const documentStub = {
    documentElement: makeEl('html'),
    head: makeEl('head'),
    body: makeEl('body'),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl('div', id));
      return elements.get(id);
    },
    createElement(tag) { return makeEl(tag); }
  };
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    document: documentStub,
    window: {
      Resolver: { getApiBase: () => 'https://api.example' }
    },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key)
    },
    URLSearchParams,
    URL,
    Blob,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    fetch: fetchImpl
  };
  sandbox.Resolver = sandbox.window.Resolver;
  vm.createContext(sandbox);
  vm.runInContext(PREFERENCES_SOURCE, sandbox, { filename: 'preferences.js' });
  vm.runInContext(SOURCE, sandbox, { filename: 'subtitles.js' });
  return { sandbox, documentStub, storage };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function subtitleResult(id, provider, lang, release) {
  return {
    id: provider + ':' + id,
    provider: provider,
    providerLabel: provider,
    name: release,
    release: release,
    lang: lang,
    format: 'srt',
    url: '/api/subtitles/file?id=' + id,
    score: 50
  };
}

const RESULTS = [
  subtitleResult('ar-3', 'mysubs', 'ar', 'Film.AR.three'),
  subtitleResult('fr-1', 'mysubs', 'fr', 'Film.FR.one'),
  subtitleResult('fr-2', 'subtitles-website', 'fr', 'Film.FR.two'),
  subtitleResult('fr-3', 'mysubs', 'fr', 'Film.FR.three'),
  subtitleResult('fr-4', 'subtitles-website', 'fr', 'Film.FR.four'),
  subtitleResult('en-1', 'subtitles-website', 'en', 'Film.EN.one'),
  subtitleResult('pl-1', 'mysubs', 'pl', 'Film.PL.one'),
  subtitleResult('de-1', 'subtitles-website', 'de', 'Film.DE.one'),
  subtitleResult('es-1', 'subtitles-website', 'es', 'Film.ES.one'),
  subtitleResult('it-1', 'mysubs', 'it', 'Film.IT.one'),
  subtitleResult('pt-1', 'mysubs', 'pt-br', 'Film.PT.one'),
  subtitleResult('tr-1', 'subtitles-website', 'tr', 'Film.TR.one'),
  subtitleResult('ja-1', 'subtitles-website', 'ja', 'Film.JA.one'),
  subtitleResult('xx-1', 'subtitles-website', 'zu', 'Film.ZU.one')
];

const FILE_TEXT = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSubtitle text\n';

function jsonFetch(results) {
  const calls = [];
  const fn = async (url) => {
    const href = String(url);
    calls.push(href);
    if (href.includes('/api/subtitles/file')) {
      return { ok: true, status: 200, text: async () => FILE_TEXT };
    }
    return { ok: true, json: async () => ({
      subtitle: results[0] || null,
      results: results,
      languages: [],
      errors: []
    }) };
  };
  fn.calls = calls;
  return fn;
}

test('provider selection is not exposed; no hardcoded language list', async () => {
  const ctx = createContext(jsonFetch(RESULTS));
  assert.equal(ctx.sandbox.Subtitles.providers, undefined);
  assert.equal(ctx.sandbox.Subtitles.keys.provider, undefined);
  assert.deepEqual(Array.from(ctx.sandbox.Subtitles.languages, (lang) => lang.code), []);
  const video = makeEl('video');
  video.textTracks = [];
  const manager = ctx.sandbox.Subtitles.attach(video, {
    imdbId: 'tt1234567', type: 'movie'
  }, () => {}, {});
  assert.equal(manager.setProvider, undefined);
  assert.equal(manager.getState().provider, undefined);
  manager.destroy();
});

test('search sends title metadata and derives languages from real results', async () => {
  const fetchImpl = jsonFetch(RESULTS);
  const ctx = createContext(fetchImpl);
  const data = await ctx.sandbox.Subtitles.search({
    imdbId: 'tt1234567', type: 'tv', title: 'Film', season: 2, episode: 5
  }, 'auto');

  const url = new URL(fetchImpl.calls[0]);
  assert.equal(url.pathname, '/api/subtitles/search');
  assert.equal(url.searchParams.get('imdb'), 'tt1234567');
  assert.equal(url.searchParams.get('title'), 'Film');
  assert.equal(url.searchParams.get('season'), '2');
  assert.equal(url.searchParams.get('episode'), '5');
  assert.equal(url.searchParams.get('provider'), 'auto');
  const codes = Array.from(data.languages, (lang) => lang.code);
  assert.ok(codes.includes('ar'));
  assert.ok(codes.includes('fr'));
  assert.ok(codes.includes('es'));
  assert.ok(codes.includes('de'));
  assert.ok(codes.includes('ja'));
  assert.ok(codes.includes('zu'), 'unknown-but-valid codes are accepted');
  assert.equal(data.languages.find((lang) => lang.code === 'fr').count, 4);
  assert.equal(data.results.length, RESULTS.length);
});

test('attach auto-selects Arabic for a first-time visitor and supports manual choices', async () => {
  const fetchImpl = jsonFetch(RESULTS);
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = ctx.sandbox.Subtitles.attach(video, {
    imdbId: 'tt1234567', type: 'movie', title: 'Film'
  }, (status, name, info) => reports.push({ status, name, info }), {});
  await flush();
  await flush();

  assert.equal(reports[reports.length - 1].status, 'on', 'Arabic is selected automatically');
  assert.equal(video.children.length, 1, 'only the selected track is attached');
  const languages = reports[reports.length - 1].info.languages;
  assert.ok(languages.some((lang) => lang.code === 'fr'));
  assert.ok(languages.some((lang) => lang.code === 'zu'));
  assert.equal(languages.find((lang) => lang.code === 'fr').count, 4);
  assert.ok(languages.every((lang) => lang.count > 0), 'no zero-count languages');
  assert.equal(reports[reports.length - 1].info.choices.length, 1);
  assert.equal(video.children[0].srclang, 'ar');
  assert.equal(manager.getState().language, 'ar');
  assert.equal(ctx.sandbox.PreferencesRepository.get().subtitleHasSaved, false,
    'automatic Arabic is not written as a user preference');

  assert.equal(manager.setLanguage('fr'), true);
  await flush();
  await flush();
  const afterLanguage = reports[reports.length - 1];
  assert.equal(afterLanguage.status, 'on');
  assert.equal(afterLanguage.info.language, 'fr');
  assert.deepEqual(Array.from(afterLanguage.info.choices, (item) => item.id), [
    'mysubs:fr-1', 'mysubs:fr-3', 'subtitles-website:fr-2', 'subtitles-website:fr-4'
  ]);
  assert.ok(afterLanguage.info.choices.every((item) => item.providerLabel));
  assert.ok(afterLanguage.info.choices.every((item) => item.release));

  assert.equal(manager.selectSubtitle('subtitles-website:fr-2'), true);
  await flush();
  await flush();
  const afterChoice = reports[reports.length - 1];
  assert.equal(afterChoice.status, 'on');
  assert.equal(afterChoice.name, 'Film.FR.two');
  assert.equal(video.children.length, 1);
  assert.equal(video.children[0].tagName, 'track');
  assert.equal(video.children[0].srclang, 'fr');
  assert.match(video.children[0].src, /^blob:/, 'track uses a same-origin blob URL');
  assert.ok(fetchImpl.calls.includes('https://api.example/api/subtitles/file?id=fr-2'));
  assert.equal(video.textTracks.length, 1);
  assert.equal(video.children[0].track.mode, 'showing', 'selected TextTrack is showing');
  assert.equal(video.textTracks[0].mode, 'showing');
  assert.equal(manager.getState().selectedId, 'subtitles-website:fr-2');

  manager.setEnabled(false);
  assert.equal(video.textTracks[0].mode, 'disabled');
  manager.setEnabled(true);
  assert.equal(video.textTracks[0].mode, 'showing');

  assert.equal(manager.setLanguage('pl'), true);
  await flush();
  await flush();
  assert.equal(video.children.length, 1, 'changing language replaces the old track');
  assert.equal(video.children[0].srclang, 'pl');
  assert.equal(video.textTracks.length, 1, 'old TextTrack is removed');
  assert.equal(reports[reports.length - 1].status, 'on');
  assert.equal(reports[reports.length - 1].info.choices.length, 1);
  manager.destroy();
});

test('a failed search exposes no languages and no tracks', async () => {
  const ctx = createContext(async () => { throw new Error('network down'); });
  const video = makeEl('video');
  video.textTracks = [];
  let last = null;
  const manager = ctx.sandbox.Subtitles.attach(video, {
    imdbId: 'tt1234567', type: 'movie'
  }, (status, name, info) => { last = { status, info }; }, {});
  await flush();

  assert.deepEqual(Array.from(last.info.languages, (lang) => lang.code), []);
  assert.equal(last.status, 'none');
  assert.equal(video.children.length, 0);
  manager.destroy();
});

test('search always requests automatic provider fallback and never names removed providers', async () => {
  for (const removed of ['subdl', 'wyzie', 'opensubtitles']) {
    const fetchImpl = jsonFetch([subtitleResult('pl-9', 'mysubs', 'pl', 'Explicit.PL')]);
    const ctx = createContext(fetchImpl);
    await ctx.sandbox.Subtitles.search({ imdbId: 'tt7654321', type: 'movie' }, removed);
    const url = new URL(fetchImpl.calls[0]);
    assert.equal(url.searchParams.get('provider'), 'auto');
    assert.ok(!/subdl|wyzie|opensubtitles/i.test(fetchImpl.calls[0]));
  }
});

test('clicking the active language toggles subtitles off and back on', async () => {
  const ctx = createContext(jsonFetch(RESULTS));
  const video = makeEl('video');
  video.textTracks = [];
  let last = null;
  const manager = ctx.sandbox.Subtitles.attach(video, {
    imdbId: 'tt1234567', type: 'movie'
  }, (status, name, info) => { last = { status, name, info }; }, {});
  await flush();
  await flush();
  manager.setLanguage('fr');
  await flush();
  await flush();
  assert.equal(last.status, 'on');
  manager.setLanguage('fr');
  assert.equal(last.status, 'off');
  manager.setLanguage('fr');
  assert.equal(last.status, 'on');
  manager.destroy();
});

test('selecting the active subtitle again toggles it off', async () => {
  const ctx = createContext(jsonFetch(RESULTS));
  const video = makeEl('video');
  video.textTracks = [];
  let last = null;
  const manager = ctx.sandbox.Subtitles.attach(video, {
    imdbId: 'tt1234567', type: 'movie'
  }, (status, name, info) => { last = { status, name, info }; }, {});
  await flush();
  await flush();
  manager.selectSubtitle('mysubs:fr-1');
  await flush();
  await flush();
  assert.equal(last.status, 'on');
  manager.selectSubtitle('mysubs:fr-1');
  assert.equal(last.status, 'off');
  manager.destroy();
});

test('server language counts do not double-count actual results', async () => {
  const results = [
    subtitleResult('fr-1', 'mysubs', 'fr', 'Film.FR.one'),
    subtitleResult('fr-2', 'subtitles-website', 'fr', 'Film.FR.two'),
    subtitleResult('ar-1', 'mysubs', 'ar', 'Film.AR.one')
  ];
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      subtitle: results[0],
      results,
      languages: [
        { code: 'fr', name: 'French', count: 2 },
        { code: 'ar', name: 'Arabic', count: 1 }
      ],
      errors: []
    })
  });
  const ctx = createContext(fetchImpl);
  const data = await ctx.sandbox.Subtitles.search({ imdbId: 'tt1234567', type: 'movie' });
  const byCode = Object.fromEntries(Array.from(data.languages, (lang) => [lang.code, lang.count]));
  assert.deepEqual(byCode, { fr: 2, ar: 1 });
});
