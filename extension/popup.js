'use strict';

const STORAGE_PREFIX = 'domain:';
const MIN_HANDLE_GAP = 8;

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  boost: 25,
  ceiling: 72,
});

const PRESETS = Object.freeze({
  soft: Object.freeze({ boost: 12, ceiling: 86 }),
  medium: Object.freeze({ boost: 25, ceiling: 72 }),
  night: Object.freeze({ boost: 42, ceiling: 52 }),
});

// DOM References
const dom = {
  appRoot: document.getElementById('app-root'),
  domainLabel: document.getElementById('domain-label'),
  masterToggle: document.getElementById('master-toggle'),
  unavailableState: document.getElementById('unavailable-state'),
  controlsView: document.getElementById('controls-view'),
  corsBanner: document.getElementById('cors-banner'),
  corsBannerText: document.getElementById('cors-banner-text'),
  gateIndicator: document.getElementById('gate-indicator'),
  grReadout: document.getElementById('gr-readout'),
  vuInputFill: document.getElementById('vu-input-fill'),
  vuInputPeak: document.getElementById('vu-input-peak'),
  vuInputDb: document.getElementById('vu-input-db'),
  vuOutputFill: document.getElementById('vu-output-fill'),
  vuOutputPeak: document.getElementById('vu-output-peak'),
  vuOutputDb: document.getElementById('vu-output-db'),
  boostValue: document.getElementById('boost-value'),
  ceilingValue: document.getElementById('ceiling-value'),
  dualSlider: document.getElementById('dual-slider'),
  sliderTrack: document.getElementById('dual-slider-track'),
  sliderRange: document.getElementById('dual-slider-range'),
  handleBoost: document.getElementById('handle-boost'),
  handleCeiling: document.getElementById('handle-ceiling'),
  presetButtons: Array.from(document.querySelectorAll('.preset-btn')),
  resetBtn: document.getElementById('reset-btn'),
  mediaStatus: document.getElementById('media-status'),
};

// Runtime State
let activeTab = null;
let currentHostname = null;
let currentSettings = { ...DEFAULT_SETTINGS };
let vuPort = null;
let rafId = null;
let lastPollTime = 0;
let storageDebounceTimer = null;
let snapResetTimer = null;
let draggingHandle = null; // 'boost' | 'ceiling' | null
let injectionAttempted = false;

// Multi-frame VU Telemetry Map<instanceId, { telemetry, updatedAt }>
const frameTelemetryMap = new Map();

// Smooth VU Meter Ballistics
const vuState = {
  targetInput: 0,
  targetOutput: 0,
  displayInput: 0,
  displayOutput: 0,
  peakInput: 0,
  peakOutput: 0,
  peakInputHoldUntil: 0,
  peakOutputHoldUntil: 0,
  inputDb: -100,
  outputDb: -100,
  gainReductionDb: 0,
  gateOpen: true,
  activeCount: 0,
  totalCount: 0,
  corsRestricted: false,
};

/**
 * Returns true if the URL is a standard http(s) page where content scripts can run.
 */
function isSupportedUrl(url) {
  if (typeof url !== 'string') return false;
  if (!url.startsWith('http://') && !url.startsWith('https://')) return false;

  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'chromewebstore.google.com' ||
      (host === 'chrome.google.com' && parsed.pathname.startsWith('/webstore'))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalizes tab URL to its top-level hostname (strips leading "www.").
 */
function getHostnameFromUrl(url) {
  if (!isSupportedUrl(url)) return null;
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

/**
 * Clamps settings to match content.js & background.js invariants.
 */
function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_SETTINGS.enabled;
  let boost = Number.isFinite(Number(src.boost)) ? Number(src.boost) : DEFAULT_SETTINGS.boost;
  let ceiling = Number.isFinite(Number(src.ceiling)) ? Number(src.ceiling) : DEFAULT_SETTINGS.ceiling;

  boost = Math.max(0, Math.min(55, Math.round(boost)));
  ceiling = Math.max(45, Math.min(100, Math.round(ceiling)));

  if (ceiling - boost < MIN_HANDLE_GAP) {
    ceiling = Math.min(100, boost + MIN_HANDLE_GAP);
    boost = Math.max(0, ceiling - MIN_HANDLE_GAP);
  }

  return { enabled, boost, ceiling };
}

/**
 * Formats slider positions into human-readable DSP dB values matching content.js.
 */
function formatBoostDb(boost) {
  const makeupDb = (boost / 55) * 18;
  return `+${makeupDb.toFixed(1)} dB`;
}

function formatCeilingDb(ceiling) {
  const compAmount = Math.max(0, Math.min(1, (100 - ceiling) / 55));
  const thresholdDb = -4 - compAmount * 34;
  return `${Math.round(thresholdDb)} dB`;
}

function formatMeterDb(db) {
  if (!Number.isFinite(db) || db <= -59.5) return '-∞';
  return `${Math.round(db)}`;
}

/**
 * Loads per-domain settings from chrome.storage.local.
 */
async function loadDomainSettings(hostname) {
  const key = `${STORAGE_PREFIX}${hostname}`;
  try {
    const stored = await chrome.storage.local.get(key);
    return sanitizeSettings(stored[key]);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * Persists per-domain settings to chrome.storage.local.
 */
function persistDomainSettings(settings, immediate = false) {
  if (!currentHostname) return;
  const key = `${STORAGE_PREFIX}${currentHostname}`;
  const clean = sanitizeSettings(settings);

  if (storageDebounceTimer !== null) {
    window.clearTimeout(storageDebounceTimer);
    storageDebounceTimer = null;
  }

  const write = () => {
    chrome.storage.local.set({ [key]: clean }).catch(() => {});
  };

  if (immediate) {
    write();
  } else {
    storageDebounceTimer = window.setTimeout(write, 120);
  }
}

/**
 * Sends updated settings to all frames in the active tab and syncs toolbar icon.
 */
async function pushSettingsToTab(settings) {
  if (!activeTab || typeof activeTab.id !== 'number') return;

  try {
    await chrome.tabs.sendMessage(activeTab.id, {
      type: 'UPDATE_SETTINGS',
      settings,
    });
  } catch {
    if (!injectionAttempted) {
      await ensureContentScriptAndConnect();
    }
  }

  // Sync the toolbar icon/badge via background.js.
  chrome.runtime
    .sendMessage({
      type: 'SYNC_ACTION_UI',
      tabId: activeTab.id,
      url: activeTab.url,
      settings,
    })
    .catch(() => {});
}

/**
 * Updates all UI controls (toggle, dual-range slider, readouts, preset highlights).
 */
function renderControls(withSnapAnimation = false) {
  const { enabled, boost, ceiling } = currentSettings;

  dom.masterToggle.checked = enabled;
  dom.appRoot.classList.toggle('is-bypassed', !enabled);

  if (withSnapAnimation) {
    dom.dualSlider.classList.add('is-snapping');
    if (snapResetTimer !== null) window.clearTimeout(snapResetTimer);
    snapResetTimer = window.setTimeout(() => {
      dom.dualSlider.classList.remove('is-snapping');
      snapResetTimer = null;
    }, 240);
  } else {
    dom.dualSlider.classList.remove('is-snapping');
  }

  // Position thumbs and highlighted window along the 0..100 track.
  dom.handleBoost.style.left = `${boost}%`;
  dom.handleCeiling.style.left = `${ceiling}%`;
  dom.sliderRange.style.left = `${boost}%`;
  dom.sliderRange.style.width = `${Math.max(0, ceiling - boost)}%`;

  // Update ARIA attributes & live numeric dB readouts.
  dom.handleBoost.setAttribute('aria-valuenow', String(boost));
  dom.handleBoost.setAttribute('aria-valuetext', formatBoostDb(boost));
  dom.handleCeiling.setAttribute('aria-valuenow', String(ceiling));
  dom.handleCeiling.setAttribute('aria-valuetext', formatCeilingDb(ceiling));

  dom.boostValue.textContent = formatBoostDb(boost);
  dom.ceilingValue.textContent = formatCeilingDb(ceiling);

  // Highlight matching preset button if exact match.
  for (const btn of dom.presetButtons) {
    const presetName = btn.dataset.preset;
    const preset = PRESETS[presetName];
    const isMatch = Boolean(preset && preset.boost === boost && preset.ceiling === ceiling);
    btn.classList.toggle('is-active', isMatch);
    btn.setAttribute('aria-pressed', String(isMatch));
  }
}

/**
 * Applies a settings change from user interaction.
 */
function applyUserSettings(partial, options = {}) {
  const { immediateSave = false, snap = false } = options;
  currentSettings = sanitizeSettings({
    ...currentSettings,
    ...partial,
  });

  renderControls(snap);
  persistDomainSettings(currentSettings, immediateSave);
  pushSettingsToTab(currentSettings);
}

/**
 * Converts pointer clientX coordinate to a 0..100 slider track value.
 */
function clientXToTrackPercent(clientX) {
  const rect = dom.sliderTrack.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  const ratio = (clientX - rect.left) / rect.width;
  return Math.max(0, Math.min(100, Math.round(ratio * 100)));
}

/**
 * Updates whichever handle is currently being dragged while preserving MIN_HANDLE_GAP.
 */
function updateDraggedHandle(trackValue) {
  if (draggingHandle === 'boost') {
    const maxAllowed = Math.min(55, currentSettings.ceiling - MIN_HANDLE_GAP);
    const nextBoost = Math.max(0, Math.min(maxAllowed, trackValue));
    if (nextBoost !== currentSettings.boost) {
      applyUserSettings({ boost: nextBoost }, { immediateSave: false, snap: false });
    }
  } else if (draggingHandle === 'ceiling') {
    const minAllowed = Math.max(45, currentSettings.boost + MIN_HANDLE_GAP);
    const nextCeiling = Math.max(minAllowed, Math.min(100, trackValue));
    if (nextCeiling !== currentSettings.ceiling) {
      applyUserSettings({ ceiling: nextCeiling }, { immediateSave: false, snap: false });
    }
  }
}

/**
 * Binds pointer and keyboard interactions for the custom dual-range slider.
 */
function bindDualSliderEvents() {
  const startDrag = (handleName, event) => {
    event.preventDefault();
    draggingHandle = handleName;
    dom.dualSlider.classList.remove('is-snapping');

    const thumbEl = handleName === 'boost' ? dom.handleBoost : dom.handleCeiling;
    thumbEl.classList.add('is-dragging');
    thumbEl.focus();

    if (typeof dom.sliderTrack.setPointerCapture === 'function') {
      try {
        dom.sliderTrack.setPointerCapture(event.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable.
      }
    }

    updateDraggedHandle(clientXToTrackPercent(event.clientX));
  };

  dom.handleBoost.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    startDrag('boost', e);
  });

  dom.handleCeiling.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    startDrag('ceiling', e);
  });

  // Clicking directly on the track grabs whichever handle is closer.
  dom.sliderTrack.addEventListener('pointerdown', (e) => {
    const value = clientXToTrackPercent(e.clientX);
    const distToBoost = Math.abs(value - currentSettings.boost);
    const distToCeiling = Math.abs(value - currentSettings.ceiling);
    const chosen = distToBoost <= distToCeiling ? 'boost' : 'ceiling';
    startDrag(chosen, e);
  });

  dom.sliderTrack.addEventListener('pointermove', (e) => {
    if (!draggingHandle) return;
    updateDraggedHandle(clientXToTrackPercent(e.clientX));
  });

  const endDrag = (e) => {
    if (!draggingHandle) return;
    dom.handleBoost.classList.remove('is-dragging');
    dom.handleCeiling.classList.remove('is-dragging');

    if (typeof dom.sliderTrack.releasePointerCapture === 'function') {
      try {
        dom.sliderTrack.releasePointerCapture(e.pointerId);
      } catch {
        // Safe to ignore.
      }
    }

    draggingHandle = null;
    persistDomainSettings(currentSettings, true);
  };

  dom.sliderTrack.addEventListener('pointerup', endDrag);
  dom.sliderTrack.addEventListener('pointercancel', endDrag);

  // Full keyboard accessibility for both handles.
  const handleKeyDown = (handleName, event) => {
    const step = event.shiftKey ? 5 : 1;
    let delta = 0;

    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') delta = step;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') delta = -step;
    else if (event.key === 'Home') delta = -100;
    else if (event.key === 'End') delta = 100;
    else return;

    event.preventDefault();

    if (handleName === 'boost') {
      const maxAllowed = Math.min(55, currentSettings.ceiling - MIN_HANDLE_GAP);
      const nextBoost = Math.max(0, Math.min(maxAllowed, currentSettings.boost + delta));
      applyUserSettings({ boost: nextBoost }, { immediateSave: true, snap: false });
    } else {
      const minAllowed = Math.max(45, currentSettings.boost + MIN_HANDLE_GAP);
      const nextCeiling = Math.max(minAllowed, Math.min(100, currentSettings.ceiling + delta));
      applyUserSettings({ ceiling: nextCeiling }, { immediateSave: true, snap: false });
    }
  };

  dom.handleBoost.addEventListener('keydown', (e) => handleKeyDown('boost', e));
  dom.handleCeiling.addEventListener('keydown', (e) => handleKeyDown('ceiling', e));
}

/**
 * Binds master toggle, preset buttons, reset button, and external storage sync.
 */
function bindControlEvents() {
  dom.masterToggle.addEventListener('change', () => {
    applyUserSettings({ enabled: dom.masterToggle.checked }, { immediateSave: true, snap: false });
  });

  for (const btn of dom.presetButtons) {
    btn.addEventListener('click', () => {
      const preset = PRESETS[btn.dataset.preset];
      if (!preset) return;
      applyUserSettings(
        { enabled: true, boost: preset.boost, ceiling: preset.ceiling },
        { immediateSave: true, snap: true }
      );
    });
  }

  dom.resetBtn.addEventListener('click', () => {
    applyUserSettings({ ...DEFAULT_SETTINGS }, { immediateSave: true, snap: true });
  });

  // Stay in sync if user presses Alt+V while the popup is open.
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !currentHostname || draggingHandle) return;
    const key = `${STORAGE_PREFIX}${currentHostname}`;
    if (changes[key] && changes[key].newValue) {
      currentSettings = sanitizeSettings(changes[key].newValue);
      renderControls(false);
    }
  });
}

/**
 * Aggregates live audio telemetry across top-level page + all embedded iframes.
 */
function aggregateFrameTelemetry(nowMs) {
  let maxInputLevel = 0;
  let maxOutputLevel = 0;
  let bestInputDb = -100;
  let bestOutputDb = -100;
  let maxReductionDb = 0;
  let gateOpen = true;
  let activeCount = 0;
  let totalCount = 0;
  let corsRestricted = false;

  for (const [id, record] of frameTelemetryMap.entries()) {
    // Expire stale frame entries if an iframe navigated away or closed.
    if (nowMs - record.updatedAt > 600) {
      frameTelemetryMap.delete(id);
      continue;
    }

    const t = record.telemetry;
    activeCount += t.activeCount || 0;
    totalCount += t.totalCount || 0;
    if (t.corsRestricted) corsRestricted = true;

    if ((t.inputLevel || 0) >= maxInputLevel && (t.activeCount || 0) > 0) {
      maxInputLevel = t.inputLevel || 0;
      bestInputDb = t.inputDb ?? -100;
      gateOpen = Boolean(t.gateOpen);
    }
    if ((t.outputLevel || 0) > maxOutputLevel && (t.activeCount || 0) > 0) {
      maxOutputLevel = t.outputLevel || 0;
      bestOutputDb = t.outputDb ?? -100;
    }
    if ((t.gainReductionDb || 0) > maxReductionDb) {
      maxReductionDb = t.gainReductionDb || 0;
    }
  }

  vuState.targetInput = activeCount > 0 ? maxInputLevel : 0;
  vuState.targetOutput = activeCount > 0 ? maxOutputLevel : 0;
  vuState.inputDb = activeCount > 0 ? bestInputDb : -100;
  vuState.outputDb = activeCount > 0 ? bestOutputDb : -100;
  vuState.gainReductionDb = activeCount > 0 ? maxReductionDb : 0;
  vuState.gateOpen = gateOpen;
  vuState.activeCount = activeCount;
  vuState.totalCount = totalCount;
  vuState.corsRestricted = corsRestricted;
}

/**
 * Connects the long-lived VU telemetry port to all frames in the active tab.
 */
function connectVuPort() {
  if (!activeTab || typeof activeTab.id !== 'number') return;

  if (vuPort) {
    try {
      vuPort.disconnect();
    } catch {
      // Ignore already disconnected port.
    }
    vuPort = null;
  }

  try {
    const port = chrome.tabs.connect(activeTab.id, { name: 'vu-stream' });
    vuPort = port;

    port.onMessage.addListener((msg) => {
      if (msg && msg.type === 'LEVELS' && msg.telemetry) {
        const id = msg.telemetry.instanceId || 'default';
        frameTelemetryMap.set(id, {
          telemetry: msg.telemetry,
          updatedAt: performance.now(),
        });
      }
    });

    port.onDisconnect.addListener(() => {
      // Read chrome.runtime.lastError so Chrome does not log an unchecked error.
      const hadError = Boolean(chrome.runtime.lastError);
      if (vuPort === port) {
        vuPort = null;
      }
      if (hadError && !injectionAttempted) {
        ensureContentScriptAndConnect();
      }
    });
  } catch {
    vuPort = null;
  }
}

/**
 * Injects content.js into tabs that were already open before the extension loaded,
 * then pushes current settings and reconnects the VU meter stream.
 */
async function ensureContentScriptAndConnect() {
  if (injectionAttempted || !activeTab || typeof activeTab.id !== 'number') return;
  injectionAttempted = true;

  try {
    await chrome.scripting.executeScript({
      target: { tabId: activeTab.id, allFrames: true },
      files: ['content.js'],
    });
    await chrome.tabs.sendMessage(activeTab.id, {
      type: 'UPDATE_SETTINGS',
      settings: currentSettings,
    });
    connectVuPort();
  } catch {
    // Restricted or closed tab; keep UI graceful.
  }
}

/**
 * requestAnimationFrame loop driving the 60fps animated Dual VU Meter and status text.
 */
function renderVuFrame(nowMs) {
  // Poll all connected frames at ~30Hz.
  if (vuPort && nowMs - lastPollTime >= 33) {
    lastPollTime = nowMs;
    try {
      vuPort.postMessage({ type: 'POLL_LEVELS' });
    } catch {
      vuPort = null;
    }
  }

  aggregateFrameTelemetry(nowMs);

  // Smooth fast-attack / gentle-release meter ballistics.
  const attackCoeff = 0.45;
  const decayCoeff = 0.16;

  vuState.displayInput +=
    (vuState.targetInput - vuState.displayInput) *
    (vuState.targetInput > vuState.displayInput ? attackCoeff : decayCoeff);

  vuState.displayOutput +=
    (vuState.targetOutput - vuState.displayOutput) *
    (vuState.targetOutput > vuState.displayOutput ? attackCoeff : decayCoeff);

  if (vuState.displayInput < 0.002) vuState.displayInput = 0;
  if (vuState.displayOutput < 0.002) vuState.displayOutput = 0;

  // Peak hold markers (hold 650ms, then gently fall).
  if (vuState.displayInput >= vuState.peakInput) {
    vuState.peakInput = vuState.displayInput;
    vuState.peakInputHoldUntil = nowMs + 650;
  } else if (nowMs > vuState.peakInputHoldUntil) {
    vuState.peakInput = Math.max(0, vuState.peakInput - 0.012);
  }

  if (vuState.displayOutput >= vuState.peakOutput) {
    vuState.peakOutput = vuState.displayOutput;
    vuState.peakOutputHoldUntil = nowMs + 650;
  } else if (nowMs > vuState.peakOutputHoldUntil) {
    vuState.peakOutput = Math.max(0, vuState.peakOutput - 0.012);
  }

  // GPU-composited meter transforms.
  dom.vuInputFill.style.transform = `scaleX(${vuState.displayInput.toFixed(4)})`;
  dom.vuOutputFill.style.transform = `scaleX(${vuState.displayOutput.toFixed(4)})`;

  const inputTrackWidth = dom.vuInputFill.parentElement.clientWidth;
  const outputTrackWidth = dom.vuOutputFill.parentElement.clientWidth;

  if (vuState.peakInput > 0.015) {
    dom.vuInputPeak.style.opacity = '0.85';
    dom.vuInputPeak.style.transform = `translateX(${Math.round(vuState.peakInput * (inputTrackWidth - 2))}px)`;
  } else {
    dom.vuInputPeak.style.opacity = '0';
  }

  if (vuState.peakOutput > 0.015) {
    dom.vuOutputPeak.style.opacity = '0.9';
    dom.vuOutputPeak.style.transform = `translateX(${Math.round(vuState.peakOutput * (outputTrackWidth - 2))}px)`;
  } else {
    dom.vuOutputPeak.style.opacity = '0';
  }

  // Update dB, Gain Reduction, Gate chip, CORS notice, and Footer media status.
  dom.vuInputDb.textContent = formatMeterDb(vuState.inputDb);
  dom.vuOutputDb.textContent = formatMeterDb(vuState.outputDb);

  const gr = currentSettings.enabled ? vuState.gainReductionDb : 0;
  dom.grReadout.textContent = gr >= 0.1 ? `-${gr.toFixed(1)} dB GR` : '0.0 dB GR';

  const isGated = currentSettings.enabled && vuState.activeCount > 0 && !vuState.gateOpen;
  dom.gateIndicator.classList.toggle('is-gated', isGated);

  dom.corsBanner.classList.toggle('hidden', !vuState.corsRestricted);

  if (vuState.activeCount > 0) {
    const streamLabel = vuState.activeCount === 1 ? '1 active stream' : `${vuState.activeCount} active streams`;
    dom.mediaStatus.textContent = currentSettings.enabled
      ? `Processing ${streamLabel}`
      : `Bypassed · ${streamLabel}`;
    dom.mediaStatus.classList.toggle('is-live', currentSettings.enabled);
  } else if (vuState.corsRestricted) {
    dom.mediaStatus.textContent = 'Native playback (CORS)';
    dom.mediaStatus.classList.remove('is-live');
  } else if (vuState.totalCount > 0) {
    dom.mediaStatus.textContent = 'Media paused';
    dom.mediaStatus.classList.remove('is-live');
  } else {
    dom.mediaStatus.textContent = 'Waiting for audio...';
    dom.mediaStatus.classList.remove('is-live');
  }

  rafId = window.requestAnimationFrame(renderVuFrame);
}

/**
 * Displays the clean unavailable state for chrome://, edge://, or Web Store pages.
 */
function showUnavailableState() {
  dom.domainLabel.textContent = 'Restricted page';
  dom.masterToggle.checked = false;
  dom.masterToggle.disabled = true;
  dom.appRoot.classList.add('is-bypassed');
  dom.controlsView.classList.add('hidden');
  dom.unavailableState.classList.remove('hidden');
}

/**
 * Initializes the popup UI for the currently active tab.
 */
async function initPopup() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab || !isSupportedUrl(tab.url)) {
      showUnavailableState();
      return;
    }

    activeTab = tab;
    currentHostname = getHostnameFromUrl(tab.url);
    dom.domainLabel.textContent = currentHostname;

    currentSettings = await loadDomainSettings(currentHostname);
    renderControls(false);

    bindDualSliderEvents();
    bindControlEvents();

    // Ensure content script has the latest settings and start live VU metering.
    await pushSettingsToTab(currentSettings);
    connectVuPort();
    rafId = window.requestAnimationFrame(renderVuFrame);
  } catch {
    showUnavailableState();
  }
}

window.addEventListener('unload', () => {
  if (rafId !== null) {
    window.cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (vuPort) {
    try {
      vuPort.disconnect();
    } catch {
      // Ignore cleanup errors.
    }
    vuPort = null;
  }
});

initPopup();
