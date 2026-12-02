// Verifies the Netflix-style subtitle flow: four fixed languages, one result
// per language, sequential provider fallback, and direct language switching.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'subtitles.js'), 'utf8');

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
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      child.parentNode = null;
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
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    fetch: fetchImpl
  };
  sandbox.Resolver = sandbox.window.Resolver;
  vm.createContext(sandbox);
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

function providerFetch(map) {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    const parsed = new URL(String(url));
    const provider = parsed.searchParams.get('provider');
    const lang = parsed.searchParams.get('lang');
    const key = provider + '|' + (lang || '');
    const value = Object.prototype.hasOwnProperty.call(map, key) ? map[key] : map[provider];
    const results = Array.isArray(value) ? value : [];
    if (value instanceof Error) throw value;
    if (value === 'HTTP_500') return { ok: false, json: async () => ({}) };
    return {
      ok: true,
      json: async () => ({ subtitle: results[0] || null, results: results, errors: [] })
    };
  };
  fn.calls = calls;
  return fn;
}

test('subtitle UI exposes exactly four languages and no provider picker data', () => {
  const ctx = createContext(providerFetch({}));
  assert.deepEqual(Array.from(ctx.sandbox.Subtitles.languages, (lang) => lang.code), [
    'ar', 'fr', 'en', 'pl'
  ]);
  assert.deepEqual(Array.from(ctx.sandbox.Subtitles.providers, (provider) => provider.id), [
    'mysubs', 'subtitles-website', 'subdl', 'wyzie', 'opensubtitles'
  ]);
});

test('resolveAllLanguages uses sequential provider fallback per language and keeps one result', async () => {
  const fetch = providerFetch({
    'mysubs|': [subtitleResult('ar-1', 'mysubs', 'ar', 'AR one'), subtitleResult('ar-2', 'mysubs', 'ar', 'AR two')],
    'subtitles-website|': [subtitleResult('en-1', 'subtitles-website', 'en', 'EN one')],
    'subdl|': [subtitleResult('fr-1', 'subdl', 'fr', 'FR one')],
    'wyzie|': [],
    'opensubtitles|': [subtitleResult('pl-1', 'opensubtitles', 'pl', 'PL one')]
  });
  const ctx = createContext(fetch);
  const out = await ctx.sandbox.Subtitles.resolveAllLanguages({
    imdbId: 'tt1234567', type: 'movie', title: 'Film'
  });

  assert.equal(out.resolved.ar.name, 'AR one');
  assert.equal(out.resolved.fr.provider, 'subdl');
  assert.equal(out.resolved.en.provider, 'subtitles-website');
  assert.equal(out.resolved.pl.provider, 'opensubtitles');

  const providers = fetch.calls.map((url) => new URL(url).searchParams.get('provider'));
  assert.deepEqual(providers, ['mysubs', 'subtitles-website', 'subdl', 'wyzie', 'opensubtitles']);
});

test('attach loads a language immediately and toggling active language disables subtitles', async () => {
  const fetch = providerFetch({
    'mysubs|': [subtitleResult('ar-1', 'mysubs', 'ar', 'Arabic one')],
    'subtitles-website|': [subtitleResult('en-1', 'subtitles-website', 'en', 'English one')],
    'subdl|': [],
    'wyzie|': [],
    'opensubtitles|': []
  });
  const ctx = createContext(fetch);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = ctx.sandbox.Subtitles.attach(video, {
    imdbId: 'tt1234567', type: 'movie', title: 'Film'
  }, (status, name, info) => reports.push({ status, name, info }), {});
  await flush();
  await flush();

  assert.equal(manager.setLanguage('ar'), true);
  await flush();
  assert.equal(reports[reports.length - 1].status, 'on');
  assert.equal(video.children.length, 1);
  assert.equal(video.children[0].srclang, 'ar');

  assert.equal(manager.setLanguage('ar'), true);
  assert.equal(reports[reports.length - 1].status, 'off');
  assert.equal(manager.getState().enabled, false);

  assert.equal(manager.setLanguage('en'), true);
  assert.equal(reports[reports.length - 1].status, 'on');
  assert.equal(video.children[0].srclang, 'en');
  manager.destroy();
});

test('unavailable language cannot be selected and remains disabled', async () => {
  const fetch = providerFetch({
    'mysubs|': [subtitleResult('ar-1', 'mysubs', 'ar', 'Arabic one')],
    'subtitles-website|': [],
    'subdl|': [],
    'wyzie|': [],
    'opensubtitles|': []
  });
  const ctx = createContext(fetch);
  const video = makeEl('video');
  video.textTracks = [];
  let last = null;
  const manager = ctx.sandbox.Subtitles.attach(video, {
    imdbId: 'tt1234567', type: 'movie', title: 'Film'
  }, (status, name, info) => { last = { status, name, info }; }, {});
  await flush();
  await flush();

  const pl = last.info.languages.find((lang) => lang.code === 'pl');
  assert.equal(pl.status, 'unavailable');
  assert.equal(manager.setLanguage('pl'), false);
  assert.equal(video.children.length, 0);
  manager.destroy();
});
