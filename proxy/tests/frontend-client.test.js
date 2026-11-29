'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const CLIENT = path.resolve(__dirname, '../../js/smart-proxy-client.js');
const PRIMARY = 'https://ktv-nu.vercel.app';
const FALLBACK = 'https://ktv-86d0f.containers.snapdeploy.app';

function loadClient(win) {
  const previousWindow = global.window;
  global.window = win;
  delete require.cache[require.resolve(CLIENT)];
  require(CLIENT);
  const client = win.SmartProxyClient;
  global.window = previousWindow;
  delete require.cache[require.resolve(CLIENT)];
  return client;
}

function jsonResponse(body, status) {
  const code = status || 200;
  return {
    ok: code >= 200 && code < 300,
    status: code,
    headers: { get: name => name.toLowerCase() === 'content-type' ? 'application/json' : null },
    json: async () => body
  };
}

function streamResponse(status, contentType, options) {
  const code = status || 200;
  const opts = options || {};
  const response = {
    ok: code >= 200 && code < 300,
    status: code,
    headers: {
      get: name => name.toLowerCase() === 'content-type'
        ? (contentType || 'video/mp2t') : null
    }
  };
  if (opts.noBody) return response;
  response.body = {
    getReader() {
      return {
        async read() {
          return opts.empty ? { done: true, value: undefined }
            : { done: false, value: new Uint8Array([0x47]) };
        },
        async cancel() {}
      };
    },
    async cancel() {}
  };
  return response;
}

function streamJsonError(body, status) {
  const payload = Buffer.from(JSON.stringify(body));
  return {
    ok: false,
    status,
    headers: {
      get: name => name.toLowerCase() === 'content-type' ? 'application/json' : null
    },
    body: {
      getReader() {
        let done = false;
        return {
          async read() {
            if (done) return { done: true };
            done = true;
            return { done: false, value: payload };
          },
          async cancel() {}
        };
      },
      async cancel() {}
    }
  };
}

function detectedBody(base) {
  return {
    ok: true,
    format: 'mpegts',
    engine: 'mpegts.js',
    playbackUrl: base + '/api/stream?url=abc',
    confidence: 'high',
    reason: 'content signature',
    proxyStreamingSupported: true,
    diagnostics: []
  };
}

test('frontend client is disabled without a configured base URL', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: '' });
  assert.equal(client.isEnabled(''), false);
  assert.equal(client.isEnabled('https://proxy.example/'), true);
  assert.equal(await client.detect('http://example.test/live'), null);
  assert.deepEqual(client.candidateBases({ baseUrl: '' }), []);
});

test('frontend client maps detect API output and verifies the real stream endpoint', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: '' });
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async function (url, init) {
    calls.push({
      url,
      method: (init && init.method) || 'GET',
      headers: (init && init.headers) || {}
    });
    return url.includes('/api/detect')
      ? jsonResponse(detectedBody('https://proxy.example'))
      : streamResponse(200, 'video/mp2t');
  };

  try {
    const result = await client.detect('http://example.test/live?token=secret', {
      baseUrl: 'https://proxy.example/',
      metadata: { format: 'mpegts' }
    });
    const detectCall = calls.find(call => call.url.includes('/api/detect'));
    const streamCall = calls.find(call => call.url.includes('/api/stream'));

    assert.match(result.mediaUrl, /^https:\/\/proxy\.example\/api\/stream\?url=abc&_cb=/);
    assert.equal(result.engine, 'mpegts.js');
    assert.equal(result.via, 'smart-proxy');
    assert.equal(result.originalUrl, 'http://example.test/live?token=secret');
    assert.match(detectCall.url, /^https:\/\/proxy\.example\/api\/detect\?url=/);
    assert.ok(detectCall.url.includes('token%3Dsecret'));
    assert.ok(detectCall.url.includes('format=mpegts'));
    assert.ok(detectCall.url.includes('_cb='), 'detect request bypasses cached wake pages');
    assert.equal(streamCall.method, 'GET', 'stream endpoint uses the playback method');
    assert.equal(streamCall.headers.Range, 'bytes=0-0',
      'verification reads one byte without buffering the live stream');
    assert.equal(result.failoverUsed, false);
  } finally {
    global.fetch = previousFetch;
  }
});

test('ranged GET verification succeeds when a live upstream rejects HEAD', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: '' });
  const previousFetch = global.fetch;
  const calls = [];
  global.fetch = async function (url, init) {
    calls.push({ url, method: (init && init.method) || 'GET', headers: (init && init.headers) || {} });
    if (url.includes('/api/detect')) return jsonResponse(detectedBody('https://proxy.example'));
    // Emulate an upstream that answers playback GET with 206 but would reject HEAD.
    return streamResponse(206, 'video/mp2t');
  };

  try {
    const result = await client.detect('http://example.test/live.ts', {
      baseUrl: 'https://proxy.example',
      retries: 0
    });
    const streamCall = calls.find(call => call.url.includes('/api/stream'));
    assert.equal(streamCall.method, 'GET');
    assert.equal(streamCall.headers.Range, 'bytes=0-0');
    assert.equal(result.engine, 'mpegts.js');
    assert.equal(result.failoverUsed, false);
  } finally {
    global.fetch = previousFetch;
  }
});

test('416 from a range-limited upstream does not trigger proxy failover', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: '' });
  const previousFetch = global.fetch;
  const calls = [];
  global.fetch = async function (url) {
    calls.push(url);
    return url.includes('/api/detect')
      ? jsonResponse(detectedBody('https://proxy.example'))
      : streamResponse(416, 'video/mp2t', { empty: true });
  };

  try {
    const result = await client.detect('http://example.test/live.ts', {
      baseUrl: 'https://proxy.example',
      retries: 0
    });
    assert.equal(result.baseUrl, 'https://proxy.example');
    assert.equal(calls.length, 2, 'a range-only 416 must not contact another proxy');
  } finally {
    global.fetch = previousFetch;
  }
});

test('frontend client surfaces safe proxy errors without failing over for stream-level blocks', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];
  global.fetch = async function (url) {
    calls.push(url);
    return jsonResponse({
      ok: false,
      error: { code: 'BLOCKED_ADDRESS', message: 'The stream host is not allowed.' }
    }, 403);
  };

  try {
    await assert.rejects(
      client.detect('http://example.test/live', {
        baseUrl: PRIMARY,
        fallbackBaseUrl: FALLBACK,
        allowFallback: true,
        retries: 0
      }),
      err => err.code === 'BLOCKED_ADDRESS' &&
        err.message === 'The proxy blocked this stream address for safety.'
    );
    assert.equal(calls.length, 1, 'stream-specific 403 must not trigger fallback');
    assert.ok(calls[0].startsWith(PRIMARY));
  } finally {
    global.fetch = previousFetch;
  }
});

test('frontend client links an external abort signal so channel switches cancel requests', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: '' });
  const previousFetch = global.fetch;
  const controller = new AbortController();
  let usedSignal = null;

  global.fetch = async function (url, init) {
    usedSignal = init.signal;
    await new Promise(function (resolve) { setTimeout(resolve, 20); });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    const pending = client.detect('http://example.test/live.m3u8', {
      baseUrl: 'https://proxy.example',
      signal: controller.signal
    });
    controller.abort();
    await assert.rejects(pending, err => err.code === 'CLIENT_CLOSED');
    assert.ok(usedSignal && usedSignal.aborted,
      'the fetch signal must be aborted with the channel controller');
  } finally {
    global.fetch = previousFetch;
  }
});

test('frontend client retries temporary upstream failures on the same proxy', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: '' });
  const previousFetch = global.fetch;
  const calls = [];
  let detects = 0;

  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) {
      detects += 1;
      if (detects === 1) {
        return jsonResponse({
          ok: false,
          error: { code: 'UPSTREAM_TIMEOUT', message: 'The upstream stream did not respond in time.' }
        }, 504);
      }
      return jsonResponse(detectedBody('https://proxy.example'));
    }
    return streamResponse();
  };

  try {
    const result = await client.detect('http://example.test/live.m3u8', {
      baseUrl: 'https://proxy.example',
      retries: 1
    });
    assert.equal(detects, 2);
    assert.equal(result.engine, 'mpegts.js');
    assert.equal(result.failoverUsed, false);
    assert.ok(calls.every(url => url.startsWith('https://proxy.example')));
  } finally {
    global.fetch = previousFetch;
  }
});

test('classifiedCode is preferred and noRetry blocks both retry and failover', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) {
      return jsonResponse({
        ok: false,
        error: {
          code: 'UPSTREAM_UNREACHABLE',
          classifiedCode: 'AUTH_FAILED',
          legacyCode: 'UPSTREAM_UNREACHABLE',
          status: 401,
          retryable: true,
          noRetry: true,
          message: 'Permanent auth failure.'
        }
      }, 401);
    }
    throw new Error('stream verification must not start for a permanent error');
  };

  try {
    await assert.rejects(client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 1
    }), function (err) {
      assert.equal(err.classifiedCode, 'AUTH_FAILED');
      assert.equal(err.legacyCode, 'UPSTREAM_UNREACHABLE');
      assert.equal(err.noRetry, true);
      return true;
    });
    assert.equal(calls.filter(url => url.includes('/api/detect')).length, 1);
    assert.ok(calls.every(url => url.startsWith(PRIMARY)), 'no fallback for noRetry errors');
  } finally {
    global.fetch = previousFetch;
  }
});

test('explicit retryable:false overrides code- and status-based retry defaults', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: '' });
  const previousFetch = global.fetch;
  let detects = 0;

  global.fetch = async function (url) {
    if (url.includes('/api/detect')) {
      detects += 1;
      return jsonResponse({
        ok: false,
        error: { code: 'UPSTREAM_TIMEOUT', status: 504, retryable: false }
      }, 504);
    }
    throw new Error('stream verification must not start');
  };

  try {
    await assert.rejects(client.detect('http://example.test/live', {
      baseUrl: 'https://proxy.example',
      retries: 2
    }), function (err) {
      assert.equal(err.code, 'UPSTREAM_TIMEOUT');
      assert.equal(err.retryable, false);
      return true;
    });
    assert.equal(detects, 1);
  } finally {
    global.fetch = previousFetch;
  }
});

test('explicit retryable:false prevents failover to the backup proxy', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) {
      return jsonResponse({
        ok: false,
        error: {
          code: 'UPSTREAM_UNREACHABLE',
          classifiedCode: 'TCP_CONNECT_FAILED',
          status: 502,
          retryable: false
        }
      }, 502);
    }
    throw new Error('stream verification must not start');
  };

  try {
    await assert.rejects(client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 1
    }), function (err) {
      assert.equal(err.code, 'UPSTREAM_UNREACHABLE');
      assert.equal(err.classifiedCode, 'TCP_CONNECT_FAILED');
      assert.equal(err.retryable, false);
      return true;
    });
    assert.equal(calls.filter(url => url.includes('/api/detect')).length, 1,
      'no retry or failover after retryable:false');
    assert.ok(calls.length > 0);
    assert.ok(calls.every(url => url.startsWith(PRIMARY)),
      'fallback proxy must never be contacted');
  } finally {
    global.fetch = previousFetch;
  }
});

test('UPSTREAM_UNREACHABLE retries once on the same proxy then falls back once', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];
  let detects = 0;

  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) {
      detects += 1;
      if (detects <= 2) {
        return jsonResponse({
          ok: false,
          error: {
            code: 'UPSTREAM_UNREACHABLE',
            classifiedCode: detects === 1 ? 'TCP_CONNECT_FAILED' : 'TCP_CONNECTION_RESET',
            status: 502,
            retryable: true
          }
        }, 502);
      }
      return jsonResponse(detectedBody(FALLBACK));
    }
    return streamResponse(200, 'video/mp2t');
  };

  try {
    const result = await client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 1
    });
    assert.equal(detects, 3);
    assert.equal(result.failoverUsed, true);
    assert.equal(result.baseUrl, FALLBACK);
    assert.equal(calls.filter(url => url.startsWith(FALLBACK)).length, 2,
      'fallback is contacted only for detect + stream verification');
  } finally {
    global.fetch = previousFetch;
  }
});

test('shared timeout budget stops retries and failover from restarting the clock', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async function (url) {
    calls.push(url);
    return jsonResponse({
      ok: false,
      error: { code: 'UPSTREAM_UNREACHABLE', status: 502 }
    }, 502);
  };

  try {
    await assert.rejects(client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 2,
      timeoutMs: 20
    }), function (err) {
      assert.equal(err.code, 'DETECTION_TIMEOUT');
      assert.equal(err.noRetry, true);
      return true;
    });
    assert.equal(calls.filter(url => url.includes('/api/detect')).length, 1);
    assert.ok(calls.every(url => url.startsWith(PRIMARY)), 'deadline blocks fallback');
  } finally {
    global.fetch = previousFetch;
  }
});

test('Vercel is tried first and SnapDeploy is not contacted on a valid stream', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];
  global.fetch = async function (url) {
    calls.push(url);
    return url.includes('/api/detect')
      ? jsonResponse(detectedBody(PRIMARY))
      : streamResponse(200, 'video/mp2t');
  };

  try {
    const result = await client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 0
    });
    assert.equal(result.baseUrl, PRIMARY);
    assert.equal(result.failoverUsed, false);
    assert.ok(calls.length === 2, 'only detect + stream verification are expected');
    assert.ok(calls.every(url => url.startsWith(PRIMARY)),
      'a valid Vercel stream must never contact SnapDeploy');
  } finally {
    global.fetch = previousFetch;
  }
});

test('detect failure on Vercel automatically retries through SnapDeploy', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];
  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) {
      if (url.startsWith(PRIMARY)) return jsonResponse({ ok: false }, 503);
      return jsonResponse(detectedBody(FALLBACK));
    }
    return streamResponse(200, 'video/mp2t');
  };

  try {
    const result = await client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 0
    });
    assert.equal(result.baseUrl, FALLBACK);
    assert.equal(result.failoverUsed, true);
    assert.ok(result.warnings.some(warning => /backup proxy/i.test(warning)));
    assert.ok(calls.some(url => url.startsWith(PRIMARY) && url.includes('/api/detect')));
    assert.ok(calls.some(url => url.startsWith(FALLBACK) && url.includes('/api/detect')));
    assert.ok(calls.some(url => url.startsWith(FALLBACK) && url.includes('/api/stream')));
  } finally {
    global.fetch = previousFetch;
  }
});

test('failed /api/stream verification on Vercel triggers SnapDeploy once', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];
  global.fetch = async function (url) {
    calls.push(url);
    const isDetect = url.includes('/api/detect');
    if (url.startsWith(PRIMARY)) {
      return isDetect
        ? jsonResponse(detectedBody(PRIMARY))
        : streamResponse(503, 'text/html; charset=utf-8');
    }
    return isDetect
      ? jsonResponse(detectedBody(FALLBACK))
      : streamResponse(200, 'video/mp2t');
  };

  try {
    const result = await client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 0
    });
    assert.equal(result.baseUrl, FALLBACK);
    assert.equal(result.failoverUsed, true);
    assert.equal(calls.filter(url => url.includes('/api/detect')).length, 2);
    assert.equal(calls.filter(url => url.includes('/api/stream')).length, 2);
    assert.ok(calls.every(url => url.startsWith(PRIMARY) || url.startsWith(FALLBACK)));
  } finally {
    global.fetch = previousFetch;
  }
});

test('invalid proxy response also fails over, and both failures produce a useful error', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  let calls = 0;
  global.fetch = async function () {
    calls += 1;
    return calls === 1
      ? jsonResponse({ ok: true, format: 'mpegts' })
      : jsonResponse({ ok: false }, 503);
  };

  try {
    await assert.rejects(
      client.detect('http://example.test/live', {
        baseUrl: PRIMARY,
        fallbackBaseUrl: FALLBACK,
        allowFallback: true,
        retries: 0
      }),
      err => err.code === 'PROXY_UNAVAILABLE' &&
        /Backup proxy also failed/i.test(err.message) &&
        err.triedBases.length === 2
    );
    assert.equal(calls, 2, 'no third proxy or repeated alternation');
  } finally {
    global.fetch = previousFetch;
  }
});

test('explicit SnapDeploy selection never tries Vercel', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: FALLBACK, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];
  global.fetch = async function (url) {
    calls.push(url);
    return jsonResponse({ ok: false }, 503);
  };

  try {
    await assert.rejects(
      client.detect('http://example.test/live', {
        baseUrl: FALLBACK,
        fallbackBaseUrl: FALLBACK,
        allowFallback: false,
        retries: 0
      }),
      err => err.code === 'PROXY_UNAVAILABLE'
    );
    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith(FALLBACK));
  } finally {
    global.fetch = previousFetch;
  }
});

test('classified Vercel DNS_FAILURE falls back to SnapDeploy exactly once', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) {
      if (url.startsWith(PRIMARY)) {
        return jsonResponse({
          ok: false,
          error: {
            code: 'DNS_FAILURE',
            classifiedCode: 'DNS_FAILURE',
            legacyCode: 'DNS_FAILURE',
            retryable: true,
            noRetry: false,
            message: 'The stream host could not be resolved.',
            details: ['Tried 3 DNS lookup attempt(s).']
          }
        }, 502);
      }
      return jsonResponse(detectedBody(FALLBACK));
    }
    return streamResponse(200, 'video/mp2t');
  };

  try {
    const result = await client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 0
    });
    assert.equal(result.baseUrl, FALLBACK);
    assert.equal(result.failoverUsed, true);
    assert.deepEqual(result.triedBases, [PRIMARY, FALLBACK]);
    assert.ok(result.warnings.some(warning => /backup proxy/i.test(warning)));
    assert.equal(calls.filter(url =>
      url.startsWith(PRIMARY) && url.includes('/api/detect')).length, 1);
    assert.equal(calls.filter(url =>
      url.startsWith(FALLBACK) && url.includes('/api/detect')).length, 1,
      'exactly one SnapDeploy detect attempt');
    assert.equal(calls.filter(url => url.includes('/api/stream')).length, 1,
      'only the successful fallback stream is verified');
    assert.ok(calls.some(url => url.startsWith(FALLBACK) && url.includes('/api/stream')));
  } finally {
    global.fetch = previousFetch;
  }
});

test('permanent frontend errors never fall back to SnapDeploy', async () => {
  const cases = [
    {
      name: 'retryable:false',
      error: {
        code: 'DNS_FAILURE', classifiedCode: 'DNS_FAILURE',
        status: 502, retryable: false
      }
    },
    {
      name: 'noRetry:true',
      error: {
        code: 'DNS_FAILURE', classifiedCode: 'DNS_FAILURE',
        status: 502, retryable: true, noRetry: true
      }
    },
    {
      name: 'CLIENT_CLOSED',
      error: { code: 'CLIENT_CLOSED', status: 499 }
    }
  ];

  for (const item of cases) {
    const client = loadClient({
      KTV_SMART_PROXY_URL: PRIMARY,
      KTV_SMART_PROXY_FALLBACK: FALLBACK
    });
    const previousFetch = global.fetch;
    const calls = [];

    global.fetch = async function (url) {
      calls.push(url);
      return jsonResponse({ ok: false, error: item.error }, item.error.status);
    };

    try {
      await assert.rejects(client.detect('http://example.test/live', {
        baseUrl: PRIMARY,
        fallbackBaseUrl: FALLBACK,
        allowFallback: true,
        retries: 1
      }));
      assert.equal(calls.filter(url => url.includes('/api/detect')).length, 1, item.name);
      assert.ok(calls.every(url => url.startsWith(PRIMARY)), item.name);
      assert.equal(calls.some(url => url.includes('/api/stream')), false, item.name);
    } finally {
      global.fetch = previousFetch;
    }
  }
});

test('stream verification checks headers without consuming another media prefix', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: '' });
  const previousFetch = global.fetch;
  let readerRequests = 0;
  let bodyCancels = 0;

  global.fetch = async function (url) {
    if (url.includes('/api/detect')) return jsonResponse(detectedBody('https://proxy.example'));
    const response = streamResponse(206, 'video/mp2t');
    const getReader = response.body.getReader;
    const cancel = response.body.cancel;
    response.body.getReader = function () { readerRequests += 1; return getReader(); };
    response.body.cancel = function () { bodyCancels += 1; return cancel(); };
    return response;
  };

  try {
    const result = await client.detect('http://example.test/live.ts', {
      baseUrl: 'https://proxy.example',
      retries: 0
    });
    assert.equal(result.engine, 'mpegts.js');
    assert.equal(readerRequests, 0, 'detection already supplied the media prefix');
    assert.ok(bodyCancels >= 1, 'the verification response body must be released');
  } finally {
    global.fetch = previousFetch;
  }
});

test('stream verification preserves structured BLOCKED_ADDRESS errors without failover', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) return jsonResponse(detectedBody(PRIMARY));
    return streamJsonError({
      ok: false,
      error: {
        code: 'BLOCKED_ADDRESS',
        classifiedCode: 'BLOCKED_ADDRESS',
        legacyCode: 'BLOCKED_ADDRESS',
        status: 403,
        retryable: false,
        noRetry: true,
        message: 'The stream host is not allowed.',
        details: ['Rejected http://provider.test/live?token=secret']
      }
    }, 403);
  };

  try {
    await assert.rejects(client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 0
    }), function (err) {
      assert.equal(err.code, 'BLOCKED_ADDRESS');
      assert.equal(err.classifiedCode, 'BLOCKED_ADDRESS');
      assert.equal(err.status, 403);
      assert.equal(err.retryable, false);
      assert.equal(err.noRetry, true);
      assert.match(err.message, /The proxy blocked this stream address for safety\./);
      assert.ok(err.details && err.details.length === 1);
      assert.ok(!JSON.stringify(err.details).includes('token=secret'),
        'copied diagnostics must not include credentials');
      return true;
    });
    assert.equal(calls.filter(url => url.includes('/api/detect')).length, 1);
    assert.equal(calls.filter(url => url.includes('/api/stream')).length, 1);
    assert.ok(calls.every(url => url.startsWith(PRIMARY)));
  } finally {
    global.fetch = previousFetch;
  }
});

test('stream verification does not fail over on unstructured 401, 403, or 409', async () => {
  for (const status of [401, 403, 409]) {
    const client = loadClient({
      KTV_SMART_PROXY_URL: PRIMARY,
      KTV_SMART_PROXY_FALLBACK: FALLBACK
    });
    const previousFetch = global.fetch;
    const calls = [];

    global.fetch = async function (url) {
      calls.push(url);
      if (url.includes('/api/detect')) return jsonResponse(detectedBody(PRIMARY));
      return streamResponse(status, 'video/mp2t');
    };

    try {
      await assert.rejects(client.detect('http://example.test/live', {
        baseUrl: PRIMARY,
        fallbackBaseUrl: FALLBACK,
        allowFallback: true,
        retries: 0
      }), function (err) {
        assert.equal(err.code, 'UPSTREAM_HTTP_ERROR', String(status));
        assert.equal(err.status, status);
        assert.equal(err.retryable, false, String(status));
        return true;
      }, String(status));
      assert.equal(calls.length, 2, String(status) + ' must not contact the backup proxy');
      assert.ok(calls.every(url => url.startsWith(PRIMARY)), String(status));
    } finally {
      global.fetch = previousFetch;
    }
  }
});

test('structured 403 with retryable metadata still never retries or fails over', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) return jsonResponse(detectedBody(PRIMARY));
    return streamJsonError({
      ok: false,
      error: {
        code: 'UPSTREAM_HTTP_ERROR',
        classifiedCode: 'UPSTREAM_HTTP_ERROR',
        status: 403,
        retryable: true,
        message: 'The upstream refused this channel.'
      }
    }, 403);
  };

  try {
    await assert.rejects(client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 1
    }), function (err) {
      assert.equal(err.code, 'UPSTREAM_HTTP_ERROR');
      assert.equal(err.status, 403);
      assert.equal(err.retryable, true, 'metadata is preserved but not honoured for 403');
      return true;
    });
    assert.equal(calls.filter(url => url.includes('/api/detect')).length, 1);
    assert.equal(calls.filter(url => url.includes('/api/stream')).length, 1);
    assert.ok(calls.every(url => url.startsWith(PRIMARY)));
  } finally {
    global.fetch = previousFetch;
  }
});

test('structured stream 502 with retryable metadata falls back once', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) {
      return jsonResponse(detectedBody(url.startsWith(PRIMARY) ? PRIMARY : FALLBACK));
    }
    if (url.startsWith(PRIMARY)) {
      return streamJsonError({
        ok: false,
        error: {
          code: 'UPSTREAM_UNREACHABLE',
          classifiedCode: 'TCP_CONNECT_FAILED',
          legacyCode: 'UPSTREAM_UNREACHABLE',
          status: 502,
          retryable: true,
          message: 'The upstream stream refused the connection.'
        }
      }, 502);
    }
    return streamResponse(200, 'video/mp2t');
  };

  try {
    const result = await client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 0
    });
    assert.equal(result.failoverUsed, true);
    assert.equal(result.baseUrl, FALLBACK);
    assert.equal(calls.filter(url => url.includes('/api/stream')).length, 2);
  } finally {
    global.fetch = previousFetch;
  }
});

test('unstructured 502, 503, and 504 stream errors get one bounded failover', async () => {
  for (const status of [502, 503, 504]) {
    const client = loadClient({
      KTV_SMART_PROXY_URL: PRIMARY,
      KTV_SMART_PROXY_FALLBACK: FALLBACK
    });
    const previousFetch = global.fetch;
    const calls = [];

    global.fetch = async function (url) {
      calls.push(url);
      if (url.includes('/api/detect')) {
        return jsonResponse(detectedBody(url.startsWith(PRIMARY) ? PRIMARY : FALLBACK));
      }
      if (url.startsWith(PRIMARY)) return streamResponse(status, 'video/mp2t');
      return streamResponse(200, 'video/mp2t');
    };

    try {
      const result = await client.detect('http://example.test/live', {
        baseUrl: PRIMARY,
        fallbackBaseUrl: FALLBACK,
        allowFallback: true,
        retries: 0
      });
      assert.equal(result.failoverUsed, true, String(status));
      assert.equal(calls.filter(url => url.includes('/api/stream')).length, 2, String(status));
    } finally {
      global.fetch = previousFetch;
    }
  }
});

test('structured stream 503 with retryable:false never fails over', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) return jsonResponse(detectedBody(PRIMARY));
    return streamJsonError({
      ok: false,
      error: {
        code: 'UPSTREAM_UNREACHABLE',
        classifiedCode: 'TCP_CONNECT_FAILED',
        status: 503,
        retryable: false,
        message: 'The proxy is intentionally unavailable.'
      }
    }, 503);
  };

  try {
    await assert.rejects(client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 0
    }), function (err) {
      assert.equal(err.classifiedCode, 'TCP_CONNECT_FAILED');
      assert.equal(err.status, 503);
      assert.equal(err.retryable, false);
      return true;
    });
    assert.equal(calls.length, 2);
    assert.ok(calls.every(url => url.startsWith(PRIMARY)));
  } finally {
    global.fetch = previousFetch;
  }
});

test('network failure during stream verification can use the backup proxy once', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const calls = [];

  global.fetch = async function (url) {
    calls.push(url);
    if (url.includes('/api/detect')) {
      return jsonResponse(detectedBody(url.startsWith(PRIMARY) ? PRIMARY : FALLBACK));
    }
    if (url.startsWith(PRIMARY)) throw new TypeError('fetch failed');
    return streamResponse(200, 'video/mp2t');
  };

  try {
    const result = await client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 0
    });
    assert.equal(result.failoverUsed, true);
    assert.equal(result.baseUrl, FALLBACK);
    assert.equal(calls.filter(url => url.includes('/api/stream')).length, 2);
  } finally {
    global.fetch = previousFetch;
  }
});

test('user cancellation during stream verification never triggers backup failover', async () => {
  const client = loadClient({ KTV_SMART_PROXY_URL: PRIMARY, KTV_SMART_PROXY_FALLBACK: FALLBACK });
  const previousFetch = global.fetch;
  const controller = new AbortController();
  const calls = [];
  let streamSignal = null;

  global.fetch = async function (url, init) {
    calls.push(url);
    if (url.includes('/api/detect')) return jsonResponse(detectedBody(PRIMARY));
    streamSignal = init.signal;
    await new Promise(resolve => setTimeout(resolve, 50));
    return streamResponse(200, 'video/mp2t');
  };

  try {
    const pending = client.detect('http://example.test/live', {
      baseUrl: PRIMARY,
      fallbackBaseUrl: FALLBACK,
      allowFallback: true,
      retries: 0,
      signal: controller.signal
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    controller.abort();
    await assert.rejects(pending, err => err.code === 'CLIENT_CLOSED');
    assert.ok(streamSignal && streamSignal.aborted, 'verification fetch must be aborted');
    assert.ok(calls.every(url => url.startsWith(PRIMARY)), 'backup proxy must not be contacted');
    assert.equal(calls.some(url => url.startsWith(FALLBACK)), false);
  } finally {
    global.fetch = previousFetch;
  }
});

test('primary and fallback proxies use the same frontend error classification', async () => {
  for (const base of [PRIMARY, FALLBACK]) {
    const client = loadClient({
      KTV_SMART_PROXY_URL: PRIMARY,
      KTV_SMART_PROXY_FALLBACK: FALLBACK
    });
    const previousFetch = global.fetch;
    const calls = [];

    global.fetch = async function (url) {
      calls.push(url);
      if (url.includes('/api/detect')) return jsonResponse(detectedBody(base));
      return streamJsonError({
        ok: false,
        error: {
          code: 'BLOCKED_ADDRESS',
          classifiedCode: 'BLOCKED_ADDRESS',
          status: 403,
          retryable: false,
          noRetry: true,
          message: 'The stream host is not allowed.'
        }
      }, 403);
    };

    try {
      await assert.rejects(client.detect('http://example.test/live', {
        baseUrl: base,
        fallbackBaseUrl: FALLBACK,
        allowFallback: false,
        retries: 0
      }), function (err) {
        assert.equal(err.code, 'BLOCKED_ADDRESS', base);
        assert.equal(err.status, 403, base);
        assert.equal(err.retryable, false, base);
        return true;
      }, base);
      assert.equal(calls.length, 2, base);
      assert.ok(calls.every(url => url.startsWith(base)), base);
    } finally {
      global.fetch = previousFetch;
    }
  }
});
