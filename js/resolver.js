var Resolver = (function () {
  var API_BASE = 'https://showbox-api-1.onrender.com';
  var FALLBACK_BASE = 'https://febbox-resolver-api.vercel.app';
  var TIMEOUT_MS = 20000;

  function api() { return API_BASE.replace(/\/$/, ''); }
  function fallbackApi() { return FALLBACK_BASE.replace(/\/$/, ''); }

  // ── Render health tracking (auto-recovery to primary) ────────────
  var renderFailures = 0;
  var renderCooldownUntil = 0;
  var MAX_CONSECUTIVE_FAILURES = 3;
  var COOLDOWN_MS = 60000;

  function isRenderHealthy() { return Date.now() >= renderCooldownUntil; }

  function recordRenderFailure() {
    renderFailures += 1;
    if (renderFailures >= MAX_CONSECUTIVE_FAILURES) {
      renderCooldownUntil = Date.now() + COOLDOWN_MS;
    }
  }

  function recordRenderSuccess() {
    renderFailures = 0;
    renderCooldownUntil = 0;
  }

  // Fallback is allowed only for transport failures the brief calls out:
  // suspended / sleeping / unavailable (network), timeout, HTTP 429, HTTP 5xx.
  // Normal client errors (400 / 401 / 403 / 404) must NOT switch to Vercel.
  function isRetryable(status) {
    if (status === undefined || status === null) return true; // network or timeout
    if (status === 429) return true;
    if (status >= 500 && status < 600) return true;
    return false;
  }

  // ── Fetch from a single base with timeout and useful errors ──────
  async function fetchJSONFrom(base, path) {
    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = controller
      ? setTimeout(function () { controller.abort(); }, TIMEOUT_MS)
      : null;
    var res;
    try {
      res = await fetch(base + path, {
        signal: controller ? controller.signal : undefined
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        var timeoutErr = new Error('Request timed out — the API may be waking up, please try again');
        timeoutErr.code = 'TIMEOUT';
        throw timeoutErr;
      }
      var netErr = new Error('Network error: ' + ((err && err.message) || err));
      netErr.code = 'NETWORK';
      throw netErr;
    } finally {
      if (timer) clearTimeout(timer);
    }

    var text = await res.text();
    var data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { /* keep null */ }

    if (!res.ok) {
      var msg = (data && (data.error || data.message)) || ('HTTP ' + res.status);
      var httpErr = new Error(msg);
      httpErr.status = res.status;
      throw httpErr;
    }
    if (data && data.error) {
      // A 2xx body carrying an error is an API-level refusal, not a
      // transport failure, so it does not trigger failover.
      var apiErr = new Error(data.error);
      apiErr.status = res.status;
      apiErr.apiError = true;
      throw apiErr;
    }
    return data;
  }

  // ── Fetch with automatic failover: Render (primary) → Vercel ─────
  async function fetchJSON(path) {
    if (isRenderHealthy()) {
      try {
        var primaryData = await fetchJSONFrom(api(), path);
        recordRenderSuccess();
        return primaryData;
      } catch (err) {
        if (err && err.apiError) throw err;
        if (isRetryable(err && err.status)) {
          recordRenderFailure();
          // fall through to the Vercel fallback
        } else {
          throw err; // client error — do not fail over
        }
      }
    }
    return await fetchJSONFrom(fallbackApi(), path);
  }

  function normalize(str) {
    return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function naturalCompare(a, b) {
    return String(a || '').localeCompare(String(b || ''), undefined, {
      numeric: true,
      sensitivity: 'base'
    });
  }

  // ── Search: prefer exact title, then year, then first result ────
  async function searchTitle(title, year, type, tmdbId, season, episode) {
    var searchPath =
      '/api/search?type=' + encodeURIComponent(type) +
      '&title=' + encodeURIComponent(title) +
      '&year=' + encodeURIComponent(year || '');
    // FEBCloud index lookup requires the exact TMDB ID. Keep it optional so
    // older callers continue through the unchanged legacy search fallbacks.
    if (tmdbId !== undefined && tmdbId !== null && String(tmdbId).trim()) {
      searchPath += '&tmdb_id=' + encodeURIComponent(String(tmdbId).trim());
    }
    if (type === 'tv' && Number(season) > 0) {
      searchPath += '&season=' + encodeURIComponent(String(Number(season)));
    }
    if (type === 'tv' && Number(episode) > 0) {
      searchPath += '&episode=' + encodeURIComponent(String(Number(episode)));
    }
    var data = await fetchJSON(searchPath);
    var results = (data && data.list)
      ? data.list
      : (Array.isArray(data) ? data : []);
    if (!results.length) throw new Error('Not found on Showbox');

    var target = normalize(title);
    var ranked = results.map(function (r, i) {
      var name = normalize(r.title || r.name || '');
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
    var data = await fetchJSON(
      '/api/febbox/id?id=' + encodeURIComponent(showboxId) +
      '&type=' + encodeURIComponent(typeNum)
    );
    if (!data || !data.febBoxId) throw new Error('This film is not available yet — please check another day');
    return data.febBoxId;
  }

  async function getAllFiles(shareKey) {
    var files = await fetchJSON(
      '/api/febbox/files?shareKey=' + encodeURIComponent(shareKey) + '&parent_id=0'
    );
    if (!Array.isArray(files) || !files.length) throw new Error('No files found');
    return files;
  }

  async function getFilesInFolder(shareKey, parentId) {
    var files = await fetchJSON(
      '/api/febbox/files?shareKey=' + encodeURIComponent(shareKey) +
      '&parent_id=' + encodeURIComponent(parentId)
    );
    return Array.isArray(files) ? files : [];
  }

  async function getLinks(shareKey, fid) {
    var data = await fetchJSON(
      '/api/febbox/links?shareKey=' + encodeURIComponent(shareKey) +
      '&fid=' + encodeURIComponent(fid)
    );
    var links = (data && data.links) ? data.links : data;
    if (links && links.error) throw new Error(links.error);
    if (!Array.isArray(links) || !links.length) {
      throw new Error(
        'No stream links are available for this file right now'
      );
    }

    var usable = links.map(function (l) {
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

  // ── Size parsing: "3.61 GB" must beat "800 MB" ──────────────────
  function parseSize(value) {
    if (typeof value === 'number') return value;
    var m = /^\s*([\d.,]+)\s*([kmgtp]i?b?|[kmgtp]?)\s*$/i.exec(String(value || ''));
    if (!m) return 0;
    var amount = parseFloat(m[1].replace(/,/g, '')) || 0;
    var unit = (m[2] || '').toLowerCase();
    var powers = {
      b: 0, k: 1, kb: 1, kib: 1, m: 2, mb: 2, mib: 2,
      g: 3, gb: 3, gib: 3, t: 4, tb: 4, tib: 4,
      p: 5, pb: 5, pib: 5
    };
    return amount * Math.pow(1024, powers[unit] || 0);
  }

  function bestFile(files) {
    return files.reduce(function (best, cur) {
      var d = parseSize(cur.file_size) - parseSize(best.file_size);
      if (d > 0) return cur;
      if (d === 0) return naturalCompare(cur.file_name, best.file_name) > 0 ? cur : best;
      return best;
    }, files[0]);
  }

  function isVideo(f) {
    return !!(f && f.fid !== undefined && !f.is_dir);
  }

  // ── Season / episode name parsing ───────────────────────────────
  function seasonFromName(name) {
    var n = String(name || '').toLowerCase();
    var m = /\bseason\s*[-_. ]?\s*0*(\d{1,3})\b/.exec(n);
    if (m) return parseInt(m[1], 10);
    m = /(?:^|[ ._-])s[ ._-]*0*(\d{1,3})(?:$|[ ._-])/.exec(n);
    return m ? parseInt(m[1], 10) : null;
  }

  // Only parse explicit episode markers. Arbitrary numbers in release names
  // (year, resolution, codec, etc.) must never be treated as episode numbers.
  function episodeInfo(name) {
    var n = String(name || '').toLowerCase();
    var m = /\bs\s*0*(\d{1,3})\s*[-_. ]?\s*e\s*0*(\d{1,4})\b/.exec(n);
    if (m) return { season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };

    m = /\b0*(\d{1,3})\s*[x×]\s*0*(\d{1,4})\b/.exec(n);
    if (m) return { season: parseInt(m[1], 10), episode: parseInt(m[2], 10) };

    m = /\b(?:episode|ep|e)\s*[-_. ]?\s*0*(\d{1,4})\b/.exec(n);
    return { season: null, episode: m ? parseInt(m[1], 10) : null };
  }

  function qualityRank(label) {
    var q = String(label || '').toLowerCase().replace(/\s+/g, '');
    if (!q) return null;
    if (q.indexOf('org') !== -1 || q.indexOf('original') !== -1 || q.indexOf('source') !== -1) return 10000;
    var m = q.match(/([0-9]{3,4})p/);
    if (m) return parseInt(m[1], 10);
    if (q.indexOf('4k') !== -1 || q.indexOf('2160') !== -1 || q.indexOf('uhd') !== -1) return 2160;
    if (q.indexOf('1080') !== -1) return 1080;
    if (q.indexOf('720') !== -1) return 720;
    if (q.indexOf('480') !== -1) return 480;
    if (q.indexOf('360') !== -1) return 360;
    if (q.indexOf('240') !== -1) return 240;
    return null;
  }

  function isDirectVideoUrl(url) {
    return /\.(mp4|mkv|webm|mov|avi)(?:[?#]|$)/i.test(String(url || ''));
  }

  function isHlsUrl(url) {
    return /\.m3u8(?:[?#]|$)/i.test(String(url || ''));
  }

  function dedupeLinks(links) {
    var out = [];
    var seen = Object.create(null);
    (links || []).forEach(function (link) {
      var url = link && link.url ? String(link.url) : '';
      if (!url || seen[url]) return;
      seen[url] = true;
      out.push(link);
    });
    return out;
  }

  function scoreLinks(links, file) {
    var deduped = dedupeLinks(links).filter(function (l) { return l && l.url; });
    var byRank = Object.create(null);
    var byLabel = Object.create(null);
    var hasOrg = false;
    var hasHls = false;
    var hlsCount = 0;
    var maxPlayableRank = 0;
    var maxHlsRank = 0;
    var has4k = false;

    deduped.forEach(function (link) {
      var label = String(link.quality || link.name || '');
      var normLabel = label.trim().toLowerCase();
      if (normLabel) byLabel[normLabel] = true;
      var rank = qualityRank(label);
      if (rank === 10000) hasOrg = true;
      if (rank && rank !== 10000) {
        byRank[String(rank)] = true;
        if (rank > maxPlayableRank) maxPlayableRank = rank;
        if (rank >= 2160) has4k = true;
      }
      if (isHlsUrl(link.url)) {
        hasHls = true;
        hlsCount += 1;
        if (rank && rank !== 10000 && rank > maxHlsRank) maxHlsRank = rank;
      }
    });

    var distinctPlayableRanks = Object.keys(byRank).length;
    var distinctLabels = Object.keys(byLabel).length;
    var usefulCount = distinctPlayableRanks + (hasOrg ? 1 : 0);
    // Prefer real HLS quality coverage first (playable on Android + desktop),
    // then 4K availability, then number of playable variants, then HLS count.
    // Raw source size is only a final deterministic tie-breaker.
    var score = 0;
    if (hasHls) score += 100000;
    if (has4k) score += 20000;
    score += distinctPlayableRanks * 1000;
    score += Math.min(hlsCount, 10) * 50;
    if (maxHlsRank) score += Math.min(maxHlsRank, 4320);
    if (hasOrg) score += 10;
    // A direct-only ORG with no HLS variants is still usable but much less useful.
    if (!hasHls && hasOrg && distinctPlayableRanks === 0) score += 5;

    return {
      links: deduped,
      score: score,
      distinctPlayableRanks: distinctPlayableRanks,
      distinctLabels: distinctLabels,
      usefulCount: usefulCount,
      has4k: has4k,
      hasHls: hasHls,
      hlsCount: hlsCount,
      maxHlsRank: maxHlsRank,
      hasOrg: hasOrg,
      fileSize: parseSize(file && file.file_size)
    };
  }

  function nameQualityBonus(name) {
    var n = String(name || '').toLowerCase();
    var bonus = 0;
    if (/2160p|4k|\buhd\b/.test(n)) bonus += 40;
    if (/1080p/.test(n)) bonus += 20;
    if (/720p/.test(n)) bonus += 10;
    if (/remux|bluray|webrip|web-dl/.test(n)) bonus += 2;
    return bonus;
  }

  function pickCandidateFiles(files, maxCandidates) {
    var list = (files || []).filter(function (f) { return f && f.fid !== undefined && f.fid !== null; }).slice();
    if (!list.length) return [];
    var sortedBySize = list.slice().sort(function (a, b) {
      var sa = parseSize(a.file_size), sb = parseSize(b.file_size);
      if (sb !== sa) return sb - sa;
      return naturalCompare(a.file_name, b.file_name);
    });
    var sortedByNameHint = list.slice().sort(function (a, b) {
      var ba = nameQualityBonus(a.file_name), bb = nameQualityBonus(b.file_name);
      if (bb !== ba) return bb - ba;
      var sa = parseSize(a.file_size), sb = parseSize(b.file_size);
      if (sb !== sa) return sb - sa;
      return naturalCompare(a.file_name, b.file_name);
    });

    var picked = [];
    var seen = Object.create(null);
    function add(file) {
      if (!file) return;
      var key = String(file.fid);
      if (seen[key]) return;
      seen[key] = true;
      picked.push(file);
    }

    // Always consider the largest source and a few name-hinted sources.
    add(sortedBySize[0]);
    sortedByNameHint.slice(0, 2).forEach(add);
    sortedBySize.slice(0, maxCandidates).forEach(add);
    sortedByNameHint.slice(0, maxCandidates).forEach(add);
    // If there are only a few files total, inspect them all.
    if (list.length <= maxCandidates) list.forEach(add);
    return picked.slice(0, Math.max(1, maxCandidates));
  }

  async function resolveBestLinksForFiles(shareKey, files, opts) {
    opts = opts || {};
    var maxCandidates = Number(opts.maxCandidates) || 4;
    var candidates = pickCandidateFiles(files, maxCandidates);
    if (!candidates.length) throw new Error(opts.emptyMessage || 'No video files found in this share');

    var best = null;
    var lastErr = null;
    for (var i = 0; i < candidates.length; i++) {
      var file = candidates[i];
      try {
        var links = await getLinks(shareKey, file.fid);
        links = dedupeLinks(links).filter(function (l) { return l && l.url; });
        if (!links.length) continue;
        var scored = scoreLinks(links, file);
        scored.file = file;
        if (!best) {
          best = scored;
        } else {
          if (scored.score > best.score) {
            best = scored;
          } else if (scored.score === best.score) {
            // Deterministic tie-breakers: more HLS variants, higher HLS rank, then larger source, then name.
            if (scored.hlsCount > best.hlsCount ||
                (scored.hlsCount === best.hlsCount && scored.maxHlsRank > best.maxHlsRank) ||
                (scored.hlsCount === best.hlsCount && scored.maxHlsRank === best.maxHlsRank && scored.fileSize > best.fileSize) ||
                (scored.hlsCount === best.hlsCount && scored.maxHlsRank === best.maxHlsRank && scored.fileSize === best.fileSize && naturalCompare(file.file_name, best.file.file_name) < 0)) {
              best = scored;
            }
          }
        }
      } catch (e) {
        lastErr = e;
        // Try next candidate; missing/invalid/temporary link lookups should not block a usable source.
      }
    }

    if (best && best.links && best.links.length) {
      // Preserve the exact FebBox video context for the subtitle lookup.
      best.links.fid = String(best.file.fid);
      best.links.shareKey = String(shareKey);
      best.links.fileName = String(best.file.file_name || '');
      return best.links;
    }

    // Final fallback: try the historical largest-file behavior if candidate probing failed.
    var bySize = (files || []).filter(function (f) { return f && f.fid !== undefined && f.fid !== null; }).slice()
      .sort(function (a, b) {
        var sa = parseSize(a.file_size), sb = parseSize(b.file_size);
        if (sb !== sa) return sb - sa;
        return naturalCompare(a.file_name, b.file_name);
      });
    for (var j = 0; j < Math.min(bySize.length, 2); j++) {
      try {
        var fallbackLinks = dedupeLinks(await getLinks(shareKey, bySize[j].fid)).filter(function (l) { return l && l.url; });
        if (fallbackLinks.length) {
          fallbackLinks.fid = String(bySize[j].fid);
          fallbackLinks.shareKey = String(shareKey);
          fallbackLinks.fileName = String(bySize[j].file_name || '');
          return fallbackLinks;
        }
      } catch (e2) {
        lastErr = e2;
      }
    }

    if (lastErr) throw lastErr;
    throw new Error(opts.emptyLinksMessage || 'No streaming links were returned for this title');
  }

  // ── Public: resolve a movie ─────────────────────────────────────
  async function resolveMovie(opts) {
    var title = opts.title;
    var year = opts.year || '';

    var tmdbId = opts.tmdbId || opts.tmdb_id || opts.tmdbID || '';
    var match = await searchTitle(title, year, 'movie', tmdbId);
    var shareKey = match.mid || match.id;
    // A FEBCloud index hit already contains the exact FebBox share and file IDs.
    // Resolve that exact file directly instead of treating its share key as a Showbox ID.
    if (match.fid !== undefined && match.fid !== null) {
      return await resolveBestLinksForFiles(String(shareKey), [{
        fid: String(match.fid),
        file_name: match.file_name || '',
        file_size: match.file_size || 0
      }], {
        maxCandidates: 1,
        emptyMessage: 'Indexed FEBCloud file is not a video',
        emptyLinksMessage: 'No streaming links were returned for this indexed movie'
      });
    }
    shareKey = await getFebboxId(shareKey, '1');
    var files = await getAllFiles(shareKey);
    var videos = files.filter(isVideo);
    if (!videos.length) throw new Error('No video files found in this share');
    return await resolveBestLinksForFiles(shareKey, videos, {
      maxCandidates: 4,
      emptyMessage: 'No video files found in this share',
      emptyLinksMessage: 'No streaming links were returned for this movie'
    });
  }

  // ── Public: resolve a TV episode ────────────────────────────────
  async function resolveEpisode(opts) {
    var title = opts.title;
    var year = opts.year || '';
    var season = Number(opts.season) || 1;
    var episode = Number(opts.episode) || 1;

    var tmdbId = opts.tmdbId || opts.tmdb_id || opts.tmdbID || '';
    var match = await searchTitle(title, year, 'tv', tmdbId, season, episode);
    var shareKey = match.mid || match.id;
    // Exact episode hit from FEBCloud: resolve the indexed file without
    // walking the share tree or guessing an episode from filenames.
    if (match.fid !== undefined && match.fid !== null) {
      return await resolveBestLinksForFiles(String(shareKey), [{
        fid: String(match.fid),
        file_name: match.file_name || '',
        file_size: match.file_size || 0
      }], {
        maxCandidates: 1,
        emptyMessage: 'Indexed FEBCloud episode is not a video',
        emptyLinksMessage: 'No streaming links were returned for this indexed episode'
      });
    }
    shareKey = await getFebboxId(shareKey, '2');
    var rootFiles = await getAllFiles(shareKey);

    var seasonFolders = rootFiles.filter(function (f) {
      return f.is_dir || f.fid === undefined;
    }).filter(function (f) {
      return seasonFromName(f.file_name) === season;
    });

    var hasSeasonFolder = seasonFolders.length > 0;
    var episodeFiles = hasSeasonFolder
      ? await getFilesInFolder(shareKey, seasonFolders[0].fid)
      : rootFiles;

    var videos = episodeFiles.filter(isVideo);
    if (!videos.length) throw new Error('No episode files found for season ' + season);
    videos.sort(function (a, b) { return naturalCompare(a.file_name, b.file_name); });

    // A filename with SxxEyy/1x02 is authoritative. A plain "Episode 2"
    // is accepted only inside the requested season folder. Never infer an
    // episode from list position or arbitrary digits in a release filename.
    var matching = videos.filter(function (file) {
      var info = episodeInfo(file.file_name);
      if (info.episode !== episode) return false;
      if (info.season !== null) return info.season === season;
      return hasSeasonFolder;
    });

    if (matching.length > 0) {
      return await resolveBestLinksForFiles(shareKey, matching, {
        maxCandidates: 4,
        emptyMessage: 'No episode files found for season ' + season,
        emptyLinksMessage: 'No streaming links were returned for this episode'
      });
    }

    throw new Error(
      'Could not safely identify season ' + season + ' episode ' + episode +
      '. The FebBox files need an explicit SxxEyy name or a matching season folder.'
    );
  }

  async function resolve(opts) {
    if (opts.type === 'tv') return await resolveEpisode(opts);
    return await resolveMovie(opts);
  }

  return {
    resolve: resolve,
    resolveMovie: resolveMovie,
    resolveEpisode: resolveEpisode,
    getApiBase: function () { return api(); },
    setApiBase: function (v) { API_BASE = v; },
    getFallbackBase: function () { return fallbackApi(); },
    health: function () {
      return {
        failures: renderFailures,
        cooldownUntil: renderCooldownUntil,
        healthy: isRenderHealthy()
      };
    }
  };
})();
