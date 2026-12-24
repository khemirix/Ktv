/* Subtitle manager for the Khemirix TV player.
 *
 * The resolver owns provider discovery/fallback and all credentials. The
 * browser only selects a language and one subtitle result. Embedded FebBox
 * results (when actually exposed by the resolver) use the internal source id
 * "febbox_embedded" and outrank external results of the same language.
 *
 * Local preferences decide the initial track: saved language/Off wins, and a
 * first-time visitor gets Arabic when a valid Arabic result exists. No track
 * is enabled until its VTT payload has been fetched and validated.
 */
var Subtitles = (function () {
  var TIMEOUT_MS = 15000;
  var SIZE_KEY = 'ktv_sub_size';
  var BG_KEY = 'ktv_sub_bg';
  var LANG_KEY = 'ktv_sub_lang';
  var STYLE_ID = 'ktvSubtitleStyle';
  var EMBEDDED_SOURCE = 'febbox_embedded';

  var SIZES = { small: '0.9rem', medium: '1.15rem', large: '1.45rem', xlarge: '1.8rem' };
  var BACKGROUNDS = { none: 'transparent', dark: 'rgba(0,0,0,.65)', solid: '#000' };

  function base() {
    // Subtitles use the Vercel resolver because FEBBOX_SESSION_COOKIE is
    // configured there. Video resolution remains on the Render primary API.
    var resolver = window.Resolver || null;
    var b = resolver && typeof resolver.getFallbackBase === 'function'
      ? resolver.getFallbackBase()
      : (resolver && typeof resolver.getApiBase === 'function'
        ? resolver.getApiBase()
        : 'https://febbox-resolver-api.vercel.app');
    return String(b).replace(/\/$/, '');
  }

  function storageGet(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch (e) { return fallback; }
  }

  function storageSet(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
  }

  function preferencesApi() {
    if (typeof PreferencesRepository !== 'undefined' &&
        PreferencesRepository &&
        typeof PreferencesRepository.get === 'function') {
      return PreferencesRepository;
    }
    return null;
  }

  function preferences() {
    var api = preferencesApi();
    if (api) return api.get();
    var legacy = normalizeCode(storageGet(LANG_KEY, ''));
    return {
      subtitleLanguage: legacy || 'ar',
      subtitleEnabled: legacy !== 'off',
      subtitleHasSaved: !!legacy,
      subtitleSize: storageGet(SIZE_KEY, 'medium'),
      subtitleBackground: storageGet(BG_KEY, 'dark')
    };
  }

  function rememberLanguage(code) {
    var api = preferencesApi();
    if (api && typeof api.setSubtitleLanguage === 'function') api.setSubtitleLanguage(code);
    else storageSet(LANG_KEY, code);
  }

  function rememberEnabled(enabled) {
    var api = preferencesApi();
    if (api && typeof api.setSubtitleEnabled === 'function') {
      api.setSubtitleEnabled(enabled);
      return;
    }
    var current = normalizeCode(storageGet(LANG_KEY, '')) || 'ar';
    storageSet(LANG_KEY, enabled ? current : 'off');
  }

  function normalizeCode(code) {
    var raw = String(code || '').trim().toLowerCase().replace(/_/g, '-');
    if (!raw || raw === 'off') return '';
    var map = {
      pb: 'pt-br', br: 'pt-br', 'pt-br': 'pt-br',
      'zh-cn': 'zh-cn', cn: 'zh-cn', 'zh-hans': 'zh-cn',
      'zh-tw': 'zh-tw', 'zh-hant': 'zh-tw',
      iw: 'he', nb: 'no', nn: 'no', kr: 'ko', ua: 'uk', cz: 'cs', gr: 'el', jp: 'ja'
    };
    if (map[raw]) return map[raw];
    return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(raw) ? raw : '';
  }

  function langDisplayName(code) {
    var c = normalizeCode(code);
    if (!c) return '';
    try {
      if (window.Intl && Intl.DisplayNames) {
        var baseCode = c.split('-')[0];
        var dn = new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' });
        var name = dn.of(baseCode);
        if (name && String(name).toLowerCase() !== baseCode) return name;
      }
    } catch (e) {}
    return c.toUpperCase();
  }

  function normalizeLanguage(input, count) {
    if (!input) return null;
    var code = '';
    var name = '';
    var nativeName = '';
    if (typeof input === 'string') {
      code = normalizeCode(input);
    } else {
      code = normalizeCode(input.code || input.lang || input.language_code || input.id || '');
      name = String(input.name || input.languageName || input.label || '').trim();
      nativeName = String(input.nativeName || input.native_name || input.local_name || '').trim();
    }
    if (!code) return null;
    if (!name) name = langDisplayName(code) || code.toUpperCase();
    var out = { code: code, name: name, count: Math.max(0, Number(count != null ? count : input.count) || 0) };
    if (nativeName && nativeName !== name) out.nativeName = nativeName;
    return out;
  }

  function languageLabel(lang) {
    if (!lang) return '';
    if (typeof lang === 'string') return langDisplayName(lang) || lang;
    return lang.nativeName || lang.name || langDisplayName(lang.code) || lang.code || '';
  }

  function applyStyle() {
    var saved = preferences();
    var size = saved.subtitleSize || 'medium';
    var bg = saved.subtitleBackground || 'dark';
    if (!SIZES[size]) size = 'medium';
    if (!BACKGROUNDS[bg]) bg = 'dark';

    var root = document.documentElement;
    if (root && root.style) {
      root.style.setProperty('--pv-sub-size', SIZES[size]);
      root.style.setProperty('--pv-sub-bg', BACKGROUNDS[bg]);
    }

    var style = document.getElementById(STYLE_ID);
    if (!style && document.head && document.head.appendChild) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      document.head.appendChild(style);
    }
    if (style) {
      style.textContent =
        '#playerVideo::cue { direction: rtl; text-align: right; color: #fff;' +
        'font-size: ' + SIZES[size] + '; background: ' + BACKGROUNDS[bg] + ';' +
        'text-shadow: 0 1px 3px rgba(0,0,0,.9); }';
    }
    return { size: size, background: bg };
  }

  function sourceOf(result) {
    var source = String((result && (result.source || result.provider)) || '').toLowerCase().trim();
    // Accept legacy/alias labels defensively; normal API results use "febbox".
    if (source === 'sw') return 'subtitles-website';
    return source;
  }

  function sourceRank(result) {
    var source = sourceOf(result);
    if (source === EMBEDDED_SOURCE || source === 'febbox') return 0;
    if (source === 'mysubs') return 1;
    if (source === 'subtitles-website') return 2;
    return 3;
  }

  function normalizeResult(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var directUrl = raw.url || raw.downloadUrl || raw.fileUrl || raw.subtitleUrl;
    if (!directUrl) return null;
    var lang = normalizeLanguage(raw.lang || raw.language || { code: raw.lang, name: raw.languageName, nativeName: raw.nativeName });
    if (!lang) return null;
    var source = sourceOf(raw);
    var id = String(raw.id || source + ':' + lang.code + ':' + (raw.name || raw.release || directUrl));
    var out = {
      id: id,
      provider: source,
      providerLabel: String(raw.providerLabel || ''),
      name: String(raw.name || raw.release || lang.name || 'Subtitle'),
      release: String(raw.release || raw.name || ''),
      lang: lang.code,
      languageName: String(raw.languageName || lang.name || langDisplayName(lang.code) || lang.code),
      nativeName: raw.nativeName ? String(raw.nativeName) : (lang.nativeName || ''),
      format: String(raw.format || 'vtt').toLowerCase(),
      url: String(directUrl),
      matchScore: Number.isFinite(Number(raw.matchScore)) ? Number(raw.matchScore) : 0
    };
    if (source) out.source = source;
    if (raw.trackId != null && String(raw.trackId)) out.trackId = String(raw.trackId);
    return out;
  }

  function languagesFromResults(results, apiLanguages) {
    var map = {};
    var order = [];
    function add(lang, countDelta) {
      var n = normalizeLanguage(lang);
      if (!n) return;
      if (!map[n.code]) {
        map[n.code] = { code: n.code, name: n.name, nativeName: n.nativeName || '', count: 0 };
        order.push(n.code);
      }
      if (n.name && !map[n.code].name) map[n.code].name = n.name;
      if (n.nativeName && !map[n.code].nativeName) map[n.code].nativeName = n.nativeName;
      if (countDelta) map[n.code].count += countDelta;
    }

    // Server-provided languages only contribute metadata/ordering; counts are
    // always derived from the actual valid results to avoid double-counting.
    (Array.isArray(apiLanguages) ? apiLanguages : []).forEach(function (lang) { add(lang, 0); });
    (Array.isArray(results) ? results : []).forEach(function (r) {
      if (!r || !r.lang) return;
      add({ code: r.lang, name: r.languageName, nativeName: r.nativeName }, 1);
    });

    return order.map(function (code) { return map[code]; }).filter(function (l) { return l.count > 0; })
      .sort(function (a, b) { return (b.count - a.count) || String(a.name || a.code).localeCompare(String(b.name || b.code)); });
  }

  function bestForLanguage(results, code, limit) {
    var max = Math.max(1, Number(limit) || 3);
    var wanted = normalizeCode(code);
    if (!wanted) return [];
    var items = Array.isArray(results) ? results : [];
    return items.filter(function (result) {
      return result && normalizeCode(result.lang) === wanted && result.url;
    }).sort(function (a, b) {
      var rankA = sourceRank(a);
      var rankB = sourceRank(b);
      // Exact FebBox file subtitles remain first. Among external providers,
      // prefer release matches before applying the provider preference.
      if (rankA === 0 || rankB === 0) return rankA - rankB;
      var scoreDiff = (Number(b.matchScore) || 0) - (Number(a.matchScore) || 0);
      return scoreDiff || (rankA - rankB);
    }).slice(0, max);
  }

  function emptySearch() {
    return { subtitle: null, results: [], languages: [], errors: [] };
  }

  function search(meta) {
    // FebBox subtitle discovery is bound to the selected share/file and does
    // not need IMDb. IMDb is only used by external subtitle providers.
    if (!meta || (!meta.imdbId && !(meta.fid && meta.shareKey))) {
      return Promise.resolve(emptySearch());
    }
    var q = new URLSearchParams();
    if (meta.imdbId) q.set('imdb', meta.imdbId);
    q.set('type', meta.type === 'tv' ? 'series' : (meta.type || 'movie'));
    if (meta.title) q.set('title', String(meta.title));
    if (meta.fileName) q.set('fileName', String(meta.fileName).slice(0, 300));
    if (q.get('type') === 'series') {
      if (meta.season) q.set('season', String(meta.season));
      if (meta.episode) q.set('episode', String(meta.episode));
    }
    if (meta.fid != null && meta.fid !== '') q.set('fid', String(meta.fid));
    if (meta.shareKey) q.set('shareKey', String(meta.shareKey));
    q.set('provider', 'auto');

    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, TIMEOUT_MS) : null;
    return fetch(base() + '/api/subtitles/search?' + q.toString(), {
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      if (!res.ok) return emptySearch();
      return res.json();
    }).then(function (data) {
      var raw = (data && Array.isArray(data.results)) ? data.results : [];
      if (!raw.length && data && data.subtitle) raw = [data.subtitle];
      var results = raw.map(normalizeResult).filter(function (result) { return !!result; });
      var languages = languagesFromResults(results, data && data.languages);
      return {
        subtitle: normalizeResult(data && data.subtitle),
        results: results,
        languages: languages,
        errors: (data && Array.isArray(data.errors)) ? data.errors : []
      };
    }).catch(function () {
      return emptySearch();
    }).finally(function () {
      if (timer) clearTimeout(timer);
    });
  }

  function fetchUrlFor(subtitle) {
    var raw = String(subtitle && subtitle.url || '');
    return /^https?:\/\//i.test(raw) ? raw : base() + raw;
  }

  function validSubtitlePayload(text) {
    var value = String(text || '');
    return /WEBVTT/i.test(value.slice(0, 200)) &&
      /\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->/.test(value);
  }

  function attach(video, meta, onStatus, options) {
    options = options || {};
    var saved = preferences();
    var state = {
      video: video,
      meta: meta || {},
      track: null,
      trackUrl: '',
      alive: true,
      token: 0,
      status: 'loading',
      name: '',
      enabled: typeof options.enabled === 'boolean' ? options.enabled : saved.subtitleEnabled !== false,
      language: normalizeCode(options.language) || 'ar',
      results: [],
      languages: [],
      choices: [],
      selectedId: '',
      subtitle: null
    };

    function report(status, name) {
      state.status = status;
      state.name = name || state.name;
      if (onStatus) {
        try {
          onStatus(status, state.name, {
            languages: state.languages.slice(),
            choices: state.choices.slice(),
            selectedId: state.selectedId,
            language: state.language,
            enabled: state.enabled
          });
        } catch (e) {}
      }
    }

    var trackRequest = 0;

    function apply() {
      if (!video.textTracks) return;
      for (var i = 0; i < video.textTracks.length; i++) {
        var active = state.enabled && state.track && video.textTracks[i] === state.track.track;
        try { video.textTracks[i].mode = active ? 'showing' : 'disabled'; } catch (e) {}
      }
    }

    function detachTrack() {
      trackRequest += 1;
      if (state.track && state.track.parentNode) {
        state.track.parentNode.removeChild(state.track);
      }
      state.track = null;
      if (state.trackUrl) {
        try { URL.revokeObjectURL(state.trackUrl); } catch (e) {}
        state.trackUrl = '';
      }
      apply();
    }

    function attachTrack(subtitle, expectedToken) {
      detachTrack();
      var request = trackRequest;
      var track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = subtitle.name || languageLabel(subtitle);
      track.srclang = subtitle.lang || 'en';
      track.default = true;
      state.track = track;

      return fetch(fetchUrlFor(subtitle)).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      }).then(function (text) {
        if (!validSubtitlePayload(text)) throw new Error('Invalid subtitle payload');
        if (!state.alive || request !== trackRequest || expectedToken !== state.token || state.track !== track) {
          return false;
        }
        // Cross-origin <track> URLs are blocked unless the video is CORS-enabled.
        // Fetch the CORS-enabled payload and load it from a same-origin blob.
        state.trackUrl = URL.createObjectURL(new Blob([text], { type: 'text/vtt;charset=utf-8' }));
        track.src = state.trackUrl;
        video.appendChild(track);
        apply();
        return true;
      }).catch(function () {
        if (state.alive && request === trackRequest && expectedToken === state.token && state.track === track) {
          detachTrack();
        }
        return false;
      });
    }

    function updateChoices() {
      state.choices = bestForLanguage(state.results, state.language, 50);
    }

    function candidatesFor(code, preferredId) {
      var candidates = bestForLanguage(state.results, code, 50).slice();
      if (preferredId) {
        var index = -1;
        for (var i = 0; i < candidates.length; i++) {
          if (String(candidates[i].id) === String(preferredId)) { index = i; break; }
        }
        if (index > 0) candidates.unshift(candidates.splice(index, 1)[0]);
      }
      return candidates;
    }

    function loadQueue(candidates, expectedToken) {
      var queue = (candidates || []).slice();

      function next() {
        if (!state.alive || expectedToken !== state.token) return Promise.resolve(false);
        if (!queue.length) {
          detachTrack();
          state.subtitle = null;
          state.selectedId = '';
          state.name = '';
          report(state.enabled ? 'none' : 'off');
          return Promise.resolve(false);
        }
        var candidate = queue.shift();
        return attachTrack(candidate, expectedToken).then(function (ok) {
          if (!state.alive || expectedToken !== state.token) return false;
          if (!ok) return next();
          state.subtitle = candidate;
          state.selectedId = String(candidate.id);
          state.name = candidate.name || '';
          state.language = normalizeCode(candidate.lang) || state.language;
          updateChoices();
          report(state.enabled ? 'on' : 'off', candidate.name);
          return true;
        });
      }

      return next();
    }

    function autoSelect(expectedToken) {
      var prefs = preferences();
      state.enabled = typeof options.enabled === 'boolean' ? options.enabled : prefs.subtitleEnabled !== false;

      var wanted = 'ar';
      if (prefs.subtitleHasSaved) wanted = normalizeCode(prefs.subtitleLanguage) || '';

      if (!state.enabled) {
        state.language = wanted || normalizeCode(prefs.subtitleLanguage) || 'ar';
        updateChoices();
        report('off');
        return Promise.resolve(false);
      }

      if (!wanted || !state.languages.some(function (l) { return l.code === wanted; })) {
        state.language = wanted || 'ar';
        updateChoices();
        report('none');
        return Promise.resolve(false);
      }

      state.language = wanted;
      updateChoices();
      // Automatic selection never overwrites a saved preference. First-time
      // users get Arabic; returning users get the language they chose.
      return loadQueue(candidatesFor(wanted), expectedToken);
    }

    function load() {
      var token = ++state.token;
      state.name = '';
      state.selectedId = '';
      state.subtitle = null;
      state.choices = [];
      state.results = [];
      state.languages = [];
      report('loading');
      return search(state.meta).then(function (result) {
        if (!state.alive || token !== state.token || state.video !== video) return false;
        state.results = result.results;
        state.languages = result.languages;
        return autoSelect(token);
      }).catch(function () {
        if (state.alive && token === state.token) report('none');
        return false;
      });
    }

    function setEnabled(on) {
      state.enabled = !!on;
      rememberEnabled(state.enabled);
      if (state.enabled && !state.subtitle && state.language) {
        loadQueue(candidatesFor(state.language), state.token);
        return true;
      }
      apply();
      report(state.enabled && state.subtitle ? 'on' : (state.subtitle ? 'off' : 'none'));
      return true;
    }

    function setLanguage(code) {
      var normalized = normalizeCode(code);
      if (!normalized) return false;

      if (normalized === state.language && state.subtitle) {
        return setEnabled(!state.enabled);
      }

      state.language = normalized;
      state.enabled = true;
      rememberLanguage(normalized);
      rememberEnabled(true);
      updateChoices();
      loadQueue(candidatesFor(normalized), state.token);
      return true;
    }

    function selectSubtitle(id) {
      var chosen = null;
      for (var i = 0; i < state.results.length; i++) {
        if (String(state.results[i].id) === String(id)) { chosen = state.results[i]; break; }
      }
      if (!chosen || !chosen.url) return false;

      if (state.selectedId && String(state.selectedId) === String(chosen.id) && state.subtitle) {
        return setEnabled(!state.enabled);
      }

      state.enabled = true;
      state.language = normalizeCode(chosen.lang) || state.language;
      rememberLanguage(state.language);
      rememberEnabled(true);
      updateChoices();
      loadQueue(candidatesFor(state.language, chosen.id), state.token);
      return true;
    }

    function resync() {
      if (!state.track || !video.textTracks) return;
      for (var i = 0; i < video.textTracks.length; i++) {
        try { video.textTracks[i].mode = 'disabled'; } catch (e) {}
      }
      apply();
    }

    function forceReload() {
      if (!state.subtitle) return;
      loadQueue([state.subtitle], state.token);
      resync();
    }

    function getState() {
      return {
        status: state.status,
        enabled: state.enabled,
        language: state.language,
        languages: state.languages.slice(),
        choices: state.choices.slice(),
        selectedId: state.selectedId,
        name: state.name,
        subtitle: state.subtitle,
        source: state.subtitle ? (state.subtitle.source || '') : '',
        trackId: state.subtitle && state.subtitle.trackId ? state.subtitle.trackId : ''
      };
    }

    function destroy() {
      state.alive = false;
      state.token += 1;
      detachTrack();
      state.subtitle = null;
      state.results = [];
      state.languages = [];
      state.choices = [];
    }

    applyStyle();
    load();

    return {
      setEnabled: setEnabled,
      setLanguage: setLanguage,
      selectSubtitle: selectSubtitle,
      setSize: function (size) {
        if (SIZES[size]) {
          if (preferencesApi() && typeof preferencesApi().setPlayerPreference === 'function') {
            preferencesApi().setPlayerPreference('subtitleSize', size);
          } else storageSet(SIZE_KEY, size);
          applyStyle();
        }
      },
      setBackground: function (bg) {
        if (BACKGROUNDS[bg]) {
          if (preferencesApi() && typeof preferencesApi().setPlayerPreference === 'function') {
            preferencesApi().setPlayerPreference('subtitleBackground', bg);
          } else storageSet(BG_KEY, bg);
          applyStyle();
        }
      },
      resync: resync,
      forceReload: forceReload,
      getState: getState,
      destroy: destroy
    };
  }

  applyStyle();

  return {
    attach: attach,
    search: search,
    applyStyle: applyStyle,
    normalizeLanguage: normalizeLanguage,
    languagesFromResults: languagesFromResults,
    bestForLanguage: bestForLanguage,
    languages: [],
    sizes: Object.keys(SIZES),
    backgrounds: Object.keys(BACKGROUNDS),
    keys: { size: SIZE_KEY, background: BG_KEY, language: LANG_KEY }
  };
})();

if (typeof window !== 'undefined' && window) {
  window.Subtitles = Subtitles;
}
