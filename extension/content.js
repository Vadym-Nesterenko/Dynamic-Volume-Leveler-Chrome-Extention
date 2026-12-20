(() => {
  'use strict';

  // Prevent duplicate initialization if injected programmatically via chrome.scripting.
  if (window.__dynamicVolumeLevelerLoaded) return;
  window.__dynamicVolumeLevelerLoaded = true;

  const STORAGE_PREFIX = 'domain:';
  const INSTANCE_ID = `frame_${Math.random().toString(36).slice(2, 10)}`;

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    boost: 25,
    ceiling: 72,
  });

  // Smooth Noise Gate constants (hysteresis prevents chattering on quiet room tone).
  const GATE_OPEN_DB = -46;
  const GATE_CLOSE_DB = -54;
  const GATE_HOLD_MS = 280;
  const GATE_CLOSED_GAIN = 0.08; // ~ -22 dB gentle attenuation instead of harsh digital mute
  const GATE_ATTACK_TC = 0.015;  // 15ms smooth fade-in
  const GATE_RELEASE_TC = 0.14;  // 140ms smooth fade-out
  const GATE_LOOP_MS = 25;       // 40Hz gate detector

  // Safeguard 1: Duplicate Attachment Guard (never call createMediaElementSource twice).
  const attachedElements = new WeakSet();
  const corsRestrictedElements = new WeakSet();

  // Active audio pipelines & tracked CORS-restricted elements in this frame.
  const pipelines = new Map(); // Map<HTMLMediaElement, PipelineEntry>
  const corsElementsSet = new Set(); // Set<HTMLMediaElement>

  let audioCtx = null;
  let currentSettings = { ...DEFAULT_SETTINGS };
  let topHostname = null;
  let gateIntervalId = null;

  /**
   * Clamps settings to safe audio ranges.
   */
  function sanitizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const enabled = typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_SETTINGS.enabled;
    let boost = Number.isFinite(Number(src.boost)) ? Number(src.boost) : DEFAULT_SETTINGS.boost;
    let ceiling = Number.isFinite(Number(src.ceiling)) ? Number(src.ceiling) : DEFAULT_SETTINGS.ceiling;

    boost = Math.max(0, Math.min(55, Math.round(boost)));
    ceiling = Math.max(45, Math.min(100, Math.round(ceiling)));
    if (ceiling - boost < 8) {
      ceiling = Math.min(100, boost + 8);
      boost = Math.max(0, ceiling - 8);
    }

    return { enabled, boost, ceiling };
  }

  /**
   * Maps dual-range slider values to Web Audio DSP parameters.
   * - boost (0..55)     -> quiet boost 0 dB to +18 dB
   * - ceiling (100..45) -> threshold -4 dB to -38 dB, ratio 1.5:1 to 20:1
   *
   * Important Chromium quirk: Blink's DynamicsCompressorNode automatically applies
   * an internal non-disableable makeup gain (~0.6 * |threshold| * (1 - 1/ratio) dB)
   * which cancels out peak suppression as threshold is lowered. Subtracting that
   * exact hidden gain inside makeupGainNode restores true, audible ceiling control
   * while keeping quiet dialogue boost independent.
   */
  function computeAudioParams(settings) {
    const boostDb = (settings.boost / 55) * 18;

    const compAmount = Math.max(0, Math.min(1, (100 - settings.ceiling) / 55));
    const threshold = -4 - compAmount * 34;
    const ratio = 1.5 + compAmount * 18.5;
    const knee = 10 - compAmount * 8;

    // Neutralize Chromium's hidden DynamicsCompressorNode postGain (~60% of 0 dBFS reduction).
    const chromeAutoMakeupDb = 0.6 * Math.abs(threshold) * (1 - 1 / ratio);
    const netMakeupDb = boostDb - chromeAutoMakeupDb;
    const makeupGain = Math.pow(10, netMakeupDb / 20);

    return {
      boostDb,
      netMakeupDb,
      makeupGain,
      threshold,
      ratio,
      knee,
      attack: 0.002,
      release: 0.16,
    };
  }

  /**
   * Lazily creates the shared AudioContext when the first attachable media element appears.
   */
  function getOrCreateAudioContext() {
    if (!audioCtx) {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCtor) return null;
      audioCtx = new AudioContextCtor({ latencyHint: 'interactive' });
    }
    return audioCtx;
  }

  /**
   * Safeguard 2: Autoplay compliance — resumes suspended AudioContext on play or user gesture.
   */
  function resumeAudioContext() {
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
  }

  /**
   * Safeguard 5: Pre-checks whether a media element uses a direct cross-origin URL
   * without CORS headers enabled, which would cause Chrome to silently mute Web Audio output.
   * Returns: 'pending' | 'restricted' | 'safe'
   */
  function inspectMediaCorsSafety(mediaEl) {
    if (mediaEl.srcObject) return 'safe';

    const src = mediaEl.currentSrc || mediaEl.getAttribute('src') || '';
    if (!src) {
      // Check <source> child elements if currentSrc has not resolved yet.
      const sourceChild = mediaEl.querySelector('source[src]');
      if (!sourceChild) return 'pending';
      const childSrc = sourceChild.getAttribute('src') || '';
      if (!childSrc) return 'pending';
      return evaluateUrlCorsSafety(childSrc, mediaEl);
    }

    return evaluateUrlCorsSafety(src, mediaEl);
  }

  function evaluateUrlCorsSafety(rawUrl, mediaEl) {
    if (
      rawUrl.startsWith('blob:') ||
      rawUrl.startsWith('data:') ||
      rawUrl.startsWith('mediastream:')
    ) {
      return 'safe';
    }

    try {
      const resolved = new URL(rawUrl, window.location.href);
      if (resolved.origin === window.location.origin) {
        return 'safe';
      }
      // Cross-origin direct media is safe to attach only if CORS mode is explicitly set.
      if (mediaEl.crossOrigin) {
        return 'safe';
      }
      return 'restricted';
    } catch {
      return 'restricted';
    }
  }

  /**
   * Applies current settings smoothly to a single pipeline (or transparent bypass when disabled).
   */
  function applySettingsToPipeline(entry, settings) {
    if (!audioCtx) return;
    const now = audioCtx.currentTime;
    const { gateNode, compressorNode, makeupGainNode, limiterNode } = entry;

    if (!settings.enabled) {
      // True click-free unity bypass while preserving the exact node graph.
      entry.gateOpen = true;
      gateNode.gain.setTargetAtTime(1.0, now, 0.02);

      compressorNode.threshold.setTargetAtTime(0, now, 0.02);
      compressorNode.knee.setTargetAtTime(0, now, 0.02);
      compressorNode.ratio.setTargetAtTime(1, now, 0.02);

      makeupGainNode.gain.setTargetAtTime(1.0, now, 0.02);

      limiterNode.threshold.setTargetAtTime(0, now, 0.02);
      limiterNode.knee.setTargetAtTime(0, now, 0.02);
      limiterNode.ratio.setTargetAtTime(1, now, 0.02);
      return;
    }

    const params = computeAudioParams(settings);

    compressorNode.threshold.setTargetAtTime(params.threshold, now, 0.025);
    compressorNode.knee.setTargetAtTime(params.knee, now, 0.025);
    compressorNode.ratio.setTargetAtTime(params.ratio, now, 0.025);
    compressorNode.attack.setTargetAtTime(params.attack, now, 0.025);
    compressorNode.release.setTargetAtTime(params.release, now, 0.025);

    makeupGainNode.gain.setTargetAtTime(params.makeupGain, now, 0.025);

    // Safeguard 4: Anti-Clipping Brickwall Limiter right before destination.
    limiterNode.threshold.setTargetAtTime(-1.0, now, 0.01);
    limiterNode.knee.setTargetAtTime(0, now, 0.01);
    limiterNode.ratio.setTargetAtTime(20, now, 0.01);
    limiterNode.attack.setTargetAtTime(0.001, now, 0.01);
    limiterNode.release.setTargetAtTime(0.05, now, 0.01);
  }

  /**
   * Applies settings across all attached media pipelines in this frame.
   */
  function applySettingsToAllPipelines() {
    for (const entry of pipelines.values()) {
      applySettingsToPipeline(entry, currentSettings);
    }
    syncGateLoopState();
  }

  /**
   * Computes RMS amplitude and dBFS from an AnalyserNode.
   */
  function measureAnalyserDb(analyser, buffer) {
    analyser.getFloatTimeDomainData(buffer);
    let sumSquares = 0;
    for (let i = 0; i < buffer.length; i++) {
      const sample = buffer[i];
      sumSquares += sample * sample;
    }
    const rms = Math.sqrt(sumSquares / buffer.length);
    const db = rms > 1e-6 ? 20 * Math.log10(rms) : -100;
    return { rms, db };
  }

  /**
   * Converts dBFS (-60..0) to a normalized 0..1 bar height for the VU meter.
   */
  function dbToNormalized(db) {
    if (!Number.isFinite(db) || db <= -60) return 0;
    if (db >= 0) return 1;
    return (db + 60) / 60;
  }

  /**
   * Safeguard 3: Smooth Noise Gate loop with hysteresis and hold time.
   * Only runs while enabled and at least one media element is actively playing.
   */
  function runNoiseGateTick() {
    if (!audioCtx || !currentSettings.enabled) {
      stopGateLoop();
      return;
    }

    const nowMs = performance.now();
    const audioNow = audioCtx.currentTime;
    let hasActivePlayback = false;

    for (const [mediaEl, entry] of pipelines.entries()) {
      if (mediaEl.paused || mediaEl.ended) {
        continue;
      }

      hasActivePlayback = true;
      const { db } = measureAnalyserDb(entry.inputAnalyser, entry.inputBuffer);

      if (entry.gateOpen) {
        if (db > GATE_CLOSE_DB) {
          entry.lastAboveThresholdMs = nowMs;
        } else if (nowMs - entry.lastAboveThresholdMs >= GATE_HOLD_MS) {
          entry.gateOpen = false;
          entry.gateNode.gain.setTargetAtTime(GATE_CLOSED_GAIN, audioNow, GATE_RELEASE_TC);
        }
      } else if (db >= GATE_OPEN_DB) {
        entry.gateOpen = true;
        entry.lastAboveThresholdMs = nowMs;
        entry.gateNode.gain.setTargetAtTime(1.0, audioNow, GATE_ATTACK_TC);
      }
    }

    if (!hasActivePlayback) {
      stopGateLoop();
    }
  }

  function startGateLoop() {
    if (gateIntervalId !== null) return;
    gateIntervalId = window.setInterval(runNoiseGateTick, GATE_LOOP_MS);
  }

  function stopGateLoop() {
    if (gateIntervalId !== null) {
      window.clearInterval(gateIntervalId);
      gateIntervalId = null;
    }
  }

  function syncGateLoopState() {
    if (!currentSettings.enabled) {
      stopGateLoop();
      return;
    }

    for (const mediaEl of pipelines.keys()) {
      if (!mediaEl.paused && !mediaEl.ended) {
        startGateLoop();
        return;
      }
    }

    stopGateLoop();
  }

  /**
   * Attaches the mandatory 8-node Web Audio pipeline to a <video> or <audio> element.
   */
  function attachMediaElement(mediaEl) {
    if (!(mediaEl instanceof HTMLMediaElement)) return;

    // Safeguard 1: Duplicate Attachment Guard.
    if (attachedElements.has(mediaEl)) {
      if (!mediaEl.paused) {
        resumeAudioContext();
        syncGateLoopState();
      }
      return;
    }

    // Safeguard 5: Check CORS safety before hijacking audio routing.
    const corsStatus = inspectMediaCorsSafety(mediaEl);
    if (corsStatus === 'pending') {
      // Source not loaded yet; play/loadedmetadata listener will retry once ready.
      return;
    }

    if (corsStatus === 'restricted') {
      corsRestrictedElements.add(mediaEl);
      corsElementsSet.add(mediaEl);
      return;
    }

    // If element previously held a restricted source and later switched to a safe one, clear flag.
    if (corsRestrictedElements.has(mediaEl)) {
      corsRestrictedElements.delete(mediaEl);
      corsElementsSet.delete(mediaEl);
    }

    const ctx = getOrCreateAudioContext();
    if (!ctx) return;

    try {
      // Exact required Web Audio API pipeline:
      // MediaElementAudioSourceNode -> AnalyserNode (input) -> GainNode (Smooth Noise Gate)
      // -> DynamicsCompressorNode (Main Compressor) -> GainNode (Makeup Gain)
      // -> DynamicsCompressorNode (Brickwall Anti-Clipping Limiter) -> AnalyserNode (output)
      // -> AudioContext.destination
      const sourceNode = ctx.createMediaElementSource(mediaEl);

      const inputAnalyser = ctx.createAnalyser();
      inputAnalyser.fftSize = 1024;
      inputAnalyser.smoothingTimeConstant = 0.2;

      const gateNode = ctx.createGain();
      gateNode.gain.value = 1.0;

      const compressorNode = ctx.createDynamicsCompressor();

      const makeupGainNode = ctx.createGain();
      makeupGainNode.gain.value = 1.0;

      const limiterNode = ctx.createDynamicsCompressor();
      limiterNode.threshold.value = -1.0;
      limiterNode.knee.value = 0;
      limiterNode.ratio.value = 20;
      limiterNode.attack.value = 0.001;
      limiterNode.release.value = 0.05;

      const outputAnalyser = ctx.createAnalyser();
      outputAnalyser.fftSize = 1024;
      outputAnalyser.smoothingTimeConstant = 0.2;

      sourceNode.connect(inputAnalyser);
      inputAnalyser.connect(gateNode);
      gateNode.connect(compressorNode);
      compressorNode.connect(makeupGainNode);
      makeupGainNode.connect(limiterNode);
      limiterNode.connect(outputAnalyser);
      outputAnalyser.connect(ctx.destination);

      const entry = {
        sourceNode,
        inputAnalyser,
        gateNode,
        compressorNode,
        makeupGainNode,
        limiterNode,
        outputAnalyser,
        inputBuffer: new Float32Array(inputAnalyser.fftSize),
        outputBuffer: new Float32Array(outputAnalyser.fftSize),
        gateOpen: true,
        lastAboveThresholdMs: performance.now(),
      };

      attachedElements.add(mediaEl);
      pipelines.set(mediaEl, entry);
      applySettingsToPipeline(entry, currentSettings);

      if (!mediaEl.paused && !mediaEl.ended) {
        resumeAudioContext();
        syncGateLoopState();
      }
    } catch {
      // Safeguard 5 fallback: keep native playback intact and notify UI.
      corsRestrictedElements.add(mediaEl);
      corsElementsSet.add(mediaEl);
    }
  }

  /**
   * Scans a root node (document or newly added subtree) for <video> and <audio> elements.
   */
  function scanForMedia(root) {
    if (!root) return;

    if (root instanceof HTMLMediaElement) {
      attachMediaElement(root);
      return;
    }

    if (typeof root.querySelectorAll === 'function') {
      const mediaNodes = root.querySelectorAll('video, audio');
      for (const el of mediaNodes) {
        attachMediaElement(el);
      }
    }
  }

  /**
   * Builds live telemetry for the popup VU meter and status indicators.
   */
  function collectTelemetry() {
    let bestInputDb = -100;
    let bestOutputDb = -100;
    let maxReductionDb = 0;
    let gateOpen = true;
    let activeCount = 0;
    let totalCount = 0;

    for (const [mediaEl, entry] of pipelines.entries()) {
      if (!mediaEl.isConnected) continue;
      totalCount += 1;

      if (!mediaEl.paused && !mediaEl.ended) {
        activeCount += 1;
        const inputStats = measureAnalyserDb(entry.inputAnalyser, entry.inputBuffer);
        const outputStats = measureAnalyserDb(entry.outputAnalyser, entry.outputBuffer);

        if (inputStats.db > bestInputDb) {
          bestInputDb = inputStats.db;
          gateOpen = entry.gateOpen;
        }
        if (outputStats.db > bestOutputDb) {
          bestOutputDb = outputStats.db;
        }

        const reduction = Math.abs(entry.compressorNode.reduction || 0);
        if (reduction > maxReductionDb) {
          maxReductionDb = reduction;
        }
      }
    }

    // Check if any currently connected element is CORS-restricted.
    let corsRestrictedCount = 0;
    for (const el of corsElementsSet) {
      if (el.isConnected) {
        corsRestrictedCount += 1;
      } else {
        corsElementsSet.delete(el);
      }
    }

    return {
      instanceId: INSTANCE_ID,
      inputDb: bestInputDb,
      outputDb: bestOutputDb,
      inputLevel: dbToNormalized(bestInputDb),
      outputLevel: dbToNormalized(bestOutputDb),
      gainReductionDb: Number(maxReductionDb.toFixed(1)),
      gateOpen,
      activeCount,
      totalCount,
      corsRestricted: corsRestrictedCount > 0,
      corsRestrictedCount,
      enabled: currentSettings.enabled,
    };
  }

  /**
   * Safeguard 2: MutationObserver + capturing media/gesture listeners for SPA players,
   * YouTube Shorts, Reels, embedded iframes, and Chrome autoplay policy compliance.
   */
  function setupObserversAndListeners() {
    scanForMedia(document);

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const added of mutation.addedNodes) {
          if (added.nodeType === Node.ELEMENT_NODE) {
            scanForMedia(added);
          }
        }
      }
    });

    if (document.documentElement) {
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }

    const handleMediaEvent = (event) => {
      const target = event.target;
      if (target instanceof HTMLMediaElement) {
        attachMediaElement(target);
        if (!target.paused && !target.ended) {
          resumeAudioContext();
          syncGateLoopState();
        }
      }
    };

    const handlePauseOrEnd = (event) => {
      if (event.target instanceof HTMLMediaElement) {
        syncGateLoopState();
      }
    };

    document.addEventListener('play', handleMediaEvent, true);
    document.addEventListener('playing', handleMediaEvent, true);
    document.addEventListener('loadedmetadata', handleMediaEvent, true);
    document.addEventListener('pause', handlePauseOrEnd, true);
    document.addEventListener('ended', handlePauseOrEnd, true);

    const handleUserGesture = () => {
      resumeAudioContext();
    };

    window.addEventListener('pointerdown', handleUserGesture, { capture: true, passive: true });
    window.addEventListener('keydown', handleUserGesture, { capture: true, passive: true });
  }

  /**
   * Resolves top-level tab hostname & saved per-domain settings from background.js
   * so both main pages and cross-origin iframes share the exact same domain profile.
   */
  function initDomainSettings() {
    try {
      chrome.runtime.sendMessage({ type: 'GET_TAB_CONTEXT' }, (response) => {
        if (chrome.runtime.lastError || !response) return;
        topHostname = response.hostname || null;
        if (response.settings) {
          currentSettings = sanitizeSettings(response.settings);
          applySettingsToAllPipelines();
        }
      });
    } catch {
      // Extension context may be invalidated during reload; keep safe defaults.
    }

    // Keep multiple tabs on the same domain synchronized in real time.
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !topHostname) return;
      const key = `${STORAGE_PREFIX}${topHostname}`;
      if (changes[key] && changes[key].newValue) {
        currentSettings = sanitizeSettings(changes[key].newValue);
        applySettingsToAllPipelines();
      }
    });
  }

  /**
   * Direct message handling from background.js and popup.js.
   */
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    if (message.type === 'UPDATE_SETTINGS') {
      currentSettings = sanitizeSettings(message.settings);
      applySettingsToAllPipelines();
      sendResponse({ ok: true, settings: currentSettings });
      return false;
    }

    if (message.type === 'GET_LEVELS' || message.type === 'GET_STATUS') {
      sendResponse(collectTelemetry());
      return false;
    }

    return false;
  });

  /**
   * Long-lived port connection for the popup's requestAnimationFrame VU meter loop.
   * Works across top frames AND all embedded iframes simultaneously.
   */
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'vu-stream') return;

    port.onMessage.addListener((msg) => {
      if (msg && msg.type === 'POLL_LEVELS') {
        try {
          port.postMessage({
            type: 'LEVELS',
            telemetry: collectTelemetry(),
          });
        } catch {
          // Port disconnected between poll and reply.
        }
      }
    });
  });

  // Boot the engine.
  initDomainSettings();
  setupObserversAndListeners();
})();
