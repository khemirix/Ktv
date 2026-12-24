/* js/resolver-api.js
 * Shared Resolver API client with automatic failover.
 *
 * Primary:  https://showbox-api-1.onrender.com  (Render)
 * Fallback: https://febbox-resolver-api.vercel.app  (Vercel)
 *
 * Failover rules:
 *   - Always try Render first when healthy.
 *   - On network error, request timeout, HTTP 429, or HTTP 5xx → retry the
 *     same request on Vercel.
 *   - On HTTP 400 / 401 / 403 / 404 → do NOT fall back (client error).
 *   - Render health is tracked; after consecutive failures it is cooled down
 *     and Vercel is used directly. When the cooldown expires Render is retried
 *     and, on success, restored as primary.
 */

(function (global) {
  'use strict';

  const PRIMARY_BASE = 'https://showbox-api-1.onrender.com';
  const FALLBACK_BASE = 'https://febbox-resolver-api.vercel.app';
  const TIMEOUT_MS = 20000;

  // ── Render health tracking ────────────────────────────────────────
  let renderFailures = 0;
  let renderCooldownUntil = 0;
  const MAX_CONSECUTIVE_FAILURES = 3;
  const COOLDOWN_MS = 60 * 1000; // 1 minute

  function isRenderHealthy() {
    return Date.now() >= renderCooldownUntil;
  }

  function recordRenderFailure() {
    renderFailures++;
    if (renderFailures >= MAX_CONSECUTIVE_FAILURES) {
      renderCooldownUntil = Date.now() + COOLDOWN_MS;
    }
  }

  function recordRenderSuccess() {
    renderFailures = 0;
    renderCooldownUntil = 0;
  }

  // Whether an HTTP status code should trigger a fallback to Vercel.
  function isRetryable(status) {
    // No status = network/timeout error → retryable
    if (status === undefined) return true;
    // 429 Too Many Requests → retryable
    if (status === 429) return true;
    // 5xx → retryable
    if (status >= 500 && status < 600) return true;
    // 400, 401, 403, 404 and anything else → NOT retryable
    return false;
  }

  // ── Low-level fetch with timeout ──────────────────────────────────
  async function fetchJSON(base, path) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(function () { controller.abort(); }, TIMEOUT_MS) : null;
    let res;
    try {
      res = await fetch(base + path, { signal: controller ? controller.signal : undefined });
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (err && err.name === 'AbortError') {
        const e = new Error('Request timed out — the API may be waking up, please try again');
        e.code = 'TIMEOUT';
        throw e;
      }
      const e = new Error('Network error: ' + ((err && err.message) || err));
      e.code = 'NETWORK';
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }

    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) {}

    if (!res.ok) {
      const e = new Error((data && (data.error || data.message)) || ('HTTP ' + res.status));
      e.status = res.status;
      e.data = data;
      e.code = 'HTTP';
      throw e;
    }
    if (data && data.error) {
      const e = new Error(data.error);
      e.data = data;
      e.code = 'API';
      throw e;
    }
    return data;
  }

  // Try one API base; returns { ok, data, err, base }.
  async function tryBase(base, path) {
    try {
      const data = await fetchJSON(base, path);
      return { ok: true, data: data, base: base };
    } catch (err) {
      return { ok: false, err: err, base: base };
    }
  }

  // ── Core: fetch with automatic failover (Render → Vercel) ─────────
  async function fetchWithFailover(path) {
    // Try Render first if healthy
    if (isRenderHealthy()) {
      const r = await tryBase(PRIMARY_BASE, path);
      if (r.ok) {
        recordRenderSuccess();
        return r.data;
      }
      // Render failed
      if (isRetryable(r.err.status)) {
        recordRenderFailure();
        // fall through to Vercel
      } else {
        // Client error (400 / 401 / 403 / 404) — do NOT fall back
        throw r.err;
      }
    }

    // Try Vercel fallback
    const fb = await tryBase(FALLBACK_BASE, path);
    if (fb.ok) {
      return fb.data;
    }
    throw fb.err;
  }

  // ── Helpers for matching / normalizing ────────────────────────────
  function normalize(str) {
    return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function naturalCompare(a, b) {
    return String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });
  }

  // Search for a title and return the best matching share.
  async function searchTitle(title, year, type) {
    const data = await fetchWithFailover(
      '/api/search?type=' + encodeURIComponent(type) + '&title=' + encodeURIComponent(title)
    );
    const results = (data && data.list) || (Array.isArray(data) ? data : []);
    if (!results.length) throw new Error('Not found on resolver API');

    const target = normalize(title);
    const ranked = results.map(function (r, i) {
      const name = normalize(r.title || r.name || '');
      var score = 0;
      if (name === target) score += 100;
      else if (name.indexOf(target) === 0) score += 60;
      else if (name.indexOf(target) !== -1) score += 30;
      if (year && String(r.year) === String(year)) score += 50;
      return { item: r, score: score, index: i };
    }).sort(function (a, b) {
      return (b.score - a.score) || (a.index - b.index);
    });

    return ranked[0].item;
  }

  async function getFebboxId(showboxId, typeNum) {
    if (!showboxId) throw new Error('Showbox ID missing');
    const data = await fetchWithFailover(
      '/api/febbox/id?id=' + encodeURIComponent(showboxId) + '&type=' + encodeURIComponent(typeNum)
    );
    if (!data || !data.febBoxId) throw new Error('This film is not available yet — please check another day');
    return data.febBoxId;
  }

  async function getAllFiles(shareKey) {
    const files = await fetchWithFailover(
      '/api/febbox/files?shareKey=' + encodeURIComponent(shareKey) + '&parent_id=0'
    );
    if (!Array.isArray(files) || !files.length) throw new Error('No files found');
    return files;
  }

  async function getFilesInFolder(shareKey, parentId) {
    const files = await fetchWithFailover(
      '/api/febbox/files?shareKey=' + encodeURIComponent(shareKey) + '&parent_id=' + encodeURIComponent(parentId)
    );
    return Array.isArray(files) ? files : [];
  }

  async function getLinks(shareKey, fid) {
    const data = await fetchWithFailover(
      '/api/febbox/links?shareKey=' + encodeURIComponent(shareKey) + '&fid=' + encodeURIComponent(fid)
    );
    const links = (data && data.links) || data;
    if (links && links.error) throw new Error(links.error);
    if (!Array.isArray(links) || !links.length) {
      throw new Error('No stream links are available for this file right now');
    }
    const usable = links.map(function (l) {
      return {
        url: l.url,
        quality: l.quality || l.name || '',
        name: l.name || '',
        size: l.size || '',
        speed: l.speed || ''
      };
    }).filter(function (l) { return !!l.url; });
    if (!usable.length) throw new Error('No playable links returned');
    return usable;
  }

  function parseSize(value) {
    if (typeof value === 'number') return value;
    const m = /^\s*([\d.,]+)\s*([kmgtp]i?b?|[kmgtp]?)\s*$/i.exec(String(value || ''));
    if (!m) return 0;
    const amount = parseFloat(m[1].replace(/,/g, '')) || 0;
    const unit = (m[2] || '').toLowerCase();
    const powers = {
      b: 0, k: 1, kb: 1, kib: 1, m: 2, mb: 2, mib: 2,
      g: 3, gb: 3, gib: 3, t: 4, tb: 4, tib: 4,
      p: 5, pb: 5, pib: 5
    };
    return amount * Math.pow(1024, powers[unit] || 0);
  }

  function bestFile(files) {
    return files.reduce(function (best, cur) {
      const d = parseSize(cur.file_size) - parseSize(best.file_size);
      if (d > 0) return cur;
      if (d === 0) return naturalCompare(cur.file_name, best.file_name) > 0 ? cur : best;
      return best;
    }, files[0]);
  }

  function isVideo(f) {
    return !!(f && f.fid !== undefined && !f.is_dir);
  }

  function seasonFromName(name) {
    const n = String(name || '').toLowerCase();
    let m = /(?:season|s)\s*[-_. ]?\s*0*(\d{1,3})\b/.exec(n);
    if (m) return parseInt(m[1], 10);
    m = /(?:^|[\s_-])(0?\d{1,2})(?:$|[\s_-])/.exec(n);
    return m ? parseInt(m[1], 10) : null;
  }

  function episodeInfo(name) {
    const n = String(name || '').toLowerCase();
    let m = /\bs\s*0*(\d{1,3})\s*[-_. ]?\s*e\s*0*(\d{1,4})\b/.exec(n);
    if (m) return { season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };
    m = /\b0*(\d{1,3})\s*[x×]\s*0*(\d{1,4})\b/.exec(n);
    if (m) return { season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };
    var episode = null;
    m = /\b(?:episode|ep|e)\s*[-_. ]?\s*0*(\d{1,4})\b/.exec(n);
    if (m) episode = parseInt(m[1], 10);
    if (episode === null) {
      const parts = n.split(/[^0-9]+/);
      for (let i = 0; i < parts.length; i++) {
        if (parts[i] && parts[i].length <= 2) {
          const value = parseInt(parts[i], 10);
          if (value >= 1 && value <= 99) { episode = value; break; }
        }
      }
    }
    return { season: null, episode: episode };
  }

  // ── Public: resolve a movie ───────────────────────────────────────
  async function resolveMovie(opts) {
    const match = await searchTitle(opts.title, opts.year || '', 'movie');
    const shareKey = await getFebboxId(match.mid || match.id, '1');
    const files = await getAllFiles(shareKey);
    const videos = files.filter(isVideo);
    if (!videos.length) throw new Error('No video files found in this Febbox share');
    return await getLinks(shareKey, bestFile(videos).fid);
  }

  // ── Public: resolve a TV episode ──────────────────────────────────
  async function resolveEpisode(opts) {
    const title = opts.title;
    const year = opts.year || '';
    const season = Number(opts.season) || 1;
    const episode = Number(opts.episode) || 1;

    const match = await searchTitle(title, year, 'tv');
    const shareKey = await getFebboxId(match.mid || match.id, '2');
    const rootFiles = await getAllFiles(shareKey);

    const seasonFolders = rootFiles.filter(function (f) {
      return f.is_dir || f.fid === undefined;
    }).filter(function (f) {
      return seasonFromName(f.file_name) === season;
    });

    const episodeFiles = seasonFolders.length
      ? await getFilesInFolder(shareKey, seasonFolders[0].fid)
      : rootFiles;

    const videos = episodeFiles.filter(isVideo);
    if (!videos.length) throw new Error('No episode files found for season ' + season);
    videos.sort(function (a, b) { return naturalCompare(a.file_name, b.file_name); });

    const seasonVideos = videos.filter(function (f) {
      const info = episodeInfo(f.file_name);
      return info.season !== null && info.season === season;
    });
    const pool = seasonVideos.length ? seasonVideos : videos;

    let epFile = pool.filter(function (f) {
      return episodeInfo(f.file_name).episode === episode;
    })[0];
    if (!epFile) epFile = pool[episode - 1] || pool[0];
    return await getLinks(shareKey, epFile.fid);
  }

  // ── Public entry point ────────────────────────────────────────────
  async function resolve(opts) {
    if (opts && opts.type === 'tv') return await resolveEpisode(opts);
    return await resolveMovie(opts);
  }

  // ── Expose ────────────────────────────────────────────────────────
  global.ResolverAPI = {
    resolve: resolve,
    resolveMovie: resolveMovie,
    resolveEpisode: resolveEpisode,
    searchTitle: searchTitle,
    getPrimaryBase: function () { return PRIMARY_BASE; },
    getFallbackBase: function () { return FALLBACK_BASE; },
    health: function () {
      return {
        failures: renderFailures,
        cooldownUntil: renderCooldownUntil,
        healthy: isRenderHealthy()
      };
    }
  };
})(window);
