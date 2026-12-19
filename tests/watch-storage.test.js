// WatchProgressRepository / WatchHistoryRepository tests over a fake IndexedDB,
// plus the in-memory fallback used when IndexedDB is unavailable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'watch-storage.js'), 'utf8');

function makeFakeDb() {
  const stores = { progress: new Map(), history: new Map() };
  function scheduleReq(fn) {
    const req = {};
    Promise.resolve().then(() => {
      req.result = fn();
      if (typeof req.onsuccess === 'function') req.onsuccess();
    });
    return req;
  }
  const db = {
    objectStoreNames: { contains: (name) => Object.prototype.hasOwnProperty.call(stores, name) },
    createObjectStore(name) { stores[name] = new Map(); return { keyPath: 'contentId' }; },
    transaction(names, mode) {
      const tx = { error: null, mode };
      tx.objectStore = (name) => {
        const map = stores[name];
        return {
          put: (rec) => scheduleReq(() => {
            map.set(rec.contentId, JSON.parse(JSON.stringify(rec)));
            return rec.contentId;
          }),
          get: (id) => scheduleReq(() => (map.has(id) ? JSON.parse(JSON.stringify(map.get(id))) : null)),
          delete: (id) => scheduleReq(() => { map.delete(id); return undefined; }),
          clear: () => scheduleReq(() => { map.clear(); return undefined; }),
          getAll: () => scheduleReq(() => Array.from(map.values()).map((r) => JSON.parse(JSON.stringify(r))))
        };
      };
      Promise.resolve().then(() => Promise.resolve()).then(() => {
        if (typeof tx.oncomplete === 'function') tx.oncomplete();
      });
      return tx;
    }
  };
  return { db, stores };
}

function createContext(options) {
  options = options || {};
  const fake = makeFakeDb();
  let now = 1700000000000;
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    Map, Promise, Date, Number, Object, Array, String, JSON, Math,
    indexedDB: null,
    window: {
      indexedDB: options.noIdb ? null : {
        open() {
          const req = {};
          Promise.resolve().then(() => {
            req.result = fake.db;
            if (typeof req.onsuccess === 'function') req.onsuccess();
          });
          return req;
        }
      }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'watch-storage.js' });
  sandbox.WatchStorage.configure({
    indexedDB: options.noIdb ? null : fake.db,
    now: () => now
  });
  return {
    sandbox,
    stores: fake.stores,
    advance(ms) { now += ms; },
    now() { return now; }
  };
}

function record(patch) {
  return Object.assign({
    contentId: 'tmdb:movie:603',
    type: 'movie',
    tmdbId: '603',
    title: 'The Matrix',
    year: '1999',
    poster: 'https://example.com/poster.jpg?q=secret#frag',
    position: 1200,
    duration: 3600,
    completed: false
  }, patch || {});
}

test('progress round-trips with stable id, metadata, percent and timestamps', async () => {
  const ctx = createContext();
  const saved = await ctx.sandbox.WatchProgressRepository.save(record());
  assert.equal(saved, true);
  const got = await ctx.sandbox.WatchProgressRepository.get('tmdb:movie:603');
  assert.equal(got.contentId, 'tmdb:movie:603');
  assert.equal(got.type, 'movie');
  assert.equal(got.title, 'The Matrix');
  assert.equal(got.poster, 'https://example.com/poster.jpg', 'signed query/hash stripped from poster');
  assert.equal(got.position, 1200);
  assert.equal(got.duration, 3600);
  assert.equal(got.progress, 1200 / 3600);
  assert.equal(got.completed, false);
  assert.equal(got.lastWatchedAt, ctx.now());
  assert.equal(got.version, 1);
});

test('no credentials, signed URLs, or video files are persisted', async () => {
  const ctx = createContext();
  await ctx.sandbox.WatchProgressRepository.save(record({
    url: 'https://signed.example/stream?token=secret',
    signedUrl: 'https://signed.example/stream?sig=abc',
    cookie: 'session=123',
    password: 'hunter2',
    file: 'movie.mkv'
  }));
  const raw = ctx.stores.progress.get('tmdb:movie:603');
  assert.equal(raw.url, undefined);
  assert.equal(raw.signedUrl, undefined);
  assert.equal(raw.cookie, undefined);
  assert.equal(raw.password, undefined);
  assert.equal(raw.file, undefined);
  assert.ok(!JSON.stringify(raw).includes('secret'));
  assert.ok(!JSON.stringify(raw).includes('hunter2'));
});

test('history upsert deduplicates, refreshes last-watched, preserves first-watched', async () => {
  const ctx = createContext();
  const history = ctx.sandbox.WatchHistoryRepository;
  await history.upsert(record({ position: 600 }));
  const first = await history.get('tmdb:movie:603');
  ctx.advance(60000);
  await history.upsert(record({ position: 1800, title: 'The Matrix (renamed)' }));
  const rows = await history.list();
  assert.equal(rows.length, 1, 'one entry per stable content id');
  assert.equal(rows[0].lastWatchedAt, ctx.now());
  assert.equal(rows[0].firstWatchedAt, first.firstWatchedAt);
  assert.equal(rows[0].position, 1800);
  assert.equal(rows[0].title, 'The Matrix (renamed)');
});

test('90% threshold marks completion; completed items are excluded from continue list', async () => {
  const ctx = createContext();
  const progress = ctx.sandbox.WatchProgressRepository;
  await progress.save(record({ contentId: 'tmdb:movie:1', position: 100, duration: 1000 }));
  await progress.save(record({ contentId: 'tmdb:movie:2', position: 900, duration: 1000 }));
  await progress.save(record({ contentId: 'tmdb:movie:3', position: 999, duration: 1000 }));

  const all = await progress.list();
  const byId = Object.fromEntries(all.map((r) => [r.contentId, r]));
  assert.equal(byId['tmdb:movie:1'].completed, false);
  assert.equal(byId['tmdb:movie:2'].completed, true, 'exactly 90% completes');
  assert.equal(byId['tmdb:movie:3'].completed, true);
  const unfinished = all.filter((r) => !r.completed && r.progress > 0.002);
  assert.deepEqual(unfinished.map((r) => r.contentId), ['tmdb:movie:1']);
});

test('remove from Continue Watching keeps history; full remove and clear remove both', async () => {
  const ctx = createContext();
  const { WatchProgressRepository: progress, WatchHistoryRepository: history } = ctx.sandbox;
  await progress.save(record());
  await history.upsert(record());

  await progress.remove('tmdb:movie:603');
  assert.equal(await progress.get('tmdb:movie:603'), null);
  assert.ok(await history.get('tmdb:movie:603'), 'history survives removing progress');

  await history.upsert(record());
  await progress.save(record());
  await history.remove('tmdb:movie:603');
  assert.equal(await history.get('tmdb:movie:603'), null);
  assert.equal(await progress.get('tmdb:movie:603'), null, 'full remove clears both stores');

  await progress.save(record());
  await history.upsert(record());
  await history.clearAll();
  assert.deepEqual(await progress.list(), []);
  assert.deepEqual(await history.list(), []);
});

test('corrupt and invalid records are dropped without throwing', async () => {
  const ctx = createContext();
  ctx.stores.progress.set('tmdb:movie:999001', record({ contentId: 'tmdb:movie:999001' }));
  ctx.stores.progress.set('bad-key', { contentId: 'not-a-stable-id', title: 'x', position: 1, duration: 2 });
  ctx.stores.progress.set('tmdb:movie:999002', record({ contentId: 'tmdb:movie:999002', position: -10 }));
  ctx.stores.progress.set('tmdb:movie:999003', record({ contentId: 'tmdb:movie:999003', duration: 0 }));
  ctx.stores.progress.set('tmdb:movie:999004', record({ contentId: 'tmdb:movie:999004', position: 5000, duration: 100 }));
  const rows = await ctx.sandbox.WatchProgressRepository.list();
  assert.deepEqual(rows.map((r) => r.contentId), ['tmdb:movie:999001']);
  assert.equal(await ctx.sandbox.WatchProgressRepository.save({ contentId: 'junk' }), false);
});

test('episode ids are canonicalized so S01E4 and s1e04 dedupe', async () => {
  const ctx = createContext();
  const history = ctx.sandbox.WatchHistoryRepository;
  await history.upsert(record({ contentId: 'tmdb:tv:1668:s01e04', type: 'episode', title: 'Friends S01E04', season: 1, episode: 4 }));
  await history.upsert(record({ contentId: 'tmdb:tv:1668:s1e4', type: 'episode', title: 'Friends S01E04', season: 1, episode: 4 }));
  const rows = await history.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].contentId, 'tmdb:tv:1668:s1e4');
  assert.equal(rows[0].type, 'episode');
  assert.equal(rows[0].season, 1);
  assert.equal(rows[0].episode, 4);
});

test('IndexedDB unavailable falls back to in-memory storage without blocking', async () => {
  const ctx = createContext({ noIdb: true });
  const { WatchProgressRepository: progress, WatchHistoryRepository: history } = ctx.sandbox;
  assert.equal(await progress.save(record()), true);
  const got = await progress.get('tmdb:movie:603');
  assert.equal(got.position, 1200);
  assert.equal(await history.upsert(record()), true);
  assert.equal((await history.list()).length, 1);
});

test('change notifications fire on save, remove and clear', async () => {
  const ctx = createContext();
  const kinds = [];
  ctx.sandbox.WatchStorage.onChange((kind) => kinds.push(kind));
  await ctx.sandbox.WatchProgressRepository.save(record());
  await ctx.sandbox.WatchHistoryRepository.upsert(record());
  await ctx.sandbox.WatchProgressRepository.remove('tmdb:movie:603');
  await ctx.sandbox.WatchHistoryRepository.clearAll();
  assert.deepEqual(kinds.slice(0, 3), ['progress', 'history', 'progress']);
  assert.ok(kinds.length >= 5);
});
