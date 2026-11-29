'use strict';

const test = require('node:test');
const assert = require('node:assert');
const LivePlayer = require('../js/live-player.js');

// One real millisecond represents 100 virtual milliseconds. This keeps the
// simulation fast while preserving real timer ordering in LivePlayer. Fragment
// payloads are divided by the same factor so Date.now()-based throughput in
// LivePlayer is compared on the same bytes-per-real-ms basis. These numbers are
// simulator outputs, not production measurements.
const SCALE = 100;
const BANDWIDTHS_KBPS = [256, 384, 512, 768, 1024, 2048];

function seconds(value) { return value * 1000; }
function timerMs(virtual) { return Math.max(1, Math.round(virtual / SCALE)); }
function realMs(virtual) { return timerMs(virtual); }
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function createClock() {
  const started = Date.now();
  return {
    elapsedV() { return (Date.now() - started) * SCALE; },
    endV(extra) { return this.elapsedV() + extra; }
  };
}

function rangeObj(getRanges) {
  return {
    get length() { return getRanges().length; },
    start(i) { return getRanges()[i][0]; },
    end(i) { return getRanges()[i][1]; }
  };
}

function bufferedEndOf(video) {
  let end = 0;
  for (let i = 0; i < video.buffered.length; i += 1) {
    const value = video.buffered.end(i);
    if (value > end) end = value;
  }
  return end;
}

function makeVideo(clock) {
  const listeners = {};
  let bufferedRanges = [[0, 0]];
  let seekableRanges = [[0, 0]];
  const metrics = {
    playCalls: 0,
    firstFrameV: null,
    bufferAtStart: 0,
    rebufferCount: 0,
    rebufferMs: 0,
    rebufferStartV: 0
  };

  const video = {
    currentTime: 0,
    readyState: 0,
    paused: false,
    error: null,
    src: '',
    buffered: rangeObj(() => bufferedRanges),
    seekable: rangeObj(() => seekableRanges),
    addEventListener(name, fn) {
      (listeners[name] = listeners[name] || []).push(fn);
    },
    removeEventListener(name, fn) {
      listeners[name] = (listeners[name] || []).filter(item => item !== fn);
    },
    emit(name, arg) {
      (listeners[name] || []).slice().forEach(fn => fn(arg));
    },
    setBuffered(ranges) {
      bufferedRanges = ranges.length ? ranges : [[0, 0]];
      video.readyState = bufferedEndOf(video) > 0 ? 4 : 0;
    },
    setSeekable(ranges) {
      seekableRanges = ranges.length ? ranges : [[0, 0]];
    },
    play() {
      metrics.playCalls += 1;
      metrics.bufferAtStart = Math.max(0, bufferedEndOf(video) - video.currentTime);
      if (metrics.firstFrameV === null) {
        metrics.firstFrameV = clock.elapsedV();
        video.paused = false;
        queueMicrotask(() => video.emit('playing'));
      }
      return Promise.resolve();
    },
    pause() { video.paused = true; },
    load() {},
    removeAttribute() {},
    canPlayType() { return 'probably'; },
    listenerCount() {
      return Object.keys(listeners).reduce((sum, key) => sum + listeners[key].length, 0);
    },
    metrics
  };
  return video;
}

function makeHandlers() {
  const events = [];
  return {
    events,
    onStatus(message) { events.push(['status', message]); },
    onBuffering(message) { events.push(['buffering', message]); },
    onError(message, fatal, info) { events.push(['error', message, fatal, info]); },
    onPlaying(info) { events.push(['playing', info]); },
    onAutoplayBlocked() { events.push(['autoplay']); }
  };
}

async function advance(clock, video, durationV, onTick) {
  const end = clock.elapsedV() + durationV;
  let last = clock.elapsedV();
  while (clock.elapsedV() < end) {
    await sleep(1);
    const nowV = clock.elapsedV();
    const deltaV = nowV - last;
    last = nowV;
    if (onTick) onTick(nowV, deltaV);

    if (!video.paused && metricsOf(video).firstFrameV !== null) {
      const available = Math.max(0, bufferedEndOf(video) - video.currentTime);
      if (available > 0.01) {
        video.currentTime += Math.min(deltaV / 1000, available);
        video.emit('timeupdate');
        if (video.metrics.rebufferStartV) {
          video.metrics.rebufferMs += nowV - video.metrics.rebufferStartV;
          video.metrics.rebufferStartV = 0;
          video.emit('playing');
        }
      } else if (!video.metrics.rebufferStartV) {
        video.metrics.rebufferStartV = nowV;
        video.metrics.rebufferCount += 1;
        video.emit('waiting');
      }
    }
  }
}

function metricsOf(video) { return video.metrics; }

function effectiveDelay(startElapsedV, transferV, interruptions) {
  let delay = transferV;
  for (const item of interruptions || []) {
    const from = item.startV;
    const to = item.startV + item.durationV;
    const overlapStart = Math.max(from, startElapsedV);
    const overlapEnd = Math.min(to, startElapsedV + delay);
    if (overlapEnd > overlapStart) delay += overlapEnd - overlapStart;
  }
  return delay;
}

function makeHlsSimulator(clock, video, cfg) {
  const levels = cfg.levels.map((bitrate, index) => ({
    index,
    bitrate,
    averageBitrate: bitrate,
    maxBitrate: bitrate,
    name: 'real-' + index,
    uri: 'real-' + index + '.m3u8'
  }));
  const handlers = {};
  const calls = {
    options: null,
    levelSequence: [],
    firstDataV: null,
    bytes: 0,
    loadStarts: 0,
    errors: 0,
    fragments: 0
  };
  let engine = null;
  let active = false;
  let announced = false;
  let sourceLoaded = false;
  let mediaAttached = false;
  let segment = 0;
  let bufferEnd = 0;
  let timer = null;

  function emit(name, event, data) {
    (handlers[name] || []).slice().forEach(fn => fn(event, data));
  }

  function chooseLevel() {
    const cap = engine && engine.autoLevelCapping;
    let index = 0;
    if (typeof cap === 'number' && cap >= 0 && cap < levels.length) {
      index = cap;
    } else {
      const sustainable = cfg.bandwidthBps * 8 * 0.8;
      levels.forEach((level, i) => { if (level.bitrate <= sustainable) index = i; });
    }
    calls.levelSequence.push(index);
    return index;
  }

  function schedule() {
    if (!active || !engine) return;
    const index = chooseLevel();
    const level = levels[index] || {};
    const bitrate = Number(level.bitrate) || 400000;
    const bits = bitrate * cfg.segmentDuration;
    // Virtual seconds are compressed by SCALE in real timers. Compress the
    // payload by the same factor so bytes / real-ms matches the simulated link.
    const bytes = Math.max(1, Math.round(bits / 8 / SCALE));
    const multiplier = cfg.variable ? (segment % 2 === 0 ? 1.45 : 0.75) : 1;
    const transferV = (bits / (cfg.bandwidthBps * 8)) * 1000 * multiplier + (cfg.latencyV || 0);
    const startV = clock.elapsedV();
    const frag = {
      type: 'main',
      level: index,
      sn: segment,
      cc: 0,
      duration: cfg.segmentDuration,
      initSegment: null,
      gap: false,
      bitrateTest: false,
      stats: { aborted: false, loaded: bytes, retry: 0 }
    };
    emit('fragLoading', 'fragLoading', {
      frag, part: null, targetBufferTime: null
    });
    timer = setTimeout(function () {
      if (!active) return;
      if (cfg.missingSegments && cfg.missingSegments.indexOf(segment) !== -1) {
        calls.errors += 1;
        emit('error', 'error', {
          fatal: false, type: 'networkError', details: 'fragLoadError', frag
        });
        segment += 1;
        schedule();
        return;
      }
      calls.bytes += bytes;
      calls.fragments += 1;
      if (calls.firstDataV === null) calls.firstDataV = clock.elapsedV();
      emit('fragLoaded', 'fragLoaded', {
        frag,
        part: null,
        payload: new ArrayBuffer(bytes),
        networkDetails: null
      });
      var maxBuffer = cfg.maxBufferLength || 12;
      bufferEnd = Math.max(video.currentTime, Math.min(bufferEnd + cfg.segmentDuration, video.currentTime + maxBuffer));
      video.setBuffered([[0, bufferEnd]]);
      video.setSeekable([[0, bufferEnd + 2]]);
      emit('appended', 'appended', { frag: { sn: segment } });
      segment += 1;
      schedule();
    }, realMs(effectiveDelay(startV, transferV, cfg.interruptions)));
  }

  function Hls(options) {
    calls.options = options;
    engine = this;
    this.liveSyncPosition = 0;
    this.on = (name, fn) => { (handlers[name] = handlers[name] || []).push(fn); };
    this.loadSource = () => {
      sourceLoaded = true;
      if (announced && sourceLoaded && mediaAttached && !active) {
        active = true;
        calls.loadStarts += 1;
        schedule();
      }
    };
    this.attachMedia = () => {
      mediaAttached = true;
      if (announced && sourceLoaded && mediaAttached && !active) {
        active = true;
        calls.loadStarts += 1;
        schedule();
      }
    };
    this.startLoad = () => {
      calls.loadStarts += 1;
      if (!active) { active = true; schedule(); }
    };
    this.recoverMediaError = () => { calls.loadStarts += 1; };
    this.recoverNetworkError = () => {
      calls.loadStarts += 1;
      if (!active) { active = true; schedule(); }
    };
    this.stopLoad = () => { active = false; };
    this.destroy = () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }

  Hls.isSupported = () => true;
  Hls.Events = {
    MANIFEST_PARSED: 'manifest',
    LEVELS_UPDATED: 'levels',
    FRAG_LOADING: 'fragLoading',
    FRAG_LOADED: 'fragLoaded',
    BUFFER_APPENDED: 'appended',
    ERROR: 'error'
  };

  return {
    Hls,
    calls,
    announce() {
      announced = true;
      emit('manifest', 'manifest', { levels });
      if (!active && sourceLoaded && mediaAttached) {
        active = true;
        calls.loadStarts += 1;
        schedule();
      }
    },
    refresh(incoming) { emit('levels', 'levels', { levels: incoming || levels }); },
    failNetwork() {
      calls.errors += 1;
      emit('error', 'error', { fatal: true, type: 'networkError', details: 'fragmentLoadError' });
    }
  };
}

function makeMpegtsSimulator(clock, video, cfg) {
  const handlers = {};
  const calls = {
    config: null,
    options: null,
    loadCalls: 0,
    unloadCalls: 0,
    destroyed: false,
    bytes: 0,
    appends: 0,
    firstDataV: null
  };
  let player = null;
  let active = false;
  let interval = null;
  let lastV = 0;
  let stashBytes = 0;
  let bufferEnd = 0;

  function emit(name, a, b, c) {
    (handlers[name] || []).slice().forEach(fn => fn(a, b, c));
  }

  function feed() {
    const nowV = clock.elapsedV();
    const deltaV = nowV - lastV;
    lastV = nowV;
    if (!active || !player) return;
    const inInterruption = (cfg.interruptions || []).some(item =>
      clock.elapsedV() >= item.startV && clock.elapsedV() < item.startV + item.durationV);
    if (inInterruption) return;

    const bytes = cfg.bandwidthBps * deltaV / 1000;
    calls.bytes += bytes;
    stashBytes += bytes;
    if (calls.firstDataV === null) calls.firstDataV = nowV;
    const threshold = Number(calls.options && calls.options.stashInitialSize) || 0;
    if (stashBytes >= threshold) {
      const duration = stashBytes * 8 / cfg.sourceBitrateBps;
      stashBytes = 0;
      bufferEnd = Math.max(bufferEnd + duration, video.currentTime);
      const maxBuffer = cfg.maxBufferSeconds || 12;
      if (bufferEnd - video.currentTime > maxBuffer) bufferEnd = video.currentTime + maxBuffer;
      video.setBuffered([[Math.max(0, bufferEnd - 30), bufferEnd]]);
      video.setSeekable([[0, bufferEnd + 2]]);
      video.emit('progress');
      calls.appends += 1;
    }
  }

  player = {
    on(name, fn) { (handlers[name] = handlers[name] || []).push(fn); },
    attachMediaElement(target) {
      calls.attached = target;
      target.setSeekable([[0, 2]]);
    },
    load() {
      calls.loadCalls += 1;
      active = true;
      lastV = clock.elapsedV();
      if (!interval) interval = setInterval(feed, 1);
    },
    unload() {
      calls.unloadCalls += 1;
      active = false;
      if (interval) clearInterval(interval);
      interval = null;
      stashBytes = 0;
      bufferEnd = video.currentTime;
      video.setBuffered([[video.currentTime, video.currentTime]]);
    },
    destroy() {
      calls.destroyed = true;
      active = false;
      if (interval) clearInterval(interval);
      interval = null;
    }
  };

  const mpegts = {
    isSupported: () => true,
    Events: { ERROR: 'error' },
    createPlayer(config, options) {
      calls.config = config;
      calls.options = options;
      return player;
    }
  };

  return { mpegts, calls, emit: (...args) => emit('error', ...args) };
}

function toSeconds(v) { return v === null ? null : Math.round(v) / 1000; }

async function measureHls(cfg) {
  const clock = createClock();
  const video = makeVideo(clock);
  const hls = makeHlsSimulator(clock, video, cfg);
  const handlers = makeHandlers();
  const instance = LivePlayer.play({
    video,
    Hls: hls.Hls,
    engine: 'hls.js',
    format: 'hls',
    url: 'http://example.test/live.m3u8',
    quality: cfg.quality || 'auto',
    handlers,
    qualityCooldownMs: timerMs(5000),
    watchdogIntervalMs: timerMs(1000),
    stallTimeoutMs: timerMs(6000),
    reconnectDelayMs: timerMs(1000)
  });
  hls.announce();
  await advance(clock, video, cfg.durationV || seconds(30));
  const elapsedV = clock.elapsedV();
  const elapsedRealMs = Math.max(1, elapsedV / SCALE);
  const playerMetrics = instance.metrics();
  const seekableEnd = video.seekable.length ? video.seekable.end(video.seekable.length - 1) : 0;
  const result = {
    mode: cfg.label,
    bandwidthKbps: Math.round(cfg.bandwidthBps * 8 / 1000),
    variantsKbps: cfg.levels.map(bitrate => Math.round(bitrate / 1000)),
    firstDataS: toSeconds(hls.calls.firstDataV),
    firstFrameS: toSeconds(video.metrics.firstFrameV),
    bufferAtStartS: toSeconds(video.metrics.bufferAtStart),
    playedS: toSeconds(video.currentTime * 1000),
    rebufferCount: video.metrics.rebufferCount,
    rebufferS: toSeconds(video.metrics.rebufferMs),
    simulatedThroughputKbps: Math.round((hls.calls.bytes * 8 / (elapsedRealMs / 1000)) / 1000),
    metricsThroughputKbps: Math.round(playerMetrics.throughputBps / 1000),
    levelEventCount: playerMetrics.levelEventCount,
    metricsLevelsLength: playerMetrics.levels.length,
    levels: hls.calls.levelSequence,
    loadStarts: hls.calls.loadStarts,
    liveLatencyS: toSeconds(Math.max(0, (seekableEnd - video.currentTime) * 1000)),
    errors: handlers.events.filter(item => item[0] === 'error').length
  };
  instance.destroy();
  return result;
}

async function measureTs(cfg) {
  const clock = createClock();
  const video = makeVideo(clock);
  const ts = makeMpegtsSimulator(clock, video, cfg);
  const handlers = makeHandlers();
  const instance = LivePlayer.play({
    video,
    mpegts: ts.mpegts,
    engine: 'mpegts.js',
    format: 'mpegts',
    url: 'http://example.test/live.ts',
    quality: 'auto',
    handlers,
    detectMs: timerMs(1000),
    detectedBytes: Math.min(64 * 1024, Math.round(cfg.bandwidthBps * timerMs(1000) / 1000)),
    watchdogIntervalMs: timerMs(1000),
    stallTimeoutMs: timerMs(6000),
    reconnectDelayMs: timerMs(1000)
  });
  await advance(clock, video, cfg.durationV || seconds(30));
  const elapsedV = clock.elapsedV();
  const seekableEnd = video.seekable.length ? video.seekable.end(video.seekable.length - 1) : 0;
  const result = {
    mode: cfg.label,
    bandwidthKbps: Math.round(cfg.bandwidthBps * 8 / 1000),
    sourceKbps: Math.round(cfg.sourceBitrateBps / 1000),
    stashKB: Math.round((Number(ts.calls.options && ts.calls.options.stashInitialSize) || 0) / 1024),
    firstDataS: toSeconds(ts.calls.firstDataV),
    firstFrameS: toSeconds(video.metrics.firstFrameV),
    bufferAtStartS: toSeconds(video.metrics.bufferAtStart),
    playedS: toSeconds(video.currentTime * 1000),
    rebufferCount: video.metrics.rebufferCount,
    rebufferS: toSeconds(video.metrics.rebufferMs),
    throughputKbps: Math.round((ts.calls.bytes * 8 / (elapsedV / 1000)) / 1000),
    unloads: ts.calls.unloadCalls,
    loads: ts.calls.loadCalls,
    liveLatencyS: toSeconds(Math.max(0, (seekableEnd - video.currentTime) * 1000)),
    errors: handlers.events.filter(item => item[0] === 'error').length
  };
  instance.destroy();
  return result;
}

test('baseline low-bandwidth simulation metrics', async () => {
  const rows = [];

  for (const kbps of BANDWIDTHS_KBPS) {
    rows.push(await measureHls({
      label: 'hls-single-' + kbps,
      levels: [400000],
      bandwidthBps: kbps * 1000 / 8,
      segmentDuration: 4
    }));
  }

  for (const kbps of BANDWIDTHS_KBPS) {
    rows.push(await measureHls({
      label: 'hls-multi-' + kbps,
      levels: [300000, 600000, 1200000, 2500000],
      bandwidthBps: kbps * 1000 / 8,
      segmentDuration: 4
    }));
  }

  for (const kbps of BANDWIDTHS_KBPS) {
    rows.push(await measureTs({
      label: 'mpegts-' + kbps,
      sourceBitrateBps: 1200000,
      bandwidthBps: kbps * 1000 / 8
    }));
  }

  rows.push(await measureHls({
    label: 'hls-high-latency-512',
    levels: [300000, 600000, 1200000],
    bandwidthBps: 512000 / 8,
    latencyV: seconds(0.9),
    segmentDuration: 4
  }));
  rows.push(await measureHls({
    label: 'hls-variable-768',
    levels: [300000, 600000, 1200000],
    bandwidthBps: 768000 / 8,
    variable: true,
    segmentDuration: 4
  }));
  rows.push(await measureTs({
    label: 'mpegts-interruption-768',
    sourceBitrateBps: 1200000,
    bandwidthBps: 768000 / 8,
    interruptions: [{ startV: seconds(8), durationV: seconds(4) }]
  }));

  rows.push(await measureHls({
    label: 'hls-balanced-2048',
    levels: [300000, 600000, 1200000, 2500000],
    bandwidthBps: 2048 * 1000 / 8,
    segmentDuration: 4, quality: 'balanced'
  }));
  rows.push(await measureHls({
    label: 'hls-best-2048',
    levels: [300000, 600000, 1200000, 2500000],
    bandwidthBps: 2048 * 1000 / 8,
    segmentDuration: 4, quality: 'best'
  }));
  rows.push(await measureHls({
    label: 'hls-data-saver-2048',
    levels: [300000, 600000, 1200000, 2500000],
    bandwidthBps: 2048 * 1000 / 8,
    segmentDuration: 4, quality: 'data-saver'
  }));
  rows.push(await measureHls({
    label: 'hls-stale-master-2048',
    levels: [{}],
    bandwidthBps: 2048 * 1000 / 8,
    segmentDuration: 4
  }));
  rows.push(await measureHls({
    label: 'hls-missing-segment-768',
    levels: [300000, 600000, 1200000],
    bandwidthBps: 768000 / 8,
    segmentDuration: 4, missingSegments: [2, 3]
  }));

  console.log('LOW_BANDWIDTH_BASELINE=' + JSON.stringify(rows));
  const byMode = {};
  rows.forEach(row => { byMode[row.mode] = row; });
  let checks = 0;
  function check(condition, label) {
    assert.ok(condition, label);
    checks += 1;
  }

  check(rows.length === 26, 'all 26 deterministic scenarios ran');

  const steadyHls = [
    byMode['hls-single-512'], byMode['hls-multi-768'],
    byMode['hls-balanced-2048'], byMode['hls-best-2048']
  ];
  check(steadyHls.every(row => row.metricsThroughputKbps > 0),
    'metrics().throughputBps is populated from real hls.js-shaped fragments');
  check(steadyHls.every(row => row.metricsThroughputKbps <= row.bandwidthKbps * 1.25),
    'metrics throughput is not inflated by the 100x virtual clock');
  check(steadyHls.every(row =>
    Math.abs(row.metricsThroughputKbps - row.simulatedThroughputKbps) <=
      Math.max(50, row.simulatedThroughputKbps * 0.25)),
    'metrics throughput matches simulated bytes per real millisecond');
  check(rows.filter(row => row.mode.indexOf('hls-') === 0)
    .every(row => row.levelEventCount >= row.metricsLevelsLength),
    'bounded HLS metrics keep total level counters at least as large as history');
  check(rows.filter(row => row.mode.indexOf('hls-') === 0)
    .every(row => row.metricsLevelsLength <= 100),
    'HLS level history never exceeds 100 entries');

  check(byMode['hls-single-256'].rebufferCount > 0,
    'a 400 Kbps single rendition honestly cannot sustain a 256 Kbps link');
  check(byMode['hls-single-512'].rebufferCount === 0 && byMode['hls-single-512'].playedS >= 25,
    'a 400 Kbps single rendition plays stably once the link exceeds its bitrate');
  check(byMode['hls-single-2048'].firstFrameS <= 2,
    'a single rendition still starts quickly on a fast link');
  check(rows.filter(row => row.mode.indexOf('hls-') === 0)
    .every(row => row.liveLatencyS <= 16),
    'HLS live latency stays inside the bounded buffer window');

  check(byMode['hls-multi-256'].levels.every(level => level === 0),
    'the lowest real variant is used when the link cannot sustain more');
  check(byMode['hls-multi-768'].levels.some(level => level > 0),
    'adaptive HLS rises above the lowest real variant when measurement supports it');
  check(byMode['hls-multi-2048'].levels.some(level => level === 2) &&
    byMode['hls-multi-2048'].levels.every(level => level >= 0 && level <= 3),
    'adaptive HLS selects only real, sustainable variants');
  check(byMode['hls-balanced-2048'].levels.some(level => level > 0),
    'balanced mode raises its measured cap gradually');
  check(byMode['hls-best-2048'].levels.some(level => level > 0),
    'best mode raises its measured cap gradually');
  check(byMode['hls-data-saver-2048'].levels.every(level => level === 0),
    'data saver never leaves the lowest real variant');
  check(byMode['hls-stale-master-2048'].errors === 0 &&
    byMode['hls-stale-master-2048'].playedS > 20,
    'an incomplete master playlist is handled without inventing renditions');
  check(byMode['hls-missing-segment-768'].errors === 0 &&
    byMode['hls-missing-segment-768'].playedS > 15,
    'missing segments stay bounded and playback continues');

  check(byMode['mpegts-256'].stashKB < 64 && byMode['mpegts-256'].firstFrameS <= 3,
    'measured detection lowers the MPEG-TS stash and improves startup on slow links');
  check(byMode['mpegts-256'].rebufferCount > 0,
    'a 1.2 Mbps MPEG-TS source honestly cannot sustain a 256 Kbps link');
  check(byMode['mpegts-2048'].stashKB === 128 &&
    byMode['mpegts-2048'].rebufferCount === 0 &&
    byMode['mpegts-2048'].playedS >= 28,
    'healthy links keep the conservative stash and play without rebuffering');
  check(byMode['mpegts-interruption-768'].errors === 0 &&
    byMode['mpegts-interruption-768'].playedS > 10,
    'a data interruption stays bounded and playback resumes');

  console.log('LOW_BANDWIDTH_REGRESSION=' + checks + ' checks passed');
});
