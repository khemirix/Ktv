'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { startUpstream, startProxy, apiUrl, json } = require('./helpers');

test('detection covers HLS, TS, extensionless TS, MP4, and unsupported data', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy();
  try {
    async function detect(path) {
      return json(apiUrl(proxy.base, '/api/detect', upstream.base + path));
    }

    let r = await detect('/hls/media.m3u8?token=abc');
    assert.equal(r.status, 200);
    assert.equal(r.body.format, 'hls');
    assert.equal(r.body.engine, 'hls.js');
    assert.equal(r.body.confidence, 'high');
    assert.equal(r.body.appearsLive, false);
    assert.equal(r.body.playlist.isMedia, true);
    assert.ok(r.body.playbackUrl.indexOf('/api/stream?url=') !== -1);

    r = await detect('/hls/live.m3u8?token=abc');
    assert.equal(r.body.format, 'hls');
    assert.equal(r.body.appearsLive, true);

    r = await detect('/hls/master.m3u8?token=abc');
    assert.equal(r.body.format, 'hls');
    assert.equal(r.body.playlist.isMaster, true);
    assert.equal(r.body.appearsLive, null);

    r = await detect('/stream.ts');
    assert.equal(r.body.format, 'mpegts');
    assert.equal(r.body.engine, 'mpegts.js');
    assert.equal(r.body.appearsLive, true);

    r = await detect('/extensionless');
    assert.equal(r.body.format, 'mpegts');
    assert.equal(r.body.reason, 'content signature');

    r = await detect('/movie.mp4');
    assert.equal(r.body.format, 'mp4');
    assert.equal(r.body.engine, 'native');
    assert.equal(r.body.appearsLive, false);

    r = await detect('/hls/wrong.m3u8');
    assert.equal(r.body.format, 'hls');
    assert.ok(r.body.diagnostics.some(d => /Content-Type disagrees/.test(d)));

    r = await detect('/hls/incorrect.ts');
    assert.equal(r.body.format, 'mpegts');
    assert.equal(r.body.confidence, 'high');

    r = await detect('/unsupported');
    assert.equal(r.body.format, 'unsupported');
    assert.equal(r.body.engine, 'unknown');
    assert.equal(r.body.proxyStreamingSupported, false);

    const diagnostics = r.body.diagnostics.join(' ');
    assert.ok(!/token|abc|127\.0\.0\.1/.test(diagnostics),
      'diagnostics must not contain URLs or credentials');

    r = await json(apiUrl(proxy.base, '/api/stream/info', upstream.base + '/extensionless'));
    assert.equal(r.status, 200);
    assert.equal(r.body.detectedFormat, 'mpegts');
    assert.equal(r.body.recommendedEngine, 'mpegts.js');
    assert.ok(r.body.rangeSupported === true || r.body.rangeSupported === false);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('detection reports upstream and URL errors safely', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy();
  try {
    let r = await json(apiUrl(proxy.base, '/api/detect', upstream.base + '/error'));
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'UPSTREAM_HTTP_ERROR');
    assert.ok(!JSON.stringify(r.body).includes('127.0.0.1'));

    r = await json(proxy.base + '/api/detect?url=' + encodeURIComponent('ftp://example.test/live'));
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'INVALID_PROTOCOL');

    r = await json(proxy.base + '/api/detect');
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'MISSING_URL');
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('detection uses one bounded ranged GET when the provider supports Range', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy();
  try {
    const r = await json(apiUrl(proxy.base, '/api/detect', upstream.base + '/range'));
    assert.equal(r.status, 200);
    assert.equal(r.body.format, 'mpegts');
    assert.equal(r.body.status, 206);
    assert.equal(r.body.rangeSupported, true);
    assert.equal(r.body.detectedBytes, 100);
    assert.equal(upstream.requests.length, 1, 'no normal-GET fallback for a valid range');
    assert.equal(upstream.headers[0].range, 'bytes=0-65535');
    assert.ok(!r.body.diagnostics.some(d => /normal GET/i.test(d)));
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('detection retries with a normal GET after a confirmed Range rejection', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy();
  try {
    const r = await json(apiUrl(proxy.base, '/api/detect', upstream.base + '/range-416-ok'));
    assert.equal(r.status, 200);
    assert.equal(r.body.format, 'mpegts');
    assert.equal(r.body.status, 200);
    assert.equal(r.body.rangeSupported, false);
    assert.deepEqual(upstream.requests, ['/range-416-ok', '/range-416-ok']);
    assert.equal(upstream.headers[0].range, 'bytes=0-65535');
    assert.equal(upstream.headers[1].range, undefined, 'fallback GET must not send Range');
    assert.ok(r.body.diagnostics.some(d => /unsatisfiable Range.*normal GET/i.test(d)));
    assert.ok(!r.body.diagnostics.join(' ').includes('127.0.0.1'));
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('detection fails safely when the normal GET after a Range rejection also fails', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy();
  try {
    const r = await json(apiUrl(proxy.base, '/api/detect', upstream.base + '/range-416-fails'));
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'UPSTREAM_HTTP_ERROR');
    assert.match(r.body.error.message, /HTTP 404/);
    assert.deepEqual(upstream.requests, ['/range-416-fails', '/range-416-fails']);
    assert.equal(upstream.headers[1].range, undefined);
    assert.ok((r.body.error.diagnostics || []).some(d => /normal GET also failed/i.test(d)));
    assert.ok(!JSON.stringify(r.body).includes('127.0.0.1'));
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('detection does not retry 401, 403, or an unconfirmed 416', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy();
  try {
    for (const path of ['/range-401', '/range-403-blocked', '/range-416-bare']) {
      const before = upstream.requests.length;
      const r = await json(apiUrl(proxy.base, '/api/detect', upstream.base + path));
      assert.equal(r.body.error.code, 'UPSTREAM_HTTP_ERROR', path);
      assert.equal(upstream.requests.length, before + 1, path + ' must not be retried');
      assert.equal(upstream.headers[before].range, 'bytes=0-65535', path);
    }
    assert.ok(!JSON.stringify(upstream.headers).includes('token'), 'no credentials in test diagnostics');
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('detection security blocks never reach the upstream and are never retried', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy({ allowPrivate: false });
  try {
    const r = await json(apiUrl(proxy.base, '/api/detect', upstream.base + '/range-403-blocked'));
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'BLOCKED_ADDRESS');
    assert.equal(upstream.requests.length, 0, 'validation must reject before any connection');
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('detection cancels the normal GET after the bounded prefix and leaves no connection open', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy({ env: { DETECT_MAX_BYTES: '512' } });
  try {
    const r = await json(apiUrl(proxy.base, '/api/detect', upstream.base + '/range-416-live'));
    assert.equal(r.status, 200);
    assert.equal(r.body.format, 'mpegts');
    assert.deepEqual(upstream.requests, ['/range-416-live', '/range-416-live']);
    assert.ok(r.body.detectedBytes >= 512, 'the bounded prefix must be read');
    assert.ok(r.body.detectedBytes < 4096, 'detection must stop near the configured prefix');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(upstream.slowClosed, true, 'the live upstream socket must be destroyed');
    let openSockets = 0;
    upstream.sockets.forEach(function (socket) { if (!socket.destroyed) openSockets += 1; });
    assert.equal(openSockets, 0, 'no upstream connection may remain open');
  } finally {
    await proxy.close();
    await upstream.close();
  }
});
