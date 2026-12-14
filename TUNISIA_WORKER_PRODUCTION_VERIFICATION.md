# Tunisia Worker Production Verification

Date: 2026-12-14  
Repository: `https://github.com/khemirix/Ktv`  
Branch: `main-ktv`  
Deployed Worker supplied for verification: `https://ktv.aymen-ntfx2.workers.dev/`

## Executive result

**The deployed Worker is not the Tunisia Movies implementation.** Every tested
path returns the Cloudflare starter response `Hello world` (11 bytes,
`text/plain`) with no CORS headers. It does not implement `/health`,
`/watch/{watchId}/manifest`, `/init`, `/parts`, `/fragment`, or
`/decryption-key`, does not reject invalid input, does not use
`FRAGMENT_SIGNING_KEY`, and is therefore not usable by the Tunisia player.

A browser-like client reached the Worker. A plain Python/urllib client was
blocked at the Cloudflare edge with `error code: 1010`; that is edge bot
filtering, not Worker behavior. All conclusions below use a browser-like
client or a real browser.

**Playback is not verified and must not be claimed.** The deployed Worker
cannot supply manifest/init/parts/fragment data, and the available test browser
has no H.264 decoder.

## Phase 1 — repository inspection

- Git status before edits: clean.
- Branch: `main-ktv`.
- HEAD and `origin/main-ktv`: `2bf39c9fe3da83cdb01d5d42ad1d2f5ec68bf387`.
- `git merge-base --is-ancestor 2bf39c9... origin/main-ktv`: confirmed.
- `origin`: `https://github.com/khemirix/Ktv.git`.
- `git fetch origin`: completed successfully.
- Previous commits confirmed present: `eeee0f3`, `af81f01`, `56a2796`,
  `2bf39c9`.
- Catalog ID 1 (`data/tunisia-movies.json`) maps to
  `https://cdn154.thechessroom.site/watch/912`, so watch ID `912` was used for
  live tests. The catalog was not changed.

Documents and source read:

- `TUNISIA_WORKER_IMPLEMENTATION_REPORT.md`
- `cloudflare/tunisia-movies-worker/README.md`
- `cloudflare/tunisia-movies-worker/wrangler.toml`
- `cloudflare/tunisia-movies-worker/src/{index,config,cors,signing,upstream,validation}.js`
- `js/tunisia-worker-config.js`
- `js/tunisia-mse.js`
- `js/app.js`
- `js/tunisia.js`
- relevant `index.html` head/script sections

No implementation was repeated. Live TV, Live TV proxy, existing Movies/Series
playback, `index1.html`, `tunreplay-vlc-player`, and `data/tunisia-movies.json`
were not changed.

## Deployed API routes: expected versus observed

Expected routes were taken from `src/index.js`, `src/validation.js`, and the
Worker README; no endpoint was invented.

| Request | Expected from repository source | Observed from deployed URL |
| --- | --- | --- |
| `GET /` | Not a documented API route | `200`, `Hello world`, `text/plain` |
| `GET /health` | `200` JSON `{ok:true,service:"ktv-tunisia-movies"}` | `200`, `Hello world`, no ACAO |
| `OPTIONS /watch/912/fragment` with allowed origin and `range` preflight | `204`, ACAO `https://khemirix.com`, allowed methods/headers | `200`, `Hello world`, no ACAO/method/header CORS values |
| `GET /watch/912/manifest` | `200` JSON manifest with `format: fmp4` | `200`, `Hello world`, no ACAO, no JSON |
| `GET /watch/912/init` | `200` fMP4 bytes (`ftyp`) | `200`, 11 bytes (`Hello world`), no `video/mp4` |
| `GET /watch/912/parts?from=0&count=2` | `200` JSON with signed Worker fragment URLs | `200`, `Hello world`, no parts |
| `GET /watch/912/fragment?u=…&s=…` | Valid signed URL streams bytes, usually `206` | No valid signed URL could be obtained; arbitrary-host and fake-signature requests both returned `200 Hello world` |
| `GET /watch/912/decryption-key` | Upstream 404 mapped to `404 upstream_error` with CORS | `200`, `Hello world`, no error JSON |
| `GET /watch/9999/manifest` | `404 route_not_allowed` | `200`, `Hello world` |
| `GET /watch/912/nope` | `404 route_not_allowed` | `200`, `Hello world` |
| `POST /watch/912/manifest` | `405 method_not_allowed`, `Allow: GET, OPTIONS` | `200`, `Hello world`, no `Allow` |
| `Origin: https://evil.example` | `403 origin_not_allowed`, no ACAO | `200`, `Hello world`, no ACAO |
| `GET /watch/912/parts?from=x&count=8` | `400 invalid_parts_parameters` | `200`, `Hello world` |
| `u=https://evil.example/file/…&s=000…` | `400 upstream_host_not_allowed` | `200`, `Hello world` |
| Valid CDN host with forged signature | `403 invalid_fragment_signature` | `200`, `Hello world` |

Conclusion: the deployed script is the **default Cloudflare “Hello world”
Worker**, not the committed source in `cloudflare/tunisia-movies-worker/`. The
URL subdomain `ktv` also does not match the repository Worker name
`ktv-tunisia-movies`. A probe of
`https://ktv-tunisia-movies.aymen-ntfx2.workers.dev/` returned `404` /
`error code: 1042`, so the correctly named Worker was not found either.

## CORS results

- With `Origin: https://khemirix.com`, the deployed Worker returned **no**
  `Access-Control-Allow-Origin` on any tested route.
- Preflight returned `200 Hello world` instead of `204` and supplied no
  `Access-Control-Allow-Methods` or `Access-Control-Allow-Headers`.
- From a real browser on `https://khemirix.com`, `fetch()` to the deployed
  `/watch/912/manifest` and `/watch/912/parts?from=0&count=1` failed with
  `TypeError: Failed to fetch`; console logged a CORS policy error.
- No wildcard ACAO was observed, but that is incidental: the deployed script
  has no CORS implementation at all.

## Manifest, init, parts, and fragment results

- Manifest: not returned. No `format`, `mimeType`, `duration`, `initUrl`, or
  part list was available.
- Init: not returned. Bytes were `Hello world`, not an fMP4 `ftyp` box.
- Parts: not returned. No `payloadOffset`, timing metadata, or rewritten
  fragment URL was available.
- Fragment: no Worker-generated signed URL was available. Requests with an
  arbitrary upstream host and with a forged signature were both accepted by
  the Hello World handler, proving no validation or signing verification is
  deployed.
- Upstream error propagation: not deployed. `/decryption-key`, expected to map
  an upstream 404 to a clean CORS-enabled `upstream_error`, returned
  `200 Hello world`.

## Streaming result

Streaming behavior of the **deployed** Worker could not be exercised: there is
no fragment route, no signed URL, and no media response. The deployed response
is a complete 11-byte text body.

The repository source and its tests do implement streaming by passing
`upstream.body` into a new `Response` (`src/upstream.js`), forwarding `Range`,
206, `Content-Range`, and `Accept-Ranges`; local tests assert body-stream
identity. That evidence applies to the source code only, **not** to the
currently deployed Worker.

## FRAGMENT_SIGNING_KEY

**Configured status: not verifiable in this session.**

- `wrangler whoami`, `wrangler deployments list --name ktv`, and
  `wrangler secret list --name ktv` all failed because Wrangler is not
  authenticated and no `CLOUDFLARE_API_TOKEN` is present.
- No secret value was printed, generated, committed, or sent.
- The deployed Hello World script does not read or use the secret, so HTTP
  testing cannot establish whether a Cloudflare secret named
  `FRAGMENT_SIGNING_KEY` exists on the `ktv` Worker.
- It must be treated as **unverified** until checked by an authorized operator.

To configure it without exposing the value:

1. In the Cloudflare Dashboard: Workers & Pages → the Worker that serves the
   supplied URL → Settings → Variables and Secrets → Add variable → type
   **Secret** → name `FRAGMENT_SIGNING_KEY` → paste the existing key → save.
2. Or with Wrangler, from `cloudflare/tunisia-movies-worker/`:
   `npx wrangler secret put FRAGMENT_SIGNING_KEY --name <actual-worker-name>`
   and enter the existing value at the prompt.

Do not generate a replacement value unless the old one is knowingly retired;
doing so would invalidate already-issued signed fragment URLs. Never put the
value in `wrangler.toml`, frontend JavaScript, GitHub, logs, or chat.

## Production frontend configuration

The existing supported mechanism in `js/tunisia-worker-config.js` was used.
A single persistent meta tag was added to `index.html`:

```html
<meta name="ktv-tunisia-worker" content="https://ktv.aymen-ntfx2.workers.dev">
```

- This configures only Tunisia Movies; `tunisia-mse.js` uses this global only
  through `getApiOverride()` while a Tunisia session is active.
- No second configured Worker URL was introduced. Query/global values remain
  explicit overrides of the same setting.
- The source-player fallback remains intact.
- No secret is in frontend code.
- Local verification of the committed HTML: without a query override,
  `window.KTV_TUNISIA_WORKER_URL` resolved to
  `https://ktv.aymen-ntfx2.workers.dev` with source `meta`; with
  `?tunisia_worker=off`, it resolved to empty with source `off`.
- Live `https://khemirix.com/?tab=tunisia` still served older HTML: no meta
  tag, `worker: null`, `source: unset`. Therefore the repository configuration
  is complete, but the **live website has not yet picked it up**. Publishing
  the frontend change is a separate website deployment step and was not
  performed by this work.

## Production browser test

Browser: Playwright HeadlessChrome 146.

- `https://khemirix.com/?tab=tunisia` rendered the Tunisia catalog and showed
  “61 titles”; hero title was “Northern Wind”.
- The available browser reports
  `canPlayType('video/mp4; codecs="avc1.42E01E"') === ""` and
  `MediaSource.isTypeSupported('video/mp4; codecs="avc1.4d401f, mp4a.40.2"') === false`.
  It cannot decode the stream codec, so it cannot provide a real decoded frame
  or audible/visible playback proof.
- With `?tunisia_worker=https://ktv.aymen-ntfx2.workers.dev`, the config global
  resolved correctly from the query override and the catalog still rendered.
- Browser fetches for manifest and parts failed due CORS, as expected from the
  deployed Hello World script.
- Opening the hero movie and choosing “Play now” showed the player error
  “Could not reach the Tunisia streaming Worker…” and a clickable
  “Open source player for this title” link pointing to
  `https://cdn154.thechessroom.site/watch/912`. The fallback works.

Not verified:

1. Manifest/init/parts/fragment requests through a correct deployed Worker.
2. Progressive arrival of video data in the browser.
3. Real decoded video frame and audible/visible playback.
4. Pause/resume.
5. Seeking.
6. Cancellation when switching movies.
7. Production-origin behavior after the new meta tag is published.

None of these can be claimed from HTTP 200 responses, CORS headers, or MSE
append calls alone.

## Files changed in this task

- `index.html` — added the single production Worker meta tag.
- `cloudflare/tunisia-movies-worker/README.md` — documented that the repository
  now configures the production base URL through that meta tag.
- `TUNISIA_WORKER_PRODUCTION_VERIFICATION.md` — this report.

No Worker source file, catalog record, Live TV file, or unrelated playback file
was changed.

## Tests executed

- `node --test tests/*.test.js` from repository root: **24 passed, 0 failed**.
- `npm test` in `cloudflare/tunisia-movies-worker`: **14 passed, 0 failed,
  1 optional live test skipped**.
- `git diff --check`: clean.
- Local browser config check: meta and `?tunisia_worker=off` behaved correctly.
- Deployed-route matrix above: all documented Worker routes returned the
  incorrect `Hello world` response.
- Production browser checks: catalog, config resolution, CORS failure, error
  message, and source fallback link were observed as documented above.

## Remaining deployment steps (require explicit authorization)

1. Deploy the source in `cloudflare/tunisia-movies-worker/` to the Worker that
   actually serves `ktv.aymen-ntfx2.workers.dev` (or add a route/custom domain
   from the correctly named Worker). The current script is the default starter.
2. Ensure `FRAGMENT_SIGNING_KEY` exists as a Secret on that exact Worker; do
   not expose or regenerate its value unnecessarily.
3. Re-run the route matrix: `/health`, preflight, manifest, init, parts,
   signed fragment, invalid ID/path, arbitrary URL, unsupported method, and
   upstream error mapping.
4. Publish the frontend meta-tag change to `https://khemirix.com` (or set the
   equivalent global in hosting configuration). No website deployment was done
   here.
5. Test in a normal desktop browser with H.264/MSE support and confirm real
   playback, pause/resume, seeking, and movie-switch cancellation.

Do not redeploy blindly. Do not change secrets, force-push, merge into `Cre`,
modify Live TV/proxy, or claim playback until step 5 succeeds.

## Git commits and push status

- Expected baseline `2bf39c9fe3da83cdb01d5d42ad1d2f5ec68bf387`: verified.
- `33b6373` — `config: point Tunisia Movies at deployed Worker URL`; pushed
  normally to `origin/main-ktv`.
- `4a4cafb3566316100f4f990386832f1f0cf9bf58` —
  `docs: record Tunisia Worker production verification`; pushed normally.
  `git ls-remote origin refs/heads/main-ktv` returned this commit immediately
  after that push. The final push-verification wording was added in a
  follow-up docs commit.
- Final push status: completed normally to `origin/main-ktv`, with no force
  push and no merge into `Cre`.
- Checkpoint refs re-verified unchanged:
  - `304887a24428c5841669c288af3175932f04d7ab`
    `refs/heads/checkpoint/before-tunisia-movies`
  - `0b12542457d610dca81a38ed0ed21b4212879f33`
    `refs/tags/before-tunisia-movies`
- Working tree clean after the final push (`git status --porcelain` empty).
