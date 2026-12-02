/* PlayerUI: custom cinematic controls for Khemirix TV.
 *
 * This module never resolves URLs or touches HLS internals. It calls the
 * PlayerController API and renders controller state. All controls are real
 * buttons with visible focus, Enter/OK activation, and arrow-key navigation.
 */
var PlayerUI = (function () {
  function el(id) { return document.getElementById(id); }
  function icon(name, extra) {
    return '<i class="fas fa-' + name + '"></i>' + (extra || '');
  }
  function show(node, visible) {
    if (node) node.hidden = !visible;
  }
  function text(node, value) {
    if (node && node.textContent !== String(value)) node.textContent = String(value);
  }
  function setIcon(node, name, extra) {
    if (node) node.innerHTML = icon(name, extra);
  }
  function audioMenuVisible(tracks) {
    return Array.isArray(tracks) && tracks.length > 1;
  }

  function create(controller, options) {
    options = options || {};
    var HIDE_DELAY_MS = 5000;
    var modal = el('playerModal');
    var stage = el('playerStage');
    var settings = el('settingsMenu');
    var hideTimer = null;
    var hideToken = 0;
    var currentPanel = 'main';
    var lastLinkKey = '';
    var lastAudioKey = '';
    var lastLanguageKey = '';
    var lastSpeedKey = '';
    var scrubbing = false;
    var interacting = false;
    var stageTapWasHidden = false;
    var locked = false;

    function settingsOpen() {
      return !!(settings && !settings.hidden);
    }

    function clearHideTimer() {
      hideToken += 1;
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    }

    function shouldAutoHide() {
      if (locked || interacting || scrubbing || settingsOpen()) return false;
      var s = controller.getState();
      return s.status === 'playing' && !s.autoplayBlocked;
    }

    function open() {
      if (modal) modal.classList.add('active');
      document.body.style.overflow = 'hidden';
      unlockControls();
      showControls();
    }

    function close() {
      if (modal) modal.classList.remove('active');
      document.body.style.overflow = '';
      closeSettings();
      unlockControls();
      if (hideTimer) clearTimeout(hideTimer);
    }

    function hideControls() {
      if (!stage || !shouldAutoHide()) return;
      clearHideTimer();
      stage.classList.add('controls-hidden');
    }

    function showControls() {
      if (locked) return;
      if (stage) stage.classList.remove('controls-hidden');
      clearHideTimer();
      if (!shouldAutoHide()) return;
      var token = hideToken;
      hideTimer = setTimeout(function () {
        hideTimer = null;
        if (token !== hideToken) return;
        hideControls();
      }, HIDE_DELAY_MS);
    }

    function beginInteraction() {
      interacting = true;
      showControls();
    }

    function endInteraction() {
      if (!interacting) return;
      interacting = false;
      showControls();
    }

    function openSettings(panel) {
      if (!settings || locked) return;
      settings.hidden = false;
      showPanel(panel || 'main');
      showControls();
      var first = settings.querySelector('.pv-settings-panel:not([hidden]) .pv-menu-row, ' +
        '.pv-settings-panel:not([hidden]) .pv-wide-btn, ' +
        '.pv-settings-panel:not([hidden]) .pv-option');
      if (first && first.focus) first.focus();
    }

    function closeSettings() {
      if (!settings) return;
      settings.hidden = true;
      currentPanel = 'main';
      showPanel('main');
      if (modal && modal.classList.contains('active') && !locked) showControls();
    }

    function showPanel(panel) {
      currentPanel = panel || 'main';
      var panels = settings ? settings.querySelectorAll('.pv-settings-panel') : [];
      for (var i = 0; i < panels.length; i++) {
        panels[i].hidden = panels[i].getAttribute('data-panel') !== currentPanel;
      }
      text(el('settingsTitle'), currentPanel === 'main' ? 'Settings' :
        currentPanel.charAt(0).toUpperCase() + currentPanel.slice(1));
      var back = el('settingsBack');
      show(back, currentPanel !== 'main');
    }

    function closePlayer() {
      if (options.onClose) options.onClose();
      else controller.close();
    }

    function setLockButtonState() {
      var lockBtn = el('lockBtn');
      if (lockBtn) {
        lockBtn.setAttribute('aria-pressed', locked ? 'true' : 'false');
        lockBtn.setAttribute('aria-label', locked ? 'Unlock controls' : 'Lock controls');
        setIcon(lockBtn, locked ? 'lock' : 'lock-open');
      }
    }

    function lockControls() {
      if (locked) return;
      locked = true;
      clearHideTimer();
      closeSettings();
      if (stage) {
        stage.classList.add('is-locked');
        stage.classList.remove('controls-hidden');
      }
      setLockButtonState();
      show(el('playerLockOverlay'), true);
      var unlock = el('unlockBtn');
      if (unlock && unlock.focus) {
        try { unlock.focus(); } catch (e) {}
      }
    }

    function unlockControls() {
      locked = false;
      if (stage) stage.classList.remove('is-locked');
      setLockButtonState();
      show(el('playerLockOverlay'), false);
      var lockBtn = el('lockBtn');
      if (lockBtn && lockBtn.focus && modal && modal.classList.contains('active')) {
        try { lockBtn.focus(); } catch (e) {}
      }
      if (modal && modal.classList.contains('active')) showControls();
    }

    function renderQuality(s) {
      var list = el('qualityList');
      if (!list) return;
      var options = (s.qualityOptions && s.qualityOptions.length) ? s.qualityOptions : (s.links || []).map(function (l, i) {
        return { id: 'src:' + i, label: l.quality || l.name || ('Link ' + (i + 1)), sourceIndex: i };
      });
      var key = s.qualityMode + '|' + options.map(function (o) {
        return o.id + ':' + o.label + ':' + o.sourceIndex;
      }).join('|');
      var activeLabel = String(s.qualityLabel || '').toLowerCase();
      if (key !== lastLinkKey) {
        lastLinkKey = key;
        list.innerHTML = '';
        var autoBtn = document.createElement('button');
        autoBtn.type = 'button';
        autoBtn.className = 'pv-option';
        autoBtn.setAttribute('data-quality-auto', '1');
        autoBtn.textContent = 'Auto';
        list.appendChild(autoBtn);

        if (!options.length) {
          var empty = document.createElement('div');
          empty.className = 'pv-option-empty';
          empty.textContent = 'No quality options available';
          list.appendChild(empty);
        } else {
          options.forEach(function (opt) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'pv-option';
            btn.setAttribute('data-index', String(opt.sourceIndex >= 0 ? opt.sourceIndex : -1));
            btn.setAttribute('data-label', opt.label);
            btn.setAttribute('data-quality-id', opt.id || '');
            btn.textContent = opt.label;
            list.appendChild(btn);
          });
        }
      }

      var activeButtons = list.querySelectorAll('.pv-option');
      for (var j = 0; j < activeButtons.length; j++) {
        var isAuto = activeButtons[j].getAttribute('data-quality-auto') === '1';
        var label = String(activeButtons[j].getAttribute('data-label') || '').toLowerCase();
        var isActive = isAuto ? (s.qualityMode === 'auto') : (!!activeLabel && label === activeLabel && s.qualityMode === 'manual');
        activeButtons[j].classList.toggle('active', isActive);
      }
    }

    function audioTrackLabel(track) {
      var label = track.label || track.language || ('Audio ' + (track.index + 1));
      var meta = [];
      if (track.language && track.language !== label) meta.push(track.language);
      if (track.codec) meta.push(track.codec);
      if (track.channels) meta.push(track.channels + 'ch');
      return meta.length ? label + ' (' + meta.join(', ') + ')' : label;
    }

    function renderAudio(s) {
      var row = el('audioMenuRow');
      var list = el('audioList');
      var visible = audioMenuVisible(s.audioTracks);
      show(row, visible);
      if (row) row.disabled = !visible;
      text(el('audioSummary'), visible
        ? (s.audioTracks.length + ' tracks')
        : 'Not available');

      var key = s.audioTracks.map(function (t) {
        return t.index + ':' + t.language + ':' + t.label + ':' + t.codec + ':' + t.channels + ':' + (t.selected ? 1 : 0);
      }).join('|');
      if (!visible || key === lastAudioKey) return;
      lastAudioKey = key;
      if (!list) return;
      list.innerHTML = '';
      s.audioTracks.forEach(function (track) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pv-option' + (track.index === s.currentAudioTrack ? ' active' : '');
        btn.setAttribute('data-index', String(track.index));
        btn.textContent = audioTrackLabel(track);
        btn.title = audioTrackLabel(track);
        list.appendChild(btn);
      });
    }

    function subtitleSummary(s) {
      if (s.subtitleStatus === 'loading') return 'Searching…';
      if (s.subtitleEnabled && s.subtitleLanguage) return s.subtitleLanguage.toUpperCase();
      var ready = (s.subtitleLanguages || []).some(function (lang) { return lang.status === 'ready'; });
      return ready ? 'Off' : 'Unavailable';
    }

    function renderSubtitleOptions(s) {
      var cc = el('subtitleToggle');
      var active = s.subtitleEnabled && !!s.subtitleLanguage;
      if (cc) {
        cc.setAttribute('aria-pressed', active ? 'true' : 'false');
        cc.disabled = !s.subtitleLanguage;
      }
      text(el('subtitleSummary'), subtitleSummary(s));

      var langList = el('subtitleLanguageList');
      var languages = s.subtitleLanguages || [];
      var langKey = languages.map(function (l) {
        return l.code + ':' + l.status + ':' + (l.active ? 1 : 0);
      }).join('|');
      if (langList && langKey !== lastLanguageKey) {
        lastLanguageKey = langKey;
        langList.innerHTML = '';
        languages.forEach(function (lang) {
          var btn = document.createElement('button');
          btn.type = 'button';
          var isActive = !!lang.active && !!s.subtitleEnabled;
          btn.className = 'pv-option' + (isActive ? ' active' : '');
          btn.setAttribute('data-code', lang.code);
          var label = lang.label;
          if (lang.status === 'searching') label += ' · Searching…';
          if (lang.status === 'unavailable') label += ' · Unavailable';
          btn.textContent = label;
          btn.disabled = lang.status !== 'ready';
          btn.title = lang.status === 'ready' ? lang.label : label;
          langList.appendChild(btn);
        });
      }

      markOptions(el('subtitleSizeOptions'), 'size', s.subtitleSize);
      markOptions(el('subtitleBgOptions'), 'bg', s.subtitleBackground);
    }

    function markOptions(container, attr, value) {
      if (!container) return;
      var options = container.querySelectorAll('.pv-option');
      for (var i = 0; i < options.length; i++) {
        options[i].classList.toggle('active', options[i].getAttribute('data-' + attr) === value);
      }
    }

    function renderSpeed(s) {
      var list = el('speedList');
      text(el('speedSummary'), s.playbackRate + '×');
      var key = s.speeds.join('|') + ':' + s.playbackRate;
      if (!list || key === lastSpeedKey) return;
      lastSpeedKey = key;
      list.innerHTML = '';
      s.speeds.forEach(function (rate) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pv-option' + (rate === s.playbackRate ? ' active' : '');
        btn.setAttribute('data-rate', String(rate));
        btn.textContent = rate + '×';
        list.appendChild(btn);
      });
    }

    var seekFeedbackTimer = null;
    function showSeekFeedback(direction, seconds) {
      var node = el('seekFeedback');
      var iconNode = el('seekFeedbackIcon');
      var textNode = el('seekFeedbackText');
      if (!node) return;
      node.hidden = false;
      node.classList.remove('left', 'right', 'show');
      node.classList.add(direction === 'back' ? 'left' : 'right');
      if (iconNode) iconNode.innerHTML = '<i class="fas fa-' + (direction === 'back' ? 'rotate-left' : 'rotate-right') + '"></i>';
      if (textNode) textNode.textContent = (direction === 'back' ? '-' : '+') + seconds + 's';
      // force reflow for repeated taps
      void node.offsetWidth;
      node.classList.add('show');
      if (seekFeedbackTimer) clearTimeout(seekFeedbackTimer);
      seekFeedbackTimer = setTimeout(function () {
        node.classList.remove('show');
        setTimeout(function () { if (!node.classList.contains('show')) node.hidden = true; }, 180);
      }, 650);
    }

    function render(s, quiet) {
      var active = modal && modal.classList.contains('active');
      if (!active) return;

      var initialLoading = s.status === 'loading' && !s.selectedUrl;
      show(el('playerStateLoading'), initialLoading);
      show(el('playerStateVideo'), !initialLoading && s.status !== 'error' && s.status !== 'idle');
      show(el('playerStateError'), s.status === 'error');
      text(el('playerErrorMsg'), s.error);
      text(el('playerTitle'), s.title);
      text(el('qualityBadge'), s.qualityDisplay || '—');
      if (el('qualityBadge')) el('qualityBadge').title = s.hint || '';

      var paused = s.status === 'paused' || s.status === 'ended' || s.status === 'idle' || !!s.autoplayBlocked;
      show(el('playerCenter'), !initialLoading && s.status !== 'error' && (paused || s.status === 'buffering' || s.status === 'loading'));
      show(el('centerPlayBtn'), paused && s.status !== 'error');
      show(el('playerSpinner'), (s.status === 'buffering' || (!initialLoading && s.status === 'loading')) && !s.autoplayBlocked);
      setIcon(el('playPauseBtn'), paused ? 'play' : 'pause');
      setLockButtonState();
      show(el('playerLockOverlay'), locked);

      text(el('timeCurrent'), s.formattedCurrentTime);
      text(el('timeDuration'), s.formattedDuration || '0:00');
      var progress = s.duration > 0 ? Math.min(100, (s.currentTime / s.duration) * 100) : 0;
      var buffered = Math.min(100, s.buffered * 100);
      if (el('timelinePlayed')) el('timelinePlayed').style.width = progress + '%';
      if (el('timelineBuffered')) el('timelineBuffered').style.width = buffered + '%';
      if (el('timelineThumb')) el('timelineThumb').style.left = progress + '%';
      if (el('timeline')) {
        el('timeline').setAttribute('aria-valuemax', String(Math.round(s.duration)));
        el('timeline').setAttribute('aria-valuenow', String(Math.round(s.currentTime)));
        el('timeline').setAttribute('aria-valuetext', s.formattedCurrentTime + ' of ' + s.formattedDuration);
      }

      var seekDisabled = !s.seekable;
      [el('skipBackBtn'), el('skipForwardBtn'), el('floatSkipBackBtn'), el('floatSkipForwardBtn'), el('timeline')].forEach(function (node) {
        if (!node) return;
        node.disabled = !!seekDisabled;
        node.setAttribute('aria-disabled', seekDisabled ? 'true' : 'false');
        if (seekDisabled) node.classList.add('is-disabled'); else node.classList.remove('is-disabled');
      });
      show(el('floatingSeek'), !seekDisabled);

      setIcon(el('volumeBtn'), s.muted || s.volume === 0 ? 'volume-xmark' : 'volume-up');
      if (el('volumeSlider') && document.activeElement !== el('volumeSlider')) {
        el('volumeSlider').value = String(s.muted ? 0 : s.volume);
      }
      setIcon(el('fullscreenBtn'), s.fullscreen ? 'compress' : 'expand');

      renderQuality(s);
      renderAudio(s);
      renderSubtitleOptions(s);
      renderSpeed(s);

      text(el('qualitySummary'), s.qualityDisplay);
      var remember = el('rememberQuality');
      if (remember) {
        remember.disabled = !s.qualityLabel;
        remember.setAttribute('aria-pressed', s.remembered ? 'true' : 'false');
        text(remember, 'Remember quality: ' + (s.remembered ? 'On' : 'Off'));
      }

      show(el('playerToast'), !!s.notice);
      text(el('playerToast'), s.notice);
      if (!quiet) showControls();
    }

    function timelineRatio(clientX) {
      var timeline = el('timeline');
      if (!timeline) return 0;
      var rect = timeline.getBoundingClientRect();
      if (!rect || !rect.width) return 0;
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    }

    function timelineSeek(clientX) {
      var s = controller.getState();
      if (!s.duration) return;
      controller.seekTo(timelineRatio(clientX) * s.duration);
    }

    function timelinePreview(clientX) {
      var preview = el('timelinePreview');
      var s = controller.getState();
      if (!preview || !s.duration) return;
      var seconds = timelineRatio(clientX) * s.duration;
      preview.style.left = (timelineRatio(clientX) * 100) + '%';
      text(preview, PlayerController.formatTime(seconds));
      show(preview, true);
    }

    function bind() {
      function skipBy(delta, direction) {
        if (locked) return;
        if (controller.skip(delta) !== false) showSeekFeedback(direction, 10);
        showControls();
      }

      click(el('playPauseBtn'), function () { controller.togglePlay(); });
      click(el('centerPlayBtn'), function () { controller.togglePlay(); });
      click(el('skipBackBtn'), function () { skipBy(-10, 'back'); });
      click(el('skipForwardBtn'), function () { skipBy(10, 'forward'); });
      click(el('floatSkipBackBtn'), function () { skipBy(-10, 'back'); });
      click(el('floatSkipForwardBtn'), function () { skipBy(10, 'forward'); });
      click(el('volumeBtn'), function () { controller.toggleMute(); });
      click(el('lockBtn'), lockControls);
      click(el('unlockBtn'), unlockControls);
      click(el('fullscreenBtn'), function () { controller.toggleFullscreen(); });
      click(el('playerClose'), closePlayer);
      click(el('playerErrorClose'), closePlayer);
      click(el('playerSettingsBtn'), function () {
        if (settingsOpen()) closeSettings(); else openSettings('main');
      });
      click(el('settingsClose'), closeSettings);
      click(el('settingsBack'), function () { showPanel('main'); });
      click(el('subtitleToggle'), function () {
        var s = controller.getState();
        if (s.subtitleEnabled) controller.setSubtitleEnabled(false);
        else if (s.subtitleLanguage) controller.setSubtitleLanguage(s.subtitleLanguage);
      });
      click(el('rememberQuality'), function () {
        var s = controller.getState();
        controller.rememberQuality(!s.remembered);
      });

      delegate(el('qualityList'), '.pv-option[data-quality-auto]', function () {
        controller.setQualityAuto();
      });
      delegate(el('qualityList'), '.pv-option[data-index]', function (node) {
        var label = node.getAttribute('data-label');
        var idx = Number(node.getAttribute('data-index'));
        if (idx >= 0) controller.selectQuality(idx);
        else if (label) controller.selectQuality('label:' + label);
      });
      delegate(el('audioList'), '.pv-option[data-index]', function (node) {
        controller.setAudioTrack(Number(node.getAttribute('data-index')));
      });
      delegate(el('subtitleLanguageList'), '.pv-option[data-code]', function (node) {
        controller.setSubtitleLanguage(node.getAttribute('data-code'));
      });
      delegate(el('subtitleSizeOptions'), '.pv-option[data-size]', function (node) {
        controller.setSubtitleSize(node.getAttribute('data-size'));
      });
      delegate(el('subtitleBgOptions'), '.pv-option[data-bg]', function (node) {
        controller.setSubtitleBackground(node.getAttribute('data-bg'));
      });
      delegate(el('speedList'), '.pv-option[data-rate]', function (node) {
        controller.setPlaybackRate(Number(node.getAttribute('data-rate')));
      });
      delegate(el('settingsMain'), '.pv-menu-row[data-open]', function (node) {
        openSettings(node.getAttribute('data-open'));
      });

      var volume = el('volumeSlider');
      if (volume) {
        volume.addEventListener('input', function () { controller.setVolume(volume.value); });
        volume.addEventListener('change', function () { controller.setVolume(volume.value); endInteraction(); });
        volume.addEventListener('mousedown', beginInteraction);
        volume.addEventListener('touchstart', beginInteraction, { passive: true });
        volume.addEventListener('pointerdown', beginInteraction);
      }

      var timeline = el('timeline');
      if (timeline) {
        var canSeekTimeline = function () { return !!controller.getState().seekable; };
        timeline.addEventListener('mousedown', function (e) {
          if (!canSeekTimeline()) return;
          scrubbing = true; beginInteraction();
          timelineSeek(e.clientX); timelinePreview(e.clientX); e.preventDefault();
        });
        timeline.addEventListener('mousemove', function (e) {
          if (!canSeekTimeline()) { show(el('timelinePreview'), false); return; }
          timelinePreview(e.clientX);
          if (scrubbing) timelineSeek(e.clientX);
        });
        timeline.addEventListener('mouseleave', function () { show(el('timelinePreview'), false); });
        timeline.addEventListener('touchstart', function (e) {
          if (!canSeekTimeline()) return;
          scrubbing = true; beginInteraction();
          if (e.touches && e.touches[0]) { timelineSeek(e.touches[0].clientX); timelinePreview(e.touches[0].clientX); }
        }, { passive: true });
        timeline.addEventListener('touchmove', function (e) {
          if (!canSeekTimeline()) return;
          if (e.touches && e.touches[0]) { timelineSeek(e.touches[0].clientX); timelinePreview(e.touches[0].clientX); }
        }, { passive: true });
        timeline.addEventListener('keydown', function (e) {
          if (!canSeekTimeline()) return;
          if (e.key === 'ArrowLeft') { controller.skip(-10); e.preventDefault(); }
          if (e.key === 'ArrowRight') { controller.skip(10); e.preventDefault(); }
        });
      }

      function endTimelineInteraction() {
        scrubbing = false;
        show(el('timelinePreview'), false);
        endInteraction();
      }
      window.addEventListener('mouseup', endTimelineInteraction);
      window.addEventListener('touchend', endTimelineInteraction);
      window.addEventListener('touchcancel', endTimelineInteraction);

      function isUnlockTarget(target) {
        var unlock = el('unlockBtn');
        if (!unlock || !target) return false;
        return target === unlock || (!!unlock.contains && unlock.contains(target));
      }

      function isLockedBlockedTarget(target) {
        return locked && !isUnlockTarget(target);
      }

      if (stage) {
        stage.addEventListener('click', function (e) {
          if (!isLockedBlockedTarget(e.target)) return;
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
        }, true);
        stage.addEventListener('touchend', function (e) {
          if (!isLockedBlockedTarget(e.target)) return;
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
        }, { capture: true, passive: false });
        stage.addEventListener('dblclick', function (e) {
          if (!isLockedBlockedTarget(e.target)) return;
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
        }, true);
      }

      function isInteractiveTarget(target) {
        if (!target || !target.closest) return false;
        return !!target.closest('button, input, select, textarea, a, .pv-settings, .pv-timeline, .pv-volume, [role="slider"], [data-open]');
      }

      // Record visibility before the modal-level touchstart shows the controls,
      // otherwise a reveal tap would be treated as "hide" on touchend.
      if (stage) {
        stage.addEventListener('touchstart', function () {
          stageTapWasHidden = stage.classList.contains('controls-hidden');
        }, { passive: true });
      }

      var lastTap = { time: 0, x: 0, y: 0 };
      var singleTapTimer = null;
      function handleStageTap(clientX, clientY, target) {
        if (locked || !stage || isInteractiveTarget(target)) return;
        var rect = stage.getBoundingClientRect();
        if (!rect || !rect.width) return;
        var x = clientX - rect.left;
        var y = clientY - rect.top;
        var now = Date.now();
        var dt = now - lastTap.time;
        var dx = Math.abs(x - lastTap.x);
        var dy = Math.abs(y - lastTap.y);
        var isDouble = dt > 0 && dt < 320 && dx < 45 && dy < 45;
        var ratio = x / rect.width;

        if (isDouble) {
          if (singleTapTimer) { clearTimeout(singleTapTimer); singleTapTimer = null; }
          lastTap.time = 0;
          if (ratio < 0.35) {
            if (controller.skip(-10) !== false) showSeekFeedback('back', 10);
            showControls();
          } else if (ratio > 0.65) {
            if (controller.skip(10) !== false) showSeekFeedback('forward', 10);
            showControls();
          } else {
            // center double tap: ignore to avoid accidental seek
            showControls();
          }
          return;
        }

        lastTap = { time: now, x: x, y: y };
        if (singleTapTimer) clearTimeout(singleTapTimer);
        singleTapTimer = setTimeout(function () {
          singleTapTimer = null;
          // Single tap toggles controls visibility based on the state at touchstart.
          if (stageTapWasHidden) showControls();
          else hideControls();
        }, 280);
      }

      if (stage) {
        stage.addEventListener('touchend', function (e) {
          if (locked || !e.changedTouches || !e.changedTouches[0]) return;
          var t = e.changedTouches[0];
          // Don't prevent default on interactive controls; for video area prevent ghost click/double-tap zoom.
          if (!isInteractiveTarget(e.target)) {
            if (e.cancelable) e.preventDefault();
            handleStageTap(t.clientX, t.clientY, e.target);
          }
        }, { passive: false });
        stage.addEventListener('dblclick', function (e) {
          if (locked || isInteractiveTarget(e.target)) return;
          e.preventDefault();
          var rect = stage.getBoundingClientRect();
          var ratio = rect.width ? (e.clientX - rect.left) / rect.width : 0.5;
          if (ratio < 0.35) { if (controller.skip(-10) !== false) showSeekFeedback('back', 10); }
          else if (ratio > 0.65) { if (controller.skip(10) !== false) showSeekFeedback('forward', 10); }
          showControls();
        });
        stage.addEventListener('click', function (e) {
          if (locked || isInteractiveTarget(e.target)) return;
          // Mouse single click: let double-tap logic use dblclick on desktop; just show controls.
          if (e.detail === 1) showControls();
        });
      }

      if (modal) {
        modal.addEventListener('mousemove', function () { if (!locked) showControls(); });
        modal.addEventListener('touchstart', function () { if (!locked) showControls(); }, { passive: true });
        modal.addEventListener('mousedown', function () { if (!locked) showControls(); });
        modal.addEventListener('click', function (e) {
          if (locked) return;
          if (e.target === modal) closePlayer();
        });
      }

      document.addEventListener('keydown', onKeyDown);
      controller.on('statechange', render);
      controller.on('timeupdate', function (s) {
        if (modal && modal.classList.contains('active')) render(s, true);
      });
    }

    function click(node, fn) {
      if (!node) return;
      node.addEventListener('click', function (e) {
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
        if (!locked) showControls();
        fn(e);
      });
    }

    function delegate(root, selector, fn) {
      if (!root) return;
      root.addEventListener('click', function (e) {
        var node = e.target && e.target.closest ? e.target.closest(selector) : null;
        if (node && root.contains(node)) {
          e.preventDefault();
          fn(node, e);
        }
      });
    }

    function visibleFocusables() {
      if (!settings) return [];
      var panel = settings.querySelector('.pv-settings-panel:not([hidden])');
      if (!panel) return [];
      return Array.prototype.slice.call(panel.querySelectorAll('button:not([hidden]):not([disabled])'));
    }

    function navigateMenu(direction) {
      var items = visibleFocusables();
      if (!items.length) return false;
      var index = items.indexOf(document.activeElement);
      var next = index < 0 ? 0 : (index + direction + items.length) % items.length;
      items[next].focus();
      return true;
    }

    function isTextField(node) {
      if (!node) return false;
      var tag = String(node.tagName || '').toUpperCase();
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!node.isContentEditable;
    }

    function onKeyDown(e) {
      if (!modal || !modal.classList.contains('active') || isTextField(e.target)) return;
      // Tizen/Smart TV Back key behaves like Escape.
      if (e.keyCode === 10009) e.key = 'Escape';

      if (locked) {
        if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          unlockControls();
          showControls();
        }
        return;
      }

      if (settingsOpen() && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        navigateMenu(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }

      switch (e.key) {
        case ' ':
        case 'Spacebar':
          e.preventDefault(); controller.togglePlay(); break;
        case 'ArrowLeft':
          e.preventDefault(); controller.skip(-10); break;
        case 'ArrowRight':
          e.preventDefault(); controller.skip(10); break;
        case 'ArrowUp':
          e.preventDefault(); controller.setVolume(controller.getState().volume + 0.1); break;
        case 'ArrowDown':
          e.preventDefault(); controller.setVolume(controller.getState().volume - 0.1); break;
        case 'm':
        case 'M':
          e.preventDefault(); controller.toggleMute(); break;
        case 'f':
        case 'F':
          e.preventDefault(); controller.toggleFullscreen(); break;
        case 'Escape':
          e.preventDefault();
          if (settingsOpen()) closeSettings();
          else if (controller.getState().fullscreen) controller.toggleFullscreen();
          else closePlayer();
          break;
        default:
          break;
      }
      showControls();
    }

    bind();

    return {
      open: open,
      close: close,
      render: function () { render(controller.getState()); },
      openSettings: openSettings,
      closeSettings: closeSettings,
      showControls: showControls,
      destroy: function () {
        if (hideTimer) clearTimeout(hideTimer);
        document.removeEventListener('keydown', onKeyDown);
      }
    };
  }

  return { create: create, audioMenuVisible: audioMenuVisible };
})();
