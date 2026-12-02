/* Subtitle providers and native-track manager for the Khemirix TV player.
 *
 * The UI exposes exactly four subtitle languages. For each language, the
 * client searches providers in priority order and keeps the first valid result.
 * Provider names and file lists are never shown in the normal player UI.
 */
var Subtitles = (function () {
  var TIMEOUT_MS = 15000;
  var SIZE_KEY = 'ktv_sub_size';
  var BG_KEY = 'ktv_sub_bg';
  var LANG_KEY = 'ktv_sub_lang';
  var STYLE_ID = 'ktvSubtitleStyle';

  var LANGS = [
    { code: 'ar', label: 'Arabic' },
    { code: 'fr', label: 'French' },
    { code: 'en', label: 'English' },
    { code: 'pl', label: 'Polish' }
  ];

  var PROVIDER_PRIORITY = ['mysubs', 'subtitles-website', 'subdl', 'wyzie', 'opensubtitles'];
  var PROVIDER_LABELS = {
    mysubs: 'MySubs',
    'subtitles-website': 'subtitles.website',
    subdl: 'SubDL',
    wyzie: 'Wyzie Subs',
    opensubtitles: 'OpenSubtitles.com'
  };

  var SIZES = { small: '0.9rem', medium: '1.15rem', large: '1.45rem', xlarge: '1.8rem' };
  var BACKGROUNDS = { none: 'transparent', dark: 'rgba(0,0,0,.65)', solid: '#000' };

  function base() {
    var b = (window.Resolver && Resolver.getApiBase)
      ? Resolver.getApiBase()
      : 'https://showbox-api-1.onrender.com';
    return String(b).replace(/\/$/, '');
  }

  function storageGet(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch (e) { return fallback; }
  }

  function storageSet(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
  }

  function validLanguage(code) {
    return LANGS.some(function (lang) { return lang.code === code; });
  }

  function languageLabel(code) {
    for (var i = 0; i < LANGS.length; i++) {
      if (LANGS[i].code === code) return LANGS[i].label;
    }
    return code;
  }

  function applyStyle() {
    var size = storageGet(SIZE_KEY, 'medium');
    var bg = storageGet(BG_KEY, 'dark');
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

  function languagesOf(subtitle) {
    if (!subtitle) return [];
    if (Array.isArray(subtitle.languages) && subtitle.languages.length) {
      return subtitle.languages.map(function (lang) {
        var code = lang.code || lang.lang || '';
        return { code: code, label: lang.label || languageLabel(code) };
      }).filter(function (lang) { return validLanguage(lang.code); });
    }
    if (validLanguage(subtitle.lang)) {
      return [{ code: subtitle.lang, label: languageLabel(subtitle.lang) }];
    }
    return [];
  }

  function languagesFromResults(results) {
    var items = Array.isArray(results) ? results : [];
    return LANGS.map(function (lang) {
      var count = items.filter(function (result) {
        return result && result.lang === lang.code;
      }).length;
      return { code: lang.code, label: lang.label, count: count };
    });
  }

  function bestForLanguage(results, code, limit) {
    var max = Math.max(1, Number(limit) || 1);
    var items = Array.isArray(results) ? results : [];
    return items.filter(function (result) {
      return result && validLanguage(code) && result.lang === code && result.url;
    }).slice(0, max);
  }

  function normalizeResult(raw) {
    if (!raw || !raw.url) return null;
    var code = null;
    if (raw.lang && validLanguage(raw.lang)) code = raw.lang;
    if (!code && Array.isArray(raw.languages) && raw.languages.length) {
      var candidate = raw.languages[0].code || raw.languages[0].lang;
      if (validLanguage(candidate)) code = candidate;
    }
    if (!code) return null;
    var provider = raw.provider || '';
    return {
      id: String(raw.id || (provider || '') + ':' + (raw.name || raw.release || raw.url || '')),
      provider: provider,
      providerLabel: raw.providerLabel || PROVIDER_LABELS[provider] || provider || '',
      name: raw.name || raw.release || languageLabel(code),
      release: raw.release || raw.name || '',
      lang: code,
      languages: [{ code: code, label: languageLabel(code) }],
      format: raw.format || 'srt',
      url: raw.url,
      score: Number(raw.score) || 0
    };
  }

  function emptySearch() {
    return { subtitle: null, results: [], languages: languagesFromResults([]), errors: [] };
  }

  function search(meta, providerId) {
    if (!meta || !meta.imdbId) return Promise.resolve(emptySearch());
    var q = new URLSearchParams();
    q.set('imdb', meta.imdbId);
    q.set('type', meta.type === 'tv' ? 'series' : (meta.type || 'movie'));
    if (meta.title) q.set('title', String(meta.title));
    if (q.get('type') === 'series') {
      if (meta.season) q.set('season', String(meta.season));
      if (meta.episode) q.set('episode', String(meta.episode));
    }
    var provider = (providerId && PROVIDER_LABELS[providerId]) ? providerId : 'auto';
    q.set('provider', provider);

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
      return {
        subtitle: normalizeResult(data && data.subtitle),
        results: results,
        languages: languagesFromResults(results),
        errors: (data && Array.isArray(data.errors)) ? data.errors : []
      };
    }).catch(function () {
      return emptySearch();
    }).finally(function () {
      if (timer) clearTimeout(timer);
    });
  }

  function searchProvider(meta, providerId) {
    return search(meta, providerId).then(function (result) {
      var byLang = {};
      LANGS.forEach(function (lang) {
        byLang[lang.code] = bestForLanguage(result.results, lang.code, 1)[0] || null;
      });
      return { provider: providerId, byLang: byLang, errors: result.errors || [] };
    });
  }

  function resolveAllLanguages(meta, onProgress, isAlive) {
    var resolved = {};
    var pending = {};
    LANGS.forEach(function (lang) {
      resolved[lang.code] = null;
      pending[lang.code] = true;
    });

    function report() {
      if (onProgress) onProgress(resolved, pending);
    }

    report();
    var chain = Promise.resolve();
    PROVIDER_PRIORITY.forEach(function (providerId) {
      chain = chain.then(function () {
        if (isAlive && !isAlive()) return null;
        var hasPending = LANGS.some(function (lang) { return pending[lang.code]; });
        if (!hasPending) return null;
        return searchProvider(meta, providerId).then(function (out) {
          if (!out || (isAlive && !isAlive())) return;
          LANGS.forEach(function (lang) {
            if (!pending[lang.code]) return;
            var hit = out.byLang[lang.code];
            if (hit && hit.url) {
              resolved[lang.code] = hit;
              pending[lang.code] = false;
            }
          });
          report();
        });
      });
    });
    return chain.then(function () {
      LANGS.forEach(function (lang) { pending[lang.code] = false; });
      report();
      return { resolved: resolved, pending: pending };
    });
  }

  function attach(video, meta, onStatus, options) {
    options = options || {};
    var state = {
      video: video,
      meta: meta || {},
      track: null,
      alive: true,
      token: 0,
      status: 'loading',
      name: '',
      enabled: false,
      activeCode: '',
      resolved: {},
      pending: {},
      errors: []
    };

    LANGS.forEach(function (lang) {
      state.resolved[lang.code] = null;
      state.pending[lang.code] = true;
    });

    function getLanguageStates() {
      return LANGS.map(function (lang) {
        var subtitle = state.resolved[lang.code] || null;
        return {
          code: lang.code,
          label: lang.label,
          status: state.pending[lang.code] ? 'searching' : (subtitle ? 'ready' : 'unavailable'),
          subtitle: subtitle,
          active: state.activeCode === lang.code && !!subtitle
        };
      });
    }

    function report(status, name) {
      state.status = status;
      if (typeof name === 'string') state.name = name;
      if (onStatus) {
        try {
          onStatus(status, state.name, {
            languages: getLanguageStates(),
            activeCode: state.activeCode,
            enabled: state.enabled,
            subtitle: state.activeCode ? state.resolved[state.activeCode] : null
          });
        } catch (e) {}
      }
    }

    function apply() {
      if (!video || !video.textTracks) return;
      for (var i = 0; i < video.textTracks.length; i++) {
        var active = state.enabled && state.track && video.textTracks[i] === state.track.track;
        try { video.textTracks[i].mode = active ? 'showing' : 'disabled'; } catch (e) {}
      }
    }

    function detachTrack() {
      if (state.track && state.track.parentNode) {
        state.track.parentNode.removeChild(state.track);
      }
      state.track = null;
    }

    function createTrack(subtitle) {
      detachTrack();
      var track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = subtitle.name || languageLabel(subtitle.lang);
      track.srclang = subtitle.lang || 'ar';
      track.default = true;
      track.src = base() + subtitle.url;
      video.appendChild(track);
      state.track = track;
      track.addEventListener('load', apply);
      track.addEventListener('error', function () {
        if (!state.alive) return;
        state.enabled = false;
        report('error', subtitle.name || '');
      });
      apply();
    }

    function setActiveLanguage(code) {
      if (!validLanguage(code)) return false;
      if (state.pending[code]) return false;
      var subtitle = state.resolved[code];
      if (!subtitle) return false;

      if (state.activeCode === code && state.enabled) {
        state.enabled = false;
        apply();
        report('off', subtitle.name || '');
        return true;
      }

      state.activeCode = code;
      state.enabled = true;
      state.name = subtitle.name || languageLabel(code);
      storageSet(LANG_KEY, code);
      createTrack(subtitle);
      report('on', subtitle.name || languageLabel(code));
      return true;
    }

    function setEnabled(on) {
      if (!state.activeCode || !state.resolved[state.activeCode]) {
        state.enabled = false;
        report('none', '');
        return;
      }
      state.enabled = !!on;
      apply();
      var subtitle = state.resolved[state.activeCode];
      report(state.enabled ? 'on' : 'off', subtitle ? subtitle.name : '');
    }

    function startSearch() {
      var token = ++state.token;
      state.status = 'loading';
      report('loading', '');
      resolveAllLanguages(state.meta, function (resolved, pending) {
        if (!state.alive || token !== state.token) return;
        state.resolved = resolved;
        state.pending = pending;
        var anyReady = LANGS.some(function (lang) { return !!resolved[lang.code]; });
        var anyPending = LANGS.some(function (lang) { return !!pending[lang.code]; });
        if (state.activeCode && state.enabled && resolved[state.activeCode]) {
          report('on', resolved[state.activeCode].name || languageLabel(state.activeCode));
        } else if (anyPending) {
          report('loading', state.name);
        } else if (anyReady || !anyReady) {
          report(state.activeCode && !state.enabled ? 'off' : 'none', state.name);
        }
      }, function () { return state.alive && token === state.token; }).then(function () {
        if (!state.alive || token !== state.token) return;
        var anyPending = LANGS.some(function (lang) { return !!state.pending[lang.code]; });
        if (!anyPending) {
          if (state.activeCode && state.enabled && state.resolved[state.activeCode]) {
            report('on', state.resolved[state.activeCode].name || languageLabel(state.activeCode));
          } else {
            report(state.activeCode && !state.enabled ? 'off' : 'none', state.name);
          }
        }
      });
    }

    function resync() {
      if (!state.track || !video.textTracks) return;
      for (var i = 0; i < video.textTracks.length; i++) {
        try { video.textTracks[i].mode = 'disabled'; } catch (e) {}
      }
      apply();
    }

    function forceReload() {
      if (!state.track) return;
      var src = state.track.getAttribute('src');
      if (!src) return;
      state.track.setAttribute('src', src + (src.indexOf('?') === -1 ? '?' : '&') + '_ktv=' + Date.now());
      resync();
    }

    function getState() {
      return {
        status: state.status,
        enabled: state.enabled,
        activeCode: state.activeCode,
        name: state.name,
        languages: getLanguageStates(),
        subtitle: state.activeCode ? state.resolved[state.activeCode] : null
      };
    }

    function destroy() {
      state.alive = false;
      state.token += 1;
      detachTrack();
      state.activeCode = '';
      state.enabled = false;
      state.name = '';
      LANGS.forEach(function (lang) {
        state.resolved[lang.code] = null;
        state.pending[lang.code] = false;
      });
    }

    applyStyle();
    startSearch();

    return {
      setEnabled: setEnabled,
      setLanguage: setActiveLanguage,
      selectLanguage: setActiveLanguage,
      setProvider: function () { return false; },
      selectSubtitle: function () { return false; },
      setSize: function (size) { if (SIZES[size]) { storageSet(SIZE_KEY, size); applyStyle(); } },
      setBackground: function (bg) { if (BACKGROUNDS[bg]) { storageSet(BG_KEY, bg); applyStyle(); } },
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
    searchProvider: searchProvider,
    resolveAllLanguages: resolveAllLanguages,
    applyStyle: applyStyle,
    languagesOf: languagesOf,
    languagesFromResults: languagesFromResults,
    bestForLanguage: bestForLanguage,
    languages: LANGS.slice(),
    providers: PROVIDER_PRIORITY.slice().map(function (id) { return { id: id, label: PROVIDER_LABELS[id] }; }),
    sizes: Object.keys(SIZES),
    backgrounds: Object.keys(BACKGROUNDS),
    keys: { size: SIZE_KEY, background: BG_KEY, language: LANG_KEY }
  };
})();
