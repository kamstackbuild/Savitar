/**
 * Savitar Video Grabber - Service Worker (Background Script)
 * Manages communication with Savitar Desktop application on loopback ports.
 * Includes universal media stream sniffing and adult content safety filtering.
 */

importScripts("shared.js");

const Shared = globalThis.SavitarShared;
const {
  isRestrictedAdultUrl, cleanMediaUrl, isChunkFragmentUrl, isBeaconOrTrackingUrl, DRM_MANIFEST_RE
} = Shared;

// ── Universal Media Stream Sniffer & Header Capture (Session-Persisted) ────
// Map<tabId, Map<streamUrl, streamMeta>>
const sniffedStreamsByTab = new Map();
// Map<tabId, Map<url, { headers: Record<string,string>, ts: number }>>
const capturedHeadersByTab = new Map();

const ALLOWED_CAPTURE_HEADERS = new Map([
  ["referer", "Referer"],
  ["origin", "Origin"],
  ["user-agent", "User-Agent"],
  ["cookie", "Cookie"],
  ["authorization", "Authorization"],
  ["accept", "Accept"],
  ["accept-language", "Accept-Language"],
  ["sec-fetch-site", "Sec-Fetch-Site"],
  ["sec-fetch-mode", "Sec-Fetch-Mode"],
  ["sec-fetch-dest", "Sec-Fetch-Dest"]
]);

const MAX_HEADERS_PER_TAB = 80;
const MAX_TOTAL_HEADER_ENTRIES = 400;
const MAX_STREAMS_PER_TAB = 30;
const MAX_MANIFEST_CHARS = 2 * 1024 * 1024;
// chrome.storage.session holds 10 MB in total, so only this much manifest text is kept there
const MAX_PERSISTED_MANIFEST_CHARS = 3 * 1024 * 1024;

// Tabs whose page labels itself adult (rating meta tag), reported by the content script
const adultTabs = new Set();

let sessionHydrated = false;
let sessionHydratePromise = null;
let sessionPersistTimer = null;

function ensureSessionHydrated() {
  if (sessionHydrated) return Promise.resolve();
  if (sessionHydratePromise) return sessionHydratePromise;
  sessionHydratePromise = (async () => {
    try {
      if (!chrome.storage || !chrome.storage.session) {
        sessionHydrated = true;
        return;
      }
      const data = await chrome.storage.session.get(["savitar_session_streams", "savitar_session_headers", "savitar_adult_tabs"]);
      if (data && Array.isArray(data.savitar_adult_tabs)) data.savitar_adult_tabs.forEach(id => adultTabs.add(id));
      if (data && data.savitar_session_streams && typeof data.savitar_session_streams === "object") {
        for (const [tidStr, arr] of Object.entries(data.savitar_session_streams)) {
          const tid = parseInt(tidStr, 10);
          if (!Number.isFinite(tid) || !Array.isArray(arr)) continue;
          let tabMap = sniffedStreamsByTab.get(tid);
          if (!tabMap) {
            tabMap = new Map();
            sniffedStreamsByTab.set(tid, tabMap);
          }
          for (const item of arr) {
            if (item && item.url && !tabMap.has(item.url)) {
              tabMap.set(item.url, item);
            }
          }
        }
      }
      if (data && data.savitar_session_headers && typeof data.savitar_session_headers === "object") {
        for (const [tidStr, entries] of Object.entries(data.savitar_session_headers)) {
          const tid = parseInt(tidStr, 10);
          if (!Number.isFinite(tid) || !Array.isArray(entries)) continue;
          let hMap = capturedHeadersByTab.get(tid);
          if (!hMap) {
            hMap = new Map();
            capturedHeadersByTab.set(tid, hMap);
          }
          for (const [u, val] of entries) {
            if (u && val && val.headers && !hMap.has(u)) {
              hMap.set(u, val);
            }
          }
        }
      }
    } catch (_) {
    } finally {
      sessionHydrated = true;
    }
  })();
  return sessionHydratePromise;
}

function schedulePersistSession() {
  if (!chrome.storage || !chrome.storage.session) return;
  if (sessionPersistTimer) clearTimeout(sessionPersistTimer);
  sessionPersistTimer = setTimeout(() => {
    sessionPersistTimer = null;
    try {
      const streamsObj = {};
      // A manifest is persisted whole or not at all. Half a playlist would download as
      // half a video; without a body the desktop app fetches the playlist again itself.
      let budget = MAX_PERSISTED_MANIFEST_CHARS;
      const keepBody = new Set();
      const withBody = [...sniffedStreamsByTab.values()].flatMap(m => [...m.values()]).filter(m => m.manifestBody);
      for (const m of withBody.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))) {
        if (m.manifestBody.length > budget) continue;
        budget -= m.manifestBody.length;
        keepBody.add(m);
      }
      for (const [tid, tabMap] of sniffedStreamsByTab.entries()) {
        streamsObj[String(tid)] = Array.from(tabMap.values()).map(m => {
          const copy = { ...m };
          if (!keepBody.has(m)) delete copy.manifestBody;
          return copy;
        });
      }
      const headersObj = {};
      for (const [tid, hMap] of capturedHeadersByTab.entries()) {
        headersObj[String(tid)] = Array.from(hMap.entries()).slice(-MAX_HEADERS_PER_TAB);
      }
      chrome.storage.session.set({
        savitar_session_streams: streamsObj,
        savitar_session_headers: headersObj,
        savitar_adult_tabs: [...adultTabs]
      }).catch(() => {});
    } catch (_) {}
  }, 250);
}

// Kick off hydration immediately when MV3 service worker wakes
ensureSessionHydrated();

function recordCapturedHeaders(tabId, rawUrl, requestHeaders) {
  if (tabId < 0 || !rawUrl || !Array.isArray(requestHeaders)) return;
  if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) return;
  if (rawUrl.startsWith("http://127.0.0.1") || rawUrl.startsWith("http://localhost")) return;
  if (isRestrictedAdultUrl(rawUrl) || isChunkFragmentUrl(rawUrl)) return;

  const clean = cleanMediaUrl(rawUrl);
  if (!clean) return;

  const sanitized = {};
  for (const h of requestHeaders) {
    if (!h || !h.name || typeof h.value !== "string") continue;
    const canon = ALLOWED_CAPTURE_HEADERS.get(h.name.toLowerCase());
    if (!canon) continue;
    const val = h.value.replace(/[\r\n]/g, "").trim();
    if (val) sanitized[canon] = val;
  }
  if (!Object.keys(sanitized).length) return;

  let hMap = capturedHeadersByTab.get(tabId);
  if (!hMap) {
    hMap = new Map();
    capturedHeadersByTab.set(tabId, hMap);
  }
  if (hMap.has(clean)) {
    hMap.delete(clean);
  }
  hMap.set(clean, { headers: sanitized, ts: Date.now() });
  // Evict the oldest entry, but keep the headers of streams we may be asked to download
  const wanted = sniffedStreamsByTab.get(tabId);
  while (hMap.size > MAX_HEADERS_PER_TAB) {
    let victim = null;
    for (const key of hMap.keys()) {
      if (key === clean || (wanted && wanted.has(key))) continue;
      victim = key;
      break;
    }
    hMap.delete(victim === null ? hMap.keys().next().value : victim);
  }

  // Enforce global ring-buffer cap across tabs
  let total = 0;
  for (const m of capturedHeadersByTab.values()) total += m.size;
  if (total > MAX_TOTAL_HEADER_ENTRIES) {
    for (const [tid, m] of capturedHeadersByTab.entries()) {
      if (tid === tabId) continue;
      while (m.size > 0 && total > MAX_TOTAL_HEADER_ENTRIES) {
        const k = m.keys().next().value;
        m.delete(k);
        total--;
      }
      if (m.size === 0) capturedHeadersByTab.delete(tid);
      if (total <= MAX_TOTAL_HEADER_ENTRIES) break;
    }
  }
  schedulePersistSession();
}

function getCapturedHeadersForUrl(tabId, rawUrl, fallbackStreamUrl = "") {
  const candidates = [cleanMediaUrl(rawUrl), rawUrl, cleanMediaUrl(fallbackStreamUrl), fallbackStreamUrl].filter(Boolean);
  // 1. Exact URL match in same tab
  if (tabId != null && capturedHeadersByTab.has(tabId)) {
    const hMap = capturedHeadersByTab.get(tabId);
    for (const u of candidates) {
      if (hMap.has(u)) return { ...hMap.get(u).headers };
    }
  }
  // 2. Exact URL match across any tab
  for (const hMap of capturedHeadersByTab.values()) {
    for (const u of candidates) {
      if (hMap.has(u)) return { ...hMap.get(u).headers };
    }
  }
  // 3. Same-origin fallback in same tab (handles variant playlists under same CDN host)
  if (tabId != null && capturedHeadersByTab.has(tabId) && candidates[0]) {
    try {
      const targetOrigin = new URL(candidates[0]).origin;
      const hMap = capturedHeadersByTab.get(tabId);
      const entries = Array.from(hMap.entries()).reverse();
      for (const [u, entry] of entries) {
        try {
          if (new URL(u).origin === targetOrigin && entry && entry.headers) {
            return { ...entry.headers };
          }
        } catch (_) {}
      }
    } catch (_) {}
  }
  return {};
}

function toPublicStreamMeta(meta) {
  if (!meta) return null;
  const pub = { ...meta };
  pub.hasManifest = Boolean(meta.manifestBody);
  delete pub.manifestBody;
  return pub;
}

function evictOneStream(tabMap) {
  // Playlists describe the whole video, so loose files go first, oldest first
  const entries = [...tabMap.values()];
  const files = entries.filter(m => m.streamType === "direct" && !m.playing);
  const guesses = files.filter(m => !m.mediaVerified);
  const victim = [guesses, files, entries].find(list => list.length)
    .reduce((old, m) => ((m.timestamp || 0) < (old.timestamp || 0) ? m : old));
  tabMap.delete(victim.url);
}

/**
 * Remember a stream seen in a tab. `info` may carry: streamType, size, height,
 * duration, poster, playing, isDrm, isLive, audioOnly, isSubtitle, variants,
 * subtitles, childUrls, manifestBody, inpageVerified, mediaVerified, initiator,
 * documentUrl, pageUrl, title, tabTitle.
 */
function recordSniffedStream(tabId, rawStreamUrl, type, info = {}) {
  if (tabId == null || tabId < 0 || !rawStreamUrl || adultTabs.has(tabId)) return null;
  if ([info.initiator, info.documentUrl, info.pageUrl].some(isRestrictedAdultUrl)) return null;
  const url = cleanMediaUrl(rawStreamUrl);
  if (!url) return null;
  const streamType = info.streamType || Shared.streamTypeOf(type);
  if (!Shared.isMediaUrl(url, { ...info, streamType })) return null;

  let tabMap = sniffedStreamsByTab.get(tabId);
  if (!tabMap) {
    tabMap = new Map();
    sniffedStreamsByTab.set(tabId, tabMap);
  }
  const existing = tabMap.get(url);
  if (!existing && tabMap.size >= MAX_STREAMS_PER_TAB) evictOneStream(tabMap);

  const meta = existing || { url, type, streamType, size: 0, timestamp: Date.now() };
  let changed = !existing;
  const set = (key, value) => {
    if (JSON.stringify(meta[key]) !== JSON.stringify(value)) {
      meta[key] = value;
      changed = true;
    }
  };
  if (type && (!meta.type || info.mediaVerified || info.inpageVerified)) set("type", type);
  if (info.streamType) set("streamType", info.streamType);
  if (info.size > (meta.size || 0)) set("size", info.size);
  for (const key of ["height", "duration"]) {
    if (Number(info[key]) > 0) set(key, Math.round(Number(info[key])));
  }
  for (const key of ["inpageVerified", "mediaVerified"]) if (info[key]) set(key, true);
  for (const key of ["isDrm", "isLive", "audioOnly", "isSubtitle"]) if (info[key] != null) set(key, Boolean(info[key]));
  for (const key of ["variants", "subtitles", "childUrls"]) {
    if (Array.isArray(info[key]) && info[key].length) set(key, info[key]);
  }
  for (const key of ["poster", "pageUrl", "title", "tabTitle", "initiator", "documentUrl", "mime"]) {
    if (info[key] && !meta[key]) meta[key] = info[key];
  }
  if (info.frameId >= 0 && meta.frameId == null) meta.frameId = info.frameId;
  if (info.manifestBody) meta.manifestBody = info.manifestBody;
  if (info.playing) {
    if (!meta.playing) {
      for (const other of tabMap.values()) other.playing = false;
      set("playing", true);
      meta.timestamp = Date.now();
    }
  } else if (info.playing === false) {
    meta.playing = false;
  }

  if (!existing) tabMap.set(url, meta);
  if (!changed) return meta;
  schedulePersistSession();

  chrome.tabs.sendMessage(
    tabId, { type: "SAVITAR_STREAM_SNIFFED", stream: toPublicStreamMeta(meta) }, { frameId: 0 }
  ).catch(() => {});
  return meta;
}

function forgetTab(tabId) {
  sniffedStreamsByTab.delete(tabId);
  capturedHeadersByTab.delete(tabId);
  adultTabs.delete(tabId);
  schedulePersistSession();
}

/** Streams of a tab with the real video first and playlist pieces removed. */
function rankedStreams(tabId) {
  const tabMap = sniffedStreamsByTab.get(tabId);
  return tabMap ? Shared.rankStreams([...tabMap.values()]) : [];
}

// Clean up closed tabs
chrome.tabs.onRemoved.addListener((tabId) => forgetTab(tabId));

// Start fresh when the tab has really moved to another page. A navigation that turns into a
// file download or opens another app never commits, so the page keeps its detected videos.
const navigationStart = new Map();
chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId === 0) navigationStart.set(details.tabId, details.timeStamp);
});
chrome.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0) return;
  const { tabId } = details;
  const since = navigationStart.get(tabId) || details.timeStamp;
  navigationStart.delete(tabId);
  await ensureSessionHydrated();
  adultTabs.delete(tabId);
  for (const [url, meta] of sniffedStreamsByTab.get(tabId) || []) {
    if ((meta.timestamp || 0) < since) sniffedStreamsByTab.get(tabId).delete(url);
  }
  for (const [url, entry] of capturedHeadersByTab.get(tabId) || []) {
    if ((entry.ts || 0) < since) capturedHeadersByTab.get(tabId).delete(url);
  }
  schedulePersistSession();
});

// In-page navigation (single-page sites): the previous video's streams no longer apply, but
// the player may already have asked for the next one just before the address changed.
const lastTabUrl = new Map();
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) lastTabUrl.set(details.tabId, details.url);
});
chrome.webNavigation.onHistoryStateUpdated.addListener(async (details) => {
  if (details.frameId !== 0) return;
  await ensureSessionHydrated();
  const previous = lastTabUrl.get(details.tabId);
  lastTabUrl.set(details.tabId, details.url);
  const tabMap = sniffedStreamsByTab.get(details.tabId);
  if (!tabMap || !previous || Shared.isSameVideoPage(previous, details.url)) return;
  for (const [url, meta] of tabMap) {
    if (Date.now() - (meta.timestamp || 0) > 3000) tabMap.delete(url);
  }
  schedulePersistSession();
});
chrome.tabs.onRemoved.addListener((tabId) => {
  lastTabUrl.delete(tabId);
  navigationStart.delete(tabId);
});

// ── Automatic Browser Cookie Grabber & Sync (YouTube Age-Restricted & Login Killer) ──
let lastCookieSyncTime = 0;
const COOKIE_SYNC_COOLDOWN_MS = 60000;

async function syncBrowserCookiesToSavitar(specificDomain = null) {
  const now = Date.now();
  if (!specificDomain && (now - lastCookieSyncTime < COOKIE_SYNC_COOLDOWN_MS)) {
    return;
  }
  const port = await findSavitarPort();
  if (!port) return;

  try {
    const domainsToScan = [".youtube.com", "youtube.com"];
    const allCookies = [];

    for (const dom of domainsToScan) {
      try {
        const cookies = await chrome.cookies.getAll({ domain: dom });
        if (cookies && cookies.length > 0) {
          for (const c of cookies) {
            allCookies.push({
              domain: c.domain,
              name: c.name,
              value: c.value,
              path: c.path || "/",
              secure: Boolean(c.secure),
              httpOnly: Boolean(c.httpOnly),
              expirationDate: c.expirationDate || 0
            });
          }
        }
      } catch (_) {}
    }

    if (allCookies.length === 0) return;

    lastCookieSyncTime = Date.now();
    await fetch(`http://127.0.0.1:${port}/api/cookies/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cookies: allCookies, platform: specificDomain || "auto" })
    });
  } catch (err) {
    console.debug("Savitar cookie sync error:", err);
  }
}

// Auto-sync on startup & install
try {
  chrome.runtime.onInstalled.addListener(() => syncBrowserCookiesToSavitar());
  chrome.runtime.onStartup.addListener(() => syncBrowserCookiesToSavitar());
} catch (_) {}

// Auto-sync whenever user visits / interacts with YouTube
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && tab && tab.url) {
    const low = tab.url.toLowerCase();
    if (low.includes("youtube.com") || low.includes("youtu.be")) {
      syncBrowserCookiesToSavitar(".youtube.com");
    }
  }
});

// 1. Network sniffer, by address: sees requests even when the response comes from cache
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0 || details.type === "main_frame" || details.type === "sub_frame") return;
    const type = Shared.mediaTypeFromUrl(details.url);
    if (!type) return;
    recordSniffedStream(details.tabId, details.url, type, {
      initiator: details.initiator || "",
      frameId: details.frameId
    });
  },
  { urls: ["http://*/*", "https://*/*"] }
);

// 1b. Exact Browser Request Header Capture (Referer, Origin, Cookie, User-Agent, Authorization)
// Limited to request types a player uses; images, styles and scripts are never recorded.
const MEDIA_REQUEST_TYPES = ["media", "xmlhttprequest", "object", "other", "main_frame", "sub_frame"];
try {
  if (chrome.webRequest && chrome.webRequest.onBeforeSendHeaders) {
    const onSendHeadersCb = (details) => {
      if (!details || details.tabId < 0 || !details.url || !details.requestHeaders) return;
      recordCapturedHeaders(details.tabId, details.url, details.requestHeaders);
    };
    try {
      chrome.webRequest.onBeforeSendHeaders.addListener(
        onSendHeadersCb,
        { urls: ["<all_urls>"], types: MEDIA_REQUEST_TYPES },
        ["requestHeaders", "extraHeaders"]
      );
    } catch (_) {
      chrome.webRequest.onBeforeSendHeaders.addListener(
        onSendHeadersCb,
        { urls: ["<all_urls>"], types: MEDIA_REQUEST_TYPES },
        ["requestHeaders"]
      );
    }
  }
} catch (err) {
  console.debug("Savitar onBeforeSendHeaders registration:", err);
}

// 2. Network sniffer, by response: finds media whose address gives nothing away
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    let contentType = "";
    let length = 0;
    let rangeTotal = 0;
    for (const h of details.responseHeaders || []) {
      const name = h.name.toLowerCase();
      if (name === "content-type") contentType = (h.value || "").toLowerCase();
      else if (name === "content-length") length = parseInt(h.value, 10) || 0;
      else if (name === "content-range") rangeTotal = parseInt((h.value || "").split("/")[1], 10) || 0;
    }
    if (details.statusCode >= 400) return;
    if (contentType.startsWith("text/html")) {
      // An address that only looked like media, e.g. a wiki page called "File:Clip.mp4"
      const tabMap = sniffedStreamsByTab.get(details.tabId);
      const known = tabMap && tabMap.get(cleanMediaUrl(details.url));
      if (known && !known.inpageVerified) tabMap.delete(known.url);
      return;
    }
    let type = "";
    if (contentType.includes("mpegurl")) type = "m3u8";
    else if (contentType.includes("dash+xml")) type = "mpd";
    else if (contentType.startsWith("audio/")) type = "audio";
    else if (contentType.startsWith("video/") && contentType !== "video/mp2t") type = contentType.includes("webm") ? "webm" : "mp4";

    const size = details.statusCode === 206 ? rangeTotal : length;
    const isManifest = type === "m3u8" || type === "mpd";
    const verified = isManifest || (Boolean(type) && size > 250000);
    if (!verified) type = Shared.mediaTypeFromUrl(details.url);
    if (!type) return;
    recordSniffedStream(details.tabId, details.url, type, {
      size: Shared.streamTypeOf(type) === "direct" ? size : 0,
      mediaVerified: verified,
      mime: contentType.split(";")[0].trim(),
      initiator: details.initiator || "",
      frameId: details.frameId
    });
  },
  { urls: ["http://*/*", "https://*/*"] },
  ["responseHeaders"]
);

const DEFAULT_PORTS = [48921, 48922, 48923, 48924, 48925];
let cachedActivePort = null;
let lastCheckTime = 0;

// ── Ultra-Fast Port Discovery & Health Check (Parallel + Storage Cache) ──
async function probeSinglePort(port, timeoutMs = 800) {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(`http://127.0.0.1:${port}/api/app/version`, {
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    if (res.ok) {
      const data = await res.json();
      if (data && data.version) {
        return port;
      }
    }
  } catch (_) {}
  return null;
}

async function findSavitarPort(timeoutMs = 900) {
  const now = Date.now();
  if (cachedActivePort && (now - lastCheckTime < 15000)) {
    return cachedActivePort;
  }

  // 1. Try memory cache or chrome.storage saved port first (ultra fast 0-5ms)
  let savedPort = cachedActivePort;
  if (!savedPort) {
    try {
      const stored = await chrome.storage.local.get("savitar_active_port");
      if (stored && stored.savitar_active_port) {
        savedPort = stored.savitar_active_port;
      }
    } catch (_) {}
  }

  if (savedPort) {
    const active = await probeSinglePort(savedPort, Math.max(500, timeoutMs - 400));
    if (active) {
      cachedActivePort = active;
      lastCheckTime = now;
      return active;
    }
  }

  // 2. Fast parallel race across all loopback candidates
  try {
    const probePromises = DEFAULT_PORTS.map(p =>
      probeSinglePort(p, timeoutMs).then(port => {
        if (port) return port;
        throw new Error("Port down");
      })
    );
    const winnerPort = await Promise.any(probePromises);
    if (winnerPort) {
      cachedActivePort = winnerPort;
      lastCheckTime = now;
      try {
        await chrome.storage.local.set({ savitar_active_port: winnerPort });
      } catch (_) {}
      return winnerPort;
    }
  } catch (_) {}

  cachedActivePort = null;
  return null;
}

let lastHeartbeatSent = 0;
async function sendExtensionHeartbeat(portOverride = null, force = false) {
  const now = Date.now();
  if (!force && (now - lastHeartbeatSent) < 25000) return;
  const port = portOverride || await findSavitarPort();
  if (!port) return;
  try {
    const manifest = chrome.runtime.getManifest ? chrome.runtime.getManifest() : {};
    await fetch(`http://127.0.0.1:${port}/api/extension/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        version: manifest.version || "",
        browser: navigator.userAgent.includes("Edg/") ? "edge" : (navigator.brave ? "brave" : "chrome")
      })
    });
    lastHeartbeatSent = Date.now();
  } catch (_) {}
}

try {
  if (chrome.alarms) {
    chrome.alarms.create("savitar_heartbeat", { periodInMinutes: 1 });
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm && alarm.name === "savitar_heartbeat") {
        sendExtensionHeartbeat(null, true);
      }
    });
  }
  chrome.runtime.onStartup.addListener(() => sendExtensionHeartbeat(null, true));
} catch (_) {}

// ── Context Menus ────────────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(() => {
  sendExtensionHeartbeat(null, true);
  try {
    chrome.contextMenus.create({
      id: "savitar-download-media",
      title: "⚡ Download with Savitar",
      contexts: ["link", "video", "audio", "image", "page"]
    });
  } catch (err) {
    console.debug("Context menu setup:", err);
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "savitar-download-media") return;
  await ensureSessionHydrated();
  const tabId = tab ? tab.id : null;
  const pageUrl = (tab && tab.url) || info.pageUrl || "";
  const link = Shared.isHttpUrl(info.linkUrl) ? info.linkUrl : "";
  const src = Shared.isHttpUrl(info.srcUrl) ? info.srcUrl : "";

  if ([link, src, pageUrl, info.frameUrl].some(isRestrictedAdultUrl) || adultTabs.has(tabId)) {
    showNotification("Content Restricted", "Adult content downloads are disabled in Savitar.");
    return;
  }

  // A link (thumbnail, playlist item) or a picture names its own target
  if (link || info.mediaType === "image") {
    if (link || src) await quickDownloadUrl(cleanMediaUrl(link || src), null, tabId);
    return;
  }
  const embed = Shared.canonicalEmbedUrl(info.frameUrl || "");
  if (embed) {
    await quickDownloadUrl(embed, null, tabId);
    return;
  }
  if (Shared.platformOf(pageUrl)) {
    await quickDownloadUrl(cleanMediaUrl(pageUrl), null, tabId);
    return;
  }
  // The clicked file itself, else the best stream this tab has loaded (blob: players)
  let stream = null;
  if (src && (info.mediaType === "video" || info.mediaType === "audio")) {
    const known = sniffedStreamsByTab.get(tabId)?.get(cleanMediaUrl(src));
    const type = Shared.mediaTypeFromUrl(src) || (info.mediaType === "audio" ? "audio" : "mp4");
    stream = known || { url: cleanMediaUrl(src), type, streamType: Shared.streamTypeOf(type), mediaVerified: true };
  } else {
    stream = rankedStreams(tabId)[0] || null;
  }
  if (stream && stream.streamType === "embed") await quickDownloadUrl(stream.url, null, tabId);
  else if (stream) await downloadStream(stream, tab, await preferredQuality());
  else await quickDownloadUrl(cleanMediaUrl(pageUrl), null, tabId);
});

// ── Desktop App Launch ──────────────────────────────────────────────────────
const APP_START_TIMEOUT_MS = 45000;
const APP_NOT_STARTED = "Savitar Desktop did not start. Open it from the Start menu, then try again.";

async function openSavitarProtocol(tabId = null) {
  const schemeUrl = "savitar://open";
  let targetTabId = tabId;
  if (targetTabId == null) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    if (activeTab) targetTabId = activeTab.id;
  }
  if (targetTabId != null) {
    try {
      const resp = await chrome.tabs.sendMessage(targetTabId, { type: "SAVITAR_LAUNCH_PROTOCOL", url: schemeUrl });
      if (resp && resp.ok) return;
    } catch (_) {}
    try {
      // Chromium hands the address to Windows and leaves the page where it is
      await chrome.tabs.update(targetTabId, { url: schemeUrl });
      return;
    } catch (_) {}
  }
  const newTab = await chrome.tabs.create({ url: schemeUrl, active: false });
  setTimeout(() => chrome.tabs.remove(newTab.id).catch(() => {}), 1500);
}

/**
 * Port of the running app, starting it first when needed. The download request is
 * held until the app really answers, so its quality choice and headers survive.
 */
async function ensureAppRunning(tabId = null) {
  let port = await findSavitarPort();
  if (!port) {
    // A busy app can miss one short probe. Give it more time before calling it closed.
    await new Promise(r => setTimeout(r, 600));
    port = await findSavitarPort(2500);
  }
  if (port) return { port, launched: false };
  showNotification("🚀 Opening Savitar...", "Your download starts as soon as the app is ready.");
  await openSavitarProtocol(tabId).catch(() => {});
  const deadline = Date.now() + APP_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 700));
    await chrome.runtime.getPlatformInfo(); // keeps this service worker alive while it waits
    port = await findSavitarPort();
    if (port) return { port, launched: true };
  }
  showNotification("Savitar is not running", APP_NOT_STARTED);
  return { port: null, launched: true };
}

async function preferredQuality() {
  const port = await findSavitarPort();
  if (port) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/settings`);
      const data = res.ok ? await res.json() : null;
      if (data && data.preferred_quality) return data.preferred_quality;
    } catch (_) {}
  }
  return "1080p";
}

const EXTRACT_ATTEMPT_MS = 20000;
const EXTRACT_ATTEMPTS = 3;

/**
 * Ask the app what a page offers. The first extraction after a start can take most of a
 * minute; the app keeps working on it and answers a repeated request from its result.
 * Short attempts also keep Chrome from stopping this worker over one long request.
 */
async function extractFromApp(port, url) {
  for (let attempt = 1; attempt <= EXTRACT_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXTRACT_ATTEMPT_MS);
    try {
      await chrome.runtime.getPlatformInfo();
      const res = await fetch(`http://127.0.0.1:${port}/api/extract`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
        signal: controller.signal
      });
      return await res.json();
    } catch (err) {
      if (err.name !== "AbortError") return { ok: false, error: err.message };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: "TIMEOUT", message: "Savitar Desktop took too long to read this link. Try again." };
}

/** Pick from a real ladder: "max", "audio" or a height, falling back to the nearest below. */
function pickFormat(formats, quality) {
  const q = String(quality || "1080p").toLowerCase().trim();
  if (q === "audio") {
    const audio = formats.find(f => f.audio_only || f.tier === "audio");
    if (audio) return audio;
  }
  const video = formats.filter(f => !f.audio_only && f.tier !== "audio");
  if (!video.length) return formats[0];
  const tallest = list => list.reduce((max, f) => ((f.height || 0) > (max.height || 0) ? f : max), list[0]);
  if (q === "max" || q === "best" || q === "audio") {
    return video.find(f => (f.label || "").toLowerCase().includes("max quality")) || tallest(video);
  }
  const target = parseInt(q, 10) || 1080;
  const under = video.filter(f => (f.height || 0) > 0 && f.height <= target);
  return under.length ? tallest(under) : (video.find(f => f.recommended) || video[0]);
}

/** A tab's real title. For a page without one Chrome shows the address, which is no file name. */
function pageTitleOf(tab) {
  const title = (tab && tab.title) || "";
  return title && tab.url && tab.url.includes(title) ? "" : title;
}

/** A bare origin is not a valid Referer; browsers always send it with a slash. */
function asReferer(url) {
  return /^https?:\/\/[^/]+$/i.test(url || "") ? `${url}/` : (url || "");
}

/** Queue a detected stream. `quality` picks from its real ladder, or pass `format` directly. */
async function downloadStream(stream, tab, quality, format = null) {
  const chosen = format || pickFormat(Shared.formatsFor(stream), quality);
  const adaptive = stream.streamType === "hls" || stream.streamType === "dash";
  const pageUrl = (tab && tab.url) || stream.pageUrl || "";
  return dispatchDownload({
    video_url: stream.url,
    direct_url: stream.url,
    variant_url: adaptive && !chosen.audio_only && chosen.url !== stream.url ? chosen.url : "",
    page_url: pageUrl,
    cdn_referer: stream.documentUrl || stream.initiator || pageUrl,
    format_id: chosen.format_id,
    format_label: chosen.label,
    format_ext: adaptive || String(chosen.format_id).startsWith("mp3:") ? "" : Shared.fileExtension(stream),
    quality: chosen.sublabel || "",
    title: Shared.cleanTitle(pageTitleOf(tab) || stream.tabTitle || stream.title || "") || "Web Video",
    thumbnail: stream.poster || "",
    platform: "web",
    duration: stream.duration || 0,
    total_bytes: chosen.audio_only || adaptive ? 0 : (stream.size || 0),
    needs_merge: Boolean(chosen.needs_merge),
    has_audio: true,
    stream_type: stream.streamType,
    is_drm: Boolean(stream.isDrm),
    subtitles: stream.subtitles || []
  }, tab ? tab.id : null);
}

// ── Quick Download Execution ────────────────────────────────────────────────
async function quickDownloadUrl(url, quality = null, tabId = null) {
  if (isRestrictedAdultUrl(url)) {
    showNotification("Content Restricted", "Adult content downloads are disabled in Savitar.");
    return { ok: false, error: "RESTRICTED_ADULT_CONTENT" };
  }

  url = cleanMediaUrl(url);
  const { port, launched } = await ensureAppRunning(tabId);
  if (!port) return { ok: false, error: APP_NOT_STARTED };

  // An explicit choice wins; otherwise follow the quality saved in Savitar Desktop
  const activePref = quality || await preferredQuality();

  try {
    // 1. Extract metadata
    const data = await extractFromApp(port, url);
    if (!data.ok || !data.formats || !data.formats.length) {
      showNotification("Savitar Download", data.message || "No downloadable media stream found.");
      return { ok: false, error: data.message || "No downloadable media stream found." };
    }

    // 2. Select format matching preference (or UHD Max for photos)
    const formats = data.formats;
    const presets = formats.filter(f => f.kind === "preset");
    const candidates = presets.length ? presets : formats;
    let chosen = null;

    const isPhoto = (data.media_kind === "image") || candidates.some(f => f.media_kind === "image" || (f.label && f.label.toLowerCase().includes("photo")));
    if (isPhoto) {
      // For photos, always prioritize UHD Max Original Photo or highest resolution
      chosen = candidates.find(f => (f.label || "").toLowerCase().includes("uhd max") || (f.label || "").toLowerCase().includes("max resolution") || (f.label || "").toLowerCase().includes("original photo") || f.recommended);
      if (!chosen) chosen = candidates[0];
    } else {
      chosen = pickFormat(candidates, activePref);
    }
    if (!chosen) chosen = candidates[0];

    // 3. Dispatch download to desktop queue
    const dlPayload = {
      video_url: data.url || url,
      format_id: chosen.format_id,
      title: data.title || (isPhoto ? "Photo Download" : "Video Download"),
      format_label: chosen.label || chosen.format_id,
      thumbnail: data.thumbnail || "",
      platform: data.platform || "",
      quality: chosen.sublabel || chosen.quality || (isPhoto ? "UHD Photo" : ""),
      duration: isPhoto ? 0 : (data.duration || 0),
      direct_url: chosen.url || "",
      needs_merge: Boolean(chosen.needs_merge),
      has_audio: isPhoto ? false : Boolean(chosen.has_audio !== false),
      total_bytes: chosen.filesize_bytes || chosen.filesize || chosen.filesize_approx || 0,
      media_kind: isPhoto ? "image" : (data.media_kind || "video"),
      format_ext: chosen.ext || (isPhoto ? "jpg" : "")
    };

    const dlRes = await fetch(`http://127.0.0.1:${port}/api/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(dlPayload)
    });
    const dlData = await dlRes.json();

    if (dlData.ok) {
      showNotification("⚡ Sent to Savitar!", `Queued: ${(data.title || "Video").substring(0, 42)} (${chosen.sublabel || chosen.label})`);
      return { ok: true, launched, download_id: dlData.download_id, title: data.title || "" };
    } else {
      showNotification("Savitar Error", dlData.message || "Failed to start download.");
      return { ok: false, error: dlData.message };
    }
  } catch (err) {
    showNotification("Savitar Connection Error", "Could not communicate with Savitar Desktop.");
    return { ok: false, error: err.message };
  }
}

// ── In-Memory Format LRU Cache (10-minute TTL) ─────────────────────────────
const FORMAT_CACHE_TTL_MS = 600000; // 10 minutes
const formatCache = new Map();

function getCachedFormats(url) {
  if (!url) return null;
  const item = formatCache.get(url);
  if (!item) return null;
  if (Date.now() - item.timestamp > FORMAT_CACHE_TTL_MS) {
    formatCache.delete(url);
    return null;
  }
  return item.data;
}

function setCachedFormats(url, data) {
  if (!url || !data) return;
  if (formatCache.size >= 120) {
    const oldestKey = formatCache.keys().next().value;
    formatCache.delete(oldestKey);
  }
  formatCache.set(url, { timestamp: Date.now(), data });
}

// ── Notifications Helper ────────────────────────────────────────────────────
function showNotification(title, message) {
  // Try sending message to active tab for a sleek in-page pill toast
  chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
    if (tabs && tabs[0] && tabs[0].id) {
      chrome.tabs.sendMessage(tabs[0].id, {
        type: "SAVITAR_TOAST",
        title: title,
        message: message
      }).catch(() => {});
    }
  });
}

// ── Manifest Fetching ───────────────────────────────────────────────────────
let nextHeaderRuleId = 1 + (Date.now() % 1000000);

/**
 * Fetch text the way the page's player would. fetch() silently drops a Referer or
 * Origin header, so they are applied by a short-lived rule for this one request.
 */
async function fetchTextAsPage(url, headers) {
  const ruleId = nextHeaderRuleId++;
  const requestHeaders = [["Referer", asReferer(headers.Referer)], ["Origin", headers.Origin]]
    .filter(([, value]) => value)
    .map(([header, value]) => ({ header, operation: "set", value }));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    if (requestHeaders.length) {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [{
          id: ruleId,
          action: { type: "modifyHeaders", requestHeaders },
          condition: {
            requestDomains: [new URL(url).hostname],
            resourceTypes: ["xmlhttprequest"],
            tabIds: [chrome.tabs.TAB_ID_NONE]
          }
        }]
      });
    }
    const res = await fetch(url, { signal: ctrl.signal, credentials: "include" });
    return res.ok ? { text: await res.text(), url: res.url || url } : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
    if (requestHeaders.length) {
      chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
    }
  }
}

/** Read a manifest's real qualities into the stream record. False when it cannot be read. */
async function inspectManifest(tabId, stream) {
  if (stream.childUrls || stream.manifestBody || stream.duration) return true;
  const captured = getCapturedHeadersForUrl(tabId, stream.url);
  const referer = captured.Referer || stream.documentUrl || stream.initiator || "";
  const got = await fetchTextAsPage(stream.url, { Referer: referer, Origin: captured.Origin || "" });
  if (!got || got.text.length > MAX_MANIFEST_CHARS) return false;
  return Boolean(recordManifest(tabId, stream.url, got.text, { baseUrl: got.url }));
}

/** A master lists bitrates but no length. One of its playlists gives it, and with it the sizes. */
async function inspectDuration(tabId, stream) {
  if (stream.streamType !== "hls" || stream.duration || stream.durationChecked || !(stream.variants || []).length) return;
  stream.durationChecked = true;
  const captured = getCapturedHeadersForUrl(tabId, stream.url);
  const smallest = stream.variants[stream.variants.length - 1].url;
  const got = await fetchTextAsPage(smallest, {
    Referer: captured.Referer || stream.documentUrl || stream.initiator || "", Origin: captured.Origin || ""
  });
  if (!got) return;
  const { duration, isLive } = Shared.parseHls(got.text, got.url);
  recordSniffedStream(tabId, stream.url, stream.type, { duration: isLive ? 0 : duration, isLive });
}

function recordManifest(tabId, url, text, info = {}) {
  const kind = text.includes("<MPD") ? "dash" : (text.includes("#EXTM3U") ? "hls" : "");
  if (!kind) return null;
  const { baseUrl, ...rest } = info;
  const parsed = (kind === "dash" ? Shared.parseDash : Shared.parseHls)(text, baseUrl || url);
  return recordSniffedStream(tabId, url, kind === "dash" ? "mpd" : "m3u8", {
    ...rest,
    ...parsed,
    isDrm: parsed.isDrm || DRM_MANIFEST_RE.test(text),
    streamType: kind,
    inpageVerified: true,
    manifestBody: text
  });
}

// ── Send a Download to Savitar Desktop ──────────────────────────────────────
/** `announce: false` when the caller shows the outcome itself, so one result is not shown twice. */
async function dispatchDownload(requestPayload, senderTabId, { announce = true } = {}) {
  const report = announce ? showNotification : () => {};
  await ensureSessionHydrated();
  if (
    adultTabs.has(senderTabId) ||
    isRestrictedAdultUrl(requestPayload?.video_url) ||
    isRestrictedAdultUrl(requestPayload?.direct_url) ||
    isRestrictedAdultUrl(requestPayload?.page_url)
  ) {
    report("Content Restricted", "Adult content downloads are disabled in Savitar.");
    return { ok: false, error: "Content Restricted: Adult content downloads are disabled in Savitar." };
  }

  const payload = { ...requestPayload };

  // Locate matching sniffed stream record (for stream_type, manifest_body, DRM guard, and headers)
  let matchedStream = null;
  const lookupUrls = [
    cleanMediaUrl(payload.direct_url),
    cleanMediaUrl(payload.video_url)
  ].filter(Boolean);
  if (senderTabId != null && sniffedStreamsByTab.has(senderTabId)) {
    const tabStreams = sniffedStreamsByTab.get(senderTabId);
    for (const u of lookupUrls) {
      if (tabStreams.has(u)) {
        matchedStream = tabStreams.get(u);
        break;
      }
    }
    // A quality playlist of a captured master: download through the master, because that is
    // the only place a separate audio track is listed. The chosen quality travels along.
    for (const s of tabStreams.values()) {
      if (s.childUrls && s.childUrls.some(c => lookupUrls.includes(cleanMediaUrl(c)))) {
        payload.variant_url = payload.variant_url || payload.direct_url || payload.video_url;
        payload.video_url = payload.direct_url = s.url;
        payload.stream_type = s.streamType;
        matchedStream = s;
        break;
      }
    }
  }

  // Strict DRM boundary: inform user cleanly instead of dispatching broken encrypted streams
  if (payload.is_drm || (matchedStream && matchedStream.isDrm)) {
    report("🔒 DRM-Protected Video", "This video uses DRM protection (Widevine/PlayReady/FairPlay) and cannot be downloaded.");
    return { ok: false, error: "DRM_PROTECTED" };
  }

  // Opportunistic background sync: ensure Savitar desktop has latest browser cookies
  syncBrowserCookiesToSavitar().catch(() => {});

  // Strip blob: URLs completely from backend payload
  if (payload.direct_url && payload.direct_url.startsWith("blob:")) {
    delete payload.direct_url;
  }
  if (payload.video_url && payload.video_url.startsWith("blob:")) {
    if (payload.direct_url && !payload.direct_url.startsWith("blob:")) {
      payload.video_url = payload.direct_url;
    } else {
      payload.video_url = payload.page_url || "";
    }
  }

  // Determine stream_type (supports disguised .jpg/.png/extensionless HLS streams)
  const targetCandidateUrl = payload.direct_url || payload.video_url || "";
  if (!payload.stream_type) {
    if (matchedStream && matchedStream.streamType) {
      payload.stream_type = matchedStream.streamType;
    } else if (/\.m3u8(\?.*)?$/i.test(targetCandidateUrl) || targetCandidateUrl.toLowerCase().includes("/m3u8")) {
      payload.stream_type = "hls";
    } else if (/\.mpd(\?.*)?$/i.test(targetCandidateUrl)) {
      payload.stream_type = "dash";
    } else if (Shared.platformOf(payload.video_url)) {
      payload.stream_type = ""; // a platform page: the desktop app resolves the media itself
    } else {
      payload.stream_type = "direct";
    }
  }

  // If direct_url is an HTTP/HTTPS media stream and video_url is a generic webpage (NOT a supported social platform),
  // point video_url to the media stream and preserve the webpage as page_url / referer
  if (payload.direct_url && (payload.direct_url.startsWith("http://") || payload.direct_url.startsWith("https://"))) {
    const isStream = (
      payload.stream_type === "hls" ||
      payload.stream_type === "dash" ||
      /\.(m3u8|mpd|mp4|webm|m4v)(\?.*)?$/i.test(payload.direct_url) ||
      payload.direct_url.includes("/m3u8")
    );
    const isWebpage = payload.video_url &&
      payload.video_url !== payload.direct_url &&
      !/\.(m3u8|mpd|mp4|webm|m4v)(\?.*)?$/i.test(payload.video_url) &&
      !payload.video_url.includes("/m3u8");
    const isKnownPlat = Boolean(Shared.platformOf(payload.video_url));
    if (isStream && isWebpage && !isKnownPlat) {
      payload.page_url = payload.page_url || payload.video_url;
      payload.video_url = payload.direct_url;
    }
  }

  // Prioritize exact embed/iframe referer or initiator for CDN access
  if (!payload.cdn_referer) {
    payload.cdn_referer = payload.initiator || payload.documentUrl || payload.iframe_url || (matchedStream && matchedStream.initiator) || payload.page_url || "";
  }
  payload.cdn_referer = asReferer(payload.cdn_referer);

  // Attach exact captured browser headers + domain cookies for Savitar Desktop's Universal Stream Engine
  const finalStreamUrl = payload.video_url || payload.direct_url || "";
  const isYtTarget = Shared.platformOf(finalStreamUrl) === "youtube";
  if (finalStreamUrl && !isYtTarget) {
    const captured = getCapturedHeadersForUrl(senderTabId, finalStreamUrl, matchedStream ? matchedStream.url : "");
    const mergedHeaders = { ...captured };
    if (payload.request_headers && typeof payload.request_headers === "object") {
      Object.assign(mergedHeaders, payload.request_headers);
    }
    if (!mergedHeaders.Referer && payload.cdn_referer && payload.cdn_referer.startsWith("http")) {
      mergedHeaders.Referer = payload.cdn_referer;
    }
    if (!mergedHeaders["User-Agent"] && typeof navigator !== "undefined" && navigator.userAgent) {
      mergedHeaders["User-Agent"] = navigator.userAgent;
    }
    if (!mergedHeaders.Cookie && chrome.cookies && chrome.cookies.getAll) {
      try {
        const domCookies = await chrome.cookies.getAll({ url: finalStreamUrl });
        if (Array.isArray(domCookies) && domCookies.length > 0) {
          mergedHeaders.Cookie = domCookies.map(c => `${c.name}=${c.value}`).join("; ");
        }
      } catch (_) {}
    }
    if (Object.keys(mergedHeaders).length > 0) {
      payload.request_headers = mergedHeaders;
    }
  }

  // Attach the captured playlist: saves a round trip and survives one-time tokens. Only a
  // playlist that is whole may stand in for the real one.
  if (!payload.manifest_body && matchedStream && matchedStream.manifestBody
      && cleanMediaUrl(finalStreamUrl) === cleanMediaUrl(matchedStream.url)
      && /#EXT-X-STREAM-INF|#EXT-X-ENDLIST/.test(matchedStream.manifestBody)) {
    payload.manifest_body = matchedStream.manifestBody;
  }

  // Remove internal extension-only flag before sending to backend
  delete payload.is_drm;

  // Normalize format_id for generic/manifest streams so yt-dlp receives a valid selector
  if (["hls_stream", "dash_stream", "direct_stream", "hls_best", "preset"].includes(payload.format_id)) {
    payload.format_id = "best";
  }

  // Sanitize duration and total_bytes: ensure rounded positive integers or 0
  if (payload.duration != null) {
    const d = Number(payload.duration);
    payload.duration = (Number.isFinite(d) && d > 0) ? Math.round(d) : 0;
  }
  if (payload.total_bytes != null) {
    const b = Number(payload.total_bytes);
    payload.total_bytes = (Number.isFinite(b) && b > 0) ? Math.round(b) : 0;
  }

  const { port, launched } = await ensureAppRunning(senderTabId ?? null);
  if (!port) return { ok: false, error: APP_NOT_STARTED };

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (res.ok && data.ok) {
      report("⚡ Sent to Savitar!", `Queued: ${(payload.title || "Video").substring(0, 40)}`);
      return { ...data, launched };
    } else {
      const errMsg = data.message || data.error || (data.detail ? JSON.stringify(data.detail) : `HTTP ${res.status}`);
      report("❌ Savitar Error", errMsg);
      return { ok: false, error: errMsg };
    }
  } catch (fetchErr) {
    console.warn("[Savitar] Download request failed:", fetchErr.message);
    const error = "Could not connect to Savitar Desktop. Try again.";
    report("❌ Savitar Error", error);
    return { ok: false, error };
  }
}

// ── Message Listener ────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const handle = async () => {
    switch (request.type) {
      case "CHECK_STATUS": {
        const port = await findSavitarPort();
        if (port) {
          sendExtensionHeartbeat(port).catch(() => {});
        }
        return { ok: true, connected: Boolean(port), port: port };
      }

      case "CHECK_RESTRICTED": {
        await ensureSessionHydrated();
        return { ok: true, restricted: isRestrictedAdultUrl(request.url) || adultTabs.has(request.tabId) };
      }

      case "REPORT_ADULT_PAGE": {
        await ensureSessionHydrated();
        if (sender.tab) {
          forgetTab(sender.tab.id);
          adultTabs.add(sender.tab.id);
          schedulePersistSession();
        }
        return { ok: true };
      }

      case "GET_SNIFFED_STREAMS": {
        // Best first; playlist pieces and anything undownloadable are already removed
        await ensureSessionHydrated();
        const tabId = (sender && sender.tab) ? sender.tab.id : request.tabId;
        return { ok: true, streams: rankedStreams(tabId).map(toPublicStreamMeta) };
      }

      case "GET_TAB_MEDIA": {
        // Popup: every video of the tab with its real qualities
        await ensureSessionHydrated();
        const streams = rankedStreams(request.tabId);
        await Promise.all(streams.slice(0, 8)
          .filter(s => s.streamType === "hls" || s.streamType === "dash")
          .map(s => inspectManifest(request.tabId, s).then(() => inspectDuration(request.tabId, s))));
        return {
          ok: true,
          media: rankedStreams(request.tabId).map(s => ({ ...toPublicStreamMeta(s), formats: Shared.formatsFor(s) }))
        };
      }

      case "DOWNLOAD_TAB_MEDIA": {
        await ensureSessionHydrated();
        const stream = sniffedStreamsByTab.get(request.tabId)?.get(request.url);
        if (!stream) return { ok: false, error: "This video is no longer on the page. Play it again and retry." };
        const tab = await chrome.tabs.get(request.tabId).catch(() => null);
        const format = Shared.formatsFor(stream)[request.formatIndex] || null;
        return await downloadStream(stream, tab, "max", format);
      }

      case "REPORT_MEDIA": {
        // A <video> element or player iframe described by a content script
        await ensureSessionHydrated();
        const p = request.payload || {};
        if (!sender.tab || isRestrictedAdultUrl(sender.tab.url) || isRestrictedAdultUrl(sender.url)) return { ok: false };
        const tabId = sender.tab.id;
        const info = {
          height: p.height, duration: p.duration, playing: p.playing,
          poster: Shared.isHttpUrl(p.poster) ? p.poster : "",
          subtitles: Array.isArray(p.subtitles) ? p.subtitles : [],
          documentUrl: sender.url || "", pageUrl: sender.tab.url || "", frameId: sender.frameId,
          title: String(p.title || "").slice(0, 300), tabTitle: pageTitleOf(sender.tab)
        };
        if (p.embedUrl) {
          const embed = Shared.platformOf(p.embedUrl) ? p.embedUrl : "";
          return { ok: Boolean(embed && recordSniffedStream(tabId, embed, "embed", { ...info, streamType: "embed" })) };
        }
        if (Shared.isHttpUrl(p.url)) {
          const seen = sniffedStreamsByTab.get(tabId)?.get(cleanMediaUrl(p.url));
          const type = Shared.mediaTypeFromUrl(p.url) || (seen && seen.type) || "mp4";
          return { ok: Boolean(recordSniffedStream(tabId, p.url, type, { ...info, mediaVerified: !p.guessed })) };
        }
        // blob: player: the description belongs to the playlist loaded by the same frame
        const owner = rankedStreams(tabId).find(s =>
          s.streamType !== "direct" && s.streamType !== "embed" && (s.frameId == null || s.frameId === sender.frameId));
        if (owner) recordSniffedStream(tabId, owner.url, owner.type, info);
        return { ok: Boolean(owner) };
      }

      case "REPORT_INPAGE_MANIFEST": {
        await ensureSessionHydrated();
        const tabId = (sender && sender.tab) ? sender.tab.id : request.tabId;
        const p = request.payload || {};
        if (tabId == null || tabId < 0 || !p.url || !p.manifestText || p.manifestText.length > MAX_MANIFEST_CHARS) {
          return { ok: false, error: "Invalid manifest report" };
        }
        const tabUrl = (sender && sender.tab && sender.tab.url) || "";
        if (isRestrictedAdultUrl(p.url) || isRestrictedAdultUrl(p.pageUrl) || isRestrictedAdultUrl(tabUrl)) {
          return { ok: false, error: "RESTRICTED_ADULT_CONTENT" };
        }
        const meta = recordManifest(tabId, p.url, String(p.manifestText), {
          initiator: p.pageUrl || tabUrl,
          documentUrl: p.pageUrl || "",
          frameId: sender.frameId,
          pageUrl: p.pageUrl || tabUrl,
          tabTitle: pageTitleOf(sender && sender.tab) || p.title || ""
        });
        return { ok: Boolean(meta) };
      }

      case "INSPECT_STREAM": {
        // Read a playlist the page-side detector could not see (e.g. loaded in a worker)
        await ensureSessionHydrated();
        const tabId = (sender && sender.tab) ? sender.tab.id : request.tabId;
        const stream = sniffedStreamsByTab.get(tabId)?.get(cleanMediaUrl(request.url));
        if (!stream) return { ok: false };
        await inspectManifest(tabId, stream);
        await inspectDuration(tabId, stream);
        return { ok: true, stream: toPublicStreamMeta(stream) };
      }

      case "EXTRACT_URL": {
        if (isRestrictedAdultUrl(request.url)) {
          return { ok: false, error: "Content Restricted: Adult content downloads are disabled in Savitar." };
        }

        const cached = getCachedFormats(request.url);
        if (cached) return { ...cached, cached: true };

        const port = await findSavitarPort();
        if (!port) return { ok: false, offline: true, error: "Savitar Desktop is not running." };

        const data = await extractFromApp(port, request.url);
        if (data && data.ok) setCachedFormats(request.url, data);
        return data;
      }

      case "DISPATCH_DOWNLOAD": {
        const fromPage = Boolean(sender && sender.tab);
        return await dispatchDownload(request.payload, fromPage ? sender.tab.id : request.tabId, { announce: !fromPage });
      }

      case "QUICK_DOWNLOAD": {
        await ensureSessionHydrated();
        const tabId = (sender && sender.tab) ? sender.tab.id : (request.tabId ?? null);
        if (adultTabs.has(tabId)) return { ok: false, error: "RESTRICTED_ADULT_CONTENT" };
        return await quickDownloadUrl(request.url, request.quality || null, tabId);
      }

      case "LAUNCH_SAVITAR_APP": {
        const { port } = await ensureAppRunning(request.tabId ?? null);
        return port ? { ok: true, port } : { ok: false, error: APP_NOT_STARTED };
      }

      default:
        return { ok: false, error: "Unknown request type" };
    }
  };

  handle().then(sendResponse).catch(err => sendResponse({ ok: false, error: err.message }));
  return true; // Keep channel open for async response
});

// ── Selective Active Video Tab Reload on Extension Reload / Update (IDM Style) ──
chrome.runtime.onInstalled.addListener(() => {
  try {
    // NEVER blindly reload all tabs! Only inspect the single currently active tab.
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (!tabs || !tabs[0] || !tabs[0].url) return;
      const tab = tabs[0];
      const url = (tab.url || "").toLowerCase();
      if (!url.startsWith("http://") && !url.startsWith("https://")) return;

      const isVideoSite = [
        "youtube.com", "youtu.be"
      ].some(d => url.includes(d));

      if (isVideoSite && tab.id) {
        chrome.tabs.reload(tab.id).catch(() => {});
      }
    });
  } catch (_) {}
});
