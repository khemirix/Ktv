/* PreferencesRepository: versioned, local-only player preferences.
 *
 * Preferences are deliberately small and never include viewing history,
 * credentials, signed stream URLs, or FebBox metadata. Legacy keys are mirrored
 * for compatibility with existing player code and older browser profiles.
 */
var PreferencesRepository = (function () {
  var KEY = 'ktv_preferences';
  var VERSION = 1;
  var LEGACY = {
    language: 'ktv_sub_lang',
    size: 'ktv_sub_size',
    background: 'ktv_sub_bg',
    quality: 'ktv_quality_pref',
    rate: 'ktv_playback_rate'
  };
  var SIZES = { small: true, medium: true, large: true, xlarge: true };
  var BACKGROUNDS = { none: true, dark: true, solid: true };
  var RATES = { 0.5: true, 0.75: true, 1: true, 1.25: true, 1.5: true, 2: true };

  var DEFAULTS = {
    version: VERSION,
    subtitleLanguage: 'ar',
    subtitleEnabled: true,
    subtitleHasSaved: false,
    subtitleSize: 'medium',
    subtitleBackground: 'dark',
    quality: '',
    playbackRate: 1
  };

  var memory = copy(DEFAULTS);

  function copy(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function storage() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch (e) {}
    return null;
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
    return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(raw) ? raw : '';
  }

  function bool(value, fallback) {
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === 1) return true;
    if (value === 'false' || value === 0) return false;
    return fallback;
  }

  function legacyValue(key) {
    var store = storage();
    if (!store) return '';
    try { return store.getItem(key) || ''; } catch (e) { return ''; }
  }

  function normalize(input, allowLegacy) {
    var raw = (input && typeof input === 'object') ? input : {};
    var out = copy(DEFAULTS);

    out.subtitleLanguage = normalizeCode(raw.subtitleLanguage) || DEFAULTS.subtitleLanguage;
    out.subtitleEnabled = bool(raw.subtitleEnabled, DEFAULTS.subtitleEnabled);
    out.subtitleHasSaved = bool(raw.subtitleHasSaved, DEFAULTS.subtitleHasSaved);
    out.subtitleSize = SIZES[raw.subtitleSize] ? raw.subtitleSize : DEFAULTS.subtitleSize;
    out.subtitleBackground = BACKGROUNDS[raw.subtitleBackground]
      ? raw.subtitleBackground : DEFAULTS.subtitleBackground;
    out.quality = typeof raw.quality === 'string' ? raw.quality.slice(0, 80) : '';

    var rate = Number(raw.playbackRate);
    out.playbackRate = RATES[rate] ? rate : DEFAULTS.playbackRate;

    // Older profiles stored each preference under a separate key. These are
    // consulted only when there is no valid new-format object; once the new
    // schema exists the mirrored legacy keys must never override it.
    if (allowLegacy !== false) {
      var oldLanguage = legacyValue(LEGACY.language);
      if (oldLanguage && !raw.subtitleHasSaved) {
        if (oldLanguage === 'off') {
          out.subtitleEnabled = false;
          out.subtitleHasSaved = true;
        } else if (normalizeCode(oldLanguage)) {
          out.subtitleLanguage = normalizeCode(oldLanguage);
          out.subtitleHasSaved = true;
        }
      }
      var oldSize = legacyValue(LEGACY.size);
      if (oldSize && SIZES[oldSize]) out.subtitleSize = oldSize;
      var oldBackground = legacyValue(LEGACY.background);
      if (oldBackground && BACKGROUNDS[oldBackground]) out.subtitleBackground = oldBackground;
      var oldQuality = legacyValue(LEGACY.quality);
      if (!out.quality && oldQuality) out.quality = oldQuality.slice(0, 80);
      var oldRate = Number(legacyValue(LEGACY.rate));
      if (RATES[oldRate] && !raw.playbackRate) out.playbackRate = oldRate;
    }

    out.version = VERSION;
    return out;
  }

  function load() {
    var store = storage();
    if (!store) return copy(memory);
    var text;
    try { text = store.getItem(KEY); }
    catch (e) { return copy(memory); }
    var raw = null;
    if (text) {
      try { raw = JSON.parse(text); } catch (e) { raw = null; }
    }
    var validRaw = !!(raw && typeof raw === 'object' && !Array.isArray(raw));
    memory = normalize(raw, !validRaw);
    return copy(memory);
  }

  function mirror(value) {
    var store = storage();
    if (!store) return;
    try {
      store.setItem(LEGACY.language, value.subtitleEnabled ? value.subtitleLanguage : 'off');
      store.setItem(LEGACY.size, value.subtitleSize);
      store.setItem(LEGACY.background, value.subtitleBackground);
      store.setItem(LEGACY.quality, value.quality || '');
      store.setItem(LEGACY.rate, String(value.playbackRate));
    } catch (e) {}
  }

  function persist(value) {
    memory = normalize(value, false);
    mirror(memory);
    var store = storage();
    if (store) {
      try { store.setItem(KEY, JSON.stringify(memory)); } catch (e) {}
    }
    return copy(memory);
  }

  function get() {
    return load();
  }

  function set(patch) {
    var next = get();
    var keys = patch && typeof patch === 'object' ? Object.keys(patch) : [];
    keys.forEach(function (key) {
      if (Object.prototype.hasOwnProperty.call(next, key)) next[key] = patch[key];
    });
    return persist(next);
  }

  function setSubtitleLanguage(code) {
    var normalized = normalizeCode(code);
    if (!normalized) return get();
    var current = get();
    return persist({
      subtitleLanguage: normalized,
      subtitleEnabled: true,
      subtitleHasSaved: true,
      subtitleSize: current.subtitleSize,
      subtitleBackground: current.subtitleBackground,
      quality: current.quality,
      playbackRate: current.playbackRate
    });
  }

  function setSubtitleEnabled(on) {
    var current = get();
    return persist({
      subtitleLanguage: current.subtitleLanguage,
      subtitleEnabled: !!on,
      subtitleHasSaved: true,
      subtitleSize: current.subtitleSize,
      subtitleBackground: current.subtitleBackground,
      quality: current.quality,
      playbackRate: current.playbackRate
    });
  }

  function setPlayerPreference(key, value) {
    var patch = {};
    patch[key] = value;
    return set(patch);
  }

  function getLegacy(key) {
    var current = get();
    if (key === LEGACY.quality) return current.quality || '';
    if (key === LEGACY.language) return current.subtitleEnabled ? current.subtitleLanguage : 'off';
    if (key === LEGACY.size) return current.subtitleSize;
    if (key === LEGACY.background) return current.subtitleBackground;
    if (key === LEGACY.rate) return String(current.playbackRate);
    return legacyValue(key);
  }

  function clearLocalViewingData() {
    // Intentionally a no-op: preferences must survive a history clear.
    return get();
  }

  return {
    VERSION: VERSION,
    KEY: KEY,
    LEGACY: LEGACY,
    DEFAULTS: DEFAULTS,
    get: get,
    set: set,
    setSubtitleLanguage: setSubtitleLanguage,
    setSubtitleEnabled: setSubtitleEnabled,
    setPlayerPreference: setPlayerPreference,
    getLegacy: getLegacy,
    clearLocalViewingData: clearLocalViewingData
  };
})();

if (typeof window !== 'undefined' && window) {
  window.PreferencesRepository = PreferencesRepository;
  window.Preferences = PreferencesRepository;
}
