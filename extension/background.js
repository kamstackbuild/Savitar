/**
 * Savitar Video Grabber - Service Worker (Background Script)
 * Manages communication with Savitar Desktop application on loopback ports.
 * Includes universal media stream sniffing and adult content safety filtering.
 */

// ── Adult Content Safety Filter ─────────────────────────────────────────────
const RESTRICTED_ADULT_DOMAINS = [
  "pornhub.com", "xvideos.com", "xnxx.com", "spankbang.com", "redtube.com",
  "youporn.com", "xhamster.com", "chaturbate.com", "onlyfans.com", "stripchat.com",
  "cam4.com", "bongacams.com", "livejasmin.com", "tubegalore.com", "eporner.com",
  "beeg.com", "motherless.com", "heavy-r.com", "hqporner.com", "daftsex.com",
  "txxx.com", "nuvid.com", "empflix.com", "tnaflix.com", "thumbzilla.com",
  "brazzers.com", "bangbros.com", "naughtyamerica.com", "realitykings.com",
  "tube8.com", "sunporno.com", "rule34video.com", "porntrex.com", "pornhat.com"
];

const RESTRICTED_KEYWORDS = [
  "pornhub", "xvideos", "xnxx", "xhamster", "spankbang", "redtube", "youporn",
  "eporner", "brazzers", "hentai", "nude", "porn", "xxx", "erotic"
];

function isRestrictedAdultUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const u = new URL(rawUrl);
    const host = (u.hostname || "").toLowerCase();
    if (RESTRICTED_ADULT_DOMAINS.some(d => host === d || host.endsWith("." + d))) {
      return true;
    }
    const domainWithoutTld = host.split(".").slice(0, -1).join(".");
    if (RESTRICTED_KEYWORDS.some(kw => domainWithoutTld.includes(kw))) {
      return true;
    }
  } catch (_) {
    const low = String(rawUrl).toLowerCase();
    if (RESTRICTED_KEYWORDS.some(kw => low.includes(kw))) {
      return true;
    }
  }
  return false;
}

function cleanMediaUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  if (rawUrl.startsWith("blob:") || rawUrl.startsWith("data:") || rawUrl.startsWith("javascript:")) return "";
  const noHash = rawUrl.split("#")[0].trim();
  try {
    const u = new URL(noHash);
    // YouTube single video / shorts / live / share URL cleanup
    const host = (u.hostname || "").toLowerCase();
    if (host === "youtu.be" || host.endsWith(".youtu.be")) {
      const id = u.pathname.replace(/^\/+/, "").split("/")[0];
      if (id && id.length === 11) {
        return `https://www.youtube.com/watch?v=${id}`;
      }
    }
    if (host === "youtube.com" || host.endsWith(".youtube.com")) {
      if (u.searchParams.has("v")) {
        const v = u.searchParams.get("v");
        if (v && v.length === 11) {
          return `https://www.youtube.com/watch?v=${v}`;
        }
      }
      if (u.pathname.startsWith("/shorts/")) {
        const sid = u.pathname.split("/")[2];
        if (sid && sid.length === 11) {
          return `https://www.youtube.com/shorts/${sid}`;
        }
      }
      if (u.pathname.startsWith("/live/") || u.pathname.startsWith("/embed/")) {
        const lid = u.pathname.split("/")[2];
        if (lid && lid.length === 11) {
          return `https://www.youtube.com/watch?v=${lid}`;
        }
      }
    }
    // Twitter / X UHD photo upgrade to original camera RAW
    if (u.hostname.includes("twimg.com") && u.pathname.includes("/media/")) {
      u.searchParams.set("name", "orig");
      return u.toString();
    }
    // Pinterest lossless originals upgrade
    if (u.hostname.includes("pinimg.com") && /\/\d+x\//.test(u.pathname)) {
      u.pathname = u.pathname.replace(/\/\d+x\//, "/originals/");
      return u.toString();
    }
    return noHash;
  } catch (_) {
    return noHash;
  }
}

function isChunkFragmentUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const clean = cleanMediaUrl(rawUrl).toLowerCase();
  return (
    clean.endsWith(".ts") ||
    clean.endsWith(".m4s") ||
    clean.endsWith(".key") ||
    clean.includes("/seg-") ||
    clean.includes("/segment-") ||
    clean.includes("/fragment-")
  );
}

function isBeaconOrTrackingUrl(url) {
  if (!url || typeof url !== "string") return false;
  try {
    const u = new URL(url);
    const p = u.pathname.toLowerCase();
    if (/\.(gif|png|jpe?g|webp|svg|ico|css|js|json|xml|txt|html|htm)(\?.*)?$/i.test(p)) return true;
    if (p.includes("/ping") || p.includes("/beacon") || p.includes("/analytics") || p.includes("/telemetry")) return true;
    if (u.hostname.includes("jwpltx.com") || u.hostname.includes("google-analytics") || u.hostname.includes("doubleclick")) return true;
  } catch (_) {}
  return false;
}

// ── Universal Media Stream Sniffer (Passive) ────────────────────────────────
// Map<tabId, Map<streamUrl, streamMeta>>
const sniffedStreamsByTab = new Map();

function recordSniffedStream(tabId, rawStreamUrl, type, size, initiator = "", documentUrl = "") {
  if (tabId < 0 || !rawStreamUrl) return;
  const streamUrl = cleanMediaUrl(rawStreamUrl);
  if (!streamUrl) return;
  if (isRestrictedAdultUrl(streamUrl)) return; // Never capture from restricted adult sites
  if (isBeaconOrTrackingUrl(streamUrl)) return; // Never capture image tracking beacons/pixels
  // Exclude raw fragment segments and chunk fragments from primary stream list
  if (/\.(ts|m4s|aac|key)(\?.*)?$/i.test(streamUrl) || isChunkFragmentUrl(streamUrl)) return;

  let tabMap = sniffedStreamsByTab.get(tabId);
  if (!tabMap) {
    tabMap = new Map();
    sniffedStreamsByTab.set(tabId, tabMap);
  }
  if (!tabMap.has(streamUrl)) {
    if (tabMap.size >= 30) {
      const oldest = tabMap.keys().next().value;
      tabMap.delete(oldest);
    }
    const meta = {
      url: streamUrl,
      type: type,
      size: size || 0,
      initiator: initiator || "",
      documentUrl: documentUrl || "",
      timestamp: Date.now()
    };
    tabMap.set(streamUrl, meta);

    // Notify tab immediately (0ms push notification)
    try {
      chrome.tabs.sendMessage(tabId, {
        type: "SAVITAR_STREAM_SNIFFED",
        stream: meta
      }).catch(() => {});
    } catch (_) {}

    // Asynchronously enrich with top tab's title & URL for iframe players where cross-origin DOM is blocked
    if (tabId && tabId > 0) {
      try {
        chrome.tabs.get(tabId, (tab) => {
          if (!chrome.runtime.lastError && tab) {
            if (tab.title) meta.tabTitle = tab.title;
            if (tab.url) meta.tabUrl = tab.url;
          }
        });
      } catch (_) {}
    }
  }
}

// Clean up closed tabs
chrome.tabs.onRemoved.addListener((tabId) => {
  sniffedStreamsByTab.delete(tabId);
});

// Clean up navigated tabs on any page navigation
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    sniffedStreamsByTab.delete(tabId);
  }
});

try {
  if (chrome.webNavigation && chrome.webNavigation.onBeforeNavigate) {
    chrome.webNavigation.onBeforeNavigate.addListener((details) => {
      if (details.frameId === 0) {
        sniffedStreamsByTab.delete(details.tabId);
      }
    });
  }
} catch (_) {}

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

const YOUTUBE_URL_PATTERNS = [
  "*://*.youtube.com/*",
  "*://youtube.com/*",
  "*://*.googlevideo.com/*",
  "*://*.youtu.be/*",
  "*://youtu.be/*"
];

// 1. Pre-Cache Network Sniffer (catches requests BEFORE cache lookup - YouTube only)
try {
  if (chrome.webRequest && chrome.webRequest.onBeforeRequest) {
    chrome.webRequest.onBeforeRequest.addListener(
      (details) => {
        if (!details || details.tabId < 0) return;
        const url = cleanMediaUrl(details.url);
        if (!url || url.startsWith("chrome:") || url.startsWith("about:") || isRestrictedAdultUrl(url) || isChunkFragmentUrl(url)) return;

        const low = url.toLowerCase();
        const isMediaExt = /\.(m3u8|mpd|mp4|webm|m4v|flv|mp3|m4a|aac|ogg|wav)(\?.*)?$/i.test(url) ||
          low.includes(".m3u8") || low.includes("/m3u8") ||
          low.includes(".mpd") || low.includes("/hls/") ||
          low.includes("/manifest") ||
          low.includes("googlevideo.com/videoplayback");

        if (isMediaExt && !isBeaconOrTrackingUrl(url)) {
          let ext = "video";
          if (low.includes(".m3u8") || low.includes("/m3u8")) ext = "m3u8";
          else if (low.includes(".mpd")) ext = "mpd";
          else if (low.includes(".webm")) ext = "webm";
          else if (low.includes(".mp3") || low.includes(".m4a") || low.includes(".aac")) ext = "audio";
          else ext = "mp4";

          const initiator = details.initiator || details.documentUrl || "";
          recordSniffedStream(details.tabId, url, ext, 0, initiator, details.documentUrl || "");
        }
      },
      { urls: ["<all_urls>"] }
    );
  }
} catch (err) {
  console.debug("Savitar onBeforeRequest registration:", err);
}

// 2. Headers Received Listener (enriches with Content-Type & Content-Length)
try {
  if (chrome.webRequest && chrome.webRequest.onHeadersReceived) {
    chrome.webRequest.onHeadersReceived.addListener(
      (details) => {
        if (!details || details.tabId < 0) return;
        const url = cleanMediaUrl(details.url);
        if (!url || url.startsWith("chrome:") || url.startsWith("about:") || isRestrictedAdultUrl(url) || isChunkFragmentUrl(url) || isBeaconOrTrackingUrl(url)) return;

        let contentType = "";
        let contentLength = 0;
        if (details.responseHeaders) {
          for (const h of details.responseHeaders) {
            const name = (h.name || "").toLowerCase();
            if (name === "content-type") {
              contentType = (h.value || "").toLowerCase();
            } else if (name === "content-length") {
              contentLength = parseInt(h.value, 10) || 0;
            }
          }
        }

        const isMediaMime = (
          contentType.startsWith("video/") ||
          contentType.startsWith("audio/") ||
          contentType.includes("mpegurl") ||
          contentType.includes("dash+xml")
        );

        const low = url.toLowerCase();
        const isMediaExt = /\.(m3u8|mpd|mp4|webm|m4v|flv|mp3|m4a|aac|ogg|wav)(\?.*)?$/i.test(url) ||
          low.includes(".m3u8") || low.includes("/m3u8") ||
          low.includes(".mpd") || low.includes("/hls/") ||
          low.includes("/manifest") ||
          low.includes("googlevideo.com/videoplayback");

        if (isMediaExt || (isMediaMime && (contentType.includes("mpegurl") || contentType.includes("dash") || contentLength > 250000))) {
          let ext = "video";
          if (low.includes(".m3u8") || low.includes("/m3u8") || contentType.includes("mpegurl")) ext = "m3u8";
          else if (low.includes(".mpd") || contentType.includes("dash")) ext = "mpd";
          else if (low.includes(".webm") || contentType.includes("webm")) ext = "webm";
          else if (contentType.startsWith("audio/") || low.includes(".mp3") || low.includes(".m4a")) ext = "audio";
          else ext = "mp4";

          const initiator = details.initiator || details.documentUrl || "";
          recordSniffedStream(details.tabId, url, ext, contentLength, initiator, details.documentUrl || "");
        }
      },
      { urls: ["<all_urls>"] },
      ["responseHeaders"]
    );
  }
} catch (err) {
  console.debug("Savitar webRequest listener registration:", err);
}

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

async function findSavitarPort() {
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
    const active = await probeSinglePort(savedPort, 500);
    if (active) {
      cachedActivePort = active;
      lastCheckTime = now;
      return active;
    }
  }

  // 2. Fast parallel race across all loopback candidates
  try {
    const probePromises = DEFAULT_PORTS.map(p =>
      probeSinglePort(p, 900).then(port => {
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
  if (info.menuItemId === "savitar-download-media") {
    // Determine the most appropriate downloadable URL:
    // 1. If right-clicking a link (e.g. video thumbnail, sidebar recommendation, playlist item), use linkUrl
    // 2. If srcUrl is present and NOT an internal blob/data URL, use srcUrl
    // 3. Fall back to current page URL or active tab URL
    let targetUrl = null;
    if (info.linkUrl && !info.linkUrl.startsWith("blob:") && !info.linkUrl.startsWith("javascript:")) {
      targetUrl = info.linkUrl;
    } else if (info.srcUrl && !info.srcUrl.startsWith("blob:") && !info.srcUrl.startsWith("data:")) {
      targetUrl = info.srcUrl;
    } else {
      targetUrl = info.pageUrl || tab?.url;
    }

    if (isRestrictedAdultUrl(targetUrl) || isRestrictedAdultUrl(tab?.url)) {
      showNotification("Content Restricted", "Adult content downloads are disabled in Savitar.");
      return;
    }

    if (targetUrl) {
      await quickDownloadUrl(cleanMediaUrl(targetUrl));
    }
  }
});

// ── Protocol Deep-Link Handler ──────────────────────────────────────────────
async function launchSavitarProtocol(targetUrl = null, tabId = null) {
  const cleanUrl = targetUrl ? cleanMediaUrl(targetUrl) : null;
  const schemeUrl = cleanUrl
    ? `savitar://download?url=${encodeURIComponent(cleanUrl)}`
    : `savitar://open`;

  // 1. If tabId provided or can query active tab, dispatch to content script to invoke via hidden iframe / a tag
  let targetTabId = tabId;
  if (!targetTabId) {
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTab && activeTab.id) targetTabId = activeTab.id;
    } catch (_) {}
  }

  if (targetTabId) {
    try {
      const resp = await chrome.tabs.sendMessage(targetTabId, {
        type: "SAVITAR_LAUNCH_PROTOCOL",
        url: schemeUrl
      });
      if (resp && resp.ok) return true;
    } catch (_) {}

    // Fallback: update active tab directly (Chromium hands off to OS without leaving current page)
    try {
      await chrome.tabs.update(targetTabId, { url: schemeUrl });
      return true;
    } catch (_) {}
  }

  // Fallback: create temporary tab and remove shortly
  try {
    const newTab = await chrome.tabs.create({ url: schemeUrl, active: false });
    setTimeout(() => {
      try { chrome.tabs.remove(newTab.id); } catch (_) {}
    }, 1500);
    return true;
  } catch (_) {}

  return false;
}

// ── Quick Download Execution ────────────────────────────────────────────────
async function quickDownloadUrl(url, preferredQuality = "1080p") {
  if (isRestrictedAdultUrl(url)) {
    showNotification("Content Restricted", "Adult content downloads are disabled in Savitar.");
    return { ok: false, error: "RESTRICTED_ADULT_CONTENT" };
  }

  url = cleanMediaUrl(url);
  const port = await findSavitarPort();
  if (!port) {
    showNotification("🚀 Launching Savitar Desktop", "Opening Savitar to download your YouTube video...");
    await launchSavitarProtocol(url);
    return { ok: true, launched: true, message: "Savitar Desktop is launching..." };
  }

  // Sync preference with Savitar Desktop settings if available
  let activePref = preferredQuality || "1080p";
  try {
    const setRes = await fetch(`http://127.0.0.1:${port}/api/settings`);
    if (setRes.ok) {
      const sData = await setRes.json();
      if (sData && sData.preferred_quality) {
        activePref = sData.preferred_quality;
      }
    }
  } catch (_) {}

  try {
    // 1. Extract metadata
    const extractRes = await fetch(`http://127.0.0.1:${port}/api/extract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: url })
    });
    const data = await extractRes.json();
    if (!data.ok || !data.formats || !data.formats.length) {
      showNotification("Savitar Download", data.message || "No downloadable media stream found.");
      return { ok: false, error: data.message };
    }

    // 2. Select format matching preference (default 1080p with smart fallback, or UHD Max for photos)
    const formats = data.formats;
    const presets = formats.filter(f => f.kind === "preset");
    const candidates = presets.length ? presets : formats;
    let chosen = null;

    const isPhoto = (data.media_kind === "image") || candidates.some(f => f.media_kind === "image" || (f.label && f.label.toLowerCase().includes("photo")));
    const pq = (activePref || "1080p").toLowerCase().trim();

    if (isPhoto) {
      // For photos, always prioritize UHD Max Original Photo or highest resolution
      chosen = candidates.find(f => (f.label || "").toLowerCase().includes("uhd max") || (f.label || "").toLowerCase().includes("max resolution") || (f.label || "").toLowerCase().includes("original photo") || f.recommended);
      if (!chosen) chosen = candidates[0];
    } else if (pq === "audio") {
      chosen = candidates.find(f => f.audio_only || f.tier === "audio");
    } else if (pq === "max") {
      chosen = candidates.find(f => (f.label || "").toLowerCase().includes("max quality") || f.recommended);
      if (!chosen) {
        chosen = candidates.reduce((max, f) => ((f.height || 0) > (max.height || 0) ? f : max), candidates[0]);
      }
    } else {
      const targetH = parseInt(pq.replace("p", ""), 10) || 1080;
      // 1. Try exact match (e.g. 1080p)
      chosen = candidates.find(f => f.height === targetH && !f.audio_only);
      // 2. Try closest under targetH (e.g. 720p if no 1080p)
      if (!chosen) {
        const under = candidates.filter(f => (f.height || 0) > 0 && (f.height || 0) <= targetH && !f.audio_only);
        if (under.length) {
          chosen = under.reduce((max, f) => ((f.height || 0) > (max.height || 0) ? f : max), under[0]);
        }
      }
      // 3. Fallback to recommended or best available
      if (!chosen) {
        chosen = candidates.find(f => f.recommended && !f.audio_only) || candidates[0];
      }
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
      showNotification("⚡ Sent to Savitar!", `Queued: ${data.title.substring(0, 42)}... (${chosen.sublabel || chosen.label})`);
      return { ok: true, task_id: dlData.task_id, title: data.title };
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

// ── Fast HLS Master Manifest Parser ─────────────────────────────────────────
async function parseHlsMasterManifest(manifestUrl, referer = "") {
  if (!manifestUrl || typeof manifestUrl !== "string") return null;
  const tryFetch = async (ref) => {
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 2500);
      const headers = { "Accept": "*/*" };
      if (ref && !ref.startsWith("blob:") && !ref.startsWith("data:")) {
        headers["Referer"] = ref;
      }
      const res = await fetch(manifestUrl, { signal: ctrl.signal, headers: headers });
      clearTimeout(to);
      if (!res.ok) return null;
      return await res.text();
    } catch (_) {
      return null;
    }
  };

  try {
    let text = await tryFetch(referer);
    if (!text) {
      let originRef = "";
      try {
        const u = new URL(manifestUrl);
        originRef = `${u.protocol}//${u.host}/`;
      } catch (_) {}
      if (originRef && originRef !== referer) {
        text = await tryFetch(originRef);
      }
    }
    if (!text || (!text.includes("#EXT-X-STREAM-INF:") && !text.includes("#EXT-X-MEDIA:"))) return null;

    const lines = text.split("\n");
    const variants = [];
    const subtitles = [];
    const seenHeights = new Set();
    const seenSubs = new Set();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
        const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
        const nextLine = (lines[i + 1] || "").trim();
        if (resMatch && nextLine && !nextLine.startsWith("#")) {
          const h = parseInt(resMatch[2], 10);
          const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
          let subUrl = nextLine;
          try {
            subUrl = new URL(nextLine, manifestUrl).href;
          } catch (_) {}
          if (!seenHeights.has(h)) {
            seenHeights.add(h);
            variants.push({
              height: h,
              url: subUrl,
              bandwidth: bw
            });
          }
        }
      } else if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=SUBTITLES/i.test(line)) {
        const nameMatch = line.match(/NAME="([^"]+)"/i) || line.match(/NAME=([^,\s]+)/i);
        const langMatch = line.match(/LANGUAGE="([^"]+)"/i) || line.match(/LANGUAGE=([^,\s]+)/i);
        const uriMatch = line.match(/URI="([^"]+)"/i) || line.match(/URI=([^,\s]+)/i);
        if (uriMatch && uriMatch[1]) {
          let subUri = uriMatch[1];
          try {
            subUri = new URL(subUri, manifestUrl).href;
          } catch (_) {}
          if (!seenSubs.has(subUri)) {
            seenSubs.add(subUri);
            const subName = nameMatch ? nameMatch[1] : (langMatch ? langMatch[1] : "Subtitles");
            const subLang = langMatch ? langMatch[1] : "en";
            subtitles.push({
              name: subName,
              lang: subLang,
              url: subUri
            });
          }
        }
      }
    }
    return {
      variants: variants,
      subtitles: subtitles
    };
  } catch (_) {
    return null;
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
        const restricted = isRestrictedAdultUrl(request.url);
        return { ok: true, restricted: restricted };
      }

      case "GET_SNIFFED_STREAMS": {
        const tabId = (sender && sender.tab) ? sender.tab.id : request.tabId;
        const streams = (tabId && sniffedStreamsByTab.has(tabId))
          ? Array.from(sniffedStreamsByTab.get(tabId).values())
          : [];
        return { ok: true, streams: streams };
      }

      case "PARSE_HLS_MANIFEST": {
        const ref = request.referer || (sender && sender.tab ? sender.tab.url : "");
        const parsed = await parseHlsMasterManifest(request.url, ref);
        const variants = (parsed && parsed.variants) ? parsed.variants : [];
        const subtitles = (parsed && parsed.subtitles) ? parsed.subtitles : [];
        return {
          ok: Boolean(variants.length > 0 || subtitles.length > 0),
          variants: variants,
          subtitles: subtitles
        };
      }

      case "EXTRACT_URL": {
        if (isRestrictedAdultUrl(request.url)) {
          return { ok: false, error: "Content Restricted: Adult content downloads are disabled in Savitar." };
        }

        const cached = getCachedFormats(request.url);
        if (cached) return { ...cached, cached: true };

        const port = await findSavitarPort();
        if (!port) return { ok: false, error: "Savitar Desktop is offline. Please launch the app." };

        const isKnown = /youtube\.com|youtu\.be|instagram\.com|tiktok\.com|twitter\.com|x\.com|facebook\.com|reddit\.com|vimeo\.com|twitch\.tv|dailymotion\.com|bilibili\.com|rumble\.com|threads\.net|pinterest\.com|kick\.com/i.test(request.url);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), isKnown ? 12000 : 4500);

        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/extract`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: request.url }),
            signal: controller.signal
          });
          clearTimeout(timeoutId);
          const data = await res.json();
          if (data && data.ok) {
            setCachedFormats(request.url, data);
          }
          return data;
        } catch (fetchErr) {
          clearTimeout(timeoutId);
          return { ok: false, error: fetchErr.name === "AbortError" ? "TIMEOUT" : fetchErr.message };
        }
      }

      case "DISPATCH_DOWNLOAD": {
        if (
          isRestrictedAdultUrl(request.payload?.video_url) ||
          isRestrictedAdultUrl(request.payload?.direct_url) ||
          isRestrictedAdultUrl(request.payload?.page_url)
        ) {
          showNotification("Content Restricted", "Adult content downloads are disabled in Savitar.");
          return { ok: false, error: "Content Restricted: Adult content downloads are disabled in Savitar." };
        }

        const payload = { ...request.payload };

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

        // If direct_url is an HTTP/HTTPS media stream and video_url is a generic webpage (NOT a supported social platform),
        // point video_url to the media stream and preserve the webpage as page_url / referer
        if (payload.direct_url && (payload.direct_url.startsWith("http://") || payload.direct_url.startsWith("https://"))) {
          const isStream = /\.(m3u8|mpd|mp4|webm|m4v)(\?.*)?$/i.test(payload.direct_url) || payload.direct_url.includes("/m3u8");
          const isWebpage = payload.video_url && !/\.(m3u8|mpd|mp4|webm|m4v)(\?.*)?$/i.test(payload.video_url) && !payload.video_url.includes("/m3u8");
          const isKnownPlat = /youtube\.com|youtu\.be|instagram\.com|twitter\.com|x\.com|facebook\.com|reddit\.com|tiktok\.com/i.test(payload.video_url || "");
          if (isStream && isWebpage && !isKnownPlat) {
            payload.page_url = payload.page_url || payload.video_url;
            payload.video_url = payload.direct_url;
          }
        }

        // Prioritize exact embed/iframe referer or initiator for CDN access
        if (!payload.cdn_referer) {
          payload.cdn_referer = payload.initiator || payload.documentUrl || payload.iframe_url || payload.page_url || "";
        }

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

        const port = await findSavitarPort();
        if (!port) {
          showNotification("🚀 Launching Savitar Desktop", "Opening Savitar to download your YouTube video...");
          const launchTarget = payload.video_url || payload.page_url;
          await launchSavitarProtocol(launchTarget);
          return { ok: true, launched: true, message: "Savitar Desktop is launching..." };
        }

        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/download`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          });
          const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
          if (res.ok && data.ok) {
            showNotification("⚡ Sent to Savitar!", `Queued: ${(payload.title || "Video").substring(0, 40)}...`);
            return data;
          } else {
            const errMsg = data.message || data.error || (data.detail ? JSON.stringify(data.detail) : `HTTP ${res.status}`);
            showNotification("❌ Savitar Error", errMsg);
            return { ok: false, error: errMsg };
          }
        } catch (fetchErr) {
          showNotification("❌ Savitar Error", "Failed to connect to Savitar Desktop backend.");
          return { ok: false, error: fetchErr.message };
        }
      }

      case "QUICK_DOWNLOAD": {
        return await quickDownloadUrl(request.url, request.quality);
      }

      case "LAUNCH_SAVITAR_APP": {
        const launched = await launchSavitarProtocol(request.url || null);
        return { ok: true, launched: launched, message: "Savitar Desktop is launching..." };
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
