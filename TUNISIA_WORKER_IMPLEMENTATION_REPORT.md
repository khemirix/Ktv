# Tunisia Movies Worker Implementation Report

## Git state verified before work

- Repository: `https://github.com/khemirix/Ktv.git`
- Branch checked out and verified: `main-ktv`
- HEAD found: `da110df9d7bb1ff3eef5b3a2f67c364452a49963`
  (`docs: add Tunisia Movies implementation report`)
- Existing implementation commits verified present in `origin/main-ktv`:
  - `fec7dd319d5dfe672f5b592272bb1cdb7b8013e7` (Tunisia Movies implementation)
  - `da110df9d7bb1ff3eef5b3a2f67c364452a49963` (implementation report)
- Checkpoint verified intact and **not recreated or overwritten**:
  - `checkpoint/before-tunisia-movies` → `304887a24428c5841669c288af3175932f04d7ab`
  - tag `before-tunisia-movies` / baseline → `0b12542457d610dca81a38ed0ed21b4212879f33`
- Working tree was clean (`git status --porcelain` empty) before edits; no
  unrelated user changes were present or discarded.
- `ROLLBACK_TUNISIA_MOVIES.md` does not exist in this repository; the rollback
  instructions are in `TUNISIA_MOVIES_IMPLEMENTATION_REPORT.md`.

## Existing architecture discovered

- Catalog: `data/tunisia-movies.json`, 61 entries, IDs 1–61, stream IDs
  912–972 at `https://cdn154.thechessroom.site/watch/{id}`. Catalog metadata
  was **not** changed.
- UI/TMDB: `js/tunisia.js` loads the catalog and enriches it at runtime;
  `js/app.js` wires the Tunisia tab and swaps `window.MediaPlayer` only while
  a Tunisia title is open (`Tunisia.beginPlayback()` / `endPlayback()`).
- MSE player: `js/tunisia-mse.js` requests:
  - `GET https://cdn154.thechessroom.site/api/watch/{id}/manifest`
  - `GET .../init`
  - `GET .../parts?from=N&count=8`
  - `GET .../decryption-key` only for non-fMP4 payloads
  - fragment bytes by absolute CDN URL with optional `Range` header
- Verified live on 2026-12-14:
  - manifest for 912: `format: fmp4`, MIME
    `video/mp4; codecs="avc1.4d401f, mp4a.40.2"`, 301 parts,
    `initUrl: "/api/watch/912/init"` (relative, no absolute CDN URL).
  - parts response: `parts[].url` is
    `https://cdn4.telesco.pe/file/<10-hex>.mp4?token=<opaque>`,
    `payloadOffset: 0`; no alternate `urls[]` array or non-zero offset was
    observed across 61 catalog IDs (sample: groups 0 and 100 for each).
  - init segment starts with `ftyp`; fragments start with `moof`.
  - `decryption-key` returns 404 `{"error":"Decryption key not configured"}`.
  - TunReplay API sends **no** `Access-Control-Allow-Origin` for
    `https://khemirix.com` / `https://www.khemirix.com`, and returns 403 to
    `OPTIONS` from those origins. This is the exact production failure.
  - The fragment CDN sends `Access-Control-Allow-Origin: *`,
    `Accept-Ranges: bytes`, exposes `Content-Range` and returns 206 for ranges.
  - A `Python-urllib/3.x` User-Agent gets 403 from the TunReplay API, while
    ordinary clients and a truthful Worker UA
    (`ktv-tunisia-movies-worker/1.0 (+https://khemirix.com)`) get 200. No
    anti-bot/auth mechanism was bypassed; the Worker uses an honest UA.

## Worker architecture

Dedicated, independent project: `cloudflare/tunisia-movies-worker/`.

```
Khemirix TV browser
  → Cloudflare Worker (CORS + strict validation + signed fragment URLs)
  → TunReplay API (manifest/init/parts/decryption-key)
  → TunReplay fragment CDN (cdn4.telesco.pe)
  → streamed Response.body back to the browser MSE adapter
```

- Stateless: no KV, Durable Objects, R2, D1, queues or other bindings.
- No dependency on the existing Live TV proxy (`proxy/`) or its configuration.
- Each visitor makes their own requests; no movie is downloaded or stored in
  the Worker. Media responses are returned as `ReadableStream` bodies.

### Files added

- `cloudflare/tunisia-movies-worker/src/index.js` — routing, error mapping,
  JSON parts rewriting, CORS-aware responses.
- `cloudflare/tunisia-movies-worker/src/config.js` — verified upstream host,
  61-Watch-ID allowlist, endpoint allowlist, origin defaults, bounds.
- `cloudflare/tunisia-movies-worker/src/cors.js` — strict origin checks,
  preflight, CORS on success and error responses.
- `cloudflare/tunisia-movies-worker/src/signing.js` — HMAC-SHA256 signing and
  constant-time verification of rewritten fragment URLs.
- `cloudflare/tunisia-movies-worker/src/upstream.js` — streaming upstream
  fetch, header filtering, `Range` forwarding, client-abort propagation.
- `cloudflare/tunisia-movies-worker/src/validation.js` — route/ID/parameter/
  fragment-URL/range validation.
- `cloudflare/tunisia-movies-worker/tests/worker.test.js` — 15 deterministic
  tests (one optional live test skipped by default).
- `cloudflare/tunisia-movies-worker/tests/live-smoke.test.js` — optional live
  protocol check (`KTV_LIVE_SMOKE=1`), passed against the real API.
- `cloudflare/tunisia-movies-worker/wrangler.toml`, `package.json`,
  `package-lock.json`, `README.md`, `.dev.vars.example`, `.gitignore`.

### Files changed (Tunisia-only)

- `js/tunisia-worker-config.js` (new): resolves the optional Worker URL from
  query/global/meta; no hardcoded URL.
- `js/tunisia-mse.js`: uses the configured Worker base as the API root;
  maps upstream HTTP statuses to useful messages; always exposes the source
  player URL on fatal Tunisia errors.
- `js/app.js`: adds a clickable source-player fallback link to the error panel
  **only** while a Tunisia title is active.
- `index.html`: one script tag to load `js/tunisia-worker-config.js` before
  `js/tunisia-mse.js`. No layout/visual change.

Unchanged: `data/tunisia-movies.json`, `js/tunisia.js`, `js/tmdb.js`,
Live TV player/API/proxy/provider/config, existing Movies/Series playback,
`index1.html`, `player.html`, `tv.html`, `proxy/**`, `tunreplay-vlc-player`.

## Exact upstream endpoints used

| Worker path | TunReplay/CDN request |
| --- | --- |
| `GET /watch/{watchId}/manifest` | `GET https://cdn154.thechessroom.site/api/watch/{watchId}/manifest` |
| `GET /watch/{watchId}/init` | `GET https://cdn154.thechessroom.site/api/watch/{watchId}/init` |
| `GET /watch/{watchId}/parts?from=N&count=C` | `GET https://cdn154.thechessroom.site/api/watch/{watchId}/parts?from=N&count=C` |
| `GET /watch/{watchId}/decryption-key` | `GET https://cdn154.thechessroom.site/api/watch/{watchId}/decryption-key` |
| `GET /watch/{watchId}/fragment?u=…&s=…` | `GET <signed https://cdn4.telesco.pe/file/<hash>.mp4?token=…>` |

The manifest is passed through unchanged (its `initUrl`/`partsUrl` are
relative and already resolve against the Worker API root). In the parts
response only `url`/`urls[]` values that pass strict CDN validation are
rewritten to signed Worker fragment URLs; `payloadOffset`, indices, timing,
errors and all unknown fields are preserved.

## Security restrictions

- Allowed origins: `https://khemirix.com`, `https://www.khemirix.com`; loopback
  HTTP origins only with `ALLOW_DEV_ORIGINS=true`. Never `*`.
- `GET` and `OPTIONS` only; 405 otherwise. Preflight allows `accept`,
  `content-type`, `range` and returns 204 with ACAO for allowed origins.
- Disallowed origins get 403 with no ACAO header.
- Only the 61 catalog watch IDs (912–972) are accepted. `from` is 0–100000,
  `count` is 1–64. `Range` must be a simple bounded byte range.
- Upstream API host is fixed. Fragment URLs must be HTTPS on the verified
  `cdn4.telesco.pe` host, `/file/<hex>.mp4`, only a `token` query parameter,
  and must carry a valid HMAC signature issued by this Worker. Arbitrary
  external URLs, path traversal and token tampering are rejected.
- Redirects disabled; no caching of tokenized responses (`Cache-Control:
  no-store`, `CDN-Cache-Control: no-store`); no secrets in frontend JS; no
  content/header logging; no DRM, auth, paywall or anti-bot bypass.

## Streaming implementation

- Small JSON/init responses are proxied normally. Fragment responses use
  `new Response(upstream.body, …)` with the original status (including 206),
  `Content-Type`, `Content-Length`, `Content-Range`, `Accept-Ranges`, ETag and
  Last-Modified. `Access-Control-Expose-Headers` exposes range information.
- No `arrayBuffer()`/`text()` on media responses; no whole-file buffering.
- The browser aborts its fetch on player reset/movie change; `request.signal`
  is forwarded to the upstream `fetch`, so upstream work is cancelled too.
- The existing ordered MSE append chain, prefetch, eviction, seek reset and
  generation guards are untouched.

## Test results

- `npm test` (worker unit tests): **14 passed, 0 failed, 1 live test skipped**.
  Covered: valid manifest/init/parts; signed fragment streaming with 206 and
  `Content-Range`; OPTIONS preflight; allowed-origin CORS; unapproved origin
  rejection with no ACAO; arbitrary hosts/URLs and tampered signatures;
  malformed IDs, routes, parts params and methods; upstream 403/404/429/5xx;
  network failures; client cancellation; missing signing key; health check;
  no wildcard ACAO.
- `KTV_LIVE_SMOKE=1 node --test tests/live-smoke.test.js`: **1 passed** against
  the real TunReplay API — manifest fields, init `ftyp`, parts structure,
  signature and CORS verified through the Worker handler.
- `node --check` passed on all changed JS files.
- Existing site suite `node --test tests/*.test.js`: **24 passed, 0 failed**
  (no Live TV regression).
- Local Wrangler (`wrangler dev --local`) could not start in this sandbox:
  `workerd` aborted with tcmalloc `MmapAligned failed` / OOM (sandbox memory
  limit). `npm install` also reported the same workerd postinstall failure;
  `package-lock.json` was generated with `--ignore-scripts`. The Worker source
  was therefore exercised in the browser through a tiny Node HTTP adapter that
  calls the same exported `handle(request, env, ctx)` function with real
  upstream network access (temporary file under `/tmp/opencode`, not committed).
  This is a local runtime adapter, not a Cloudflare deployment.

## Real-browser results

Browser: Playwright HeadlessChrome 146, page
`http://127.0.0.1:8788/index.html?tab=tunisia&tunisia_worker=http://127.0.0.1:8787`
against the local Worker adapter above. Origin `http://127.0.0.1:8788` was
accepted by the Worker's dev-origin allowlist.

- 61 Tunisia cards rendered; configured Worker URL resolved from the query.
- Direct browser fetches from the page origin succeeded for manifest (200,
  301 parts), init (200, 1252 bytes), parts (200, rewritten URL) and a signed
  fragment with `Range: bytes=0-1023` (206, `Content-Range`, `moof` box,
  1024 bytes). CORS did not block any request.
- **Native playback could not be verified in this browser**: HeadlessChrome
  reports `canPlayType('video/mp4; codecs="avc1.42E01E"') === ""` and
  `MediaSource.isTypeSupported(...) === false` — no H.264 decoder in this
  build. The player correctly showed a clear error plus the clickable source
  player link. This is a browser-codec limitation, not a proxy or CORS failure.
- To verify the proxy/MSE integration itself, a temporary in-page
  `ManagedMediaSource` stub (accepting appends without decoding) was installed
  before playback. With it:
  - manifest, init and parts were fetched **through the Worker**;
  - fragments were fetched progressively through signed Worker URLs
    (`206 Partial Content`); 56 appends occurred for the first title and the
    adapter reached `nextIndex=19`, `initAppended=true`, `corsBlocked=false`,
    `lastError=""`;
  - switching to **Dear Son** (`/watch/916`) produced a clean new pipeline
    (`id=916`, 323 parts) and old appends stopped;
  - closing the player stopped appends (stable count over 1.5 s),
    `Tunisia.isActive() === false`, adapter debug cleared and
    `window.MediaPlayer` restored to the base adapter.
  - These are **stubbed-decode** results: they prove request routing, CORS,
    fragment streaming and MSE append/cleanup order, but not audible/visible
    playback. Pause/resume and real seeking cannot be asserted with this stub.
- Production check: `https://khemirix.com/?tab=tunisia` still renders the
  61-title catalog with no new console errors. No Worker is configured there,
  so no production playback claim is made.

## Remaining blockers

1. **Worker not deployed.** No Cloudflare credentials or explicit deployment
   authorization were available in this session. Until
   `window.KTV_TUNISIA_WORKER_URL` / meta / query is set to a deployed Worker,
   the site keeps its previous direct-TunReplay behavior and its CORS error.
2. **Real production-origin playback not confirmed.** A browser test against
   the actual Khemirix origin through a deployed Worker is still required.
3. **Codec-limited test browser.** The available HeadlessChrome cannot decode
   H.264, so visual playback, pause/resume and seek verification must be done
   in a normal desktop browser after deployment.
4. No upstream auth/anti-bot blocker was found for truthful Worker UAs; if
   TunReplay later rejects Cloudflare IPs, the Worker returns a clear 403/502
   and the source-player fallback remains available. Do not invent a bypass.

## Deployment instructions and configuration

See `cloudflare/tunisia-movies-worker/README.md`. Summary:

```bash
cd cloudflare/tunisia-movies-worker
npm install
npm test
npx wrangler login                      # or CLOUDFLARE_API_TOKEN
npx wrangler secret put FRAGMENT_SIGNING_KEY
npm run deploy
```

Required: `FRAGMENT_SIGNING_KEY` secret (≥16 chars; generate with
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
Optional vars: `ALLOWED_ORIGINS` (defaults to the two Khemirix origins),
`ALLOW_DEV_ORIGINS` (default `false`).

Then configure the site (no code edit needed) with one of:

```html
<meta name="ktv-tunisia-worker" content="https://ktv-tunisia-movies.<account>.workers.dev">
```

```html
<script>window.__KTV_TUNISIA_WORKER_URL__ = 'https://ktv-tunisia-movies.<account>.workers.dev';</script>
```

or `?tunisia_worker=https://ktv-tunisia-movies.<account>.workers.dev` for a
one-off test. `?tunisia_worker=off` disables it explicitly.

The Khemirix website itself was **not** deployed by this work.

## Git commits and push verification

- `eeee0f3` — `feat: add dedicated Tunisia Movies streaming Worker`
- `af81f01` — `feat: route Tunisia Movies playback through configurable Worker`
- Report added in `56a27969da90f2bd9c895dcd438127200ec085f7`
  (`docs: add Tunisia Worker implementation report`); the push verification
  below was added in a follow-up docs commit.
- Push: `git push origin main-ktv` completed successfully (non-force).
  `git ls-remote origin refs/heads/main-ktv` returned
  `56a27969da90f2bd9c895dcd438127200ec085f7` after the push. The existing
  checkpoint branch/tag were re-verified unchanged:
  - `304887a24428c5841669c288af3175932f04d7ab`
    `refs/heads/checkpoint/before-tunisia-movies`
  - `0b12542457d610dca81a38ed0ed21b4212879f33`
    `refs/tags/before-tunisia-movies`
- Working tree clean after the push (`git status --porcelain` empty).

## Confirmation

Live TV, Live TV API/proxy/provider configuration, existing Movies/Series
playback, `index1.html`, the separate `tunreplay-vlc-player`, and production
deployment configuration were not modified. The catalog JSON, TMDB behavior
and visual player design are unchanged. All changes are Tunisia-only.
