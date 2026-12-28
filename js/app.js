window.IS_TV_APP =
  navigator.userAgent.includes("Tizen") ||
  navigator.userAgent.includes("SMART-TV") ||
  window.location !== window.parent.location;

var _cardItems = {};
var _cardCounter = 0;
function _storeItem(item) { var k = ++_cardCounter; _cardItems[k] = item; return k; }

(function () {
  var mainContent = document.getElementById('mainContent');
  var navButtons = Array.prototype.slice.call(document.querySelectorAll('.nav-tabs-custom .tab-btn'));
  var tabBtns = Array.prototype.slice.call(document.querySelectorAll('button.tab-btn[data-tab]'));
  var searchInput = document.getElementById('searchInput');

  var params = new URLSearchParams(window.location.search);
  var requestedTab = params.get('tab');
  var currentTab = requestedTab === 'tv' ? 'tv'
    : (requestedTab === 'tunisia' ? 'tunisia' : 'movies');

  var _imdbCache = {};        // tmdbId -> imdbId
  var _tvContext = null;      // active series context for the player panel
  var _detailsContext = null; // active details modal context
  var _detailsToken = 0;
  var _catalogToken = 0;
  var _searchToken = 0;
  var _searchTimer = null;
  var _searchState = { query: '', filter: 'all', results: [] };

  var NO_POSTER = 'https://placehold.co/400x600/1a1a1a/666666?text=No+Poster';

  var MOVIE_SECTIONS = [
    { title: 'Trending Movies', load: function () { return TMDB.trendingMovies(); } },
    { title: 'Popular Movies', load: function () { return TMDB.moviesPopular(); } },
    { title: 'Recently Added Movies', load: function () { return TMDB.moviesRecentlyAdded(); } },
    { title: 'Top Rated Movies', load: function () { return TMDB.moviesTopRated(); } },
    { title: 'Action Movies', load: function () { return TMDB.discoverMovies(28); } },
    { title: 'Comedy Movies', load: function () { return TMDB.discoverMovies(35); } },
    { title: 'Drama Movies', load: function () { return TMDB.discoverMovies(18); } },
    { title: 'Horror Movies', load: function () { return TMDB.discoverMovies(27); } },
    { title: 'Recommended Movies', load: function () { return TMDB.moviesRecommended(); } }
  ];

  var TV_SECTIONS = [
    { title: 'Trending TV Shows', load: function () { return TMDB.trendingTv(); } },
    { title: 'Popular Series', load: function () { return TMDB.tvPopular(); } },
    { title: 'Recently Added Series', load: function () { return TMDB.tvRecentlyAdded(); } },
    { title: 'Top Rated Series', load: function () { return TMDB.tvTopRated(); } },
    { title: 'Drama Series', load: function () { return TMDB.discoverTv(18); } },
    { title: 'Comedy Series', load: function () { return TMDB.discoverTv(35); } },
    { title: 'Anime', load: function () { return TMDB.tvAnime(); } },
    { title: 'Recommended Series', load: function () { return TMDB.tvRecommended(); } }
  ];

  // ── Small helpers ────────────────────────────────────────────────
  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function yearOf(item) {
    return ((item && (item.release_date || item.first_air_date)) || '').split('-')[0] || 'N/A';
  }

  function typeOf(item) {
    return item && item.media_type === 'tv' ? 'tv' : 'movie';
  }

  function posterUrl(item) {
    if (item && item.posterUrl) return item.posterUrl;
    return item && item.poster_path ? TMDB.IMG + item.poster_path : NO_POSTER;
  }

  function backdropUrl(item) {
    if (!item) return '';
    if (item.backdrop_path) return TMDB.IMG_HD + item.backdrop_path;
    return item.poster_path ? TMDB.IMG_HD + item.poster_path : '';
  }

  function updateBodyLock() {
    var playerModal = document.getElementById('playerModal');
    var detailsModal = document.getElementById('detailsModal');
    var locked = (playerModal && playerModal.classList.contains('active')) ||
                 (detailsModal && !detailsModal.hidden);
    document.body.style.overflow = locked ? 'hidden' : '';
  }

  // ── TV remote navigation ────────────────────────────────────────
  if (window.IS_TV_APP) {
    document.body.classList.add('tv-mode');
    document.addEventListener('keydown', function (e) {
      var scope = document;
      var playerModal = document.getElementById('playerModal');
      var detailsModal = document.getElementById('detailsModal');
      // The custom player owns its own keyboard/TV navigation.
      if (playerModal && playerModal.classList.contains('active')) return;
      if (detailsModal && !detailsModal.hidden) scope = detailsModal;

      var focusable = Array.prototype.slice.call(scope.querySelectorAll('[tabindex="0"]:not([disabled])'))
        .filter(function (el) { return el.offsetParent !== null; });
      if (!focusable.length) return;
      var index = focusable.indexOf(document.activeElement);
      if (index === -1) { focusable[0].focus(); return; }
      switch (e.keyCode) {
        case 37: index = Math.max(0, index - 1); break;
        case 39: index = Math.min(focusable.length - 1, index + 1); break;
        case 38: index = Math.max(0, index - 5); break;
        case 40: index = Math.min(focusable.length - 1, index + 5); break;
        case 13: document.activeElement.click(); return;
        case 10009: closePlayer(); closeDetails(); document.body.style.cursor = 'none'; return;
        default: return;
      }
      e.preventDefault();
      focusable[index].focus();
    });
    window.addEventListener('load', function () {
      var first = document.querySelector('[tabindex="0"]');
      if (first) first.focus();
    });
  }

  // ── Player delegation ───────────────────────────────────────────
  // Playback, quality, subtitles, audio, fullscreen, and keyboard handling
  // live in PlayerController + PlayerUI. This file only supplies metadata and
  // episode context to them.
  var player = PlayerController.create({ video: document.getElementById('playerVideo') });
  var playerUi = PlayerUI.create(player, { onClose: closePlayer });
  window.KtvPlayer = player;
  window.KtvPlayerUI = playerUi;
  window.KtvHistory = {
    open: function (contentId, restart) { return openHistoryRecord(contentId, !!restart); },
    remove: function (contentId) { return removeHistoryRecord(contentId); },
    clear: function () { return clearWatchHistory(); },
    refresh: function () { return renderPersonalSections(); }
  };

  // Tunisia-only fallback link. It is added only while a Tunisia title is
  // active and only to the error panel; no other playback path is affected.
  if (window.Tunisia) {
    player.on('statechange', function (state) {
      if (!state || state.status !== 'error' || !Tunisia.isActive()) return;
      var item = Tunisia.activeItem();
      var source = item && item.stream;
      var box = document.getElementById('playerErrorMsg');
      if (!source || !box || box.querySelector('a[data-tunisia-source]')) return;
      var link = document.createElement('a');
      link.href = source;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Open source player for this title';
      link.setAttribute('data-tunisia-source', '1');
      link.style.display = 'block';
      link.style.marginTop = '10px';
      link.style.color = '#7dd3fc';
      box.appendChild(link);
    });
  }

  // TMDB enrichment finishes after the first Tunisia render. Refresh that rail
  // only, and never disturb another tab or an active search.
  if (window.Tunisia) {
    Tunisia.onUpdate(function () {
      if (currentTab !== 'tunisia' || _searchState.query) return;
      var items = Tunisia.items();
      if (items.length) renderTunisiaItems(items);
    });
  }

  function showPlaybackError(message) {
    player.showError(message);
  }

  function openModal() {
    playerUi.open();
    updateBodyLock();
  }

  function closePlayer() {
    if (player && typeof player.saveProgressNow === 'function') player.saveProgressNow();
    player.close();
    if (window.Tunisia) Tunisia.endPlayback();
    playerUi.close();
    _tvContext = null;
    updateBodyLock();
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(function () {});
    }
  }

  function playLinks(links, title, opts) {
    openModal();
    var playbackOpts = Object.assign({}, opts || {});
    // Pass the selected FebBox file/share identifiers to subtitle discovery.
    if (links && links.fid != null) playbackOpts.fid = String(links.fid);
    if (links && links.shareKey) playbackOpts.shareKey = String(links.shareKey);
    if (links && links.fileName) playbackOpts.fileName = String(links.fileName);
    return player.open(links, title, playbackOpts);
  }

  // Only these fields cross into the player. Signed stream URLs, FebBox
  // credentials, and browsing history are never passed to the resolver.
  function pickPlaybackExtras(opts) {
    var out = {};
    ['resumeAt', 'restart', 'contentId', 'seriesTitle', 'episodeName'].forEach(function (key) {
      if (opts && Object.prototype.hasOwnProperty.call(opts, key)) out[key] = opts[key];
    });
    return out;
  }


  // ── Season / episode rendering (shared by details + player panel) ─
  function renderSeasonTabs(container, seasons, onSelect, activeSeason) {
    if (!container) return;
    container.innerHTML = '';
    seasons.forEach(function (s) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'season-tab' + (s.season_number === activeSeason ? ' active' : '');
      btn.textContent = 'S' + String(s.season_number).padStart(2, '0');
      btn.tabIndex = 0;
      btn.addEventListener('click', function () {
        container.querySelectorAll('.season-tab').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        onSelect(s.season_number);
      });
      container.appendChild(btn);
    });
  }

  function renderEpisodeList(container, episodes, season, onPlay, options) {
    if (!container) return;
    options = options || {};
    container.innerHTML = '';

    if (!episodes.length) {
      container.innerHTML = '<div class="ep-loading">No episodes found for this season.</div>';
      return;
    }

    episodes.forEach(function (ep) {
      var epNum = ep.episode_number;
      var title = ep.name || ('Episode ' + epNum);
      var runtime = ep.runtime ? ' · ' + escapeHtml(ep.runtime) + ' min' : '';
      var still = ep.still_path ? TMDB.IMG + ep.still_path : '';
      var row = document.createElement('div');
      row.className = options.compact ? 'ep-item' : 'detail-episode';
      row.tabIndex = 0;

      if (options.compact) {
        row.innerHTML =
          (still ? '<img class="ep-thumb" src="' + escapeHtml(still) + '" alt="" onerror="this.style.display=\'none\'">'
                 : '<div class="ep-thumb ep-thumb-placeholder"></div>') +
          '<div class="ep-info">' +
            '<div class="ep-num">S' + String(season).padStart(2, '0') + 'E' + String(epNum).padStart(2, '0') + '</div>' +
            '<div class="ep-name">' + escapeHtml(title) + '</div>' +
          '</div>';
      } else {
        row.innerHTML =
          (still ? '<img class="detail-ep-thumb" src="' + escapeHtml(still) + '" alt="" onerror="this.style.display=\'none\'">'
                 : '<div class="detail-ep-thumb detail-ep-thumb-empty"><i class="fas fa-film"></i></div>') +
          '<div class="detail-ep-body">' +
            '<div class="detail-ep-top">' +
              '<span class="detail-ep-num">E' + String(epNum).padStart(2, '0') + '</span>' +
              '<strong>' + escapeHtml(title) + '</strong>' +
            '</div>' +
            (ep.overview ? '<p>' + escapeHtml(ep.overview) + '</p>' : '') +
            '<div class="detail-ep-foot">' + escapeHtml(ep.air_date || '') + runtime + '</div>' +
          '</div>' +
          '<button type="button" class="detail-ep-play" tabindex="0" aria-label="Play ' + escapeHtml(title) + '">' +
            '<i class="fas fa-play"></i><span>Play</span>' +
          '</button>';
      }

      function activate() {
        if (options.onBeforePlay) options.onBeforePlay(row);
        onPlay(ep);
      }
      row.addEventListener('click', activate);
      var playBtn = row.querySelector('.detail-ep-play');
      if (playBtn) {
        playBtn.addEventListener('click', function (e) { e.stopPropagation(); activate(); });
      }
      container.appendChild(row);
    });
  }

  async function loadEpisodesInto(container, tmdbId, season, onPlay, options) {
    if (!container) return [];
    container.innerHTML = '<div class="ep-loading">Loading episodes…</div>';
    try {
      var data = await TMDB.getSeason(tmdbId, season);
      var episodes = (data && data.episodes) ? data.episodes : [];
      renderEpisodeList(container, episodes, season, onPlay, options);
      return episodes;
    } catch (err) {
      container.innerHTML = '<div class="ep-loading" style="color:#f87171">Failed to load episodes</div>';
      return [];
    }
  }

  async function loadPlayerEpisodes(tmdbId, season) {
    var list = document.getElementById('episodeList');
    var episodes = await loadEpisodesInto(list, tmdbId, season, function (ep) {
      playEpisode(season, ep.episode_number, ep.name);
    }, { compact: true });

    if (_tvContext) {
      _tvContext.episodes = episodes;
      Array.prototype.forEach.call(list.querySelectorAll('.ep-item'), function (row, i) {
        var ep = episodes[i];
        if (ep && _tvContext.currentSeason === season && _tvContext.currentEpisode === ep.episode_number) {
          row.classList.add('active');
        }
      });
    }
  }

  async function playEpisode(season, episode, epName, extraOpts) {
    if (!_tvContext) return;
    openModal();
    _tvContext.currentSeason = season;
    _tvContext.currentEpisode = episode;
    document.getElementById('playerLoadingTitle').textContent = 'Loading ' + _tvContext.title + ' · S' +
      String(season).padStart(2, '0') + 'E' + String(episode).padStart(2, '0') + '…';
    try {
      var links = await Resolver.resolveEpisode({
        title: _tvContext.title,
        year: _tvContext.year,
        tmdbId: _tvContext.tmdbId,
        season: season,
        episode: episode
      });
      var opts = {
        type: 'tv',
        tmdbId: _tvContext.tmdbId,
        title: _tvContext.title,
        seriesTitle: _tvContext.title,
        episodeName: epName || '',
        year: _tvContext.year,
        poster: posterUrl(_cardItems[_tvContext.key] || {}),
        season: season,
        episode: episode
      };
      Object.assign(opts, extraOpts || {});
      await playLinks(links, _tvContext.title + ' · S' + String(season).padStart(2, '0') + 'E' + String(episode).padStart(2, '0'), opts);
    } catch (err) {
      showPlaybackError(err.message || 'Episode not found');
    }
  }

  // ── Playback entry point (movies + episodes) ────────────────────
  async function startPlayback(key, type, opts) {
    opts = opts || {};
    var item = _cardItems[key];
    if (!item) return;
    var title = item.title || item.name || 'Unknown';
    var year = yearOf(item);

    if (type === 'tunisia') {
      if (!item.stream) {
        showPlaybackError('This Tunisia title has no stream URL.');
        return;
      }
      document.getElementById('playerLoadingTitle').textContent = 'Loading "' + title + '"…';
      document.getElementById('episodePanel').hidden = true;
      try {
        Tunisia.beginPlayback(item);
        var started = await playLinks([{ url: item.stream, quality: 'Auto (MSE)' }], title, {
          type: 'movie', tmdbId: item.tmdbId || null
        });
        if (!started) Tunisia.endPlayback();
      } catch (err) {
        Tunisia.endPlayback();
        showPlaybackError(err.message || 'This stream could not be started.');
      }
      return;
    }

    if (window.Tunisia && Tunisia.isActive()) Tunisia.endPlayback();
    document.getElementById('playerLoadingTitle').textContent = 'Loading "' + title + '"…';
    document.getElementById('episodePanel').hidden = true;
    openModal();

    if (type === 'tv') {
      try {
        var details = opts.details || await TMDB.getById(item.id, 'tv');
        var seasons = (details && details.seasons) ? details.seasons : [];
        var season = opts.season || (seasons[0] && seasons[0].season_number) || 1;
        var episode = opts.episode || 1;

        _tvContext = {
          key: key, title: title, year: year, tmdbId: item.id,
          seasons: seasons, details: details,
          currentSeason: season, currentEpisode: episode, episodes: []
        };

        if (seasons.length) {
          var panel = document.getElementById('episodePanel');
          panel.hidden = false;
          renderSeasonTabs(document.getElementById('seasonTabs'), seasons, function (n) {
            loadPlayerEpisodes(item.id, n);
          }, season);
          loadPlayerEpisodes(item.id, season);
        }

        var links = await Resolver.resolveEpisode({
          title: title, year: year, tmdbId: item.id, season: season, episode: episode
        });
        await playLinks(links, title + ' · S' + String(season).padStart(2, '0') + 'E' + String(episode).padStart(2, '0'), Object.assign({
          type: 'tv',
          tmdbId: item.id,
          title: title,
          seriesTitle: title,
          episodeName: opts.episodeName || '',
          year: year,
          poster: item.posterUrl || posterUrl(item),
          season: season,
          episode: episode,
          imdbId: opts.imdbId || ''
        }, pickPlaybackExtras(opts)));
      } catch (err) {
        showPlaybackError(err.message || 'Episode not found');
      }
    } else {
      document.getElementById('episodePanel').hidden = true;
      try {
        var movieLinks = await Resolver.resolveMovie({ title: title, year: year, tmdbId: item.id });
        await playLinks(movieLinks, title, Object.assign({
          type: 'movie',
          tmdbId: item.id,
          title: title,
          year: year,
          poster: item.posterUrl || posterUrl(item),
          imdbId: opts.imdbId || ''
        }, pickPlaybackExtras(opts)));
      } catch (err) {
        showPlaybackError(err.message || 'Movie not found');
      }
    }
  }

  window.openPlayerModal = startPlayback;

  // ── Details modal (movie + series metadata) ─────────────────────
  function closeDetails() {
    var modal = document.getElementById('detailsModal');
    if (!modal || modal.hidden) return;
    _detailsToken += 1;
    _detailsContext = null;
    modal.hidden = true;
    updateBodyLock();
  }

  function populateDetails(item, details, type) {
    var e = {
      backdrop: document.getElementById('detailsBackdrop'),
      poster: document.getElementById('detailsPoster'),
      type: document.getElementById('detailsType'),
      title: document.getElementById('detailsTitle'),
      meta: document.getElementById('detailsMeta'),
      genres: document.getElementById('detailsGenres'),
      overview: document.getElementById('detailsOverview'),
      episodes: document.getElementById('detailsEpisodesSection')
    };
    var src = details || item;

    var bg = backdropUrl(src);
    e.backdrop.style.backgroundImage = bg ? 'url("' + bg + '")' : 'none';
    e.poster.src = posterUrl(src);
    e.poster.alt = src.title || src.name || 'Poster';
    e.type.textContent = type === 'tv' ? 'TV SERIES' : 'MOVIE';
    e.title.textContent = src.title || src.name || 'Untitled';

    var meta = [];
    var year = yearOf(src);
    if (year !== 'N/A') meta.push(year);
    if (type === 'tv') {
      var seasons = (src.seasons && src.seasons.length) || src.number_of_seasons || 0;
      if (seasons) meta.push(seasons + (seasons === 1 ? ' Season' : ' Seasons'));
      if (src.runtime) meta.push(src.runtime + ' min episodes');
    } else if (src.runtime) {
      meta.push(src.runtime + ' min');
    }
    if (src.vote_average) meta.push('★ ' + Number(src.vote_average).toFixed(1));
    e.meta.textContent = meta.join('  •  ');

    e.genres.innerHTML = (src.genres || []).map(function (g) {
      return '<span class="genre-chip">' + escapeHtml(g.name || g) + '</span>';
    }).join('');

    e.overview.textContent = src.overview || 'No overview available for this title.';
    e.episodes.hidden = type !== 'tv';
  }

  async function loadDetailsEpisodes(season) {
    if (!_detailsContext) return;
    var ctx = _detailsContext;
    var list = document.getElementById('detailsEpisodeList');
    ctx.season = season;
    var episodes = await loadEpisodesInto(list, ctx.details.id, season, function (ep) {
      startPlayback(ctx.key, 'tv', {
        season: season,
        episode: ep.episode_number,
        episodeName: ep.name,
        details: ctx.details
      });
    }, { compact: false });
    ctx.episodes = episodes;
  }

  async function openDetails(key, type) {
    var item = _cardItems[key];
    if (!item) return;

    if (type === 'tunisia') {
      var tToken = ++_detailsToken;
      var tModal = document.getElementById('detailsModal');
      populateDetails(item, null, 'movie');
      document.getElementById('detailsEpisodeList').innerHTML = '';
      tModal.hidden = false;
      _detailsContext = { key: key, type: 'tunisia', item: item, details: null, season: null, episodes: [] };
      updateBodyLock();

      if (item.tmdbId) {
        try {
          var tDetails = await TMDB.getById(item.tmdbId, 'movie');
          if (tToken !== _detailsToken || !_detailsContext || _detailsContext.type !== 'tunisia') return;
          if (tDetails) {
            _detailsContext.details = tDetails;
            var merged = Object.assign({}, item, tDetails);
            if (!merged.overview) merged.overview = item.overview;
            if (!merged.poster_path) merged.poster_path = item.poster_path;
            if (!merged.backdrop_path) merged.backdrop_path = item.backdrop_path;
            populateDetails(item, merged, 'movie');
          }
        } catch (e) {
          /* The enriched search data is already displayed; details are optional. */
        }
      }
      return;
    }

    var token = ++_detailsToken;
    var modal = document.getElementById('detailsModal');

    populateDetails(item, null, type);
    document.getElementById('detailsEpisodeList').innerHTML = '<div class="ep-loading">Loading details…</div>';
    modal.hidden = false;
    updateBodyLock();

    try {
      var details = await TMDB.getById(item.id, type);
      if (token !== _detailsToken) return;
      if (!details) throw new Error('Details are unavailable for this title.');
      _detailsContext = { key: key, type: type, item: item, details: details, season: null, episodes: [] };
      populateDetails(item, details, type);

      if (type === 'tv') {
        var seasons = details.seasons || [];
        if (!seasons.length) throw new Error('No season information is available.');
        var firstSeason = seasons[0].season_number;
        renderSeasonTabs(document.getElementById('detailsSeasonTabs'), seasons, function (n) {
          loadDetailsEpisodes(n);
        }, firstSeason);
        await loadDetailsEpisodes(firstSeason);
      }
    } catch (err) {
      if (token !== _detailsToken) return;
      document.getElementById('detailsOverview').textContent = err.message || 'Could not load details.';
    }
  }

  window.openDetails = openDetails;

  document.getElementById('detailsPlayBtn').addEventListener('click', function () {
    var ctx = _detailsContext;
    if (!ctx) return;
    if (ctx.type === 'tunisia') {
      startPlayback(ctx.key, 'tunisia');
      return;
    }
    if (ctx.type === 'tv') {
      var season = ctx.season || (ctx.details.seasons[0] && ctx.details.seasons[0].season_number) || 1;
      var ep = ctx.episodes && ctx.episodes[0];
      startPlayback(ctx.key, 'tv', {
        season: season,
        episode: ep ? ep.episode_number : 1,
        episodeName: ep ? ep.name : '',
        details: ctx.details
      });
    } else {
      startPlayback(ctx.key, 'movie');
    }
  });

  document.getElementById('detailsClose').addEventListener('click', closeDetails);
  document.getElementById('detailsModal').addEventListener('click', function (e) {
    if (e.target === this) closeDetails();
  });

  // ── Shared poster component ─────────────────────────────────────
  function createPosterCard(item, type) {
    var key = _storeItem(item);
    var cardType = type === 'all' ? typeOf(item) : type;
    var label = cardType === 'tv' ? 'SERIES' : 'MOVIE';
    var title = escapeHtml(item.title || item.name || 'Untitled');
    var yearLabel = yearOf(item);
    var rating = cardType === 'tunisia' ? Number(item.vote_average) : 0;
    if (rating > 0) yearLabel += ' · ★ ' + rating.toFixed(1);
    return '<article class="poster-card" tabindex="0" role="button" aria-label="' + title + '" ' +
      'onclick="window.openDetails(' + key + ',\'' + cardType + '\')">' +
      '<div class="poster-skeleton"></div>' +
      '<img src="' + escapeHtml(posterUrl(item)) + '" alt="' + title + '" loading="lazy" ' +
        'onload="this.parentElement.classList.add(\'is-loaded\')" ' +
        'onerror="this.parentElement.classList.add(\'is-loaded\');this.src=\'' + NO_POSTER + '\'">' +
      '<span class="poster-type">' + label + '</span>' +
      '<span class="poster-year">' + escapeHtml(yearLabel) + '</span>' +
      '<div class="poster-overlay">' +
        '<h3>' + title + '</h3>' +
        '<button type="button" class="poster-play" tabindex="0" ' +
          'onclick="event.stopPropagation();window.openDetails(' + key + ',\'' + cardType + '\')">' +
          '<i class="fas fa-play"></i> Details' +
        '</button>' +
      '</div>' +
    '</article>';
  }

  function createSkeletonSection(title) {
    var section = document.createElement('section');
    section.className = 'content-section';
    var cards = '';
    for (var i = 0; i < 8; i++) cards += '<div class="poster-card is-skeleton"><div class="poster-skeleton"></div></div>';
    section.innerHTML = '<div class="section-heading"><h2>' + escapeHtml(title) + '</h2></div>' +
      '<div class="poster-rail">' + cards + '</div>';
    return section;
  }

  function createSection(title, items, type) {
    var section = document.createElement('section');
    section.className = 'content-section';
    section.innerHTML =
      '<div class="section-heading">' +
        '<div><h2>' + escapeHtml(title) + '</h2><span class="section-count">' + items.length + ' titles</span></div>' +
        '<div class="rail-arrows">' +
          '<button type="button" class="rail-arrow" data-dir="left" tabindex="0" aria-label="Scroll left"><i class="fas fa-chevron-left"></i></button>' +
          '<button type="button" class="rail-arrow" data-dir="right" tabindex="0" aria-label="Scroll right"><i class="fas fa-chevron-right"></i></button>' +
        '</div>' +
      '</div>' +
      '<div class="poster-rail">' +
        (items.length ? items.map(function (i) { return createPosterCard(i, type); }).join('')
                      : '<div class="rail-empty">Nothing available in this category right now.</div>') +
      '</div>';

    var rail = section.querySelector('.poster-rail');
    section.querySelectorAll('.rail-arrow').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var amount = Math.max(240, rail.clientWidth * 0.8);
        rail.scrollBy({ left: btn.dataset.dir === 'left' ? -amount : amount, behavior: 'smooth' });
      });
    });
    return section;
  }

  // ── Local watch history rails ───────────────────────────────────
  function storageRepositories() {
    return typeof WatchStorage !== 'undefined' && !!WatchStorage &&
      typeof WatchProgressRepository !== 'undefined' && !!WatchProgressRepository &&
      typeof WatchHistoryRepository !== 'undefined' && !!WatchHistoryRepository;
  }

  function formatWatchedDate(ts) {
    var time = Number(ts);
    if (!Number.isFinite(time) || time <= 0) return 'Recently';
    var diff = Date.now() - time;
    if (diff < 60000) return 'Just now';
    if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
    if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
    if (diff < 604800000) return Math.floor(diff / 86400000) + 'd ago';
    try { return new Date(time).toLocaleDateString(); } catch (e) { return 'Earlier'; }
  }

  function episodeLabel(record) {
    if (record.type !== 'episode') return formatWatchedDate(record.lastWatchedAt);
    return 'S' + String(record.season || 0).padStart(2, '0') +
      'E' + String(record.episode || 0).padStart(2, '0') +
      (record.episodeName ? ' · ' + record.episodeName : '') +
      ' · ' + formatWatchedDate(record.lastWatchedAt);
  }

  function itemForRecord(record) {
    var title = record.type === 'episode' ? (record.seriesTitle || record.title) : record.title;
    var item = {
      id: Number(record.tmdbId),
      title: title,
      name: title,
      media_type: record.type === 'episode' ? 'tv' : 'movie',
      poster_path: '',
      posterUrl: record.poster || ''
    };
    if (record.year) {
      item.release_date = record.year;
      item.first_air_date = record.year;
    }
    return item;
  }

  function createHistoryCard(record, mode) {
    var title = record.type === 'episode' ? (record.seriesTitle || record.title) : record.title;
    var item = itemForRecord(record);
    var key = _storeItem(item);
    var percent = Math.max(0, Math.min(100, Math.round((record.progress || 0) * 100)));
    var detail = episodeLabel(record);
    var actions = mode === 'continue'
      ? '<button type="button" class="history-action primary" data-history-action="resume">Resume</button>' +
        '<button type="button" class="history-action" data-history-action="restart">Restart</button>' +
        '<button type="button" class="history-action icon" data-history-action="remove-progress" aria-label="Remove from Continue Watching">×</button>'
      : '<button type="button" class="history-action primary" data-history-action="resume">Watch</button>' +
        '<button type="button" class="history-action" data-history-action="restart">Restart</button>' +
        '<button type="button" class="history-action icon" data-history-action="remove" aria-label="Remove from history">×</button>';

    var card = document.createElement('article');
    card.className = 'poster-card history-card';
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', escapeHtml(title + ' · ' + detail));
    card.dataset.historyKey = String(key);
    card.dataset.contentId = record.contentId;
    card.innerHTML =
      '<div class="poster-skeleton"></div>' +
      '<img src="' + escapeHtml(record.poster || NO_POSTER) + '" alt="' + escapeHtml(title) + '" loading="lazy" ' +
        'onload="this.parentElement.classList.add(\'is-loaded\')" ' +
        'onerror="this.parentElement.classList.add(\'is-loaded\');this.src=\'' + NO_POSTER + '\'">' +
      '<span class="poster-type">' + (record.type === 'episode' ? 'EPISODE' : 'MOVIE') + '</span>' +
      '<div class="poster-overlay"><h3>' + escapeHtml(title) + '</h3>' + actions + '</div>' +
      '<div class="history-meta"><strong>' + escapeHtml(title) + '</strong>' +
        '<span>' + escapeHtml(detail) + '</span></div>' +
      '<div class="history-progress" aria-label="' + percent + '% watched">' +
        '<span style="width:' + percent + '%"></span></div>';
    return card;
  }

  function buildPersonalSection(title, rows, mode) {
    var section = document.createElement('section');
    section.className = 'content-section personal-section';
    section.dataset.personalSection = mode;

    var clearButton = mode === 'recent'
      ? '<button type="button" class="history-clear" data-history-action="clear">Clear history</button>'
      : '';
    section.innerHTML =
      '<div class="section-heading">' +
        '<div><h2>' + escapeHtml(title) + '</h2><span class="section-count">' + rows.length + ' titles</span></div>' +
        '<div class="section-heading-actions">' + clearButton +
          '<div class="rail-arrows">' +
            '<button type="button" class="rail-arrow" data-dir="left" tabindex="0" aria-label="Scroll left"><i class="fas fa-chevron-left"></i></button>' +
            '<button type="button" class="rail-arrow" data-dir="right" tabindex="0" aria-label="Scroll right"><i class="fas fa-chevron-right"></i></button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="poster-rail">' +
        (rows.length ? '' : '<div class="rail-empty">Nothing here yet. Start watching to build your list.</div>') +
      '</div>';

    var rail = section.querySelector('.poster-rail');
    rows.forEach(function (record) { rail.appendChild(createHistoryCard(record, mode)); });
    section.querySelectorAll('.rail-arrow').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var amount = Math.max(240, rail.clientWidth * 0.8);
        rail.scrollBy({ left: btn.dataset.dir === 'left' ? -amount : amount, behavior: 'smooth' });
      });
    });

    function handleClick(event) {
      var target = event.target;
      var actionEl = target.closest ? target.closest('[data-history-action]') : null;
      var clearEl = target.closest ? target.closest('.history-clear') : null;
      if (clearEl) {
        event.preventDefault();
        clearWatchHistory();
        return;
      }
      var card = target.closest ? target.closest('.history-card') : null;
      if (!card || !section.contains(card)) return;
      event.preventDefault();
      var contentId = card.dataset.contentId;
      var action = actionEl ? actionEl.dataset.historyAction : 'resume';
      if (action === 'remove') removeHistoryRecord(contentId);
      else if (action === 'remove-progress') removeContinueRecord(contentId);
      else if (action === 'restart') openHistoryRecord(contentId, true);
      else openHistoryRecord(contentId, false);
    }

    function handleKey(event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (!event.target.classList || !event.target.classList.contains('history-card')) return;
      event.preventDefault();
      openHistoryRecord(event.target.dataset.contentId, false);
    }

    section.addEventListener('click', handleClick);
    section.addEventListener('keydown', handleKey);
    return section;
  }

  function renderPersonalSections() {
    if (!storageRepositories() || currentTab === 'tunisia' || _searchState.query) {
      return Promise.resolve();
    }
    return Promise.all([
      WatchProgressRepository.list(),
      WatchHistoryRepository.list()
    ]).then(function (lists) {
      var unfinished = (lists[0] || []).filter(function (record) {
        return !record.completed && record.progress > 0.002;
      }).slice(0, 20);
      var recent = (lists[1] || []).slice(0, 20);

      Array.prototype.slice.call(mainContent.querySelectorAll('[data-personal-section]'))
        .forEach(function (old) {
          if (old.parentNode) old.parentNode.removeChild(old);
        });

      var fragment = document.createDocumentFragment();
      fragment.appendChild(buildPersonalSection('Continue Watching', unfinished, 'continue'));
      fragment.appendChild(buildPersonalSection('Recently Watched', recent, 'recent'));

      var firstRegular = mainContent.querySelector('.content-section') ||
        mainContent.querySelector('.poster-grid') || mainContent.firstChild;
      if (firstRegular) mainContent.insertBefore(fragment, firstRegular);
      else mainContent.appendChild(fragment);
    }).catch(function () {});
  }

  function openHistoryRecord(contentId, restart) {
    if (!storageRepositories()) return Promise.resolve(false);
    return WatchHistoryRepository.get(contentId).then(function (record) {
      return record || WatchProgressRepository.get(contentId);
    }).then(function (record) {
      if (!record) return false;
      if (restart) WatchProgressRepository.remove(contentId);
      var key = _storeItem(itemForRecord(record));
      var opts = {
        resumeAt: (restart || record.completed) ? 0 : record.position,
        restart: !!restart,
        contentId: record.contentId,
        seriesTitle: record.seriesTitle || record.title,
        episodeName: record.episodeName || '',
        year: record.year,
        poster: record.poster
      };
      if (record.type === 'episode') {
        opts.season = record.season;
        opts.episode = record.episode;
        opts.details = { seasons: [{ season_number: record.season }] };
        return startPlayback(key, 'tv', opts);
      }
      return startPlayback(key, 'movie', opts);
    }).catch(function () { return false; });
  }

  function removeHistoryRecord(contentId) {
    if (!storageRepositories()) return Promise.resolve(false);
    return WatchHistoryRepository.remove(contentId).then(function () {
      return renderPersonalSections();
    }).catch(function () { return false; });
  }

  function removeContinueRecord(contentId) {
    if (!storageRepositories()) return Promise.resolve(false);
    return WatchProgressRepository.remove(contentId).then(function () {
      return renderPersonalSections();
    }).catch(function () { return false; });
  }

  function clearWatchHistory() {
    if (!storageRepositories()) return Promise.resolve(false);
    var confirmed = window.confirm
      ? window.confirm('Clear all watch history and playback progress? Subtitle and player preferences will be kept.')
      : true;
    if (!confirmed) return Promise.resolve(false);
    return WatchHistoryRepository.clearAll().then(function () {
      return renderPersonalSections();
    }).catch(function () { return false; });
  }


var heroSlides = [];
var heroCurrentIndex = 0;
var heroTimer = null;
var heroTransitionToken = 0;
var HERO_INTERVAL = 5000;

function stopHeroAutoplay() {
  if (heroTimer) {
    clearInterval(heroTimer);
    heroTimer = null;
  }
}

function startHeroAutoplay() {
  stopHeroAutoplay();

  if (heroSlides.length < 2 || document.hidden) return;

  heroTimer = setInterval(function () {
    showHeroSlide(heroCurrentIndex + 1);
  }, HERO_INTERVAL);
}

function showHeroSlide(index) {
  if (!heroSlides.length) return;

  heroCurrentIndex = (index + heroSlides.length) % heroSlides.length;

  var slide = heroSlides[heroCurrentIndex];
  var token = ++heroTransitionToken;

  var heroImage = document.getElementById('heroImage');
  var heroTitle = document.getElementById('heroTitle');
  var heroDescription = document.getElementById('heroDescription');
  var heroPlayBtn = document.getElementById('heroPlayBtn');

  var bg = backdropUrl(slide.item);

  function updateSlide() {
    if (token !== heroTransitionToken) return;

    heroImage.style.backgroundImage = bg
      ? 'url("' + bg + '")'
      : 'none';

    heroTitle.textContent =
      slide.item.title || slide.item.name || 'Featured';

    heroDescription.textContent =
      slide.item.overview || 'Watch now';

    heroPlayBtn.onclick = function () {
      openDetails(slide.key, slide.type);
    };

    document.querySelectorAll('.hero-indicator').forEach(function (btn, i) {
      btn.classList.toggle('active', i === heroCurrentIndex);
      btn.setAttribute(
        'aria-current',
        i === heroCurrentIndex ? 'true' : 'false'
      );
    });

    heroImage.classList.remove('hero-changing');
  }

  var image = new Image();

  image.onload = updateSlide;
  image.onerror = updateSlide;
  image.src = bg || '';

  if (!bg) updateSlide();
}

function setHeroContent(items, type) {
  if (!items || !items.length) return;

  stopHeroAutoplay();

  heroSlides = items
    .filter(function (item) {
      return !!backdropUrl(item);
    })
    .slice(0, 5)
    .map(function (item) {
      return {
        item: item,
        key: _storeItem(item),
        type: type
      };
    });

  if (!heroSlides.length) return;

  heroCurrentIndex = 0;

  showHeroSlide(0);
  startHeroAutoplay();
}

// Hero navigation
(function initHeroNavigation() {
  var prev = document.getElementById('heroPrev');
  var next = document.getElementById('heroNext');

  if (prev) {
    prev.addEventListener('click', function () {
      if (!heroSlides.length) return;
      showHeroSlide(heroCurrentIndex - 1);
      startHeroAutoplay();
    });
  }

  if (next) {
    next.addEventListener('click', function () {
      if (!heroSlides.length) return;
      showHeroSlide(heroCurrentIndex + 1);
      startHeroAutoplay();
    });
  }

  document.querySelectorAll('.hero-indicator').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var index = Number(btn.dataset.slide);

      if (!Number.isInteger(index) || index < 0 || index >= heroSlides.length) {
        return;
      }

      showHeroSlide(index);
      startHeroAutoplay();
    });
  });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      stopHeroAutoplay();
    } else {
      startHeroAutoplay();
    }
  });
})();


  function setHeroLoading() {
    stopHeroAutoplay();
    document.getElementById('heroImage').style.backgroundImage = 'none';
    var loadingLabel = currentTab === 'tv' ? 'series'
      : (currentTab === 'tunisia' ? 'Tunisia movies' : 'movies');
    document.getElementById('heroTitle').textContent = 'Loading ' + loadingLabel + '…';
    document.getElementById('heroDescription').textContent = 'Preparing your personalized catalog.';
    document.getElementById('heroPlayBtn').onclick = null;
  }

  function renderTunisiaItems(items) {
    if (!items || !items.length) {
      mainContent.innerHTML = '<div class="search-error">The Tunisia catalog is empty.</div>';
      return;
    }
    var oldRail = mainContent.querySelector('.poster-rail');
    var scrollLeft = oldRail ? oldRail.scrollLeft : 0;
    var heroItem = Tunisia.featured(items);
    if (heroItem) setHeroContent([heroItem], 'tunisia');
    mainContent.innerHTML = '';
    mainContent.appendChild(createSection('Tunisia Movies', items, 'tunisia'));
    renderPersonalSections();
    var rail = mainContent.querySelector('.poster-rail');
    if (rail) rail.scrollLeft = scrollLeft;
  }

  // ── Catalog rendering ───────────────────────────────────────────
  async function renderContent(tab) {
    currentTab = tab;
    _searchState.query = '';
    navButtons.forEach(function (b) { b.classList.toggle('active', b.dataset.tab === tab); });
    try {
      if (tab === 'tv') history.replaceState(null, '', '?tab=tv');
      else if (tab === 'tunisia') history.replaceState(null, '', '?tab=tunisia');
      else history.replaceState(null, '', window.location.pathname);
    } catch (e) {
      // file:// pages can reject history updates; navigation still works.
    }

    if (tab === 'tunisia') {
      var tToken = ++_catalogToken;
      setHeroLoading();
      mainContent.innerHTML = '';
      mainContent.appendChild(createSkeletonSection('Tunisia Movies'));
      try {
        if (!window.Tunisia) throw new Error('The Tunisia module did not load.');
        var tunisiaItems = await Tunisia.load();
        if (tToken !== _catalogToken) return;
        renderTunisiaItems(tunisiaItems);
      } catch (err) {
        if (tToken !== _catalogToken) return;
        mainContent.innerHTML = '<div class="search-error">Could not load the Tunisia catalog: ' +
          escapeHtml(err.message || String(err)) + '</div>';
      }
      return;
    }

    var sections = tab === 'tv' ? TV_SECTIONS : MOVIE_SECTIONS;
    var token = ++_catalogToken;
    setHeroLoading();
    mainContent.innerHTML = '';
    sections.forEach(function (s) { mainContent.appendChild(createSkeletonSection(s.title)); });
    renderPersonalSections();

    var results = await Promise.all(sections.map(async function (s) {
      try {
        var data = await s.load();
        return (data.results || []).slice(0, 14);
      } catch (err) {
        console.warn('[Ktv catalog] ' + s.title + ': ' + err.message);
        return [];
      }
    }));

    if (token !== _catalogToken) return;
    setHeroContent(results[0], tab);
    mainContent.innerHTML = '';
    sections.forEach(function (s, i) {
      mainContent.appendChild(createSection(s.title, results[i], tab));
    });
    renderPersonalSections();
  }

  tabBtns.forEach(function (btn) {
    btn.addEventListener('click', function () { renderContent(btn.dataset.tab); });
  });

  // ── Search across movies + series with type filtering ──────────
  function renderSearchResults() {
    var query = _searchState.query;
    var filter = _searchState.filter;
    var items = _searchState.results.filter(function (item) {
      if (filter === 'all') return true;
      return typeOf(item) === filter;
    });

    var typeLabel = filter === 'all' ? 'Movies & TV' : (filter === 'tv' ? 'TV Series' : 'Movies');
    if (currentTab === 'tunisia') typeLabel = 'Tunisia';
    mainContent.innerHTML = '';
    var section = createSection('Results for “' + query + '” · ' + typeLabel, items.slice(0, 40),
      currentTab === 'tunisia' ? 'tunisia' : 'all');
    var rail = section.querySelector('.poster-rail');
    rail.classList.remove('poster-rail');
    rail.classList.add('poster-grid');
    section.querySelectorAll('.rail-arrow').forEach(function (b) { b.hidden = true; });
    mainContent.appendChild(section);
  }

  function showSearchSkeleton() {
    setHeroLoading();
    mainContent.innerHTML = '';
    mainContent.appendChild(createSkeletonSection('Searching…'));
  }

  async function runSearch() {
    var q = searchInput.value.trim();
    if (!q) { renderContent(currentTab); return; }
    var token = ++_searchToken;
    _searchState.query = q;
    showSearchSkeleton();
    if (currentTab === 'tunisia' && window.Tunisia) {
      _searchState.results = Tunisia.search(q);
      renderSearchResults();
      return;
    }
    try {
      var res = await TMDB.search(q);
      if (token !== _searchToken) return;
      _searchState.results = (res.results || []).filter(function (r) {
        return typeOf(r) === 'movie' || typeOf(r) === 'tv';
      });
      renderSearchResults();
    } catch (err) {
      if (token !== _searchToken) return;
      mainContent.innerHTML = '<div class="search-error">Search failed: ' + escapeHtml(err.message) + '</div>';
    }
  }

  searchInput.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    clearTimeout(_searchTimer);
    runSearch();
  });
  searchInput.addEventListener('input', function () {
    clearTimeout(_searchTimer);
    _searchTimer = setTimeout(runSearch, 400);
  });

  document.querySelectorAll('.search-filter').forEach(function (btn) {
    btn.addEventListener('click', function () {
      document.querySelectorAll('.search-filter').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      _searchState.filter = btn.dataset.filter;
      if (_searchState.query) renderSearchResults();
    });
  });

  document.getElementById('searchClear').addEventListener('click', function () {
    searchInput.value = '';
    _searchState.query = '';
    document.querySelectorAll('.search-filter').forEach(function (b) {
      b.classList.toggle('active', b.dataset.filter === 'all');
    });
    _searchState.filter = 'all';
    renderContent(currentTab);
  });

  // Player shortcuts and menus are owned by PlayerUI. This handler only
  // closes the details modal when no player overlay is active.
  window.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var playerModal = document.getElementById('playerModal');
    var detailsModal = document.getElementById('detailsModal');
    if (playerModal && playerModal.classList.contains('active')) return;
    if (detailsModal && !detailsModal.hidden) closeDetails();
  });


  if (typeof WatchStorage !== 'undefined' && WatchStorage && typeof WatchStorage.onChange === 'function') {
    WatchStorage.onChange(function () { renderPersonalSections(); });
  }

  var initialQuery = (params.get('q') || '').trim();
  if (initialQuery) {
    searchInput.value = initialQuery;
    runSearch();
  } else {
    renderContent(currentTab);
  }
})();
