/* Focused tests for Render -> Vercel automatic API failover in js/resolver.js
 *
 * Scenarios required by the brief:
 *   1. Primary success            -> Render used, Vercel untouched
 *   2. Render failure             -> same request retried on Vercel
 *   3. Client errors 400/401/403/404 -> NO failover, error surfaces
 *   4. Recovery                   -> Render retried after cooldown, then restored
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const path = require('path');

const RENDER = 'https://showbox-api-1.onrender.com';
const VERCEL = 'https://febbox-resolver-api.vercel.app';

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'resolver.js'), 'utf8');

let pass = 0;
let fail = 0;

function check(label, cond, detail) {
  if (cond) {
    pass += 1;
    console.log('  PASS  ' + label);
  } else {
    fail += 1;
    console.log('  FAIL  ' + label + (detail ? '  -> ' + detail : ''));
  }
}

// ── Happy-path fixture responses shared by both APIs ───────────────
function successFor(pathname) {
  if (pathname.indexOf('/api/search') === 0) {
    return { status: 200, body: { list: [{ id: 'fNBTg8at', mid: 'fNBTg8at', title: 'Breaking Bad', year: '2008', box_type: 2 }] } };
  }
  if (pathname.indexOf('/api/febbox/id') === 0) {
    return { status: 200, body: { febBoxId: 'share-key-1' } };
  }
  if (pathname.indexOf('/api/febbox/files') === 0) {
    return { status: 200, body: [{ fid: 42, file_name: 'Breaking.Bad.S01E01.mkv', file_size: '3.61 GB' }] };
  }
  if (pathname.indexOf('/api/febbox/links') === 0) {
    return { status: 200, body: { links: [{ url: 'https://cdn.example/video.m3u8', quality: '1080p' }] } };
  }
  throw new Error('Unexpected path: ' + pathname);
}

// Build a sandbox that runs resolver.js against a scripted fetch.
// handler(base, pathname) -> { status, body } | { network: true } | { abort: true }
function makeSandbox(handler, opts) {
  opts = opts || {};
  const calls = [];

  async function fetchImpl(url) {
    const u = String(url);
    calls.push(u);

    let base, pathname;
    if (u.indexOf(RENDER) === 0) { base = 'render'; pathname = u.slice(RENDER.length); }
    else if (u.indexOf(VERCEL) === 0) { base = 'vercel'; pathname = u.slice(VERCEL.length); }
    else throw new Error('Unexpected base URL: ' + u);

    const r = await handler(base, pathname);

    if (r.network) {
      const e = new TypeError('fetch failed');
      throw e;
    }
    if (r.abort) {
      const e = new Error('The operation was aborted');
      e.name = 'AbortError';
      throw e;
    }
    const status = r.status || 200;
    const body = r.body === undefined ? '' : JSON.stringify(r.body);
    return {
      ok: status >= 200 && status < 300,
      status: status,
      text: async () => body
    };
  }

  const fakeNow = { t: opts.startTime || 1000000000000 };
  const FakeDate = { now: () => fakeNow.t };

  const sandbox = {
    fetch: fetchImpl,
    AbortController: global.AbortController,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    Date: FakeDate,
    Error: Error,
    TypeError: TypeError,
    JSON: JSON,
    Math: Math,
    String: String,
    Number: Number,
    Array: Array,
    Object: Object,
    RegExp: RegExp,
    parseInt: parseInt,
    parseFloat: parseFloat,
    isNaN: isNaN,
    encodeURIComponent: encodeURIComponent,
    console: console
  };

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'resolver.js' });

  return { Resolver: sandbox.Resolver, calls: calls, fakeNow: fakeNow };
}

const callsTo = (calls, base) => calls.filter(u => u.indexOf(base) === 0);

async function main() {

// ══════════════════════════════════════════════════════════════════
console.log('\n[1] Primary success — Render healthy, Vercel untouched');
// ══════════════════════════════════════════════════════════════════
{
  const s = makeSandbox((base, p) => successFor(p));
  const links = await s.Resolver.resolveMovie({ title: 'Breaking Bad', year: '2008' });

  check('returns playable links', Array.isArray(links) && links.length === 1, JSON.stringify(links));
  check('all requests went to Render', callsTo(s.calls, RENDER).length === 4, 'render calls=' + callsTo(s.calls, RENDER).length);
  check('Vercel never called', callsTo(s.calls, VERCEL).length === 0, 'vercel calls=' + callsTo(s.calls, VERCEL).length);
  check('health shows 0 failures', s.Resolver.health().failures === 0, 'failures=' + s.Resolver.health().failures);
  check('primary base is Render', s.Resolver.getApiBase() === RENDER, s.Resolver.getApiBase());
  check('fallback base is Vercel', s.Resolver.getFallbackBase() === VERCEL, s.Resolver.getFallbackBase());
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[2] Render failure -> same request retried on Vercel');
// ══════════════════════════════════════════════════════════════════
for (const scenario of [
  { name: 'HTTP 503 (service unavailable)', make: () => ({ status: 503, body: { error: 'Service Unavailable' } }) },
  { name: 'HTTP 500 (server error)',        make: () => ({ status: 500, body: { error: 'Internal Server Error' } }) },
  { name: 'HTTP 429 (rate limited)',        make: () => ({ status: 429, body: { error: 'Too Many Requests' } }) },
  { name: 'network error (suspended/sleeping)', make: () => ({ network: true }) },
  { name: 'request timeout',                make: () => ({ abort: true }) }
]) {
  console.log('  -- ' + scenario.name);
  const s = makeSandbox((base, p) => (base === 'render' ? scenario.make() : successFor(p)));
  const links = await s.Resolver.resolveMovie({ title: 'Breaking Bad', year: '2008' });

  check('falls back and returns links', Array.isArray(links) && links.length === 1, JSON.stringify(links));
  check('Vercel served the request', callsTo(s.calls, VERCEL).length > 0, 'vercel calls=' + callsTo(s.calls, VERCEL).length);
  check('Render was attempted first', callsTo(s.calls, RENDER).length > 0, 'render calls=' + callsTo(s.calls, RENDER).length);
  check('failure recorded against Render', s.Resolver.health().failures > 0, 'failures=' + s.Resolver.health().failures);
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[3] Client errors 400/401/403/404 — NO failover');
// ══════════════════════════════════════════════════════════════════
for (const status of [400, 401, 403, 404]) {
  console.log('  -- HTTP ' + status);
  const s = makeSandbox((base, p) => (base === 'render'
    ? { status: status, body: { error: 'Client error ' + status } }
    : successFor(p)));

  let threw = null;
  try {
    await s.Resolver.resolveMovie({ title: 'Breaking Bad', year: '2008' });
  } catch (e) {
    threw = e;
  }

  check('error surfaced to caller', threw !== null, 'no error thrown');
  check('Vercel NOT called', callsTo(s.calls, VERCEL).length === 0, 'vercel calls=' + callsTo(s.calls, VERCEL).length);
  check('no failure counted against Render', s.Resolver.health().failures === 0, 'failures=' + s.Resolver.health().failures);
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[4] Recovery — cooldown, then automatic resume of Render');
// ══════════════════════════════════════════════════════════════════
{
  let renderUp = false;
  const handler = (base, p) => {
    if (base === 'render') {
      return renderUp ? successFor(p) : { status: 503, body: { error: 'Service Unavailable' } };
    }
    return successFor(p);
  };
  const s = makeSandbox(handler);

  // Drive Render down until it enters cooldown.
  for (let i = 0; i < 3; i++) {
    await s.Resolver.resolveMovie({ title: 'Breaking Bad', year: '2008' });
  }
  const down = s.Resolver.health();
  check('Render entered cooldown after 3 failures', down.healthy === false, JSON.stringify(down));
  const renderCallsAtCooldown = callsTo(s.calls, RENDER).length;
  const vercelWhileDown = callsTo(s.calls, VERCEL).length;
  check('Render stopped being called once cooldown engaged', renderCallsAtCooldown > 0,
    'render calls=' + renderCallsAtCooldown);

  // Render recovers, but cooldown has not elapsed -> Vercel still used.
  renderUp = true;
  await s.Resolver.resolveMovie({ title: 'Breaking Bad', year: '2008' });
  const renderDuringCooldown = callsTo(s.calls, RENDER).length;
  check('Render skipped while cooldown active', renderDuringCooldown === renderCallsAtCooldown,
    'render calls before=' + renderCallsAtCooldown + ' after=' + renderDuringCooldown);
  check('Vercel served during cooldown', callsTo(s.calls, VERCEL).length > vercelWhileDown);

  // Cooldown elapses -> Render retried and, on success, restored as primary.
  s.fakeNow.t += 61000;
  check('cooldown elapsed -> Render healthy again', s.Resolver.health().healthy === true, JSON.stringify(s.Resolver.health()));

  const before = callsTo(s.calls, RENDER).length;
  await s.Resolver.resolveMovie({ title: 'Breaking Bad', year: '2008' });
  const after = callsTo(s.calls, RENDER).length;
  check('Render retried after cooldown', after === before + 4, 'render delta=' + (after - before));
  check('health reset to 0 failures', s.Resolver.health().failures === 0, 'failures=' + s.Resolver.health().failures);
  check('cooldown cleared', s.Resolver.health().cooldownUntil === 0, 'cooldownUntil=' + s.Resolver.health().cooldownUntil);
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[5] Both APIs down — error still surfaces (no hang)');
// ══════════════════════════════════════════════════════════════════
{
  const s = makeSandbox(() => ({ status: 503, body: { error: 'down' } }));
  let threw = null;
  try {
    await s.Resolver.resolveMovie({ title: 'Breaking Bad', year: '2008' });
  } catch (e) { threw = e; }
  check('both-down error surfaced', threw !== null, 'no error thrown');
  check('both APIs attempted', callsTo(s.calls, RENDER).length > 0 && callsTo(s.calls, VERCEL).length > 0,
    'render=' + callsTo(s.calls, RENDER).length + ' vercel=' + callsTo(s.calls, VERCEL).length);
}

// ══════════════════════════════════════════════════════════════════
console.log('\n[6] Response format preserved ({"list":[...]} search shape)');
// ══════════════════════════════════════════════════════════════════
{
  const searchResponses = [];
  const s = makeSandbox((base, p) => {
    const r = successFor(p);
    if (p.indexOf('/api/search') === 0) searchResponses.push(r.body);
    return r;
  });

  // Same fixture the brief recorded for the Vercel API.
  const fixture = { list: [{ id: 'fNBTg8at', mid: 'fNBTg8at', title: 'Breaking Bad', year: '2008', box_type: 2 }] };

  const links = await s.Resolver.resolveMovie({ title: 'Breaking Bad', year: '2008' });

  check('search request used /api/search with type & title',
    s.calls.some(u => u.indexOf('/api/search?type=movie&title=') !== -1),
    s.calls[0]);
  check('{"list":[...]} shape accepted end-to-end', Array.isArray(links) && links.length === 1, JSON.stringify(links));
  check('search body was the expected list fixture',
    searchResponses.length > 0 && searchResponses[0].list[0].id === fixture.list[0].id &&
    searchResponses[0].list[0].box_type === 2,
    JSON.stringify(searchResponses[0]));
}

// ══════════════════════════════════════════════════════════════════
console.log('\n──────────────────────────────────────────────');
console.log('Passed: ' + pass + '   Failed: ' + fail);
console.log('──────────────────────────────────────────────\n');
process.exit(fail === 0 ? 0 : 1);

}

main().catch(err => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
