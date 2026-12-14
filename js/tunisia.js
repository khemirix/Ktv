/* Tunisia Movies catalog + playback session controller.
 *
 * The catalog is the byte-faithful list in data/tunisia-movies.json. TMDB is
 * only used at runtime for presentation (poster, backdrop, year, rating,
 * overview). Matches are English-title first, Arabic-title fallback, and an
 * exact-title collision is left unresolved instead of silently picking a
 * random remake. Enrichment is cached in localStorage; the JSON file itself is
 * never modified.
 *
 * Playback is delegated to the isolated TunisiaMSE adapter. Only while a
 * Tunisia title is open this module swaps window.MediaPlayer, which is the one
 * global read by PlayerController, and restores the original adapter when the
 * player closes. Existing Movies/Series playback therefore keeps using the
 * untouched MediaPlayer implementation.
 */
var Tunisia = (function () {
  'use strict';

  var DATA_URL = 'data/tunisia-movies.json';
  var CACHE_KEY = 'ktv_tunisia_tmdb_v1';
  var CACHE_VERSION = 1;
  var CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
  var ENRICH_SPACING_MS = 170;
  var ENRICH_WORKERS = 3;
  var DIRECT_ORIGIN = 'https://cdn154.thechessroom.site';

  var state = {
    items: [],
    byId: Object.create(null),
    loadPromise: null,
    enrichPromise: null,
    listeners: [],
    savedMediaPlayer: null,
    active: false,
    activeItem: null
  };

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function warn(message) {
    if (window.console && console.warn) console.warn('[Tunisia] ' + message);
  }

  function normalize(value) {
    var text = String(value == null ? '' : value).toLowerCase();
    try { text = text.normalize('NFD'); } catch (e) {}
    text = text.replace(/[\u0300-\u036f]/g, '');
    text = text.replace(/[\u064b-\u065f\u0670\u0640]/g, '');
    text = text.replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي')
      .replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').replace(/ة/g, 'ه');
    text = text.replace(/[’‘`]/g, "'").replace(/[–—]/g, '-');
    text = text.replace(/[^0-9a-z\u0600-\u06ff]+/g, '');
    return text;
  }

  function parseName(name) {
    var raw = String(name == null ? '' : name);
    var pieces = raw.split('•');
    var en = (pieces[0] || '').trim();
    var ar = (pieces[1] || '').trim();
    if (!en && ar) en = ar;
    return { en: en, ar: ar, raw: raw };
  }

  function parseYear(text) {
    var match = /(?:^|[\s(])((?:19|20)\d{2})(?:[)\s]|$)/.exec(String(text || ''));
    return match ? match[1] : '';
  }

  function fromRaw(raw) {
    var name = parseName(raw && raw.name);
    var year = parseYear(name.raw);
    return {
      id: Number(raw && raw.id),
      tunisiaId: String(raw && raw.id),
      name: name.en || name.raw,
      title: name.en || name.ar || name.raw,
      titleEn: name.en,
      titleAr: name.ar,
      sourceName: name.raw,
      stream: raw && raw.stream,
      year: year,
      media_type: 'movie',
      release_date: year ? year + '-01-01' : '',
      poster_path: '',
      backdrop_path: '',
      overview: '',
      vote_average: 0,
      vote_count: 0,
      tmdbId: null,
      match: 'pending',
      matchVia: '',
      _tmdbChecked: false
    };
  }

  function readCache() {
    try {
      var data = JSON.parse(window.localStorage.getItem(CACHE_KEY) || 'null');
      if (!data || data.v !== CACHE_VERSION || !data.items || !data.sources) return null;
      if (!data.t || Date.now() - Number(data.t) > CACHE_TTL_MS) return null;
      return data;
    } catch (e) {
      return null;
    }
  }

  function applyCache(cache) {
    state.items.forEach(function (item) {
      if (cache.sources[item.id] !== item.sourceName) return;
      var entry = cache.items[item.id];
      if (!entry) return;
      if (['matched', 'none', 'ambiguous'].indexOf(entry.match) === -1) return;
      item._tmdbChecked = true;
      item.match = entry.match;
      item.matchVia = entry.matchVia || '';
      if (entry.match !== 'matched') return;
      item.tmdbId = entry.tmdbId || null;
      item.title = entry.title || item.title;
      item.original_title = entry.original_title || '';
      item.poster_path = entry.poster_path || '';
      item.backdrop_path = entry.backdrop_path || '';
      item.overview = entry.overview || '';
      item.release_date = entry.release_date || '';
      item.vote_average = Number(entry.vote_average) || 0;
      item.vote_count = Number(entry.vote_count) || 0;
    });
  }

  function writeCache() {
    try {
      var data = { v: CACHE_VERSION, t: Date.now(), sources: {}, items: {} };
      state.items.forEach(function (item) {
        if (!item._tmdbChecked) return;
        data.sources[item.id] = item.sourceName;
        data.items[item.id] = {
          match: item.match,
          matchVia: item.matchVia || '',
          tmdbId: item.tmdbId || null,
          title: item.title || '',
          original_title: item.original_title || '',
          poster_path: item.poster_path || '',
          backdrop_path: item.backdrop_path || '',
          overview: item.overview || '',
          release_date: item.release_date || '',
          vote_average: item.vote_average || 0,
          vote_count: item.vote_count || 0
        };
      });
      window.localStorage.setItem(CACHE_KEY, JSON.stringify(data));
    } catch (e) {
      /* Private mode or a full quota: runtime cache still works in memory. */
    }
  }

  function emitUpdate() {
    state.listeners.slice().forEach(function (fn) {
      try { fn(state.items); } catch (e) { warn('catalog listener failed: ' + e.message); }
    });
  }

  function onUpdate(fn) {
    if (typeof fn !== 'function') return function () {};
    state.listeners.push(fn);
    return function () {
      state.listeners = state.listeners.filter(function (f) { return f !== fn; });
    };
  }

  function items() {
    return state.items.slice();
  }

  function byId(id) {
    return state.byId[String(id)] || null;
  }

  function featured(list) {
    var source = list && list.length ? list : state.items;
    if (!source.length) return null;
    var withBackdrop = source.filter(function (item) {
      return item.match === 'matched' && item.backdrop_path;
    });
    if (withBackdrop.length) return withBackdrop[0];
    var matched = source.filter(function (item) { return item.match === 'matched'; });
    return matched[0] || source[0];
  }

  function search(query) {
    var needle = normalize(query);
    if (!needle) return [];
    return state.items.filter(function (item) {
      var haystack = normalize([
        item.title, item.titleEn, item.titleAr, item.sourceName, item.original_title || ''
      ].join(' '));
      return haystack.indexOf(needle) !== -1;
    });
  }

  function exactMatches(results, query, year) {
    var target = normalize(query);
    if (!target) return [];
    var seen = Object.create(null);
    return (results || []).filter(function (result) {
      if (!result || result.media_type !== 'movie') return false;
      var titles = [result.title, result.original_title].map(normalize);
      if (titles.indexOf(target) === -1) return false;
      if (year) {
        var releaseYear = String(result.release_date || '').slice(0, 4);
        if (releaseYear && releaseYear !== year) return false;
      }
      var key = String(result.id);
      if (seen[key]) return false;
      seen[key] = true;
      return true;
    });
  }

  function applyMatch(item, match, via) {
    item._tmdbChecked = true;
    item.match = 'matched';
    item.matchVia = via;
    item.tmdbId = match.id;
    item.title = match.title || item.title;
    item.original_title = match.original_title || '';
    item.poster_path = match.poster_path || '';
    item.backdrop_path = match.backdrop_path || '';
    item.overview = match.overview || '';
    item.release_date = match.release_date || '';
    item.vote_average = Number(match.vote_average) || 0;
    item.vote_count = Number(match.vote_count) || 0;
  }

  function markUnresolved(item, status) {
    item._tmdbChecked = true;
    item.match = status;
  }

  async function searchMovies(query) {
    var lastError = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        return await TMDB.searchMovies(query);
      } catch (err) {
        lastError = err;
        if (!/429|timed out|Failed to fetch/i.test(String(err && err.message)) || attempt === 2) break;
        await sleep(1200 * (attempt + 1));
      }
    }
    throw lastError || new Error('TMDB search failed.');
  }

  async function resolveItem(item) {
    var english = await searchMovies(item.titleEn);
    var englishExact = exactMatches(english.results, item.titleEn, item.year);
    if (englishExact.length === 1) {
      applyMatch(item, englishExact[0], 'english');
      return;
    }

    var arabicExact = [];
    if (item.titleAr && normalize(item.titleAr) !== normalize(item.titleEn)) {
      var arabic = await searchMovies(item.titleAr);
      arabicExact = exactMatches(arabic.results, item.titleAr, item.year);
    }

    if (englishExact.length > 1) {
      /* Only accept an Arabic result that is also one of the English exact
       * title candidates. Anything else is a genuine ambiguity. */
      var englishIds = englishExact.map(function (r) { return String(r.id); });
      var narrowed = arabicExact.filter(function (r) {
        return englishIds.indexOf(String(r.id)) !== -1;
      });
      if (narrowed.length === 1) {
        applyMatch(item, narrowed[0], 'english+arabic');
        return;
      }
      markUnresolved(item, 'ambiguous');
      return;
    }

    if (arabicExact.length === 1) {
      applyMatch(item, arabicExact[0], 'arabic');
      return;
    }
    markUnresolved(item, arabicExact.length > 1 ? 'ambiguous' : 'none');
  }

  async function enrichAll() {
    if (state.enrichPromise) return state.enrichPromise;
    var pending = state.items.filter(function (item) { return !item._tmdbChecked; });
    if (!pending.length) {
      emitUpdate();
      return Promise.resolve(state.items);
    }

    var nextSlot = 0;
    var cursor = 0;
    async function pace() {
      var now = Date.now();
      var wait = Math.max(0, nextSlot - now);
      nextSlot = Math.max(now, nextSlot) + ENRICH_SPACING_MS;
      if (wait) await sleep(wait);
    }

    async function worker() {
      while (cursor < pending.length) {
        var item = pending[cursor++];
        await pace();
        try {
          await resolveItem(item);
        } catch (err) {
          item.match = 'error';
          item.matchError = (err && err.message) || String(err);
          warn('TMDB lookup failed for "' + item.titleEn + '": ' + item.matchError);
        }
      }
    }

    var workers = [];
    for (var i = 0; i < ENRICH_WORKERS; i++) workers.push(worker());
    state.enrichPromise = Promise.all(workers).then(function () {
      writeCache();
      emitUpdate();
      return state.items;
    });
    return state.enrichPromise;
  }

  function load() {
    if (state.loadPromise) return state.loadPromise;
    state.loadPromise = (async function () {
      var response = await fetch(DATA_URL, { cache: 'no-store' });
      if (!response.ok) throw new Error('The Tunisia catalog file could not be loaded (HTTP ' + response.status + ').');
      var raw = await response.json();
      if (!Array.isArray(raw) || !raw.length) throw new Error('The Tunisia catalog file is empty.');
      state.items = raw.map(fromRaw);
      state.byId = Object.create(null);
      state.items.forEach(function (item) {
        if (item && item.id) state.byId[item.tunisiaId] = item;
      });

      var cache = readCache();
      if (cache) applyCache(cache);
      enrichAll().catch(function (err) {
        warn('TMDB enrichment stopped: ' + ((err && err.message) || err));
      });
      return state.items;
    })();
    state.loadPromise.catch(function () {
      state.loadPromise = null;
    });
    return state.loadPromise;
  }

  function sourcePage(item) {
    if (!item) return '';
    var id = item.tunisiaId || item.id;
    if (!id) return '';
    return DIRECT_ORIGIN + '/watch/' + encodeURIComponent(id);
  }

  function beginPlayback(item) {
    if (window.MediaPlayer !== TunisiaMSE) {
      state.savedMediaPlayer = window.MediaPlayer || null;
    }
    window.MediaPlayer = TunisiaMSE;
    state.active = true;
    state.activeItem = item || null;
  }

  function endPlayback() {
    if (window.MediaPlayer === TunisiaMSE && state.savedMediaPlayer) {
      window.MediaPlayer = state.savedMediaPlayer;
    }
    state.active = false;
    state.activeItem = null;
  }

  function isActive() {
    return state.active;
  }

  return {
    load: load,
    items: items,
    byId: byId,
    featured: featured,
    search: search,
    onUpdate: onUpdate,
    beginPlayback: beginPlayback,
    endPlayback: endPlayback,
    isActive: isActive,
    sourcePage: sourcePage,
    activeItem: function () { return state.activeItem; }
  };
})();
