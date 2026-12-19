/* Subtitle manager for the Khemirix TV player.
 *
 * The server owns provider discovery/fallback (FebBox catalog discovery +
 * MySubs and subtitles.website) and all credentials. The browser only selects
 * a language and one subtitle result. No subtitle is fetched or attached
 * automatically.
 */
var Subtitles = (function () {
  var TIMEOUT_MS = 15000;
  var SIZE_KEY = 'ktv_sub_size';
  var BG_KEY = 'ktv_sub_bg';
  var LANG_KEY = 'ktv_sub_lang';
  var STYLE_ID = 'ktvSubtitleStyle';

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

  function normalizeCode(code) {
    var raw = String(code || '').trim().toLowerCase().replace(/_/g, '-');
    if (!raw) return '';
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

  function normalizeResult(raw) {
    if (!raw || typeof raw !== 'object' || !raw.url) return null;
    var lang = normalizeLanguage(raw.lang || raw.language || { code: raw.lang, name: raw.languageName, nativeName: raw.nativeName });
    if (!lang) return null;
    var id = String(raw.id || (raw.provider || '') + ':' + lang.code + ':' + (raw.name || raw.release || raw.url));
    return {
      id: id,
      provider: String(raw.provider || ''),
      providerLabel: String(raw.providerLabel || raw.provider || ''),
      name: String(raw.name || raw.release || lang.name || 'Subtitle'),
      release: String(raw.release || raw.name || ''),
      lang: lang.code,
      languageName: String(raw.languageName || lang.name || langDisplayName(lang.code) || lang.code),
      nativeName: raw.nativeName ? String(raw.nativeName) : (lang.nativeName || ''),
      format: String(raw.format || 'srt').toLowerCase(),
      url: String(raw.url)
    };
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
    }).slice(0, max);
  }

  function emptySearch() {
    return { subtitle: null, results: [], languages: [], errors: [] };
  }

  function search(meta) {
    if (!meta || !meta.imdbId) return Promise.resolve(emptySearch());
    var q = new URLSearchParams();
    q.set('imdb', meta.imdbId);
    q.set('type', meta.type === 'tv' ? 'series' : (meta.type || 'movie'));
    if (meta.title) q.set('title', String(meta.title));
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

  function attach(video, meta, onStatus, options) {
    options = options || {};
    var state = {
      video: video,
      meta: meta || {},
      track: null,
      trackUrl: '',
      alive: true,
      token: 0,
      status: 'loading',
      name: '',
      enabled: options.enabled !== false,
      language: normalizeCode(options.language) || normalizeCode(storageGet(LANG_KEY, '')),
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
            language: state.language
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
      // Ensure any track still present in video.textTracks is disabled too.
      apply();
    }

    function createTrack(subtitle) {
      detachTrack();
      var request = trackRequest;
      var track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = subtitle.name || languageLabel(subtitle);
      track.srclang = subtitle.lang || 'en';
      track.default = true;
      track.addEventListener('load', apply);
      track.addEventListener('error', function () {
        if (state.alive && request === trackRequest) report('none');
      });
      state.track = track;

      // Cross-origin <track> URLs are blocked unless the <video> itself is
      // CORS-enabled, which would also subject direct MP4 streams to CORS.
      // Fetch the CORS-enabled VTT and load it from a same-origin blob instead.
      fetch(base() + subtitle.url).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      }).then(function (text) {
        if (!state.alive || request !== trackRequest || state.track !== track) return;
        state.trackUrl = URL.createObjectURL(new Blob([text], { type: 'text/vtt;charset=utf-8' }));
        track.src = state.trackUrl;
        video.appendChild(track);
        apply();
      }).catch(function () {
        if (!state.alive || request !== trackRequest || state.track !== track) return;
        state.track = null;
        report('none');
      });
    }

    function updateChoices() {
      // Show available subtitles for the selected language (manual selection only).
      state.choices = bestForLanguage(state.results, state.language, 50);
    }

    function pickInitialLanguage() {
      if (state.language && state.languages.some(function (l) { return l.code === state.language; })) {
        return state.language;
      }
      var saved = normalizeCode(storageGet(LANG_KEY, ''));
      if (saved && state.languages.some(function (l) { return l.code === saved; })) return saved;
      if (state.languages.length) return state.languages[0].code;
      return state.language || '';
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
      search(state.meta).then(function (result) {
        if (!state.alive || token !== state.token || state.video !== video) return;
        state.results = result.results;
        state.languages = result.languages;
        state.language = pickInitialLanguage();
        updateChoices();
        // No automatic download/activation: wait for manual selection.
        report('none');
      });
    }

    function setEnabled(on) {
      state.enabled = !!on;
      apply();
      report(state.enabled && state.subtitle ? 'on' : (state.subtitle ? 'off' : 'none'));
    }

    function setLanguage(code) {
      var normalized = normalizeCode(code);
      if (!normalized) return false;
      // Clicking the active language toggles subtitles off (when one is active).
      if (normalized === state.language && state.subtitle) {
        if (state.enabled) {
          setEnabled(false);
          return true;
        }
        // Re-enable the already selected subtitle for this language.
        setEnabled(true);
        return true;
      }
      state.language = normalized;
      storageSet(LANG_KEY, normalized);
      updateChoices();
      detachTrack();
      state.subtitle = null;
      state.selectedId = '';
      state.name = '';
      report('none');
      return true;
    }

    function selectSubtitle(id) {
      var chosen = null;
      for (var i = 0; i < state.results.length; i++) {
        if (String(state.results[i].id) === String(id)) { chosen = state.results[i]; break; }
      }
      if (!chosen || !chosen.url) return false;
      // Clicking the active subtitle toggles it off/on.
      if (state.selectedId && String(state.selectedId) === String(chosen.id) && state.subtitle) {
        setEnabled(!state.enabled);
        return true;
      }
      createTrack(chosen);
      state.subtitle = chosen;
      state.selectedId = String(chosen.id);
      state.language = normalizeCode(chosen.lang) || state.language;
      storageSet(LANG_KEY, state.language);
      updateChoices();
      report(state.enabled ? 'on' : 'off', chosen.name);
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
      createTrack(state.subtitle);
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
        subtitle: state.subtitle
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
