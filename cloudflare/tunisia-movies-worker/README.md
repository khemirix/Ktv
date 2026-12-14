# Khemirix TV — Tunisia Movies Worker

A dedicated, stateless Cloudflare Worker that proxies **only** the TunReplay
requests made by the Tunisia Movies Media Source Extensions player. It exists
because TunReplay's API sends no `Access-Control-Allow-Origin` for
`https://khemirix.com`, so the browser cannot read the manifest/init/parts
responses directly. The Worker adds the correct CORS headers and streams the
original upstream bytes.

This project is independent of the Live TV proxy in `proxy/`. It has no
bindings, no storage, no dependencies beyond Wrangler for development, and it
does not download or store whole movies.

## Protocol implemented (verified against the live API on 2026-12-14)

| Browser request (Worker) | Upstream request |
| --- | --- |
| `GET /watch/{id}/manifest` | `GET https://cdn154.thechessroom.site/api/watch/{id}/manifest` |
| `GET /watch/{id}/init` | `GET https://cdn154.thechessroom.site/api/watch/{id}/init` |
| `GET /watch/{id}/parts?from=N&count=C` | `GET https://cdn154.thechessroom.site/api/watch/{id}/parts?from=N&count=C` |
| `GET /watch/{id}/decryption-key` | `GET https://cdn154.thechessroom.site/api/watch/{id}/decryption-key` |
| `GET /watch/{id}/fragment?u=…&s=…` | `GET <signed verified CDN URL>` (HTTP `Range` forwarded) |

`{id}` is one of the 61 watch IDs in `data/tunisia-movies.json` (912–972).
The manifest contains **relative** `initUrl`/`partsUrl` values; they are passed
through unchanged. The parts response contains absolute
`https://cdn4.telesco.pe/file/<hash>.mp4?token=…` URLs. Only those URL fields
are rebased onto the Worker's `/fragment` route; every other field, including
`payloadOffset`, is preserved. The browser therefore never receives an
arbitrary upstream URL it could choose itself: each rewritten URL carries an
HMAC-SHA256 signature produced by the Worker.

Playback remains progressive: `manifest`, `init` and `parts` are small JSON /
init-segment responses; every fragment is returned as a streamed
`ReadableStream` (`Content-Range`/`Accept-Ranges` and 206 responses are kept).
The Worker never calls `arrayBuffer()` on media responses.

## Security restrictions

- Allowed origins: `https://khemirix.com` and `https://www.khemirix.com` by
  default, plus `http://localhost:*`, `http://127.0.0.1:*`, `http://[::1]:*`
  only when `ALLOW_DEV_ORIGINS=true`. **No `Access-Control-Allow-Origin: *`.**
- Only `GET` and `OPTIONS` are accepted. Preflight returns 204 for allowed
  origins and permitted headers (`accept`, `content-type`, `range`).
- Requests with a disallowed `Origin` are rejected with 403 and no ACAO header.
- Only the 61 catalog watch IDs are routed; no ID outside that set is accepted.
- `from` must be a non-negative integer ≤ 100000, `count` must be 1–64.
  `Range` must be a simple bounded `bytes=N-M` / `bytes=N-` value.
- Upstream API host is fixed. Fragment URLs must be HTTPS on the verified
  `cdn4.telesco.pe` host, with `/file/<hash>.mp4` and only a `token` query
  parameter, and must match the Worker's signature.
- Redirects are disabled, personalized/restricted responses are not cached
  (`Cache-Control: no-store`, `CDN-Cache-Control: no-store`), and no secrets,
  headers, URLs or stream contents are logged.
- No DRM, authentication, paywall or anti-bot mechanism is bypassed. If
  TunReplay rejects a Worker request, the Worker returns a clear 403/404/429
  or 502 error; see the implementation report for any observed blocker.

## Configuration

| Name | Type | Required | Purpose |
| --- | --- | --- | --- |
| `FRAGMENT_SIGNING_KEY` | Secret | **Yes** | HMAC key (>= 16 chars) used to sign rewritten fragment URLs. Set with `wrangler secret put FRAGMENT_SIGNING_KEY`. |
| `ALLOWED_ORIGINS` | var | No | Comma-separated exact origins. Defaults to the two production Khemirix origins. |
| `ALLOW_DEV_ORIGINS` | var | No | `true` only for local development; enables loopback origins. |

`wrangler.toml` contains no secret value. Do not put the signing key in
frontend JavaScript or in `wrangler.toml`.

## Local development

```bash
cd cloudflare/tunisia-movies-worker
npm install
cp .dev.vars.example .dev.vars
# Replace FRAGMENT_SIGNING_KEY in .dev.vars with a random local value.
npm test
npm run dev                  # serves http://127.0.0.1:8787
```

Health check: `curl http://127.0.0.1:8787/health`.

Example API checks (loopback origin is allowed with `ALLOW_DEV_ORIGINS=true`):

```bash
curl -i -H 'Origin: http://127.0.0.1:8787' \
  'http://127.0.0.1:8787/watch/912/manifest'
curl -i -H 'Origin: http://127.0.0.1:8787' \
  'http://127.0.0.1:8787/watch/912/parts?from=0&count=8'
curl -i -X OPTIONS -H 'Origin: http://127.0.0.1:8787' \
  -H 'Access-Control-Request-Method: GET' -H 'Access-Control-Request-Headers: range' \
  'http://127.0.0.1:8787/watch/912/fragment'
```

Tests are self-contained (mocked upstream), so `npm test` works offline.

## Deployment (explicit authorization required)

Deployment credentials are not present in this repository/session. From a
machine authenticated to the intended Cloudflare account:

```bash
cd cloudflare/tunisia-movies-worker
npm install
npm test
npx wrangler login                        # or set CLOUDFLARE_API_TOKEN
npx wrangler secret put FRAGMENT_SIGNING_KEY
# Generate the value first, e.g.:
#   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npm run deploy
npx wrangler tail                         # optional; no content is logged
```

This publishes to `workers.dev` with the configured `ALLOWED_ORIGINS`. To use
a custom domain, add the Cloudflare route separately; keep the same origin
allowlist. The Khemirix website is **not** deployed by this project.

## Frontend configuration

`js/tunisia-worker-config.js` (loaded before `js/tunisia-mse.js` in
`index.html`) resolves the optional Worker base URL into
`window.KTV_TUNISIA_WORKER_URL`, in this order:

1. `?tunisia_worker=https://<worker-host>` (explicit per-page override);
2. `window.__KTV_TUNISIA_WORKER_URL__` or
   `window.KTV_TUNISIA_WORKER_URL_OVERRIDE` set before the config script;
3. `<meta name="ktv-tunisia-worker" content="https://<worker-host>">`.

The production base URL is configured once, through the meta tag in
`index.html`:

```html
<meta name="ktv-tunisia-worker" content="https://ktv.aymen-ntfx2.workers.dev">
```

It contains no secret. Query and global values are only explicit overrides,
not competing configured URLs. If none is set, playback keeps the previous
direct TunReplay behavior and shows the source-player link on failure. For
dynamic hosting, the global can be set before the config script instead, e.g.:

```html
<script>window.__KTV_TUNISIA_WORKER_URL__ = 'https://ktv-tunisia-movies.<account>.workers.dev';</script>
```

`?tunisia_worker=off` disables the Worker explicitly. Absolute URLs must be
HTTPS (plain HTTP is allowed only for localhost/127.0.0.1 development).
