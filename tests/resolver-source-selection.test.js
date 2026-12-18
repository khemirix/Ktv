'use strict';

// Regression checks for FebBox source-aware quality discovery.
// Uses the real resolver.js in a VM with mocked fetch (no network / no secrets).
// Run with: node tests/resolver-source-selection.test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'resolver.js'), 'utf8');

function loadResolver(fetchImpl) {
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    AbortController,
    URLSearchParams,
    encodeURIComponent
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'resolver.js' });
  return sandbox.Resolver;
}

function jsonResponse(data, status) {
  var code = (status === undefined || status === null) ? 200 : status;
  return {
    ok: code >= 200 && code < 300,
    status: code,
    text: async () => JSON.stringify(data)
  };
}

function makeFetch(routes) {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    for (const route of routes) {
      const m = String(url).match(route.match);
      if (m) return route.handle(m, String(url));
    }
    return jsonResponse({ error: 'unexpected url ' + url }, 404);
  };
  fn.calls = calls;
  return fn;
}

async function run(name, fn) {
  await fn();
  console.log('PASS ' + name);
}

async function main() {
  // ── Movie: smaller source offers 4K while larger source does not ──
  await run('movie picks source with real 4K/HLS set over larger raw-size source', async () => {
    const fetch = makeFetch([
      { match: /\/api\/search\?/, handle: () => jsonResponse({ list: [{ id: '1EKH32V6', mid: '1EKH32V6', title: 'Ratatouille', year: 2007, box_type: 1 }] }) },
      { match: /\/api\/febbox\/id\?/, handle: () => jsonResponse({ febBoxId: '1EKH32V6' }) },
      { match: /\/api\/febbox\/files\?shareKey=1EKH32V6&parent_id=0/, handle: () => jsonResponse([
        { fid: 100, file_name: 'Ratatouille.2007.1080p.BluRay.mp4', file_size: '2.69 GB', ext: '.mp4', is_dir: 0 },
        { fid: 200, file_name: 'Ratatouille.2007.2160p.UHD.x265.mkv', file_size: '3.39 GB', ext: '.mkv', is_dir: 0 },
        { fid: 300, file_name: 'Ratatouille.2007.2160p.HYBRID.REMUX.mkv', file_size: '40.75 GB', ext: '.mkv', is_dir: 0 }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=1EKH32V6&fid=100/, handle: () => jsonResponse([
        { url: 'https://hls.shegu.net/100/1080.m3u8', quality: '1080p', name: '1080p', size: '2.34 GB', speed: '' },
        { url: 'https://hls.shegu.net/100/720.m3u8', quality: '720p', name: '720p', size: '1.13 GB', speed: '' },
        { url: 'https://hls.shegu.net/100/360.m3u8', quality: '360p', name: '360p', size: '390 MB', speed: '' },
        { url: 'https://usa7.shegu.net/100/org.mp4', quality: 'ORG', name: 'ORG (Original Video File)', size: '2.69 GB', speed: '' }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=1EKH32V6&fid=200/, handle: () => jsonResponse([
        { url: 'https://hls.shegu.net/200/4k.m3u8', quality: '4K', name: '4K', size: '5.49 GB', speed: '' },
        { url: 'https://hls.shegu.net/200/1080.m3u8', quality: '1080p', name: '1080p', size: '2.34 GB', speed: '' },
        { url: 'https://hls.shegu.net/200/720.m3u8', quality: '720p', name: '720p', size: '1.13 GB', speed: '' },
        { url: 'https://hls.shegu.net/200/360.m3u8', quality: '360p', name: '360p', size: '392 MB', speed: '' },
        { url: 'https://usa7.shegu.net/200/org.mp4', quality: 'ORG', name: 'ORG (Original Video File)', size: '3.39 GB', speed: '' }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=1EKH32V6&fid=300/, handle: () => jsonResponse([
        { url: 'https://hls.shegu.net/300/4k.m3u8', quality: '4K', name: '4K', size: '6.39 GB', speed: '' },
        { url: 'https://hls.shegu.net/300/1080.m3u8', quality: '1080p', name: '1080p', size: '1.6 GB', speed: '' },
        { url: 'https://hls.shegu.net/300/720.m3u8', quality: '720p', name: '720p', size: '1.17 GB', speed: '' },
        { url: 'https://hls.shegu.net/300/360.m3u8', quality: '360p', name: '360p', size: '397 MB', speed: '' },
        { url: 'https://usa7.shegu.net/300/org.mkv', quality: 'ORG', name: 'ORG (Original Video File)', size: '40.75 GB', speed: '' }
      ]) },
    ]);
    const Resolver = loadResolver(fetch);
    const links = await Resolver.resolveMovie({ title: 'Ratatouille', year: '2007' });
    const qualities = links.map(l => l.quality);
    // Both 200 and 300 have 4K+1080+720+360+ORG; tie-break should prefer more/valid HLS and then deterministic size/name.
    // 300 has same ranks but larger size (tie-break allows larger); actual pick must be one of the 4K-capable sources, not fid 100.
    assert(qualities.includes('4K'), 'should include real 4K variant');
    assert(qualities.includes('1080p'));
    assert(qualities.includes('720p'));
    assert(qualities.includes('360p'));
    assert(qualities.includes('ORG'));
    assert(!links.some(l => String(l.url).includes('/100/')), 'must not pick the 1080p-only source');
    // no fake qualities
    assert.strictEqual(qualities.filter(q => !['4K','1080p','720p','360p','ORG'].includes(q)).length, 0);
  });

  // ── One source returns 360/720/1080 + ORG ──
  await run('movie exposes all real qualities returned by FebBox for selected source', async () => {
    const fetch = makeFetch([
      { match: /\/api\/search\?/, handle: () => jsonResponse({ list: [{ id: 'S1', mid: 'S1', title: 'Movie', year: 2020, box_type: 1 }] }) },
      { match: /\/api\/febbox\/id\?/, handle: () => jsonResponse({ febBoxId: 'S1' }) },
      { match: /\/api\/febbox\/files\?shareKey=S1&parent_id=0/, handle: () => jsonResponse([
        { fid: 10, file_name: 'Movie.2020.1080p.mp4', file_size: '2.0 GB', ext: '.mp4', is_dir: 0 }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=S1&fid=10/, handle: () => jsonResponse([
        { url: 'https://usa.shegu.net/org.mp4', quality: 'ORG', name: 'ORG (Original Video File)', size: '2.0 GB' },
        { url: 'https://hls.shegu.net/a/1080.m3u8', quality: '1080p', name: '1080p', size: '1.8 GB' },
        { url: 'https://hls.shegu.net/a/720.m3u8', quality: '720p', name: '720p', size: '1.0 GB' },
        { url: 'https://hls.shegu.net/a/360.m3u8', quality: '360p', name: '360p', size: '300 MB' }
      ]) },
    ]);
    const Resolver = loadResolver(fetch);
    const links = await Resolver.resolveMovie({ title: 'Movie', year: '2020' });
    assert.strictEqual(JSON.stringify(links.map(l => l.quality)), JSON.stringify(['ORG', '1080p', '720p', '360p']));
    assert(links.every(l => /^https:\/\/(usa|hls)\.shegu\.net\//.test(l.url)));
  });

  // ── Duplicate URLs deduped ──
  await run('duplicate playback URLs are deduped while preserving first labels', async () => {
    const fetch = makeFetch([
      { match: /\/api\/search\?/, handle: () => jsonResponse({ list: [{ id: 'D1', mid: 'D1', title: 'Dup', year: 2021, box_type: 1 }] }) },
      { match: /\/api\/febbox\/id\?/, handle: () => jsonResponse({ febBoxId: 'D1' }) },
      { match: /\/api\/febbox\/files\?shareKey=D1&parent_id=0/, handle: () => jsonResponse([{ fid: 11, file_name: 'Dup.mp4', file_size: '1 GB', ext: '.mp4', is_dir: 0 }]) },
      { match: /\/api\/febbox\/links\?shareKey=D1&fid=11/, handle: () => jsonResponse([
        { url: 'https://hls.shegu.net/d/720.m3u8', quality: '720p', name: '720p' },
        { url: 'https://hls.shegu.net/d/720.m3u8', quality: '720p duplicate', name: '720p duplicate' },
        { url: 'https://hls.shegu.net/d/360.m3u8', quality: '360p', name: '360p' }
      ]) },
    ]);
    const Resolver = loadResolver(fetch);
    const links = await Resolver.resolveMovie({ title: 'Dup', year: '2021' });
    assert.strictEqual(JSON.stringify(links.map(l => l.url)), JSON.stringify(['https://hls.shegu.net/d/720.m3u8', 'https://hls.shegu.net/d/360.m3u8']));
  });

  // ── Source returning only ORG ──
  await run('source returning only ORG is still usable', async () => {
    const fetch = makeFetch([
      { match: /\/api\/search\?/, handle: () => jsonResponse({ list: [{ id: 'O1', mid: 'O1', title: 'OrgOnly', year: 2022, box_type: 1 }] }) },
      { match: /\/api\/febbox\/id\?/, handle: () => jsonResponse({ febBoxId: 'O1' }) },
      { match: /\/api\/febbox\/files\?shareKey=O1&parent_id=0/, handle: () => jsonResponse([{ fid: 12, file_name: 'OrgOnly.mkv', file_size: '8 GB', ext: '.mkv', is_dir: 0 }]) },
      { match: /\/api\/febbox\/links\?shareKey=O1&fid=12/, handle: () => jsonResponse([
        { url: 'https://usa.shegu.net/org-only.mkv', quality: 'ORG', name: 'ORG (Original Video File)', size: '8 GB' }
      ]) },
    ]);
    const Resolver = loadResolver(fetch);
    const links = await Resolver.resolveMovie({ title: 'OrgOnly', year: '2022' });
    assert.strictEqual(links.length, 1);
    assert.strictEqual(links[0].quality, 'ORG');
  });

  // ── Missing/invalid playback links skipped to next candidate ──
  await run('invalid/empty link results are skipped in favor of usable candidate', async () => {
    const fetch = makeFetch([
      { match: /\/api\/search\?/, handle: () => jsonResponse({ list: [{ id: 'M1', mid: 'M1', title: 'Missing', year: 2023, box_type: 1 }] }) },
      { match: /\/api\/febbox\/id\?/, handle: () => jsonResponse({ febBoxId: 'M1' }) },
      { match: /\/api\/febbox\/files\?shareKey=M1&parent_id=0/, handle: () => jsonResponse([
        { fid: 20, file_name: 'Missing.bad.mp4', file_size: '9 GB', ext: '.mp4', is_dir: 0 },
        { fid: 21, file_name: 'Missing.good.mp4', file_size: '2 GB', ext: '.mp4', is_dir: 0 }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=M1&fid=20/, handle: () => jsonResponse([]) },
      { match: /\/api\/febbox\/links\?shareKey=M1&fid=21/, handle: () => jsonResponse([
        { url: 'https://hls.shegu.net/g/720.m3u8', quality: '720p', name: '720p' },
        { url: 'https://usa.shegu.net/g/org.mp4', quality: 'ORG', name: 'ORG' }
      ]) },
    ]);
    const Resolver = loadResolver(fetch);
    const links = await Resolver.resolveMovie({ title: 'Missing', year: '2023' });
    assert.strictEqual(JSON.stringify(links.map(l => l.quality)), JSON.stringify(['720p', 'ORG']));
    assert(fetch.calls.some(u => u.includes('fid=20')));
    assert(fetch.calls.some(u => u.includes('fid=21')));
  });

  // ── Overlapping quality labels across different sources are not merged ──
  await run('does not merge overlapping quality labels from unrelated sources', async () => {
    const fetch = makeFetch([
      { match: /\/api\/search\?/, handle: () => jsonResponse({ list: [{ id: 'X1', mid: 'X1', title: 'Overlap', year: 2020, box_type: 1 }] }) },
      { match: /\/api\/febbox\/id\?/, handle: () => jsonResponse({ febBoxId: 'X1' }) },
      { match: /\/api\/febbox\/files\?shareKey=X1&parent_id=0/, handle: () => jsonResponse([
        { fid: 30, file_name: 'Overlap.1080p.mp4', file_size: '2 GB', ext: '.mp4', is_dir: 0 },
        { fid: 31, file_name: 'Overlap.1080p.other.mp4', file_size: '1.8 GB', ext: '.mp4', is_dir: 0 }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=X1&fid=30/, handle: () => jsonResponse([
        { url: 'https://hls.shegu.net/30/1080.m3u8', quality: '1080p', name: '1080p' },
        { url: 'https://hls.shegu.net/30/720.m3u8', quality: '720p', name: '720p' },
        { url: 'https://usa.shegu.net/30/org.mp4', quality: 'ORG', name: 'ORG' }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=X1&fid=31/, handle: () => jsonResponse([
        { url: 'https://hls.shegu.net/31/1080.m3u8', quality: '1080p', name: '1080p' },
        { url: 'https://hls.shegu.net/31/360.m3u8', quality: '360p', name: '360p' },
        { url: 'https://usa.shegu.net/31/org.mp4', quality: 'ORG', name: 'ORG' }
      ]) },
    ]);
    const Resolver = loadResolver(fetch);
    const links = await Resolver.resolveMovie({ title: 'Overlap', year: '2020' });
    // must be from exactly one source (fid 30 has 1080+720+ORG, fid 31 has 1080+360+ORG; 30 has better coverage)
    const urls = links.map(l => l.url).join(' ');
    const from30 = urls.includes('/30/');
    const from31 = urls.includes('/31/');
    assert(from30 !== from31, 'links should come from a single selected source');
    assert(from30, 'better-coverage source should be selected');
  });

  // ── TV episode: correct episode selection and source-aware probing ──
  await run('TV resolves correct episode and picks best quality source for that episode only', async () => {
    const fetch = makeFetch([
      { match: /\/api\/search\?/, handle: () => jsonResponse({ list: [{ id: 'TV1', mid: 'TV1', title: 'Show', year: 2024, box_type: 2 }] }) },
      { match: /\/api\/febbox\/id\?/, handle: () => jsonResponse({ febBoxId: 'TV1' }) },
      { match: /\/api\/febbox\/files\?shareKey=TV1&parent_id=0/, handle: () => jsonResponse([
        { fid: 500, file_name: 'Season 1', is_dir: 1 }
      ]) },
      { match: /\/api\/febbox\/files\?shareKey=TV1&parent_id=500/, handle: () => jsonResponse([
        { fid: 501, file_name: 'Show.S01E01.1080p.mp4', file_size: '3 GB', ext: '.mp4', is_dir: 0 },
        { fid: 502, file_name: 'Show.S01E01.2160p.WEB.mkv', file_size: '6 GB', ext: '.mkv', is_dir: 0 },
        { fid: 503, file_name: 'Show.S01E02.2160p.WEB.mkv', file_size: '6 GB', ext: '.mkv', is_dir: 0 }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=TV1&fid=501/, handle: () => jsonResponse([
        { url: 'https://hls.shegu.net/501/1080.m3u8', quality: '1080p', name: '1080p' },
        { url: 'https://hls.shegu.net/501/720.m3u8', quality: '720p', name: '720p' },
        { url: 'https://usa.shegu.net/501/org.mp4', quality: 'ORG', name: 'ORG' }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=TV1&fid=502/, handle: () => jsonResponse([
        { url: 'https://hls.shegu.net/502/4k.m3u8', quality: '4K', name: '4K' },
        { url: 'https://hls.shegu.net/502/1080.m3u8', quality: '1080p', name: '1080p' },
        { url: 'https://hls.shegu.net/502/720.m3u8', quality: '720p', name: '720p' },
        { url: 'https://usa.shegu.net/502/org.mkv', quality: 'ORG', name: 'ORG' }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=TV1&fid=503/, handle: () => jsonResponse([
        { url: 'https://hls.shegu.net/503/4k.m3u8', quality: '4K', name: '4K' }
      ]) },
    ]);
    const Resolver = loadResolver(fetch);
    const links = await Resolver.resolveEpisode({ title: 'Show', year: '2024', season: 1, episode: 1 });
    const qualities = links.map(l => l.quality);
    assert(qualities.includes('4K'), 'should pick 4K-capable E01 source');
    assert(!links.some(l => l.url.includes('/503/')), 'must not select E02 file');
    assert(!links.some(l => l.url.includes('/501/')) || qualities.includes('4K'), 'should prefer richer E01 source');
    assert(links.some(l => l.url.includes('/502/')), 'selected E01 4K source');
  });

  // ── TV: no season match falls back but still only same episode index/explicit match logic preserved ──
  await run('TV does not select a different episode when matching by explicit episode number', async () => {
    const fetch = makeFetch([
      { match: /\/api\/search\?/, handle: () => jsonResponse({ list: [{ id: 'TV2', mid: 'TV2', title: 'Show2', year: 2024, box_type: 2 }] }) },
      { match: /\/api\/febbox\/id\?/, handle: () => jsonResponse({ febBoxId: 'TV2' }) },
      { match: /\/api\/febbox\/files\?shareKey=TV2&parent_id=0/, handle: () => jsonResponse([
        { fid: 600, file_name: 'Show2.S01E01.mkv', file_size: '1 GB', ext: '.mkv', is_dir: 0 },
        { fid: 601, file_name: 'Show2.S01E02.mkv', file_size: '1 GB', ext: '.mkv', is_dir: 0 }
      ]) },
      { match: /\/api\/febbox\/links\?shareKey=TV2&fid=600/, handle: () => jsonResponse([{ url: 'https://hls.shegu.net/600/720.m3u8', quality: '720p', name: '720p' }]) },
      { match: /\/api\/febbox\/links\?shareKey=TV2&fid=601/, handle: () => jsonResponse([{ url: 'https://hls.shegu.net/601/1080.m3u8', quality: '1080p', name: '1080p' }]) },
    ]);
    const Resolver = loadResolver(fetch);
    const links = await Resolver.resolveEpisode({ title: 'Show2', year: '2024', season: 1, episode: 2 });
    assert.strictEqual(JSON.stringify(links.map(l => l.url)), JSON.stringify(['https://hls.shegu.net/601/1080.m3u8']));
  });

  console.log('resolver source-selection tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
