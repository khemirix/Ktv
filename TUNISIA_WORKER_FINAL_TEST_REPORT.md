# Tunisia Worker Final Test Report

Date: 2026-12-14  
Repository: `https://github.com/khemirix/Ktv`  
Branch: `main-ktv`  
Deployed Worker tested: `https://ktv.aymen-ntfx2.workers.dev/`  
Production site tested: `https://khemirix.com/?tab=tunisia`

## Executive result

The deployed Worker is **no longer the old "Hello world" script**. It is now the
Tunisia Movies Worker API (same route/response shape as the committed source),
and CORS/origin/validation behavior matches the source for the cases that could
be exercised.

**Playback does NOT work.** The Worker cannot fetch TunReplay upstream content
from Cloudflare (`upstream_unreachable` for manifest/init/decryption-key), and
`FRAGMENT_SIGNING_KEY` is not configured (`worker_not_configured` for
`/parts`). Because manifest/init/parts do not succeed, no fragment can be
fetched, no media is appended, and no real decoded playback occurred.

This is a verification report only. No application code was changed.

## Phase 1 — read-only Git inspection

- Working tree before this report: clean.
- Branch: `main-ktv`.
- HEAD: `f119c8a7e91ea85991fa52a24a61344a283984fd`.
- `origin/main-ktv`: `f119c8a7e91ea85991fa52a24a61344a283984fd`.
- `git fetch origin`: completed; expected commit is present on remote.
- `git merge-base --is-ancestor f119c8a... origin/main-ktv`: confirmed.

Read (no implementation repeated):

- `TUNISIA_WORKER_IMPLEMENTATION_REPORT.md`
- `TUNISIA_WORKER_PRODUCTION_VERIFICATION.md`
- `cloudflare/tunisia-movies-worker/README.md`
- Worker source: `src/index.js`, `src/config.js`, `src/cors.js`,
  `src/signing.js`, `src/upstream.js`, `src/validation.js`, `wrangler.toml`
- Frontend integration: `js/tunisia-worker-config.js`, `js/tunisia-mse.js`,
  `js/app.js`, relevant `index.html` sections

## Phase 2 — deployed Worker behavior

Tests used a browser-like User-Agent and `Origin: https://khemirix.com` unless
noted. Catalog movie ID 1 maps to watch ID 912 (`data/tunisia-movies.json`);
watch IDs 918/930/972 were also probed for the upstream issue.

### Route/result matrix

| Request | Expected (source) | Deployed result | Match |
| --- | --- | --- | --- |
| `GET /` | 404 `route_not_allowed` | 404 `route_not_allowed`, ACAO `https://khemirix.com` | Yes |
| `GET /health` | 200 `{ok:true,service:"ktv-tunisia-movies"}` | 200 same JSON, ACAO `https://khemirix.com` | Yes |
| `OPTIONS /watch/912/fragment` (`Origin: https://khemirix.com`, `ACRM: GET`, `ACRH: range, content-type`) | 204 + CORS allow methods/headers | 204, ACAO `https://khemirix.com`, `Access-Control-Allow-Methods: GET, OPTIONS`, `Access-Control-Allow-Headers: accept, content-type, range`, `Max-Age: 86400` | Yes |
| `OPTIONS /watch/912/manifest` from `https://evil.example` | 403, no ACAO | 403 `origin_not_allowed`, no ACAO | Yes |
| `GET /watch/912/manifest` | 200 manifest JSON (proxied) | **502** `upstream_unreachable` "The stream server could not be reached.", ACAO present | Route/CORS match; upstream fetch failed |
| `GET /watch/912/init` | 200 fMP4 init bytes | **502** `upstream_unreachable`, ACAO present | Route/CORS match; upstream fetch failed |
| `GET /watch/912/parts?from=0&count=2` | 200 rewritten parts JSON | **500** `worker_not_configured` "FRAGMENT_SIGNING_KEY is not configured.", ACAO present | Route/CORS match; secret missing |
| `GET /watch/912/decryption-key` | Proxied / mapped upstream error | **502** `upstream_unreachable`, ACAO present | Route/CORS match; upstream fetch failed |
| `GET /watch/9999/manifest` | 404 `route_not_allowed` | 404 `route_not_allowed` | Yes |
| `GET /watch/1/manifest` (catalog ID, not watch ID) | 404 `route_not_allowed` | 404 `route_not_allowed` | Yes |
| `GET /watch/912/nope` | 404 `route_not_allowed` | 404 `route_not_allowed` | Yes |
| `POST /watch/912/manifest` | 405, `Allow: GET, OPTIONS` | 405 `method_not_allowed`, `Allow: GET, OPTIONS` | Yes |
| `PUT /watch/912/manifest` | 405, `Allow: GET, OPTIONS` | 405 `method_not_allowed`, `Allow: GET, OPTIONS` | Yes |
| `GET /watch/912/manifest` with `Origin: https://evil.example` | 403, no ACAO | 403 `origin_not_allowed`, no ACAO | Yes |
| `GET /watch/912/parts?from=x&count=8` | 400 invalid params | 400 `invalid_parts_parameters` | Yes |
| `GET /watch/912/parts?from=0&count=999` | 400 invalid params | 400 `invalid_parts_parameters` | Yes |
| `GET /watch/912/parts` (missing params) | 400 invalid params | 400 `invalid_parts_parameters` | Yes |
| `GET /watch/912/fragment?u=<valid-cdn>&s=` missing | 400 invalid fragment params | 400 `invalid_fragment_parameters` | Yes |
| `GET /watch/912/fragment?u=https://evil.example/...&s=<64-hex>` | 400 host not allowed | 400 `upstream_host_not_allowed` | Yes (rejected before secret/signature use) |
| `GET /watch/912/fragment?u=<valid-cdn>&s=<forged-64-hex>` | 403 invalid signature (when secret configured) | **500** `worker_not_configured` | Could not reach signature check because secret is missing; code order confirms secret is checked before signature verification |
| `GET /watch/912/fragment?u=<valid-cdn>&s=<64-hex>` with `Range: bytes=abc` | 400 invalid range (when secret configured) | **500** `worker_not_configured` | Could not reach range check because secret is missing; code checks secret before range |

### Upstream reachability evidence

Direct TunReplay fetches from this test environment succeeded:

- `https://cdn154.thechessroom.site/api/watch/912/manifest` => 200 JSON,
  `format: fmp4`, `video/mp4; codecs="avc1.4d401f, mp4a.40.2"`, 301 parts.
- `https://cdn154.thechessroom.site/api/watch/918/manifest` => 200 JSON, 387
  parts.

The deployed Worker returned `502 upstream_unreachable` for watch IDs 912, 913,
918, 930, and 972. This indicates the Worker deployment cannot reach the
TunReplay upstream (Cloudflare egress/network path or upstream blocking of
Cloudflare Worker fetches), not a bad watch ID.

### CORS assessment

- Allowed origin (`https://khemirix.com`) received ACAO on success and error
  JSON responses tested.
- Disallowed origin (`https://evil.example`) received no ACAO.
- Preflight returned correct 204 and allowed methods/headers for allowed origin.
- No `Access-Control-Allow-Origin: *` was observed.

## Phase 3 — signing secret status

**Not configured (per deployed Worker response).** `/watch/912/parts?from=0&count=2`
returned:

```json
{"error":"worker_not_configured","message":"FRAGMENT_SIGNING_KEY is not configured."}
```

The same explicit error was returned on fragment requests that reached the
secret check. No secret value was printed, logged, or exposed.

Wrangler authentication is unavailable in this session (`wrangler whoami` /
`wrangler secret list` could not run without credentials), so Cloudflare-side
secret inventory could not be independently inspected. The deployed runtime
behavior is still definitive that the Worker cannot use a configured
`FRAGMENT_SIGNING_KEY`.

## Phase 4 — production website / browser test

### Production configuration

`https://khemirix.com/?tab=tunisia` currently serves the expected meta tag:

```html
<meta name="ktv-tunisia-worker" content="https://ktv.aymen-ntfx2.workers.dev">
```

Browser evaluation on the live site:

- `worker`: `https://ktv.aymen-ntfx2.workers.dev`
- `source`: `meta`
- Tunisia catalog text includes `61 titles`
- Hero/title card rendered (`Northern Wind` visible)

### Real playback attempt (catalog ID 1 / watch 912)

A real Playwright browser loaded `https://khemirix.com/?tab=tunisia`, opened
Northern Wind, and clicked Play.

Observed:

- The page issued Worker requests to
  `https://ktv.aymen-ntfx2.workers.dev/watch/912/manifest`.
- The Worker returned 502 `upstream_unreachable` (seen as failed 502 resource
  loads in browser console).
- Player state became `error`.
- Error text: "The stream server is temporarily unavailable (HTTP 502). Open
  the source player for this title: https://cdn154.thechessroom.site/watch/912"
- The source-player fallback link was present and pointed to the correct
  TunReplay watch page.
- `Tunisia.isActive()` remained true while the error was shown (expected for the
  active Tunisia session).

### Playback status (not verified / not working)

| Check | Result |
| --- | --- |
| Manifest loads through Worker | **No** (502 upstream_unreachable) |
| Init segment loads | **No** (not reached) |
| Parts/fragments load through Worker | **No** (parts blocked by missing secret; manifest/init also blocked upstream) |
| Fragment URLs/signatures work | **Not testable** (no parts response / secret missing) |
| Video streams progressively | **No** |
| Actual decoded playback | **No** |
| Pause/resume | **Not testable** (no playback) |
| Forward/backward seeking | **Not testable** (no playback) |
| Switching movies | **Not testable** (no playback started) |
| Cleanup of old requests | **Not testable** (no playback started) |
| Source-player fallback | **Yes** (link shown) |

No playback was claimed from HTTP 200s or MSE appends. No real decoded frame or
audible/visible playback was observed.

## Phase 5 — regression checks

- Tunisia catalog: live page shows `61 titles`; 61 movie cards were present
  (plus 2 carousel controls in the card query).
- Movies tab: loaded normally (`Avengers: Doomsday` hero, content/cards present).
- Live TV (`/tv.html`): loaded normally; live-channel UI/buttons/video element
  present. No Live TV code/proxy/config was changed.
- Existing Movies/Series player code paths were untouched.

Tests run:

- Site tests: `node --test tests/*.test.js` => **24 passed, 0 failed**.
- Worker tests: `cd cloudflare/tunisia-movies-worker && npm test` =>
  **14 passed, 0 failed, 1 skipped** (live smoke test remains skipped by
  default).

## Remaining blockers

1. **`FRAGMENT_SIGNING_KEY` is not configured** on the deployed Worker
   (deployed runtime returned `worker_not_configured`).
2. **Worker cannot reach TunReplay upstream** (`upstream_unreachable` for
   manifest/init/decryption-key; direct TunReplay access works outside the
   Worker). Until this is fixed, even a configured signing key will not make
   playback work.
3. **Real decoded playback is unverified**. After blockers 1-2 are fixed, test in
   a real H.264-capable browser for actual playback, pause/resume, seek,
   movie switching, and request cleanup.
4. Wrangler/Cloudflare credentials were not available, so secret inventory and
   Worker deployment settings could not be inspected beyond runtime behavior.

## Git / change record

- No application/source code changes were made during this verification.
- No Worker redeploy and no website deploy were performed.
- No secrets were exposed.
- This report file was added for the requested final verification record.

