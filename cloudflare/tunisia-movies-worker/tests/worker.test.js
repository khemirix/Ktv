import test from 'node:test';
import assert from 'node:assert/strict';

import { handle } from '../src/index.js';
import { signFragmentUrl } from '../src/signing.js';
import { ALLOWED_WATCH_IDS } from '../src/config.js';

const SECRET = 'test-signing-key-with-at-least-16-chars';
const ENV = {
  ALLOWED_ORIGINS: 'https://khemirix.com,https://www.khemirix.com',
  ALLOW_DEV_ORIGINS: 'true',
  FRAGMENT_SIGNING_KEY: SECRET
};
const SITE = 'https://khemirix.com';
const DEV = 'http://localhost:5173';
const CDN_URL = 'https://cdn4.telesco.pe/file/abcdef1234.mp4?token=' + 'A'.repeat(80);

const originalFetch = globalThis.fetch;
const calls = [];

function jsonBody(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

function streamBody(chunks, status, headers) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    }
  });
  return { body, response: new Response(body, { status, headers }) };
}

function stubFetch(handler) {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
}

function request(url, options = {}) {
  return new Request(url, {
    method: options.method || 'GET',
    headers: options.headers || {},
    signal: options.signal
  });
}

test.beforeEach(() => {
  calls.length = 0;
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('catalog allowlist contains all 61 verified watch IDs', () => {
  assert.equal(ALLOWED_WATCH_IDS.length, 61);
  assert.equal(ALLOWED_WATCH_IDS[0], 912);
  assert.equal(ALLOWED_WATCH_IDS[60], 972);
});

test('valid manifest request is streamed with exact body, content type and CORS', async () => {
  const manifest = {
    format: 'fmp4',
    mimeType: 'video/mp4; codecs="avc1.4d401f, mp4a.40.2"',
    duration: 5477.12,
    initUrl: '/api/watch/912/init',
    parts: [{ index: 0, start: 0, duration: 56 }]
  };
  const { body, response } = streamBody([JSON.stringify(manifest)], 200, {
    'Content-Type': 'application/json'
  });
  stubFetch(() => response);

  const res = await handle(request('https://worker.example/watch/912/manifest', {
    headers: { Origin: SITE }
  }), ENV, {});

  assert.equal(res.status, 200);
  assert.equal(res.body, body);
  assert.equal(res.headers.get('access-control-allow-origin'), SITE);
  assert.match(res.headers.get('vary') || '', /Origin/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(await res.text(), JSON.stringify(manifest));
  assert.equal(calls[0].url, 'https://cdn154.thechessroom.site/api/watch/912/manifest');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.cache, 'no-store');
});

test('valid init request passes binary bytes through without buffering', async () => {
  const { body, response } = streamBody(['ftyp', 'moov'], 200, { 'Content-Type': 'video/mp4' });
  stubFetch(() => response);

  const res = await handle(request('https://worker.example/watch/912/init', {
    headers: { Origin: SITE }
  }), ENV, {});

  assert.equal(res.status, 200);
  assert.equal(res.body, body);
  assert.equal(await res.text(), 'ftypmoov');
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(calls[0].url, 'https://cdn154.thechessroom.site/api/watch/912/init');
});

test('valid parts request rewrites only CDN URLs and keeps every other field', async () => {
  const payload = {
    parts: [
      {
        index: 0, url: CDN_URL, payloadOffset: 0, start: 0, duration: 56, seek: true,
        urls: [CDN_URL], size: 3574621
      },
      { index: 1, error: 'No CDN URL was returned.' }
    ]
  };
  stubFetch(() => jsonBody(payload));

  const res = await handle(request('https://worker.example/watch/912/parts?from=0&count=8', {
    headers: { Origin: SITE }
  }), ENV, {});
  const data = await res.json();

  assert.equal(res.status, 200);
  assert.equal(calls[0].url, 'https://cdn154.thechessroom.site/api/watch/912/parts?from=0&count=8');
  assert.equal(data.parts[1].error, 'No CDN URL was returned.');
  assert.equal(data.parts[0].size, 3574621);
  assert.equal(data.parts[0].payloadOffset, 0);

  for (const rewritten of [data.parts[0].url, data.parts[0].urls[0]]) {
    const parsed = new URL(rewritten);
    assert.equal(parsed.origin, 'https://worker.example');
    assert.equal(parsed.pathname, '/watch/912/fragment');
    assert.equal(parsed.searchParams.get('u'), CDN_URL);
    assert.equal(await signFragmentUrl(SECRET, CDN_URL), parsed.searchParams.get('s'));
  }
});

test('signed fragment request streams 206 bytes and forwards a bounded Range', async () => {
  const signature = await signFragmentUrl(SECRET, CDN_URL);
  const { response } = streamBody(['chunk'], 206, {
    'Content-Type': 'video/mp4',
    'Content-Range': 'bytes 1048576-1048580/3574621',
    'Accept-Ranges': 'bytes',
    'Content-Length': '5'
  });
  stubFetch(() => response);

  const url = 'https://worker.example/watch/912/fragment?u=' + encodeURIComponent(CDN_URL)
    + '&s=' + signature;
  const res = await handle(request(url, {
    headers: { Origin: SITE, Range: 'bytes=1048576-' }
  }), ENV, {});

  assert.equal(res.status, 206);
  assert.equal(await res.text(), 'chunk');
  assert.equal(res.headers.get('content-range'), 'bytes 1048576-1048580/3574621');
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('access-control-allow-origin'), SITE);
  assert.equal(calls[0].url, CDN_URL);
  assert.equal(calls[0].init.headers.get('Range'), 'bytes=1048576-');
});

test('OPTIONS preflight is answered for allowed origins and dev origins', async () => {
  for (const origin of [SITE, DEV]) {
    const res = await handle(request('https://worker.example/watch/912/manifest', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'range'
      }
    }), ENV, {});
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('access-control-allow-methods'), 'GET, OPTIONS');
    assert.match(res.headers.get('access-control-allow-headers') || '', /range/);
  }
});

test('health check works and ACAO is never a wildcard', async () => {
  const health = await handle(request('https://worker.example/health'), ENV, {});
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  stubFetch(() => jsonBody({ ok: true }));
  const res = await handle(request('https://worker.example/watch/912/manifest', {
    headers: { Origin: SITE }
  }), ENV, {});
  assert.equal(res.headers.get('access-control-allow-origin'), SITE);
  assert.notEqual(res.headers.get('access-control-allow-origin'), '*');
});

test('unapproved origin is rejected with no ACAO header', async () => {
  let called = false;
  stubFetch(() => { called = true; return jsonBody({}); });
  const res = await handle(request('https://worker.example/watch/912/manifest', {
    headers: { Origin: 'https://evil.example' }
  }), ENV, {});

  assert.equal(res.status, 403);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.equal((await res.json()).error, 'origin_not_allowed');
  assert.equal(called, false);
});

test('arbitrary hosts, URLs and tampered signatures are rejected', async () => {
  let called = false;
  stubFetch(() => { called = true; return jsonBody({}); });

  const badHost = 'https://evil.example/file/abcdef1234.mp4?token=' + 'A'.repeat(80);
  const badSig = await signFragmentUrl(SECRET, CDN_URL);
  const cases = [
    ['https://worker.example/watch/912/fragment?u=' + encodeURIComponent(badHost) + '&s=' + badSig,
      'upstream_host_not_allowed'],
    ['https://worker.example/watch/912/fragment?u=' + encodeURIComponent(CDN_URL) + '&s=' + '0'.repeat(64),
      'invalid_fragment_signature'],
    ['https://worker.example/watch/912/fragment?u=' + encodeURIComponent('file:///etc/passwd') + '&s=' + badSig,
      'upstream_host_not_allowed'],
    ['https://worker.example/watch/912/fragment?u=' + encodeURIComponent(CDN_URL),
      'invalid_fragment_parameters']
  ];
  for (const [url, expected] of cases) {
    const res = await handle(request(url, { headers: { Origin: SITE } }), ENV, {});
    assert.ok(res.status >= 400 && res.status < 500, url);
    assert.equal((await res.json()).error, expected);
  }
  assert.equal(called, false);
});

test('malformed movie IDs, paths, parameters and methods are rejected', async () => {
  const cases = [
    ['https://worker.example/watch/9999/manifest', 'route_not_allowed'],
    ['https://worker.example/watch/912%2f..%2fmanifest/manifest', 'route_not_allowed'],
    ['https://worker.example/watch/abc/manifest', 'route_not_allowed'],
    ['https://worker.example/watch/912/anything', 'route_not_allowed'],
    ['https://worker.example/watch/912/parts?from=x&count=8', 'invalid_parts_parameters'],
    ['https://worker.example/watch/912/parts?from=0&count=9999', 'invalid_parts_parameters'],
    ['https://worker.example/https://evil.example/', 'route_not_allowed']
  ];
  for (const [url, expected] of cases) {
    const res = await handle(request(url, { headers: { Origin: SITE } }), ENV, {});
    const data = await res.json();
    assert.equal(data.error, expected, url);
  }

  const post = await handle(request('https://worker.example/watch/912/manifest', {
    method: 'POST', headers: { Origin: SITE }
  }), ENV, {});
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, OPTIONS');
});

test('upstream 403, 404, 429 and 5xx produce clean errors with CORS', async () => {
  for (const status of [403, 404, 429, 500, 503]) {
    stubFetch(() => jsonBody({ error: 'secret upstream detail' }, status));
    const res = await handle(request('https://worker.example/watch/912/manifest', {
      headers: { Origin: SITE }
    }), ENV, {});
    const data = await res.json();
    assert.equal(res.status, status >= 500 ? 502 : status);
    assert.equal(res.headers.get('access-control-allow-origin'), SITE);
    assert.equal(data.error, 'upstream_error');
    assert.equal(res.headers.get('x-upstream-status'), String(status));
    assert.ok(!JSON.stringify(data).includes('secret upstream detail'));
  }
});

test('upstream network failure produces a generic 502 with CORS', async () => {
  stubFetch(() => { throw new Error('connection to upstream failed'); });
  const res = await handle(request('https://worker.example/watch/912/init', {
    headers: { Origin: SITE }
  }), ENV, {});
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'upstream_unreachable');
  assert.equal(res.headers.get('access-control-allow-origin'), SITE);
});

test('client cancellation is forwarded to the upstream fetch signal', async () => {
  let signal = null;
  stubFetch((url, init) => {
    signal = init.signal;
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
  });

  const controller = new AbortController();
  const pending = handle(request('https://worker.example/watch/912/init', {
    headers: { Origin: SITE }, signal: controller.signal
  }), ENV, {});
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();

  const res = await pending;
  assert.equal(res.status, 499);
  assert.equal(signal.aborted, true);
  assert.equal((await res.json()).error, 'upstream_unreachable');
});

test('missing signing key makes configuration explicit instead of silently bypassing the Worker', async () => {
  let called = false;
  stubFetch(() => { called = true; return jsonBody({ parts: [] }); });
  const res = await handle(request('https://worker.example/watch/912/parts?from=0&count=8', {
    headers: { Origin: SITE }
  }), { ...ENV, FRAGMENT_SIGNING_KEY: '' }, {});
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'worker_not_configured');
  assert.equal(called, false);
});
