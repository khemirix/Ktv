/* Local watch progress and history storage.
 *
 * IndexedDB is the primary store. If it is unavailable, blocked, or fails with
 * a quota error, an in-memory fallback keeps the session working. Only an
 * explicit whitelist of fields is persisted: no credentials, signed stream
 * URLs, tokens, FebBox file data, or video files are ever stored here.
 */
var WatchStorage = (function () {
  var DB_NAME = 'khemirix-tv';
  var DB_VERSION = 1;
  var STORE_PROGRESS = 'progress';
  var STORE_HISTORY = 'history';
  var COMPLETION_THRESHOLD = 0.9;

  var memory = { progress: new Map(), history: new Map() };
  var configuredDb = undefined;
  var dbPromise = null;
  var clock = function () { return Date.now(); };
  var listeners = [];

  function clone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function configure(options) {
    options = options || {};
    if (Object.prototype.hasOwnProperty.call(options, 'indexedDB')) configuredDb = options.indexedDB;
    if (typeof options.now === 'function') clock = options.now;
    dbPromise = null;
    return WatchStorage;
  }

  function notify(kind) {
    listeners.slice().forEach(function (fn) {
      try { fn(kind); } catch (e) {}
    });
  }

  function onChange(fn) {
    if (typeof fn !== 'function') return function () {};
    listeners.push(fn);
    return function () {
      listeners = listeners.filter(function (item) { return item !== fn; });
    };
  }

  function globalIndexedDb() {
    try {
      if (typeof indexedDB !== 'undefined' && indexedDB) return indexedDB;
      if (typeof window !== 'undefined' && window && window.indexedDB) return window.indexedDB;
    } catch (e) {}
    return null;
  }

  function openDb() {
    if (configuredDb === null) return Promise.reject(new Error('IndexedDB disabled'));
    if (configuredDb) return Promise.resolve(configuredDb);
    if (dbPromise) return dbPromise;

    var idb = globalIndexedDb();
    if (!idb) return Promise.reject(new Error('IndexedDB unavailable'));

    dbPromise = new Promise(function (resolve, reject) {
      var request;
      try { request = idb.open(DB_NAME, DB_VERSION); }
      catch (e) { reject(e); return; }
      if (!request) { reject(new Error('IndexedDB open failed')); return; }

      request.onupgradeneeded = function () {
        try {
          var db = request.result;
          if (!db.objectStoreNames.contains(STORE_PROGRESS)) {
            db.createObjectStore(STORE_PROGRESS, { keyPath: 'contentId' });
          }
          if (!db.objectStoreNames.contains(STORE_HISTORY)) {
            db.createObjectStore(STORE_HISTORY, { keyPath: 'contentId' });
          }
        } catch (e) {}
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('IndexedDB open failed')); };
      request.onblocked = function () { reject(new Error('IndexedDB blocked')); };
    });

    return dbPromise.catch(function (error) {
      dbPromise = null;
      throw error;
    });
  }

  function idbRun(storeName, mode, buildRequest) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var settled = false;
        var result;
        function finish(error, value) {
          if (settled) return;
          settled = true;
          if (error) reject(error);
          else resolve(value);
        }
        try {
          var tx = db.transaction([storeName], mode);
          var store = tx.objectStore(storeName);
          var request = buildRequest(store);
          if (request && typeof request.then === 'function') {
            request.then(function (value) { result = value; }, finish);
          } else if (request) {
            request.onsuccess = function () { result = request.result; };
            request.onerror = function () {
              finish(request.error || new Error('IndexedDB request failed'));
            };
          }
          tx.oncomplete = function () { finish(null, result); };
          tx.onerror = function () { finish(tx.error || new Error('IndexedDB transaction failed')); };
          tx.onabort = function () { finish(tx.error || new Error('IndexedDB transaction aborted')); };
        } catch (e) {
          finish(e);
        }
      });
    });
  }

  function memoryRun(storeName, run) {
    try { return Promise.resolve(run(memory[storeName])); }
    catch (e) { return Promise.resolve(undefined); }
  }

  function run(storeName, mode, idbRequest, memoryRequest) {
    return idbRun(storeName, mode, idbRequest).catch(function () {
      return memoryRun(storeName, memoryRequest);
    });
  }

  function stableId(value) {
    var id = String(value || '').trim();
    if (/^tmdb:movie:\d+$/i.test(id)) {
      return 'tmdb:movie:' + id.split(':')[2];
    }
    var episode = /^tmdb:tv:(\d+):s(\d+)e(\d+)$/i.exec(id);
    if (episode) {
      return 'tmdb:tv:' + episode[1] + ':s' + Number(episode[2]) + 'e' + Number(episode[3]);
    }
    return '';
  }

  function positiveInt(value) {
    var n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  function safePoster(value) {
    var raw = String(value || '').trim();
    if (!/^(https?:\/\/|\/)/i.test(raw)) return '';
    return raw.split('?')[0].split('#')[0].slice(0, 600);
  }

  function safeText(value, max) {
    return String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max || 160);
  }

  function timestamp(value, fallback) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
    if (typeof value === 'string') {
      var parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return fallback;
  }

  function normalizeRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var contentId = stableId(raw.contentId);
    if (!contentId) return null;

    var parts = contentId.split(':');
    var type = parts[1] === 'tv' ? 'episode' : 'movie';
    var season = 0;
    var episode = 0;
    if (type === 'episode') {
      var match = /:s(\d+)e(\d+)$/.exec(contentId);
      season = match ? Number(match[1]) : positiveInt(raw.season);
      episode = match ? Number(match[2]) : positiveInt(raw.episode);
      if (!season || !episode) return null;
    }

    var position = Number(raw.position);
    var duration = Number(raw.duration);
    if (!Number.isFinite(position) || position < 0) return null;
    if (!Number.isFinite(duration) || duration <= 0) return null;
    if (position > duration + 1) return null;

    var percent = Math.min(1, Math.max(0, position / duration));
    var now = clock();
    var lastWatchedAt = timestamp(raw.lastWatchedAt, now);

    return {
      contentId: contentId,
      type: type,
      tmdbId: parts[2],
      title: safeText(raw.title, 200) || 'Untitled',
      seriesTitle: type === 'episode' ? safeText(raw.seriesTitle || raw.title, 200) : '',
      episodeName: type === 'episode' ? safeText(raw.episodeName, 200) : '',
      year: safeText(raw.year, 10),
      poster: safePoster(raw.poster),
      season: season,
      episode: episode,
      position: Math.min(position, duration),
      duration: duration,
      progress: percent,
      completed: raw.completed === true || percent >= COMPLETION_THRESHOLD,
      lastWatchedAt: lastWatchedAt,
      firstWatchedAt: timestamp(raw.firstWatchedAt, lastWatchedAt),
      version: 1
    };
  }

  function sanitizeStored(raw) {
    var normalized = normalizeRecord(raw);
    if (!normalized) return null;
    // Records written by older builds may contain extra fields. Copy only the
    // versioned whitelist before returning them to the application.
    return normalized;
  }

  function get(storeName, id) {
    var safeId = String(id || '');
    if (!safeId) return Promise.resolve(null);
    return run(storeName, 'readonly',
      function (store) { return store.get(safeId); },
      function (map) { return map.get(safeId) || null; }
    ).then(function (record) { return sanitizeStored(record); });
  }

  function list(storeName) {
    return run(storeName, 'readonly',
      function (store) { return store.getAll(); },
      function (map) { return Array.from(map.values()); }
    ).then(function (rows) {
      return (Array.isArray(rows) ? rows : [])
        .map(sanitizeStored)
        .filter(Boolean)
        .sort(function (a, b) { return b.lastWatchedAt - a.lastWatchedAt; });
    });
  }

  function put(storeName, record) {
    return run(storeName, 'readwrite',
      function (store) { return store.put(record); },
      function (map) { map.set(record.contentId, clone(record)); return record; }
    ).then(function () { notify(storeName); return true; });
  }

  function remove(storeName, id) {
    var safeId = String(id || '');
    if (!safeId) return Promise.resolve(false);
    return run(storeName, 'readwrite',
      function (store) { return store.delete(safeId); },
      function (map) { map.delete(safeId); return true; }
    ).then(function () { notify(storeName); return true; });
  }

  function clear(storeName) {
    return run(storeName, 'readwrite',
      function (store) { return store.clear(); },
      function (map) { map.clear(); return true; }
    ).then(function () { notify(storeName); return true; });
  }

  var WatchProgressRepository = {
    COMPLETION_THRESHOLD: COMPLETION_THRESHOLD,
    save: function (record) {
      var normalized = normalizeRecord(record);
      if (!normalized) return Promise.resolve(false);
      return put(STORE_PROGRESS, normalized).catch(function () { return false; });
    },
    get: function (id) { return get(STORE_PROGRESS, id).catch(function () { return null; }); },
    list: function () { return list(STORE_PROGRESS).catch(function () { return []; }); },
    remove: function (id) { return remove(STORE_PROGRESS, id).catch(function () { return false; }); },
    clear: function () { return clear(STORE_PROGRESS).catch(function () { return false; }); }
  };

  var WatchHistoryRepository = {
    upsert: function (record) {
      var normalized = normalizeRecord(record);
      if (!normalized) return Promise.resolve(false);
      return get(STORE_HISTORY, normalized.contentId).then(function (existing) {
        if (existing && existing.firstWatchedAt) normalized.firstWatchedAt = existing.firstWatchedAt;
        return put(STORE_HISTORY, normalized);
      }).catch(function () { return false; });
    },
    get: function (id) { return get(STORE_HISTORY, id).catch(function () { return null; }); },
    list: function () { return list(STORE_HISTORY).catch(function () { return []; }); },
    remove: function (id) {
      return remove(STORE_HISTORY, id)
        .then(function () { return remove(STORE_PROGRESS, id); })
        .catch(function () { return false; });
    },
    clearAll: function () {
      return clear(STORE_HISTORY)
        .then(function () { return clear(STORE_PROGRESS); })
        .catch(function () { return false; });
    },
    clear: function () { return WatchHistoryRepository.clearAll(); }
  };

  var WatchStorageApi = {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    STORE_PROGRESS: STORE_PROGRESS,
    STORE_HISTORY: STORE_HISTORY,
    COMPLETION_THRESHOLD: COMPLETION_THRESHOLD,
    configure: configure,
    onChange: onChange,
    snapshot: function () {
      return {
        progress: Array.from(memory.progress.values()).map(clone),
        history: Array.from(memory.history.values()).map(clone)
      };
    },
    progress: WatchProgressRepository,
    history: WatchHistoryRepository
  };

  return WatchStorageApi;
})();

var WatchProgressRepository = WatchStorage.progress;
var WatchHistoryRepository = WatchStorage.history;

if (typeof window !== 'undefined' && window) {
  window.WatchStorage = WatchStorage;
  window.WatchProgressRepository = WatchProgressRepository;
  window.WatchHistoryRepository = WatchHistoryRepository;
}
