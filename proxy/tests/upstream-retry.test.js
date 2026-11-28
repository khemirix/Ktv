'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { loadConfig } = require('../src/config');
const { buildAttemptPlan } = require('../src/stream/upstream');
const { validateUrl } = require('../src/security/validate-url');
const { sendRouteError } = require('../src/middleware/response');
const { proxyError } = require('../src/utils/errors');
const { startProxy, startFallbackServers, apiUrl, json } = require('./helpers');

function listen(server) {
  return new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', function () {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise(function (resolve) {
    if (!server.listening) { resolve(); return; }
    server.close(function () { resolve(); });
  });
}

function tsBytes() {
  var body = Buffer.alloc(400, 0x11);
  for (var i = 0; i < body.length; i += 188) body[i] = 0x47;
  return body;
}

function routeErrorBody(err) {
  var captured = null;
  sendRouteError({
    headersSent: false,
    statusCode: 0,
    setHeader: function () {},
    end: function (text) { captured = JSON.parse(text); }
  }, err);
  return captured.error;
}

async function startFlakyUpstream(failures) {
  var connections = 0;
  var server = http.createServer(function (req, res) {
    connections += 1;
    if (connections <= failures) {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    res.end(tsBytes());
  });
  var port = await listen(server);
  return {
    base: 'http://127.0.0.1:' + port,
    get connections() { return connections; },
    close: function () { return close(server); }
  };
}

test('connection retry config has conservative bounded defaults', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.sameIpRetries, 2);
  assert.equal(cfg.maxConnectionAttempts, 8);
  assert.equal(cfg.retryBackoffMs, 500);
  assert.equal(cfg.dnsReResolveRetries, 1);
  assert.ok(cfg.connectionDeadlineMs >= cfg.connectTimeoutMs);
});

test('connection retry config validates and clamps unsafe values', () => {
  const cfg = loadConfig({
    SAME_IP_RETRIES: '99',
    MAX_CONNECTION_ATTEMPTS: '0',
    RETRY_BACKOFF_MS: '-1',
    DNS_RE_RESOLVE_RETRIES: 'bad'
  });
  assert.equal(cfg.sameIpRetries, 4);
  assert.equal(cfg.maxConnectionAttempts, 8);
  assert.equal(cfg.retryBackoffMs, 500);
  assert.equal(cfg.dnsReResolveRetries, 1);
});

test('attempt plan round-robins addresses before repeating the same IP', () => {
  const addresses = [
    { address: '192.0.2.1', family: 4 },
    { address: '192.0.2.2', family: 4 }
  ];
  const plan = buildAttemptPlan(addresses, 2, 6);
  assert.deepEqual(plan.map(function (item) {
    return item.address.address + ':' + item.retry;
  }), [
    '192.0.2.1:0', '192.0.2.2:0',
    '192.0.2.1:1', '192.0.2.2:1',
    '192.0.2.1:2', '192.0.2.2:2'
  ]);
});

test('attempt plan falls back to safe retry limits and is empty only with no addresses', () => {
  const addresses = [{ address: '93.184.216.34', family: 4 }];
  assert.equal(buildAttemptPlan(addresses, 99, 99).length, 3,
    'out-of-range retry settings fall back to the conservative default');
  assert.equal(buildAttemptPlan(addresses, 2, 999).length, 3,
    'total attempts cannot exceed addresses x (same-IP retries + 1)');
  assert.deepEqual(buildAttemptPlan([], 2, 8), []);
});

test('same-IP retries use fresh sockets and succeed after transient failures', async () => {
  const upstream = await startFlakyUpstream(2);
  const proxy = await startProxy({
    allowPrivate: true,
    requestOptions: {
      addresses: [{ address: '127.0.0.1', family: 4 }],
      maxAddressAttempts: 1,
      sameIpRetries: 2,
      retryBackoffMs: 0,
      dnsReResolveRetries: 0,
      connectTimeoutMs: 800,
      connectionDeadlineMs: 4000
    }
  });
  try {
    const result = await json(apiUrl(proxy.base, '/api/detect', upstream.base + '/stream.ts'));
    assert.equal(result.status, 200);
    assert.equal(upstream.connections, 3, 'two same-IP retries must create fresh sockets');
    assert.equal(result.body.connection.attempts.length, 3);
    assert.equal(result.body.connection.reResolves, 0);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('same-IP retries are bounded and do not loop forever', async () => {
  const pair = await startFallbackServers({ first: 'fail' });
  const proxy = await startProxy({
    allowPrivate: true,
    requestOptions: {
      addresses: [{ address: '127.0.0.1', family: 4 }],
      maxAddressAttempts: 1,
      sameIpRetries: 2,
      retryBackoffMs: 0,
      dnsReResolveRetries: 0,
      connectTimeoutMs: 600,
      connectionDeadlineMs: 4000
    }
  });
  try {
    const result = await json(apiUrl(proxy.base, '/api/detect', pair.base + '/stream.ts'));
    assert.equal(result.status, 502);
    assert.equal(result.body.error.code, 'UPSTREAM_UNREACHABLE');
    assert.equal(pair.first.connections, 3, 'exactly one initial attempt plus two retries');
    assert.equal(result.body.error.diagnostics.attempts.length, 3);
  } finally {
    await proxy.close();
    await pair.close();
  }
});

test('DNS re-resolution is bounded and reports the refresh count', async () => {
  let lookups = 0;
  const proxy = await startProxy({
    allowPrivate: false,
    requestOptions: {
      dnsLookup: async function () {
        lookups += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      dnsRetries: 0,
      dnsTimeoutMs: 500,
      sameIpRetries: 0,
      dnsReResolveRetries: 1,
      retryBackoffMs: 0,
      maxAddressAttempts: 1,
      connectTimeoutMs: 10,
      connectionDeadlineMs: 5000
    }
  });
  try {
    const result = await json(apiUrl(proxy.base, '/api/detect',
      'http://stream.test/stream.ts'));
    assert.equal(result.status, 504);
    assert.equal(lookups, 2, 'one initial lookup plus one bounded re-resolution');
    assert.equal(result.body.error.diagnostics.reResolves, 1);
    assert.equal(result.body.error.code, 'CONNECT_TIMEOUT');
    assert.equal(result.body.error.classifiedCode, 'TCP_CONNECT_TIMEOUT');
  } finally {
    await proxy.close();
  }
});

test('DNS re-resolution can be disabled without changing address fallback', async () => {
  let lookups = 0;
  const proxy = await startProxy({
    allowPrivate: false,
    requestOptions: {
      dnsLookup: async function () {
        lookups += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      dnsRetries: 0,
      dnsTimeoutMs: 500,
      sameIpRetries: 0,
      dnsReResolveRetries: 0,
      maxAddressAttempts: 1,
      connectTimeoutMs: 10,
      connectionDeadlineMs: 5000
    }
  });
  try {
    const result = await json(apiUrl(proxy.base, '/api/detect',
      'http://stream.test/stream.ts'));
    assert.equal(result.status, 504);
    assert.equal(lookups, 1);
    assert.equal(result.body.error.diagnostics.reResolves, 0);
  } finally {
    await proxy.close();
  }
});

test('backoff never pushes a retry past the overall connection deadline', async () => {
  const pair = await startFallbackServers({ first: 'fail' });
  const proxy = await startProxy({
    allowPrivate: true,
    requestOptions: {
      addresses: [{ address: '127.0.0.1', family: 4 }],
      maxAddressAttempts: 1,
      sameIpRetries: 2,
      retryBackoffMs: 5000,
      dnsReResolveRetries: 0,
      connectTimeoutMs: 200,
      connectionDeadlineMs: 450
    }
  });
  try {
    const result = await json(apiUrl(proxy.base, '/api/detect', pair.base + '/stream.ts'));
    assert.equal(result.status, 504);
    assert.equal(result.body.error.code, 'CONNECTION_DEADLINE_EXCEEDED');
    assert.equal(pair.first.connections, 1, 'no second socket after the deadline');
    assert.equal(result.body.error.retryable, false);
    assert.equal(result.body.error.noRetry, true);
  } finally {
    await proxy.close();
    await pair.close();
  }
});

test('permanent URL errors are never marked retryable', async () => {
  const proxy = await startProxy({
    allowPrivate: true,
    requestOptions: { sameIpRetries: 2, dnsReResolveRetries: 1 }
  });
  try {
    const result = await json(apiUrl(proxy.base, '/api/detect', 'file:///etc/passwd'));
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'INVALID_PROTOCOL');
    assert.equal(result.body.error.retryable, false);
  } finally {
    await proxy.close();
  }
});

test('classified retry metadata is exposed safely in error responses', async () => {
  const pair = await startFallbackServers({ first: 'fail' });
  const proxy = await startProxy({
    allowPrivate: true,
    requestOptions: {
      addresses: [{ address: '127.0.0.1', family: 4 }],
      sameIpRetries: 0,
      dnsReResolveRetries: 0,
      connectTimeoutMs: 600,
      connectionDeadlineMs: 3000
    }
  });
  try {
    const result = await json(apiUrl(proxy.base, '/api/detect', pair.base + '/stream.ts'));
    assert.equal(result.status, 502);
    assert.equal(result.body.error.code, 'UPSTREAM_UNREACHABLE');
    assert.equal(typeof result.body.error.classifiedCode, 'string');
    assert.equal(result.body.error.legacyCode, 'UPSTREAM_UNREACHABLE');
    assert.equal(result.body.error.retryable, true);
    assert.equal(result.body.error.noRetry, false);
  } finally {
    await proxy.close();
    await pair.close();
  }
});

test('URL validation DNS_FAILURE is classified retryable end to end', async () => {
  async function dnsFailureLookup() {
    var err = new Error('getaddrinfo ENOTFOUND dns-failure.test');
    err.code = 'ENOTFOUND';
    throw err;
  }

  await assert.rejects(() => validateUrl('http://dns-failure.test/live', {
    allowPrivate: false,
    dnsLookup: dnsFailureLookup,
    dnsRetries: 0
  }), function (err) {
    assert.equal(err.code, 'DNS_FAILURE');
    assert.equal(err.classifiedCode, 'DNS_FAILURE');
    assert.equal(err.legacyCode, 'DNS_FAILURE');
    assert.equal(err.retryable, true);
    assert.ok(!err.noRetry);
    return true;
  });

  const proxy = await startProxy({
    allowPrivate: false,
    requestOptions: { dnsLookup: dnsFailureLookup, dnsRetries: 0 }
  });
  try {
    const result = await json(apiUrl(proxy.base, '/api/detect',
      'http://dns-failure.test/live'));
    assert.equal(result.status, 502);
    assert.equal(result.body.error.code, 'DNS_FAILURE');
    assert.equal(result.body.error.classifiedCode, 'DNS_FAILURE');
    assert.equal(result.body.error.legacyCode, 'DNS_FAILURE');
    assert.equal(result.body.error.retryable, true);
    assert.equal(result.body.error.noRetry, false);
  } finally {
    await proxy.close();
  }
});

test('URL validation DNS_TIMEOUT is classified retryable end to end', async () => {
  function hangingLookup() {
    return new Promise(function () {});
  }
  const dnsOptions = {
    allowPrivate: false,
    dnsLookup: hangingLookup,
    dnsTimeoutMs: 40,
    dnsRetries: 0,
    dnsRetryDelayMs: 0
  };

  await assert.rejects(() => validateUrl('http://dns-timeout.test/live', dnsOptions),
    function (err) {
      assert.equal(err.code, 'DNS_TIMEOUT');
      assert.equal(err.classifiedCode, 'DNS_TIMEOUT');
      assert.equal(err.legacyCode, 'DNS_TIMEOUT');
      assert.equal(err.retryable, true);
      assert.ok(!err.noRetry);
      return true;
    });

  const proxy = await startProxy({
    allowPrivate: false,
    requestOptions: dnsOptions
  });
  try {
    const result = await json(apiUrl(proxy.base, '/api/detect',
      'http://dns-timeout.test/live'));
    assert.equal(result.status, 504);
    assert.equal(result.body.error.code, 'DNS_TIMEOUT');
    assert.equal(result.body.error.classifiedCode, 'DNS_TIMEOUT');
    assert.equal(result.body.error.legacyCode, 'DNS_TIMEOUT');
    assert.equal(result.body.error.retryable, true);
    assert.equal(result.body.error.noRetry, false);
  } finally {
    await proxy.close();
  }
});

test('permanent URL validation errors stay non-retryable in responses', async () => {
  const proxy = await startProxy({ allowPrivate: false });
  try {
    const cases = [
      ['ftp://example.test/live', 400, 'INVALID_PROTOCOL'],
      ['http://user:pass@example.test/live', 400, 'INVALID_URL'],
      ['http://127.0.0.1:8080/live', 403, 'BLOCKED_ADDRESS']
    ];
    for (const [url, status, code] of cases) {
      const result = await json(apiUrl(proxy.base, '/api/detect', url));
      assert.equal(result.status, status, url);
      assert.equal(result.body.error.code, code, url);
      assert.equal(result.body.error.retryable, false, url);
      assert.equal(result.body.error.noRetry, false, url);
    }
  } finally {
    await proxy.close();
  }
});

test('response normalization uses shared retry rules when metadata is omitted', () => {
  const dns = routeErrorBody(proxyError(502, 'DNS_FAILURE', 'dns failed'));
  assert.equal(dns.retryable, true);

  const blocked = routeErrorBody(proxyError(403, 'BLOCKED_ADDRESS', 'blocked'));
  assert.equal(blocked.retryable, false);

  const explicit = proxyError(502, 'DNS_FAILURE', 'dns failed');
  explicit.retryable = false;
  assert.equal(routeErrorBody(explicit).retryable, false);
});
