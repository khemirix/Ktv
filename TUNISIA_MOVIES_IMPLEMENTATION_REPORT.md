# Tunisia Movies Implementation Report

## Scope / constraints honored

- Repo: `C:\Users\aymen\OneDrive\Documents\OpenCode\ktv\repo` (`khemirix/Ktv`)
- Branch worked/pushed: `main-ktv` (no `Cre` work)
- Entry page used: `index.html`
- **`index1.html` was not modified** (`git diff -- index1.html` empty before/after)
- No changes to Live TV player/API/proxy/config/deployment, existing Movies/Series playback logic, player controls/quality/subtitles/audio UI, or `tunreplay-vlc-player`
- No auth/DRM/paywall bypass; no Render/VPS/Python/VLC/shared server

## Checkpoint (verified before implementation)

- Baseline before implementation: `0b12542457d610dca81a38ed0ed21b4212879f33` (`fix: pass release year to resolver search API`, tag target)
- Checkpoint branch: `checkpoint/before-tunisia-movies` -> `304887a24428c5841669c288af3175932f04d7ab` (remote verified)
- Rollback tag: `before-tunisia-movies` -> `0b12542457d610dca81a38ed0ed21b4212879f33` (remote verified)
- Checkpoint proof commands used: `git ls-remote origin refs/heads/checkpoint/before-tunisia-movies refs/tags/before-tunisia-movies`

## Final push confirmation

- Remote: `https://github.com/khemirix/Ktv.git`
- Pushed commit: `fec7dd319d5dfe672f5b592272bb1cdb7b8013e7` (`feat: add Tunisia Movies catalog with TMDB banners and MSE playback`)
- `origin/main-ktv` verified by `git ls-remote`: `fec7dd319d5dfe672f5b592272bb1cdb7b8013e7 refs/heads/main-ktv`
- Push was non-force. Remote had advanced after checkpoint (`CNAME`/channels/title/logo commits `32f4093..9a1d61b`); local commit was rebased onto `origin/main-ktv` and tests re-run before push.
- Working tree clean after push (`git status --porcelain` empty).

## Catalog data

- Source copied: `C:\Users\aymen\Downloads\tunisia-movies.json`
- Repo file: `data/tunisia-movies.json` (byte-faithful copy)
- SHA-256 (source and repo): `1EEFF2ACADB2FA9FCF419E43F7F5C6DF0CF4AB9CC34B93E08F35F1571FF70FE9`
- 61 entries, ids 1..61, keys preserved exactly: `id`, `name`, `stream`
- Streams preserved exactly (`https://cdn154.thechessroom.site/watch/912..972`)
- No TMDB data written into the JSON file

## Files changed / added

Committed (7 files):
- `data/tunisia-movies.json` (new, untouched catalog)
- `js/tunisia-mse.js` (new, isolated TunReplay MSE adapter)
- `js/tunisia.js` (new, catalog loader + TMDB enrichment/cache + adapter swap)
- `js/app.js` (Tunisia tab/search/details/playback wiring)
- `js/tmdb.js` (added `searchMovies()` movie-only search; existing API preserved)
- `index.html` (Tunisia nav tab + script includes; kept existing order)
- `css/style.css` (small mobile nav-wrap fix so the added tab does not push search off-screen)

Not modified: `index1.html`, Live TV files, proxy/config/deployment, existing player UI/controls, `tunreplay-vlc-player`.

## Architecture

### Catalog / UI
- `Tunisia.load()` fetches `data/tunisia-movies.json` (`cache: no-store`) and normalizes entries into runtime-only objects.
- TMDB enrichment runs only after catalog load (Tunisia tab path): English title searched first (`TMDB.searchMovies`), Arabic title fallback only when needed; exact normalized title match required; year used to disambiguate when present; ambiguous matches are not auto-selected.
- Runtime TMDB cache: `localStorage` key `ktv_tunisia_tmdb_v1` (versioned, 14-day TTL), stores match status/id/fields by source id+name. The JSON catalog is never rewritten.
- UI reuses existing app patterns: same hero (`setHeroContent`), same poster cards/rail (`createPosterCard`/`createSection`), year + rating on cards, details modal, search.
- Tunisia search is local catalog search (English/Arabic/name) and does not disturb Movies/Series behavior.

### Playback (isolated)
- `js/tunisia-mse.js` implements a TunReplay-specific browser MSE adapter (`create/load/destroy/...`, `debug()`), using the existing `<video>` element and Player UI.
- Flow: parse watch id -> fetch manifest (`/api/watch/{id}/manifest`) -> fetch init (`/init`) -> resolve paged parts (`/parts?from=&count=`) -> fetch fragment bytes by HTTP Range (or `payloadOffset`) -> append in order to `SourceBuffer`.
- Robustness: bounded lookahead/cached parts (`MAX_CACHED_PARTS=6`), prefetch next parts, ordered append chain, `QuotaExceededError` eviction + bounded retry, append/updateend/error handling, fetch aborts on cancel, generation token prevents stale async work, cleanup removes listeners/object URL/src on destroy/close.
- Seek: maps time to part index via manifest parts; seeks buffered targets directly; otherwise resets pipeline and restarts from target part. Internal seek re-entry is guarded (`internalSeek`/`seeked`) to avoid self-cancelling seek loops.
- Encryption: manifest has no encryption flags; `/api/watch/912/decryption-key` returned 404. The adapter only requests a decryption key when manifest marks encryption or a payload does not look like fMP4; AES-GCM path exists only for that case.
- Fragments inspected: `moof` present, continuous `tfdt` (part 0 v/a 0; part 1 v 5,040,000 a 2,688,944; part 2 v 7,380,000 a 3,936,176) so no synthetic timestamp offset was needed.

### Integration seam (minimal/risk-contained)
- `PlayerController` still reads global `window.MediaPlayer`.
- `Tunisia.beginPlayback(item)` swaps `window.MediaPlayer` to `TunisiaMSE` only for an active Tunisia playback; `Tunisia.endPlayback()` restores the saved original adapter.
- `closePlayer()` always ends Tunisia playback before closing UI. Non-Tunisia playback paths also restore/end Tunisia mode defensively.
- Existing Movies/Series resolver/player flow is unchanged.

## CORS / deployability investigation

TunReplay API CORS probe (origin => ACAO result):
- `https://khemirix.com` -> **no `Access-Control-Allow-Origin`** (manifest 200, but not readable by browser CORS)
- `https://www.khemirix.com` -> **no `Access-Control-Allow-Origin`**
- `https://khemirix.github.io` -> **no `Access-Control-Allow-Origin`**
- `https://tunreplay.com` -> `Access-Control-Allow-Origin: https://tunreplay.com`
- `OPTIONS` preflight returned 403 for non-allowed origins.

Fragment CDN:
- `cdn4.telesco.pe` fragment URLs return `Access-Control-Allow-Origin: *`, `Accept-Ranges: bytes`, `Content-Range` exposed, `video/mp4` 200/206.

Blocker (exact): the TunReplay **API endpoints** needed by browser MSE (`/api/watch/{id}/manifest`, `/init`, `/parts`, and decryption-key when relevant) do not allow GitHub Pages/custom-domain origins; only `tunreplay.com` is allowed. The browser can fetch CDN bytes but cannot read the API responses that provide manifest/init/part URLs.

Smallest viable alternatives (not implemented, no server added to repo):
1. Serve the site from an origin allowed by TunReplay API (or have TunReplay allow the site origin) — smallest if access is available.
2. Use a same-origin/CORS-enabled read-only proxy for the TunReplay API endpoints only (manifest/init/parts/decryption-key), keeping fragment CDN direct. (This was simulated locally for testing only; not deployed.)
3. Graceful fallback to the original source watch page (`https://cdn154.thechessroom.site/watch/{id}`) when CORS blocks browser playback.

## Tests / validation

### Automated / static
- `node --check` passed: `js/app.js`, `js/tmdb.js`, `js/tunisia.js`, `js/tunisia-mse.js`
- Existing suite: `node --test tests` => **24 pass, 0 fail** (after implementation and again after rebase)

### Catalog / TMDB (real data)
- Catalog loaded in browser: **61/61 cards** rendered.
- TMDB full-resolution pass (real TMDB API): `matched=39`, `ambiguous=10`, `none=12` (English-first, Arabic fallback, year disambiguation; ambiguous not auto-picked).
- Fallback behavior confirmed: unmatched titles keep original catalog name and placeholder poster / `N/A` year where applicable.
- Limitation: exact-title matching can still accept a same-title TMDB movie when metadata is sparse/year unavailable (examples observed during audit: “The Villa”, “Khochkhach/Flower of Oblivion”, “Regaya”, “Eclipses”). These were not forced; they were exact-title matches accepted by the rule. Cache/status makes them visible/revisable without touching JSON.

### Real browser playback (local harness, same-origin API proxy)
Harness (temp local test only, not committed): static server + `/tunisia-api` proxy to `https://cdn154.thechessroom.site/api/watch/...` so browser could read API responses; page opened as `http://127.0.0.1:8787/?tab=tunisia&tunisia_api=/tunisia-api`.

Confirmed in real browser (not HTTP 200 only):
- **Northern Wind** (`/watch/912`): player opened, `readyState=4`, `paused=false`, `currentTime` advanced (e.g. 14.5s -> 40.8s), `videoWidth/Height=1280x720`, buffered ranges grew (`[0,56]`+), status `playing`.
- Pause/resume: paused held position (`drift 0` over ~1.5s) then resumed advancing.
- Seek: backward seek to 20s succeeded (`t~23.4`, playing). Forward seek to 90s succeeded (`t~95.9`, buffered `[0,110]`, playing).
- Movie change/cleanup: closed player -> `window.MediaPlayer` restored to base, `Tunisia.isActive()=false`, video `src` cleared, no active Tunisia adapter. Started **Dear Son** (`/watch/916`) next; it reached `playing` after slow CDN fragment download (large fragment, ~79s observed for one range request) and then buffered/advanced (`t~13.3`, `readyState=4`).
- **As I Open My Eyes** (`/watch/914`) played (`playing`, `t~16.5`, buffered). No decryption-key request was made (0 requests) after fix.

### Responsive / nav / search
- Desktop (1200px frame): Tunisia tab visible beside Movies/TV Shows/Live TV; hero/banner + horizontal poster rail + year/rating labels rendered.
- Mobile (390px frame): 2-column grid, no horizontal overflow; nav/search wrapped cleanly after small CSS fix; cards/hero/title/play CTA visible.
- Tunisia search (`dear`) returned local Tunisia result (`Dear Son`) in grid view.

### Regression
- Movies tab: loaded sections/cards, hero rendered (`Avengers: Doomsday` shown), base adapter active.
- Existing movie details/play path opened normal player with base adapter; selected title returned upstream resolver error (`No FebBox share found`) unrelated to Tunisia changes (player/UI behaved normally).
- TV Shows tab: loaded sections/cards/hero.
- Live TV link/page: `tv.html` loaded, channels/UI/video present.
- `index1.html`: unchanged.

### Production deployment check (real browser)
- `https://khemirix.com/?tab=tunisia` (deployed): title/nav/tab present, 61 cards, TMDB hero `Northern Wind` (2018, ★6.7), no console errors.
- Production playback attempt (expected blocker): player showed clear error `The stream API blocked this browser request (CORS)... Open the source player for this title: https://cdn154.thechessroom.site/watch/912`. This confirms graceful failure and source link; playback was **not** claimed working on production.

## Known limitations / notes

- Production browser playback is blocked by TunReplay API CORS (see above). Catalog/TMDB/UI work on production; playback works in a same-origin/CORS-enabled test harness.
- TMDB auto-matching is exact-title/year based; a few sparse-metadata same-title matches may be semantically imperfect (left as matched by rule, visible in cache/status; can be tightened later by adding manual overrides without changing the catalog JSON).
- Large CDN fragments can be slow on first part (observed during test), but playback started once first part appended.
- Temporary local harness files were created under `%TEMP%` for testing only and were not committed.

## Rollback

Do **not** use `git reset --hard` / force-push for routine rollback.

Safe options:
- Revert the feature commit on `main-ktv`: `git revert fec7dd319d5dfe672f5b592272bb1cdb7b8013e7` (then push normally).
- Or create a hotfix branch from checkpoint tag/branch: `git checkout -b rollback/tunisia before-tunisia-movies` (or from `checkpoint/before-tunisia-movies`) and cherry-pick/revert as needed.

Checkpoint references:
- Branch: `checkpoint/before-tunisia-movies` (`304887a24428c5841669c288af3175932f04d7ab`)
- Tag: `before-tunisia-movies` (`0b12542457d610dca81a38ed0ed21b4212879f33`)
- Baseline: `0b12542457d610dca81a38ed0ed21b4212879f33`
- Feature commit: `fec7dd319d5dfe672f5b592272bb1cdb7b8013e7`
