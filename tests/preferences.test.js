// PreferencesRepository tests: versioned localStorage schema, Arabic default,
// safe fallbacks, and persistence across reloads.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'preferences.js'), 'utf8');

function createContext(storage) {
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key)
    },
    window: {}
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'preferences.js' });
  return sandbox;
}

test('preferences survive a simulated page reload', () => {
  const storage = new Map();
  const first = createContext(storage);
  first.PreferencesRepository.setSubtitleLanguage('en');
  first.PreferencesRepository.setPlayerPreference('quality', '720p');
  first.PreferencesRepository.setPlayerPreference('subtitleSize', 'large');

  const second = createContext(storage);
  const saved = second.PreferencesRepository.get();
  assert.equal(saved.subtitleLanguage, 'en');
  assert.equal(saved.subtitleEnabled, true);
  assert.equal(saved.subtitleHasSaved, true);
  assert.equal(saved.quality, '720p');
  assert.equal(saved.subtitleSize, 'large');
  assert.equal(saved.version, 1);
});

test('invalid or outdated stored values are normalized safely', () => {
  const storage = new Map();
  storage.set('ktv_preferences', '{not json');
  const sandbox = createContext(storage);
  let saved = sandbox.PreferencesRepository.get();
  assert.equal(saved.subtitleLanguage, 'ar');
  assert.equal(saved.subtitleEnabled, true);
  assert.equal(saved.subtitleHasSaved, false);

  storage.set('ktv_preferences', JSON.stringify({
    version: 99,
    subtitleLanguage: 'not-a-language',
    subtitleEnabled: 'maybe',
    subtitleHasSaved: 'yes',
    subtitleSize: 'huge',
    subtitleBackground: 'rainbow',
    quality: 42,
    playbackRate: 99
  }));
  saved = sandbox.PreferencesRepository.get();
  assert.equal(saved.subtitleLanguage, 'ar');
  assert.equal(saved.subtitleEnabled, true);
  assert.equal(saved.subtitleSize, 'medium');
  assert.equal(saved.subtitleBackground, 'dark');
  assert.equal(saved.quality, '');
  assert.equal(saved.playbackRate, 1);
  assert.equal(saved.version, 1);
});

test('legacy language keys migrate as an explicit saved preference', () => {
  const storage = new Map();
  storage.set('ktv_sub_lang', 'fr');
  const sandbox = createContext(storage);
  const saved = sandbox.PreferencesRepository.get();
  assert.equal(saved.subtitleLanguage, 'fr');
  assert.equal(saved.subtitleHasSaved, true);

  storage.set('ktv_sub_lang', 'off');
  const offSandbox = createContext(storage);
  const off = offSandbox.PreferencesRepository.get();
  assert.equal(off.subtitleEnabled, false);
  assert.equal(off.subtitleHasSaved, true);
});

test('new titles do not overwrite existing preferences', () => {
  const storage = new Map();
  const sandbox = createContext(storage);
  sandbox.PreferencesRepository.setSubtitleLanguage('pl');
  for (let i = 0; i < 5; i++) {
    sandbox.PreferencesRepository.get();
    sandbox.PreferencesRepository.setPlayerPreference('quality', '');
  }
  const saved = sandbox.PreferencesRepository.get();
  assert.equal(saved.subtitleLanguage, 'pl');
  assert.equal(saved.subtitleHasSaved, true);
});

test('storage unavailable falls back to in-memory preferences without throwing', () => {
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    localStorage: {
      getItem() { throw new Error('blocked'); },
      setItem() { throw new Error('blocked'); },
      removeItem() { throw new Error('blocked'); }
    },
    window: {}
  };
  vm.createContext(sandbox);
  assert.doesNotThrow(() => vm.runInContext(SOURCE, sandbox, { filename: 'preferences.js' }));
  assert.doesNotThrow(() => sandbox.PreferencesRepository.setSubtitleLanguage('es'));
  assert.equal(sandbox.PreferencesRepository.get().subtitleLanguage, 'es');
  assert.doesNotThrow(() => sandbox.PreferencesRepository.setSubtitleEnabled(false));
  assert.equal(sandbox.PreferencesRepository.get().subtitleEnabled, false);
});

test('changing subtitle language preserves saved quality and player preferences', () => {
  const storage = new Map();
  const sandbox = createContext(storage);
  sandbox.PreferencesRepository.setPlayerPreference('quality', '1080p');
  sandbox.PreferencesRepository.setPlayerPreference('subtitleSize', 'large');
  sandbox.PreferencesRepository.setPlayerPreference('playbackRate', 1.5);
  sandbox.PreferencesRepository.setSubtitleLanguage('en');
  const saved = sandbox.PreferencesRepository.get();
  assert.equal(saved.subtitleLanguage, 'en');
  assert.equal(saved.quality, '1080p');
  assert.equal(saved.subtitleSize, 'large');
  assert.equal(saved.playbackRate, 1.5);
});

test('clearing local viewing data preserves preferences', () => {
  const storage = new Map();
  const sandbox = createContext(storage);
  sandbox.PreferencesRepository.setSubtitleLanguage('ar');
  sandbox.PreferencesRepository.setSubtitleEnabled(false);
  sandbox.PreferencesRepository.setPlayerPreference('quality', '480p');
  sandbox.PreferencesRepository.clearLocalViewingData();
  const saved = sandbox.PreferencesRepository.get();
  assert.equal(saved.subtitleLanguage, 'ar');
  assert.equal(saved.subtitleEnabled, false);
  assert.equal(saved.quality, '480p');
});
