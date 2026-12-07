var Resolver = (function () {
  // KTV Stream Resolver API (Render). Change this to your deployed URL.
  // You can also override at runtime: localStorage.setItem('ktv_stream_api', 'https://your-app.onrender.com')
  var DEFAULT_API_BASE = 'https://ktv-stream-resolver.onrender.com';
  var TIMEOUT_MS = 15000; // per request
  var POLL_MS = 2000;
  var MAX_WAIT_MS = 180000; // total wait for Render cold start + challenge

  function api() {
    var fromWindow = (typeof window !== 'undefined' && window.KTV_STREAM_API) ? String(window.KTV_STREAM_API) : '';
    var fromStorage = '';
    try { fromStorage = localStorage.getItem('ktv_stream_api') || ''; } catch (e) {}
    return (fromWindow || fromStorage || DEFAULT_API_BASE).replace(/\/$/, '');
  }

  async function fetchJSON(url, options, retries) {
    retries = typeof retries === 'number' ? retries : 2;
    var lastErr;
    for (var attempt = 0; attempt <= retries; attempt++) {
      var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var timer = controller ? setTimeout(function () { controller.abort(); }, TIMEOUT_MS) : null;
      try {
        var res = await fetch(url, Object.assign({ signal: controller ? controller.signal : undefined }, options || {}));
        var text = await res.text();
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { /* keep null */ }
        if (!res.ok) {
          var msg = (data && (data.error || data.message)) || ('HTTP ' + res.status);
          // Retry on gateway/service wake errors
          if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < retries) {
            lastErr = new Error(msg);
            await new Promise(function (r) { setTimeout(r, 3000); });
            continue;
          }
          throw new Error(msg);
        }
        if (data && data.error) throw new Error(data.error);
        return data;
      } catch (err) {
        lastErr = err;
        var isAbort = err && err.name === 'AbortError';
        var msg2 = isAbort ? 'Request timed out. The stream service may be waking up (Render free tier). Please try again.' : ((err && err.message) || String(err));
        if (attempt < retries) {
          await new Promise(function (r) { setTimeout(r, 3000); });
          continue;
        }
        throw new Error(msg2);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw lastErr || new Error('Request failed');
  }

  function normalizeLinks(data) {
    var links = (data && data.links) ? data.links : [];
    if (!Array.isArray(links)) links = [];
    links = links.map(function (l) {
      return {
        url: l.url,
        quality: l.quality || l.name || l.resolution || '',
        name: l.name || l.quality || '',
        size: l.size || '',
        speed: l.speed || ''
      };
    }).filter(function (l) { return !!l.url; });

    if (!links.length && data && data.url) {
      links = [{ url: data.url, quality: data.quality || 'Auto', name: data.quality || 'Auto', size: '', speed: '' }];
    }
    if (!links.length) throw new Error('No playable stream links returned');
    return links;
  }

  async function resolveViaAsyncJob(tmdbId, type, season, episode) {
    // Start async job (avoids Render free-tier 30s gateway timeout)
    var job = await fetchJSON(api() + '/resolve-async', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tmdb_id: String(tmdbId),
        media_type: type,
        season: type === 'tv' ? Number(season) : null,
        episode: type === 'tv' ? Number(episode) : null,
        quality: 'best'
      })
    });

    if (!job || !job.job_id) throw new Error('Failed to start stream resolution job');
    if (job.status === 'done' && job.result) return normalizeLinks(job.result);
    if (job.status === 'error') throw new Error(job.error || 'Stream resolution failed');

    var started = Date.now();
    while (Date.now() - started < MAX_WAIT_MS) {
      await new Promise(function (r) { setTimeout(r, POLL_MS); });
      var status = await fetchJSON(api() + '/job/' + encodeURIComponent(job.job_id));
      if (status.status === 'done' && status.result) return normalizeLinks(status.result);
      if (status.status === 'error') throw new Error(status.error || 'Stream resolution failed');
      // pending -> keep polling
    }
    throw new Error('Stream resolution timed out. Please try again.');
  }

  async function resolveByTmdb(tmdbId, type, season, episode) {
    if (!tmdbId) throw new Error('Missing TMDB ID');
    // Use async job pattern (safe for Render free tier)
    return await resolveViaAsyncJob(tmdbId, type, season, episode);
  }

  async function resolveMovie(opts) {
    opts = opts || {};
    if (opts.tmdbId) return await resolveByTmdb(opts.tmdbId, 'movie');
    throw new Error('Missing TMDB ID for movie');
  }

  async function resolveEpisode(opts) {
    opts = opts || {};
    var season = Number(opts.season) || 1;
    var episode = Number(opts.episode) || 1;
    if (opts.tmdbId) return await resolveByTmdb(opts.tmdbId, 'tv', season, episode);
    throw new Error('Missing TMDB ID for TV episode');
  }

  async function resolve(opts) {
    if (opts && opts.type === 'tv') return await resolveEpisode(opts);
    return await resolveMovie(opts);
  }

  return {
    resolve: resolve,
    resolveMovie: resolveMovie,
    resolveEpisode: resolveEpisode,
    getApiBase: function () { return api(); },
    setApiBase: function (v) {
      DEFAULT_API_BASE = v;
      try { localStorage.setItem('ktv_stream_api', v); } catch (e) {}
    }
  };
})();
