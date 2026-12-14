/* Optional live smoke test.
 *
 * Run with: KTV_LIVE_SMOKE=1 node --test tests/live-smoke.test.js
 * It queries the real TunReplay API through the Worker handler and checks the
 * exact manifest/init/parts protocol. It is skipped by `npm test` so the
 * default suite stays offline and deterministic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handle } from '../src/index.js';
import { signFragmentUrl } from '../src/signing.js';

const LIVE = process.env.KTV_LIVE_SMOKE === '1';
const SECRET = process.env.KTV_TEST_SIGNING_KEY || 'live-smoke-signing-key-at-least-16';
const ENV = {
  ALLOWED_ORIGINS: 'https://khemirix.com',
  ALLOW_DEV_ORIGINS: 'false',
  FRAGMENT_SIGNING_KEY: SECRET
};

function get(path) {
  return handle(new Request('https://worker.example' + path, {
    headers: { Origin: 'https://khemirix.com' }
  }), ENV, {});
}

test('live TunReplay fMP4 protocol through the Worker', { skip: !LIVE }, async () => {
  const manifestRes = await get('/watch/912/manifest');
  assert.equal(manifestRes.status, 200);
  const manifest = await manifestRes.json();
  assert.equal(manifest.format, 'fmp4');
  assert.match(manifest.mimeType, /^video\/mp4/);
  assert.ok(Array.isArray(manifest.parts) && manifest.parts.length > 0);
  assert.equal(manifest.initUrl, '/api/watch/912/init');
  assert.equal(manifestRes.headers.get('access-control-allow-origin'), 'https://khemirix.com');

  const initRes = await get('/watch/912/init');
  assert.equal(initRes.status, 200);
  assert.equal(initRes.headers.get('content-type'), 'video/mp4');
  const init = Buffer.from(await initRes.arrayBuffer());
  assert.equal(init.toString('ascii', 4, 8), 'ftyp');

  const partsRes = await get('/watch/912/parts?from=0&count=2');
  assert.equal(partsRes.status, 200);
  const parts = (await partsRes.json()).parts;
  assert.ok(Array.isArray(parts) && parts.length >= 2);
  assert.equal(parts[0].index, 0);
  assert.equal(parts[0].payloadOffset, 0);
  const rewritten = new URL(parts[0].url);
  assert.equal(rewritten.origin, 'https://worker.example');
  assert.equal(rewritten.pathname, '/watch/912/fragment');
  assert.equal(await signFragmentUrl(SECRET, rewritten.searchParams.get('u')),
    rewritten.searchParams.get('s'));
});
