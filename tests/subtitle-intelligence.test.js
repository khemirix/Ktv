// Subtitle intelligence: real embedded-source prioritization when the resolver
// returns it, automatic Arabic for first-time viewers, saved preference
// override, Off handling, validated loading, fallback, and no duplicate tracks.
// Note: FebBox embedded subtitles are NOT discoverable by the resolver today;
// these tests exercise the client contract with synthetic resolver results.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'subtitles.js'), 'utf8');
const PREFERENCES_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'preferences.js'), 'utf8');

const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nArabic line\n';

function makeEl(tag, id) {
  const el = {
    tagName: tag, id: id || '', children: [], listeners: {}, attributes: {},
    style: { setProperty() {} }, hidden: false, textContent: '',
    get className() { return this.attributes.class || ''; },
    set className(v) { this.attributes.class = v; },
    set innerHTML(v) { this._innerHTML = String(v); if (v === '') this.children = []; },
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
      this.children = this.children.filter((c) => c !== child);
      child.parentNode = null;
      if (this.tagName === 'video' && child.tagName === 'track' && child.track) {
        this.textTracks = (this.textTracks || []).filter((t) => t !== child.track);
      }
      return child;
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] || null; },
    addEventListener(t, fn) { (this.listeners[t] || (this.listeners[t] = [])).push(fn); }
  };
  return el;
}

function result(id, provider, lang, release, extra) {
  return Object.assign({
    id: provider + ':' + id,
    provider: provider,
    providerLabel: provider === 'febbox_embedded' ? '' : provider,
    name: release,
    release: release,
    lang: lang,
    languageName: lang === 'ar' ? 'Arabic' : 'English',
    format: 'srt',
    url: '/api/subtitles/file?id=' + id,
    score: 50
  }, extra || {});
}

const EMBEDDED_AR = result('emb-ar', 'febbox_embedded', 'ar', 'Movie.AR.embedded', { trackId: '3' });
const EXTERNAL_AR = result('ext-ar', 'mysubs', 'ar', 'Movie.AR.external');
const EXTERNAL_EN = result('ext-en', 'subtitles-website', 'en', 'Movie.EN.external');
const RESULTS = [EXTERNAL_AR, EXTERNAL_EN, EMBEDDED_AR];

function createContext(fetchImpl) {
  const elements = new Map();
  const storage = new Map();
  const documentStub = {
    documentElement: makeEl('html'), head: makeEl('head'), body: makeEl('body'),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl('div', id));
      return elements.get(id);
    },
    createElement(tag) { return makeEl(tag); }
  };
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    document: documentStub,
    window: { Resolver: { getApiBase: () => 'https://api.example' } },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    URLSearchParams, URL, Blob, AbortController, Date, setTimeout, clearTimeout,
    fetch: fetchImpl
  };
  sandbox.Resolver = sandbox.window.Resolver;
  vm.createContext(sandbox);
  vm.runInContext(PREFERENCES_SOURCE, sandbox, { filename: 'preferences.js' });
  vm.runInContext(SOURCE, sandbox, { filename: 'subtitles.js' });
  return { sandbox, storage };
}

function fetchFor(results, overrides) {
  overrides = overrides || {};
  const calls = [];
  const fn = async (url) => {
    const href = String(url);
    calls.push(href);
    for (const key of Object.keys(overrides)) {
      if (href.includes(key)) return overrides[key](href);
    }
    if (href.includes('/api/subtitles/file')) {
      return { ok: true, status: 200, text: async () => VTT };
    }
    return { ok: true, json: async () => ({ results, languages: [], errors: [] }) };
  };
  fn.calls = calls;
  return fn;
}

async function drain(times) {
  for (let i = 0; i < (times || 8); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function attach(ctx, video, reports) {
  return ctx.sandbox.Subtitles.attach(video, {
    imdbId: 'tt1234567', type: 'movie', title: 'Film'
  }, reports
    ? (status, name, info) => reports.push({ status, name, info })
    : () => {}, {});
}

test('febbox_embedded outranks external sources of the same language', () => {
  const ctx = createContext(fetchFor(RESULTS));
  const ar = ctx.sandbox.Subtitles.bestForLanguage(RESULTS, 'ar', 10);
  assert.deepEqual(ar.map((r) => r.id), ['febbox_embedded:emb-ar', 'mysubs:ext-ar']);
  const en = ctx.sandbox.Subtitles.bestForLanguage(RESULTS, 'en', 10);
  assert.deepEqual(en.map((r) => r.id), ['subtitles-website:ext-en']);
});

test('first-time visitor gets embedded Arabic automatically, one track only', async () => {
  const fetchImpl = fetchFor(RESULTS);
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();

  const last = reports[reports.length - 1];
  assert.equal(last.status, 'on');
  assert.equal(manager.getState().language, 'ar');
  assert.equal(manager.getState().selectedId, 'febbox_embedded:emb-ar');
  assert.equal(manager.getState().trackId, '3', 'embedded track metadata is preserved');
  assert.equal(last.info.selectedId, 'febbox_embedded:emb-ar');
  assert.equal(video.children.length, 1, 'exactly one subtitle track is attached');
  assert.equal(video.textTracks.length, 1);
  assert.equal(video.children[0].track.mode, 'showing');
  assert.equal(ctx.sandbox.PreferencesRepository.get().subtitleHasSaved, false,
    'automatic Arabic is not persisted as a chosen preference');
  manager.destroy();
});

test('embedded Arabic failure falls back to external Arabic and validates payloads', async () => {
  const fetchImpl = fetchFor(RESULTS, {
    'id=emb-ar': async () => ({ ok: false, status: 404, text: async () => '' })
  });
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();

  assert.equal(reports[reports.length - 1].status, 'on');
  assert.equal(manager.getState().selectedId, 'mysubs:ext-ar', 'external Arabic used on embedded failure');
  assert.equal(manager.getState().source, 'mysubs');
  assert.equal(video.children.length, 1);
  assert.ok(fetchImpl.calls.some((c) => c.includes('id=emb-ar')));
  assert.ok(fetchImpl.calls.some((c) => c.includes('id=ext-ar')));
  manager.destroy();
});

test('saved English preference overrides the Arabic default across reopen', async () => {
  const ctx = createContext(fetchFor(RESULTS));
  ctx.sandbox.PreferencesRepository.setSubtitleLanguage('en');
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();
  assert.equal(manager.getState().language, 'en');
  assert.equal(manager.getState().selectedId, 'subtitles-website:ext-en');
  assert.equal(reports[reports.length - 1].status, 'on');
  manager.destroy();
});

test('saved Off preference attaches no track even when Arabic exists', async () => {
  const fetchImpl = fetchFor(RESULTS);
  const ctx = createContext(fetchImpl);
  ctx.sandbox.PreferencesRepository.setSubtitleEnabled(false);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();
  assert.equal(reports[reports.length - 1].status, 'off');
  assert.equal(video.children.length, 0);
  assert.equal(video.textTracks.length, 0);
  assert.ok(!fetchImpl.calls.some((c) => c.includes('/api/subtitles/file')),
    'no subtitle file is fetched when subtitles are Off');
  manager.destroy();
});

test('invalid subtitle payloads never enable a track', async () => {
  const fetchImpl = fetchFor(RESULTS, {
    '/api/subtitles/file': async () => ({ ok: true, status: 200, text: async () => '<html>not vtt</html>' })
  });
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();
  assert.equal(reports[reports.length - 1].status, 'none');
  assert.equal(video.children.length, 0);
  assert.equal(video.textTracks.length, 0);
  manager.destroy();
});

test('no Arabic available leaves subtitles off with no track', async () => {
  const ctx = createContext(fetchFor([EXTERNAL_EN]));
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();
  assert.equal(reports[reports.length - 1].status, 'none');
  assert.equal(video.children.length, 0);
  manager.destroy();
});

test('forceReload and language changes never duplicate tracks', async () => {
  const ctx = createContext(fetchFor(RESULTS));
  const video = makeEl('video');
  video.textTracks = [];
  const manager = attach(ctx, video);
  await drain();

  manager.forceReload();
  await drain();
  manager.forceReload();
  await drain();
  assert.equal(video.children.length, 1, 'forced reloads replace rather than add tracks');
  assert.equal(video.textTracks.length, 1);

  manager.setLanguage('en');
  await drain();
  assert.equal(video.children.length, 1);
  assert.equal(video.textTracks.length, 1);
  assert.equal(video.children[0].srclang, 'en');
  manager.destroy();
  assert.equal(video.children.length, 0, 'destroy removes all tracks');
  assert.equal(video.textTracks.length, 0);
});

test('provider identifiers are never exposed as UI labels', async () => {
  const ctx = createContext(fetchFor(RESULTS));
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();
  assert.equal(ctx.sandbox.Subtitles.providers, undefined);
  assert.equal(ctx.sandbox.Subtitles.keys.provider, undefined);
  assert.equal(manager.setProvider, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(manager.getState(), 'provider'), false);
  for (const report of reports) {
    assert.ok(!/mysubs|subtitles-website|febbox|opensubtitles/i.test(report.name || ''),
      'display name contains no provider identifier');
  }
  manager.destroy();
});

function febboxResult(id, lang, release, fid, sid, shareKey) {
  return {
    id: 'febbox-' + fid + '-' + sid,
    provider: 'febbox',
    providerLabel: 'febbox',
    name: release,
    release: release,
    lang: lang,
    languageName: lang === 'ar' ? 'Arabic' : (lang === 'en' ? 'English' : lang),
    format: 'srt',
    url: '/api/subtitles/file?provider=febbox&fid=' + fid + '&sid=' + sid + '&shareKey=' + encodeURIComponent(shareKey),
    fid: String(fid),
    sid: String(sid),
    score: 0
  };
}

function mysubsResult(id, lang, release) {
  return {
    id: 'mysubs:' + id + ':' + lang,
    provider: 'mysubs',
    providerLabel: 'mysubs',
    name: release,
    release: release,
    lang: lang,
    languageName: lang === 'ar' ? 'Arabic' : (lang === 'en' ? 'English' : lang),
    format: 'srt',
    url: '/api/subtitles/file?url=' + encodeURIComponent('https://www.mysubs.org/s/' + id + '.srt'),
    score: 0
  };
}

function swResult(id, lang, release) {
  return {
    id: 'subtitles-website:' + id + ':' + lang,
    provider: 'subtitles-website',
    providerLabel: 'subtitles-website',
    name: release,
    release: release,
    lang: lang,
    languageName: lang === 'ar' ? 'Arabic' : (lang === 'en' ? 'English' : lang),
    format: 'vtt',
    url: '/api/subtitles/file?url=' + encodeURIComponent('https://subtitles.website/strapi/uploads/' + id + '.vtt'),
    score: 0
  };
}

test('new user auto-selects FebBox Arabic over MySubs Arabic when both available', async () => {
  const results = [
    mysubsResult('ar-mysubs', 'ar', 'Movie.AR.mysubs'),
    febboxResult('ar-feb', 'ar', 'Movie.AR.febbox', 48906043, 1684571, 'rSCLxEpz')
  ];
  const fetchImpl = fetchFor(results);
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();

  const last = reports[reports.length - 1];
  assert.equal(last.status, 'on');
  assert.equal(last.info.language, 'ar');
  assert.equal(last.info.selectedId, 'febbox-48906043-1684571');
  assert.equal(manager.getState().selectedId, 'febbox-48906043-1684571');
  const trackSrc = String((video.children[0] && (video.children[0].src || video.children[0].getAttribute('src'))) || '');
  assert.ok(trackSrc.startsWith('blob:'), 'loaded via same-origin blob track');
  const fetchedFiles = fetchImpl.calls.filter((u) => u.includes('/api/subtitles/file'));
  assert.ok(fetchedFiles.some((u) => u.includes('provider=febbox&fid=48906043&sid=1684571&shareKey=rSCLxEpz')));
  assert.ok(!fetchedFiles.some((u) => u.includes('www.mysubs.org')), 'MySubs was not fetched when FebBox Arabic succeeded');
  manager.destroy();
});

test('selecting English prefers FebBox English over MySubs English', async () => {
  const results = [
    febboxResult('ar-feb', 'ar', 'Movie.AR.febbox', 48906043, 1684571, 'rSCLxEpz'),
    mysubsResult('en-mysubs', 'en', 'Movie.EN.mysubs'),
    febboxResult('en-feb', 'en', 'Movie.EN.febbox', 48906043, 1684572, 'rSCLxEpz')
  ];
  const fetchImpl = fetchFor(results);
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();
  assert.equal(manager.getState().selectedId, 'febbox-48906043-1684571'); // Arabic default first

  manager.setLanguage('en');
  await drain();

  const last = reports[reports.length - 1];
  assert.equal(last.status, 'on');
  assert.equal(last.info.language, 'en');
  assert.equal(last.info.selectedId, 'febbox-48906043-1684572');
  assert.equal(video.children.length, 1, 'no duplicate track after language switch');
  manager.destroy();
});

test('falls back to MySubs Arabic when FebBox Arabic is unavailable', async () => {
  const results = [
    mysubsResult('ar-mysubs', 'ar', 'Movie.AR.mysubs'),
    swResult('en-sw', 'en', 'Movie.EN.sw')
  ];
  const fetchImpl = fetchFor(results);
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();

  const last = reports[reports.length - 1];
  assert.equal(last.status, 'on');
  assert.equal(last.info.language, 'ar');
  assert.equal(last.info.selectedId, 'mysubs:ar-mysubs:ar');
  manager.destroy();
});

test('FebBox subtitle load failure falls back to next valid MySubs candidate', async () => {
  const results = [
    febboxResult('ar-feb', 'ar', 'Movie.AR.febbox', 48906043, 1684571, 'rSCLxEpz'),
    mysubsResult('ar-mysubs', 'ar', 'Movie.AR.mysubs')
  ];
  const fetchImpl = fetchFor(results, {
    'provider=febbox&fid=48906043&sid=1684571': async () => ({ ok: false, status: 502, text: async () => '' })
  });
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();

  const last = reports[reports.length - 1];
  assert.equal(last.status, 'on');
  assert.equal(last.info.selectedId, 'mysubs:ar-mysubs:ar');
  const fileCalls = fetchImpl.calls.filter((u) => u.includes('/api/subtitles/file'));
  assert.ok(fileCalls.some((u) => u.includes('provider=febbox')));
  assert.ok(fileCalls.some((u) => u.includes('www.mysubs.org')));
  assert.equal(video.children.length, 1, 'only the successful track remains attached');
  manager.destroy();
});

test('subtitles.website remains final fallback after FebBox and MySubs fail', async () => {
  const results = [
    febboxResult('ar-feb', 'ar', 'Movie.AR.febbox', 48906043, 1684571, 'rSCLxEpz'),
    mysubsResult('ar-mysubs', 'ar', 'Movie.AR.mysubs'),
    swResult('ar-sw', 'ar', 'Movie.AR.sw')
  ];
  const fetchImpl = fetchFor(results, {
    'provider=febbox&fid=48906043&sid=1684571': async () => ({ ok: false, status: 502, text: async () => '' }),
    'www.mysubs.org': async () => ({ ok: true, status: 200, text: async () => 'NOT A SUBTITLE' })
  });
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();

  const last = reports[reports.length - 1];
  assert.equal(last.status, 'on');
  assert.equal(last.info.selectedId, 'subtitles-website:ar-sw:ar');
  const fileCalls = fetchImpl.calls.filter((u) => u.includes('/api/subtitles/file'));
  assert.ok(fileCalls.some((u) => u.includes('provider=febbox')));
  assert.ok(fileCalls.some((u) => u.includes('www.mysubs.org')));
  assert.ok(fileCalls.some((u) => u.includes('subtitles.website')));
  manager.destroy();
});

test('febbox_embedded ranking remains supported alongside normal febbox provider results', () => {
  const ctx = createContext(fetchFor([]));
  const results = [
    mysubsResult('ar-mysubs', 'ar', 'Movie.AR.mysubs'),
    febboxResult('ar-feb', 'ar', 'Movie.AR.febbox', 48906043, 1684571, 'rSCLxEpz'),
    result('emb-ar', 'febbox_embedded', 'ar', 'Movie.AR.embedded', { trackId: '3' })
  ];
  const ar = ctx.sandbox.Subtitles.bestForLanguage(results, 'ar', 10);
  assert.deepEqual(ar.map((r) => r.provider), ['febbox', 'febbox_embedded', 'mysubs']);
  assert.ok(ar.every((r, i) => (r.provider === 'febbox' || r.provider === 'febbox_embedded') ? i < 2 : i === 2));
});

test('saved English preference is respected when FebBox Arabic is also available', async () => {
  const results = [
    febboxResult('ar-feb', 'ar', 'Movie.AR.febbox', 48906043, 1684571, 'rSCLxEpz'),
    mysubsResult('en-mysubs', 'en', 'Movie.EN.mysubs'),
    febboxResult('en-feb', 'en', 'Movie.EN.febbox', 48906043, 1684572, 'rSCLxEpz')
  ];
  const fetchImpl = fetchFor(results);
  const ctx = createContext(fetchImpl);
  ctx.sandbox.PreferencesRepository.setSubtitleLanguage('en');
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();

  const last = reports[reports.length - 1];
  assert.equal(last.status, 'on');
  assert.equal(last.info.language, 'en');
  assert.equal(last.info.selectedId, 'febbox-48906043-1684572');
  const fetchedFiles = fetchImpl.calls.filter((u) => u.includes('/api/subtitles/file'));
  assert.ok(fetchedFiles.some((u) => u.includes('sid=1684572')));
  assert.ok(!fetchedFiles.some((u) => u.includes('sid=1684571')), 'Arabic was not auto-loaded over saved English');
  manager.destroy();
});

test('saved Off preference remains respected when FebBox subtitles exist', async () => {
  const results = [
    febboxResult('ar-feb', 'ar', 'Movie.AR.febbox', 48906043, 1684571, 'rSCLxEpz'),
    mysubsResult('ar-mysubs', 'ar', 'Movie.AR.mysubs')
  ];
  const fetchImpl = fetchFor(results);
  const ctx = createContext(fetchImpl);
  ctx.sandbox.PreferencesRepository.setSubtitleEnabled(false);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();

  const last = reports[reports.length - 1];
  assert.equal(last.status, 'off');
  assert.equal(last.info.enabled, false);
  assert.equal(video.children.length, 0, 'no subtitle track attached when saved Off');
  assert.ok(fetchImpl.calls.some((u) => u.includes('/api/subtitles/search')), 'search still happened for manual availability');
  assert.ok(!fetchImpl.calls.some((u) => u.includes('/api/subtitles/file')), 'no subtitle file fetched while Off');
  manager.destroy();
});

test('switching languages replaces the previous active track without duplicates', async () => {
  const results = [
    febboxResult('ar-feb', 'ar', 'Movie.AR.febbox', 48906043, 1684571, 'rSCLxEpz'),
    mysubsResult('en-mysubs', 'en', 'Movie.EN.mysubs'),
    swResult('fr-sw', 'fr', 'Movie.FR.sw')
  ];
  const fetchImpl = fetchFor(results);
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const reports = [];
  const manager = attach(ctx, video, reports);
  await drain();
  assert.equal(manager.getState().selectedId, 'febbox-48906043-1684571');
  assert.equal(video.children.length, 1);

  manager.setLanguage('en');
  await drain();
  assert.equal(manager.getState().selectedId, 'mysubs:en-mysubs:en');
  assert.equal(video.children.length, 1, 'old track removed before/when new one attached');
  assert.equal(video.textTracks.filter((t) => t.mode === 'showing').length, 1);

  manager.setLanguage('fr');
  await drain();
  assert.equal(manager.getState().selectedId, 'subtitles-website:fr-sw:fr');
  assert.equal(video.children.length, 1, 'still only one active track after second switch');
  assert.equal(video.textTracks.filter((t) => t.mode === 'showing').length, 1);
  assert.equal(video.children[0].track.mode, 'showing');
  manager.destroy();
});

test('selecting Off then re-enabling keeps a single active track (no duplicates)', async () => {
  const results = [
    febboxResult('ar-feb', 'ar', 'Movie.AR.febbox', 48906043, 1684571, 'rSCLxEpz'),
    mysubsResult('ar-mysubs', 'ar', 'Movie.AR.mysubs')
  ];
  const fetchImpl = fetchFor(results);
  const ctx = createContext(fetchImpl);
  const video = makeEl('video');
  video.textTracks = [];
  const manager = attach(ctx, video, []);
  await drain();
  assert.equal(video.children.length, 1);
  assert.equal(video.textTracks.filter((t) => t.mode === 'showing').length, 1);

  manager.setEnabled(false);
  await drain();
  assert.equal(manager.getState().status, 'off');
  assert.equal(manager.getState().enabled, false);
  assert.equal(video.textTracks.filter((t) => t.mode === 'showing').length, 0, 'no active track while Off');

  manager.setEnabled(true);
  await drain(12);
  assert.equal(manager.getState().status, 'on');
  assert.equal(manager.getState().selectedId, 'febbox-48906043-1684571');
  assert.equal(video.children.length, 1, 're-enable does not create duplicate tracks');
  assert.equal(video.textTracks.filter((t) => t.mode === 'showing').length, 1);
  manager.destroy();
});
