'use strict';

const STORAGE_PREFIX = 'domain:';

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  boost: 25,
  ceiling: 72,
});

const MIN_HANDLE_GAP = 8;

/**
 * Returns true if the URL is an http(s) page where Chrome permits content scripts.
 */
function isSupportedUrl(url) {
  if (typeof url !== 'string') return false;
  if (!url.startsWith('http://') && !url.startsWith('https://')) return false;

  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    // Chrome blocks content script injection on Chrome Web Store domains.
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
 * Normalizes a tab URL to its top-level hostname (without leading "www.").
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
 * Clamps and normalizes settings so boost and ceiling always stay valid.
 */
function sanitizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const enabled = typeof source.enabled === 'boolean' ? source.enabled : DEFAULT_SETTINGS.enabled;

  let boost = Number.isFinite(Number(source.boost)) ? Number(source.boost) : DEFAULT_SETTINGS.boost;
  let ceiling = Number.isFinite(Number(source.ceiling))
    ? Number(source.ceiling)
    : DEFAULT_SETTINGS.ceiling;

  boost = Math.max(0, Math.min(55, Math.round(boost)));
  ceiling = Math.max(45, Math.min(100, Math.round(ceiling)));

  if (ceiling - boost < MIN_HANDLE_GAP) {
    ceiling = Math.min(100, boost + MIN_HANDLE_GAP);
    boost = Math.max(0, ceiling - MIN_HANDLE_GAP);
  }

  return { enabled, boost, ceiling };
}

/**
 * Loads per-domain settings from chrome.storage.local.
 */
async function getDomainSettings(hostname) {
  if (!hostname) return { ...DEFAULT_SETTINGS };
  const key = `${STORAGE_PREFIX}${hostname}`;
  try {
    const stored = await chrome.storage.local.get(key);
    return sanitizeSettings(stored[key]);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * Saves per-domain settings into chrome.storage.local.
 */
async function saveDomainSettings(hostname, settings) {
  const clean = sanitizeSettings(settings);
  if (!hostname) return clean;
  const key = `${STORAGE_PREFIX}${hostname}`;
  await chrome.storage.local.set({ [key]: clean });
  return clean;
}

/**
 * Programmatically renders crisp toolbar icon ImageData via OffscreenCanvas
 * so Chrome loads without missing-icon warnings or external PNG dependencies.
 */
const iconCache = new Map();

function getIconImageData(state) {
  if (iconCache.has(state)) {
    return iconCache.get(state);
  }

  const sizes = [16, 32, 48];
  const imageDataMap = {};

  for (const size of sizes) {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    const r = Math.round(size * 0.22);

    // Background rounded square
    ctx.beginPath();
    ctx.roundRect(0, 0, size, size, r);
    ctx.fillStyle = state === 'active' ? '#111827' : '#1e293b';
    ctx.fill();

    // Subtle border
    ctx.lineWidth = Math.max(1, size / 16);
    ctx.strokeStyle =
      state === 'active' ? '#10b981' : state === 'bypassed' ? '#64748b' : '#334155';
    ctx.stroke();

    // 3 stylized audio leveler bars
    const barColor =
      state === 'active' ? '#34d399' : state === 'bypassed' ? '#94a3b8' : '#475569';
    const accentColor =
      state === 'active' ? '#38bdf8' : state === 'bypassed' ? '#64748b' : '#475569';

    const barWidth = Math.max(2, Math.round(size * 0.14));
    const gap = Math.max(1, Math.round(size * 0.1));
    const totalWidth = barWidth * 3 + gap * 2;
    const startX = Math.round((size - totalWidth) / 2);
    const bottomY = Math.round(size * 0.78);

    const heights =
      state === 'active'
        ? [size * 0.34, size * 0.56, size * 0.42]
        : [size * 0.22, size * 0.32, size * 0.22];

    heights.forEach((h, idx) => {
      const x = startX + idx * (barWidth + gap);
      const y = Math.round(bottomY - h);
      ctx.fillStyle = idx === 1 ? accentColor : barColor;
      ctx.beginPath();
      ctx.roundRect(x, y, barWidth, Math.round(h), Math.max(1, barWidth / 2));
      ctx.fill();
    });

    imageDataMap[size] = ctx.getImageData(0, 0, size, size);
  }

  iconCache.set(state, imageDataMap);
  return imageDataMap;
}

/**
 * Updates the toolbar icon and badge for a specific tab.
 */
async function updateTabActionUI(tabId, url, settingsOverride = null) {
  if (typeof tabId !== 'number') return;

  try {
    if (!isSupportedUrl(url)) {
      await chrome.action.setIcon({ tabId, imageData: getIconImageData('unsupported') });
      await chrome.action.setBadgeText({ tabId, text: '' });
      return;
    }

    const hostname = getHostnameFromUrl(url);
    const settings = settingsOverride || (await getDomainSettings(hostname));
    const iconState = settings.enabled ? 'active' : 'bypassed';

    await chrome.action.setIcon({ tabId, imageData: getIconImageData(iconState) });
    await chrome.action.setBadgeBackgroundColor({
      tabId,
      color: settings.enabled ? '#059669' : '#475569',
    });
    await chrome.action.setBadgeText({
      tabId,
      text: settings.enabled ? '' : 'OFF',
    });
  } catch {
    // Tab may have closed before UI update finished; safe to ignore.
  }
}

/**
 * Sends updated settings to all frames in a tab, injecting content.js if needed
 * (for tabs that were already open before the extension was installed/reloaded).
 */
async function broadcastSettingsToTab(tabId, settings) {
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'UPDATE_SETTINGS',
      settings,
    });
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['content.js'],
      });
      await chrome.tabs.sendMessage(tabId, {
        type: 'UPDATE_SETTINGS',
        settings,
      });
    } catch {
      // Restricted frame or tab navigated away; fail silently.
    }
  }
}

/**
 * Global keyboard shortcut handler (Alt+V):
 * Toggles the leveler for the active tab's domain without reloading the page.
 */
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-leveler') return;

  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!activeTab || typeof activeTab.id !== 'number' || !isSupportedUrl(activeTab.url)) {
      return;
    }

    const hostname = getHostnameFromUrl(activeTab.url);
    if (!hostname) return;

    const current = await getDomainSettings(hostname);
    const updated = await saveDomainSettings(hostname, {
      ...current,
      enabled: !current.enabled,
    });

    await updateTabActionUI(activeTab.id, activeTab.url, updated);
    await broadcastSettingsToTab(activeTab.id, updated);
  } catch {
    // Prevent uncaught errors in service worker.
  }
});

/**
 * Message hub between content scripts (including cross-origin iframes) and popup.
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  // Allows content.js in both top frames and cross-origin iframes to resolve
  // the parent tab's top-level hostname and load matching per-domain settings.
  if (message.type === 'GET_TAB_CONTEXT') {
    const tabUrl = sender.tab?.url || '';
    const supported = isSupportedUrl(tabUrl);
    const hostname = getHostnameFromUrl(tabUrl);

    if (!supported || !hostname) {
      sendResponse({ supported: false, hostname: null, settings: { ...DEFAULT_SETTINGS } });
      return false;
    }

    getDomainSettings(hostname)
      .then((settings) => {
        sendResponse({ supported: true, hostname, settings });
      })
      .catch(() => {
        sendResponse({ supported: true, hostname, settings: { ...DEFAULT_SETTINGS } });
      });

    return true;
  }

  // Called by popup.js whenever settings change so the toolbar icon stays synced.
  if (message.type === 'SYNC_ACTION_UI') {
    const { tabId, url, settings } = message;
    updateTabActionUI(tabId, url, settings ? sanitizeSettings(settings) : null).finally(() => {
      sendResponse({ ok: true });
    });
    return true;
  }

  return false;
});

/**
 * Keep toolbar icon synchronized across tab switches and navigations.
 */
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    await updateTabActionUI(tabId, tab.url);
  } catch {
    // Ignore closed or inaccessible tabs.
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' || typeof changeInfo.url === 'string') {
    updateTabActionUI(tabId, changeInfo.url || tab.url);
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  try {
    await chrome.action.setIcon({ imageData: getIconImageData('active') });
  } catch {
    // Ignore if default icon cannot be set during install.
  }
});
