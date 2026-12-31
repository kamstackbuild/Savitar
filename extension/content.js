/**
 * Savitar Video Grabber - Content Script
 * Injects the IDM-style draggable floating video grabber onto active players.
 * Features 0ms instant analysis via in-page stream sniffing and proactive pre-warming.
 */

(function () {
  const Shared = globalThis.SavitarShared;
  if (!Shared) return;
  const { cleanMediaUrl, isRestrictedAdultUrl, isHttpUrl } = Shared;
  const PLATFORM = Shared.platformOf(window.location.href);
  const IS_YOUTUBE = PLATFORM === "youtube";

  // Strictly block injection on adult websites
  if (isRestrictedAdultUrl(window.location.href)) return;
  if (Shared.isRatedAdultDocument(document)) {
    if (window === window.top) chrome.runtime.sendMessage({ type: "REPORT_ADULT_PAGE" }).catch(() => {});
    return;
  }

  if (window.__savitar_grabber_injected) return;
  window.__savitar_grabber_injected = true;

  // ── Universal In-Page Manifest Bridge (Active in BOTH top frame & all nested iframes) ──
  window.addEventListener("message", (e) => {
    if (
      e.source === window &&
      e.data &&
      e.data.source === "savitar_inpage_universal" &&
      e.data.type === "SAVITAR_INPAGE_MANIFEST" &&
      e.data.payload &&
      e.data.payload.url
    ) {
      try {
        chrome.runtime.sendMessage({
          type: "REPORT_INPAGE_MANIFEST",
          payload: e.data.payload
        }).catch(() => {});
      } catch (_) {}
    }
  });

  window.postMessage({ source: "savitar_content", type: "REQ_MANIFESTS" }, "*");

  function findInPageSubtitles() {
    const subs = [];
    const seenUrls = new Set();
    try {
      const tracks = document.querySelectorAll("track");
      tracks.forEach(t => {
        const src = t.src || t.getAttribute("src");
        if (!src) return;
        let fullUrl = src;
        try {
          fullUrl = new URL(src, window.location.href).href;
        } catch (_) {}
        if (seenUrls.has(fullUrl)) return;
        seenUrls.add(fullUrl);

        const label = t.label || t.getAttribute("label") || t.srclang || t.getAttribute("srclang") || "Subtitles";
        const lang = t.srclang || t.getAttribute("srclang") || "en";
        subs.push({
          name: label,
          lang: lang,
          url: fullUrl
        });
      });
    } catch (_) {}
    return subs;
  }

  // ── Describing players to the background worker ────────────────────────────
  // The worker holds the one list of streams per tab; pages only add to it.
  const lastReports = new Map();

  async function reportMedia(payload, force = false) {
    const id = payload.embedUrl || payload.url || "blob";
    const fingerprint = JSON.stringify(payload);
    if (!force && lastReports.get(id) === fingerprint) return true;
    try {
      const res = await chrome.runtime.sendMessage({ type: "REPORT_MEDIA", payload });
      if (res && res.ok) lastReports.set(id, fingerprint);
      return Boolean(res && res.ok);
    } catch (_) {
      return false;
    }
  }

  function httpSourceOf(video) {
    if (!video) return "";
    const src = video.currentSrc || video.src || (video.querySelector("source[src]") || {}).src || "";
    return isHttpUrl(src) ? cleanMediaUrl(src) : "";
  }

  function reportVideo(video, isPlaying) {
    return reportMedia({
      url: httpSourceOf(video),
      height: video.videoHeight || 0,
      duration: Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration) : 0,
      poster: video.poster || "",
      title: document.title,
      subtitles: findInPageSubtitles(),
      playing: isPlaying ? true : undefined
    }, isPlaying);
  }

  // Requests made while the worker was not listening (page opened before the extension,
  // or answered by the site's own service worker) still show up in the page's timings.
  let resourcesSince = 0;
  function reportLoadedResources() {
    try {
      const seen = new Set();
      const entries = performance.getEntriesByType("resource").filter(e => e.startTime >= resourcesSince);
      for (let i = entries.length - 1; i >= 0 && seen.size < 5; i--) {
        const url = cleanMediaUrl(entries[i].name || "");
        if (seen.has(url) || !Shared.isMediaUrl(url)) continue;
        seen.add(url);
        reportMedia({ url, guessed: true });
      }
    } catch (_) {}
  }

  // Web-component players keep their <video> inside a shadow root, out of reach of
  // querySelectorAll and of media events caught on the document.
  const watchedRoots = new WeakSet();
  let onMediaEvent = () => {}; // set below, differently for the page and for player frames
  function shadowRootOf(el) {
    try {
      return el.shadowRoot || (chrome.dom && chrome.dom.openOrClosedShadowRoot(el)) || null;
    } catch (_) {
      return null;
    }
  }

  function collectVideos(root = document, depth = 0) {
    const videos = Array.from(root.querySelectorAll("video"));
    if (depth >= 5) return videos;
    for (const el of root.querySelectorAll("*")) {
      const inner = el.localName.includes("-") ? shadowRootOf(el) : null;
      if (!inner) continue;
      const found = collectVideos(inner, depth + 1);
      if (found.length && !watchedRoots.has(inner)) {
        watchedRoots.add(inner);
        ["loadedmetadata", "durationchange", "playing"].forEach(type => {
          inner.addEventListener(type, e => onMediaEvent(e), { capture: true, passive: true });
        });
      }
      videos.push(...found);
    }
    return videos;
  }

  function genuineVideos() {
    return collectVideos().filter(isGenuineMediaVideo);
  }

  /** The element that stands for a shadowed video in the page itself, for closest() lookups. */
  function lightElementOf(video) {
    let el = video;
    for (let root = el.getRootNode(); root instanceof ShadowRoot; root = el.getRootNode()) el = root.host;
    return el;
  }

  /** The video the user means: hovered or playing, else the largest one on screen. */
  function pickVideo(preferred = null) {
    if (preferred && preferred.isConnected && isGenuineMediaVideo(preferred)) return preferred;
    const area = v => {
      const r = v.getBoundingClientRect();
      return r.width * r.height;
    };
    const videos = genuineVideos();
    const playing = videos.filter(v => !v.paused && !v.ended && v.readyState >= 2);
    return (playing.length ? playing : videos).sort((a, b) => area(b) - area(a))[0] || null;
  }

  const isTopFrame = (window === window.top);

  if (!isTopFrame) {
    // ── IFRAME DETECTOR / PROBE ──────────────────────────────────────────────
    // Inside player iframes, NEVER inject DOM elements. Describe the player to the
    // background worker, and tell the top window which iframe holds it.
    const embedUrl = Shared.canonicalEmbedUrl(window.location.href);
    let announced = false;

    const announce = () => {
      if (announced) return;
      announced = true;
      try {
        window.top.postMessage({ source: "savitar_iframe_probe", type: "SAVITAR_IFRAME_VIDEO_READY" }, "*");
      } catch (_) {}
    };

    const probeFrame = async (playingVideo) => {
      if (window.innerWidth < 200 || window.innerHeight < 110) return;
      if (embedUrl) {
        const ok = await reportMedia({
          embedUrl,
          title: document.title,
          playing: playingVideo ? true : undefined
        }, Boolean(playingVideo));
        if (ok) announce();
        return;
      }
      const video = playingVideo || pickVideo();
      if (!video) return;
      announce();
      await reportVideo(video, playingVideo === video);
      reportLoadedResources();
    };

    onMediaEvent = (e) => {
      if (e.target && e.target.tagName === "VIDEO" && isGenuineMediaVideo(e.target)) {
        probeFrame(e.type === "playing" ? e.target : null);
      }
    };
    ["loadedmetadata", "durationchange", "playing", "resize"].forEach(type => {
      document.addEventListener(type, onMediaEvent, { capture: true, passive: true });
    });
    probeFrame(null);
    // Players that build themselves late or after a click
    let probesLeft = 40;
    const probeInterval = setInterval(() => {
      if (announced || --probesLeft <= 0) clearInterval(probeInterval);
      else probeFrame(null);
    }, 1500);

    return; // Exit early for iframe!
  }

  // ── TOP-WINDOW HOST STATE & UI ─────────────────────────────────────────────
  let activeVideoEl = null;
  let activePlayerContainer = null;
  let activeIframeEl = null;
  let cachedFormatsUrl = null;
  let cachedFormatsData = null;
  let inpageYtData = null;
  let userCustomPos = null;
  let justDragged = false;
  let lastKnownUrl = window.location.href;
  let prewarmUrl = null;
  let renderedKey = "";
  let pageExtraction = null; // { url, state: "loading" | "failed", message }
  const inspectedStreams = new Set();
  let overlayEnabled = true;
  let hiddenOnThisSite = false;
  let miniModeEnabled = false;
  let dismissedForUrl = null;
  let userPlayerOffset = null; // Relative { dx, dy } from player's top-left corner (remembered per-site like IDM!)
  const currentHostKey = (window.location.hostname || "").toLowerCase().replace(/^www\./, "");

  function isFullscreenActive() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement);
  }

  function isBarSuppressed() {
    if (!overlayEnabled || hiddenOnThisSite || isFullscreenActive()) return true;
    if (dismissedForUrl && isSameVideoUrl(dismissedForUrl, window.location.href)) return true;
    return false;
  }

  function applyMiniModeUI() {
    if (!anchor) return;
    if (miniModeEnabled) {
      anchor.classList.add("savitar-mini");
    } else {
      anchor.classList.remove("savitar-mini");
    }
  }

  // Sync visibility, mini-mode, and remembered per-site drag offset from chrome.storage.local
  try {
    chrome.storage.local.get(["show_overlay", "savitar_hidden_hosts", "savitar_mini_mode", "savitar_custom_offsets"], (res) => {
      if (res && typeof res.show_overlay === "boolean") {
        overlayEnabled = res.show_overlay;
      }
      if (res && Array.isArray(res.savitar_hidden_hosts)) {
        hiddenOnThisSite = res.savitar_hidden_hosts.includes(currentHostKey);
      }
      if (res && typeof res.savitar_mini_mode === "boolean") {
        miniModeEnabled = res.savitar_mini_mode;
        applyMiniModeUI();
      }
      if (res && res.savitar_custom_offsets && currentHostKey && res.savitar_custom_offsets[currentHostKey]) {
        userPlayerOffset = res.savitar_custom_offsets[currentHostKey];
      }
      if (isBarSuppressed()) {
        hideAnchor(true);
      }
    });
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (changes.show_overlay && typeof changes.show_overlay.newValue === "boolean") {
        overlayEnabled = changes.show_overlay.newValue;
      }
      if (changes.savitar_hidden_hosts) {
        const list = Array.isArray(changes.savitar_hidden_hosts.newValue) ? changes.savitar_hidden_hosts.newValue : [];
        hiddenOnThisSite = list.includes(currentHostKey);
      }
      if (changes.savitar_mini_mode && typeof changes.savitar_mini_mode.newValue === "boolean") {
        miniModeEnabled = changes.savitar_mini_mode.newValue;
        applyMiniModeUI();
        if (anchor && anchor.classList.contains("savitar-visible")) positionAnchor();
      }
      if (isBarSuppressed()) {
        hideAnchor(true);
      } else if (cachedFormatsData) {
        positionAnchor();
        showAnchor();
      }
    });
  } catch (_) {}

  // ── Trusted Types Safe HTML Setter (YouTube & Strict CSP Support) ─────────
  let ttPolicy = null;
  try {
    if (window.trustedTypes && typeof window.trustedTypes.createPolicy === "function") {
      try {
        ttPolicy = window.trustedTypes.createPolicy("default", { createHTML: (s) => s });
      } catch (_) {
        try {
          ttPolicy = window.trustedTypes.createPolicy("savitar_tt", { createHTML: (s) => s });
        } catch (_) {}
      }
    }
  } catch (_) {}

  function safeSetInnerHTML(el, htmlString) {
    if (!el) return;
    if (ttPolicy) {
      try {
        el.innerHTML = ttPolicy.createHTML(htmlString);
        return;
      } catch (_) {}
    }
    try {
      el.innerHTML = htmlString;
    } catch (_) {
      try {
        const parser = new DOMParser();
        const doc = parser.parseFromString(htmlString, "text/html");
        el.textContent = "";
        while (doc.body.firstChild) {
          el.appendChild(doc.body.firstChild);
        }
      } catch (err) {
        console.error("Savitar safeSetInnerHTML error:", err);
      }
    }
  }

  // ── Build DOM Elements inside Isolated Shadow DOM (100% Immune to Website CSS) ──
  // Appended directly to document.documentElement so NO site wrapper div sits above it.
  const shadowHost = document.createElement("div");
  shadowHost.id = "savitar-shadow-host";
  shadowHost.style.cssText = [
    "all: initial !important",
    "position: absolute !important",
    "top: 0 !important",
    "left: 0 !important",
    "width: 0 !important",
    "height: 0 !important",
    "margin: 0 !important",
    "padding: 0 !important",
    "border: 0 !important",
    "z-index: 2147483647 !important",
    "pointer-events: none !important",
    "display: block !important",
    "overflow: visible !important"
  ].join("; ");

  const shadowRoot = shadowHost.attachShadow({ mode: "open" });

  const shadowStyle = document.createElement("style");
  shadowStyle.textContent = `
    :host {
      all: initial !important;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif !important;
    }
    *, *::before, *::after {
      box-sizing: border-box !important;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif !important;
    }
    #savitar-floating-anchor {
      position: absolute;
      margin: 0 !important;
      padding: 0 !important;
      top: 12px;
      left: 12px;
      z-index: 2147483647 !important;
      user-select: none !important;
      display: none !important;
      opacity: 0 !important;
      transform: translateY(-3px);
      transition: opacity 0.16s ease, transform 0.16s ease;
      pointer-events: auto !important;
      touch-action: none;
      line-height: 1 !important;
    }
    #savitar-floating-anchor.savitar-visible {
      display: inline-flex !important;
      visibility: visible !important;
      opacity: 0.96 !important;
      transform: translateY(0) !important;
    }
    #savitar-floating-anchor.savitar-visible:hover {
      opacity: 1 !important;
    }
    #savitar-floating-anchor.savitar-dragging {
      cursor: grabbing !important;
      transition: none !important;
    }
    .savitar-pill-wrap {
      display: inline-flex !important;
      align-items: center !important;
      height: 26px !important;
      min-height: 26px !important;
      max-height: 26px !important;
      margin: 0 !important;
      padding: 0 !important;
      background: rgba(13, 17, 23, 0.94) !important;
      backdrop-filter: blur(10px) !important;
      -webkit-backdrop-filter: blur(10px) !important;
      border: 1px solid rgba(0, 229, 255, 0.5) !important;
      border-radius: 6px !important;
      box-shadow: 0 3px 12px rgba(0, 0, 0, 0.55), 0 0 8px rgba(0, 229, 255, 0.14) !important;
      transition: border-color 0.14s ease, box-shadow 0.14s ease !important;
      overflow: hidden !important;
    }
    .savitar-pill-wrap:hover {
      background: rgba(15, 23, 42, 0.98) !important;
      border-color: rgba(0, 229, 255, 0.85) !important;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.65), 0 0 10px rgba(0, 229, 255, 0.25) !important;
    }
    .savitar-pill-btn {
      display: inline-flex !important;
      align-items: center !important;
      gap: 5px !important;
      height: 26px !important;
      min-height: 26px !important;
      max-height: 26px !important;
      padding: 0 7px 0 5px !important;
      margin: 0 !important;
      background: transparent !important;
      border: none !important;
      outline: none !important;
      color: #f1f5f9 !important;
      font-size: 11px !important;
      font-weight: 600 !important;
      letter-spacing: 0.01em !important;
      line-height: 1 !important;
      white-space: nowrap !important;
      cursor: grab !important;
      user-select: none !important;
      touch-action: none !important;
      box-shadow: none !important;
    }
    .savitar-drag-handle {
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      cursor: grab !important;
      color: #64748b !important;
      font-size: 11px !important;
      line-height: 1 !important;
      padding: 0 2px !important;
      letter-spacing: -1.5px !important;
    }
    .savitar-pill-btn:hover .savitar-drag-handle {
      color: #00e5ff !important;
    }
    .savitar-pill-play {
      color: #00e5ff !important;
      font-size: 9px !important;
      line-height: 1 !important;
      display: inline-flex !important;
      align-items: center !important;
    }
    .savitar-pill-text {
      color: #f1f5f9 !important;
      font-size: 11px !important;
      font-weight: 600 !important;
      line-height: 1 !important;
    }
    #savitar-floating-anchor.savitar-mini .savitar-pill-text,
    #savitar-floating-anchor.savitar-mini .savitar-drag-handle {
      display: none !important;
    }
    #savitar-floating-anchor.savitar-mini .savitar-pill-btn {
      padding: 0 6px !important;
      gap: 4px !important;
    }
    .savitar-pill-arrow {
      width: 10px !important;
      height: 10px !important;
      margin-left: 1px !important;
      transition: transform 0.14s ease !important;
      color: #94a3b8 !important;
      flex-shrink: 0 !important;
    }
    .savitar-pill-btn.savitar-open .savitar-pill-arrow {
      transform: rotate(180deg) !important;
    }
    .savitar-pill-close {
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      width: 24px !important;
      min-width: 24px !important;
      max-width: 24px !important;
      height: 26px !important;
      min-height: 26px !important;
      max-height: 26px !important;
      padding: 0 !important;
      margin: 0 !important;
      background: transparent !important;
      border: none !important;
      border-left: 1px solid rgba(255, 255, 255, 0.12) !important;
      outline: none !important;
      color: #94a3b8 !important;
      font-size: 14px !important;
      font-weight: 500 !important;
      line-height: 1 !important;
      cursor: pointer !important;
      box-shadow: none !important;
      transition: color 0.12s ease, background 0.12s ease !important;
    }
    .savitar-pill-close:hover {
      color: #ffffff !important;
      background: rgba(239, 68, 68, 0.32) !important;
    }
    .savitar-pill-close:active {
      background: rgba(239, 68, 68, 0.5) !important;
    }
    .savitar-dropdown-menu {
      position: absolute !important;
      top: calc(100% + 5px);
      right: 0;
      width: 244px !important;
      background: rgba(13, 17, 23, 0.97) !important;
      backdrop-filter: blur(16px) !important;
      -webkit-backdrop-filter: blur(16px) !important;
      border: 1px solid rgba(255, 255, 255, 0.12) !important;
      border-radius: 9px !important;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.8), 0 0 1px 1px rgba(0, 229, 255, 0.25) !important;
      padding: 4px !important;
      z-index: 2147483647 !important;
      display: none !important;
    }
    .savitar-dropdown-menu.savitar-open {
      display: block !important;
    }
    .savitar-dropdown-menu.savitar-dropdown-up {
      top: auto !important;
      bottom: calc(100% + 5px) !important;
    }
    .savitar-dropdown-menu.savitar-dropdown-left {
      right: auto !important;
      left: 0 !important;
    }
    .savitar-menu-item {
      display: flex !important;
      align-items: center !important;
      justify-content: space-between !important;
      width: 100% !important;
      min-height: 28px !important;
      padding: 6px 8px !important;
      margin: 0 !important;
      background: transparent !important;
      border: none !important;
      outline: none !important;
      border-radius: 6px !important;
      color: #e2e8f0 !important;
      font-size: 11px !important;
      font-weight: 500 !important;
      cursor: pointer !important;
      text-align: left !important;
      line-height: 1.2 !important;
      box-shadow: none !important;
      transition: background 0.12s ease !important;
    }
    .savitar-menu-item:hover {
      background: rgba(0, 229, 255, 0.16) !important;
      color: #ffffff !important;
    }
    .savitar-menu-left {
      display: flex !important;
      align-items: center !important;
      gap: 7px !important;
    }
    .savitar-badge-res {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace !important;
      font-weight: 700 !important;
      font-size: 10px !important;
      color: #00e5ff !important;
      min-width: 34px !important;
    }
    .savitar-badge-audio {
      color: #c084fc !important;
    }
    .savitar-size {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace !important;
      color: #94a3b8 !important;
      font-size: 10px !important;
    }
    .savitar-divider {
      height: 1px !important;
      background: rgba(255, 255, 255, 0.08) !important;
      margin: 3px 0 !important;
    }
    .savitar-hide-site-btn {
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      gap: 5px !important;
      width: 100% !important;
      height: 26px !important;
      padding: 0 8px !important;
      margin: 0 !important;
      background: transparent !important;
      border: none !important;
      outline: none !important;
      border-radius: 6px !important;
      color: #94a3b8 !important;
      font-size: 10.5px !important;
      font-weight: 500 !important;
      cursor: pointer !important;
      box-shadow: none !important;
      transition: background 0.12s ease, color 0.12s ease !important;
    }
    .savitar-hide-site-btn:hover {
      background: rgba(239, 68, 68, 0.16) !important;
      color: #fca5a5 !important;
    }
    .savitar-drm-banner {
      padding: 8px 10px !important;
      font-size: 11px !important;
      line-height: 1.4 !important;
      color: #fbbf24 !important;
      background: rgba(245, 158, 11, 0.08) !important;
      border: 1px solid rgba(245, 158, 11, 0.25) !important;
      border-radius: 7px !important;
      margin: 3px !important;
    }
    #savitar-inpage-toast {
      position: fixed !important;
      bottom: 20px !important;
      right: 20px !important;
      z-index: 2147483647 !important;
      display: flex !important;
      align-items: center !important;
      gap: 9px !important;
      padding: 9px 14px !important;
      background: rgba(13, 17, 23, 0.96) !important;
      backdrop-filter: blur(14px) !important;
      -webkit-backdrop-filter: blur(14px) !important;
      border: 1px solid rgba(0, 229, 255, 0.45) !important;
      border-radius: 10px !important;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.6) !important;
      color: #ffffff !important;
      font-size: 12px !important;
      transform: translateY(36px);
      opacity: 0;
      pointer-events: none !important;
      transition: all 0.22s cubic-bezier(0.16, 1, 0.3, 1);
    }
    #savitar-inpage-toast.savitar-toast-active {
      transform: translateY(0) !important;
      opacity: 1 !important;
    }
    .savitar-toast-icon {
      width: 18px !important;
      height: 18px !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      border-radius: 5px !important;
      background: #00e5ff !important;
      color: #0b0e14 !important;
      font-weight: 800 !important;
      font-size: 11px !important;
      flex-shrink: 0 !important;
    }
    .savitar-notice {
      padding: 8px 10px;
      font-size: 11px;
      line-height: 1.4;
      color: #94a3b8;
    }
    .savitar-notice-action {
      justify-content: center !important;
      color: #00e5ff !important;
      font-weight: 700 !important;
    }
    .savitar-toast-title {
      font-weight: 700 !important;
      font-size: 11.5px !important;
      color: #ffffff !important;
      line-height: 1.25 !important;
    }
    .savitar-toast-desc {
      font-size: 10.5px !important;
      color: #94a3b8 !important;
      line-height: 1.3 !important;
    }
    .savitar-dropdown-menu *::-webkit-scrollbar {
      width: 4px;
    }
    .savitar-dropdown-menu *::-webkit-scrollbar-thumb {
      background: rgba(0, 229, 255, 0.35);
      border-radius: 4px;
    }
  `;
  shadowRoot.appendChild(shadowStyle);

  const anchor = document.createElement("div");
  anchor.id = "savitar-floating-anchor";

  const pillBtn = document.createElement("button");
  pillBtn.type = "button";
  pillBtn.className = "savitar-pill-btn";
  pillBtn.id = "savitar-pill-trigger";
  pillBtn.title = "Download this video with Savitar";

  const dragHandle = document.createElement("span");
  dragHandle.className = "savitar-drag-handle";
  dragHandle.id = "savitar-drag-handle";
  dragHandle.title = "Drag to reposition (Double-click to reset)";
  dragHandle.textContent = "⋮⋮";

  const pillPlay = document.createElement("span");
  pillPlay.className = "savitar-pill-play";
  pillPlay.textContent = "▶";

  const pillText = document.createElement("span");
  pillText.className = "savitar-pill-text";
  pillText.id = "savitar-pill-text";
  pillText.textContent = "Download this video";

  const pillSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  pillSvg.setAttribute("class", "savitar-pill-arrow");
  pillSvg.setAttribute("viewBox", "0 0 24 24");
  pillSvg.setAttribute("fill", "none");
  pillSvg.setAttribute("stroke", "currentColor");
  const pathEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
  pathEl.setAttribute("stroke-linecap", "round");
  pathEl.setAttribute("stroke-linejoin", "round");
  pathEl.setAttribute("stroke-width", "2.5");
  pathEl.setAttribute("d", "M19 9l-7 7-7-7");
  pillSvg.appendChild(pathEl);

  pillBtn.appendChild(dragHandle);
  pillBtn.appendChild(pillPlay);
  pillBtn.appendChild(pillText);
  pillBtn.appendChild(pillSvg);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "savitar-pill-close";
  closeBtn.id = "savitar-pill-close";
  closeBtn.title = "Close bar for this video";
  closeBtn.setAttribute("aria-label", "Close Savitar bar");
  closeBtn.textContent = "×";

  const pillWrap = document.createElement("div");
  pillWrap.className = "savitar-pill-wrap";
  pillWrap.appendChild(pillBtn);
  pillWrap.appendChild(closeBtn);

  const dropdownMenu = document.createElement("div");
  dropdownMenu.className = "savitar-dropdown-menu";
  dropdownMenu.id = "savitar-dropdown-menu";

  const menuContent = document.createElement("div");
  menuContent.id = "savitar-menu-content";
  const probeDiv = document.createElement("div");
  probeDiv.style.cssText = "padding: 8px 10px; font-size: 11px; color: #94a3b8; text-align: center;";
  probeDiv.textContent = "▶ Probing streams...";
  menuContent.appendChild(probeDiv);
  dropdownMenu.appendChild(menuContent);

  anchor.appendChild(pillWrap);
  anchor.appendChild(dropdownMenu);
  shadowRoot.appendChild(anchor);

  const pillTrigger = pillBtn;

  // Close (×) button: never triggers drag or opens dropdown; hides bar cleanly for current video
  ["pointerdown", "mousedown", "mouseup", "touchstart", "touchend", "dblclick"].forEach(evt => {
    closeBtn.addEventListener(evt, (e) => {
      e.stopPropagation();
    });
  });
  closeBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    dismissedForUrl = window.location.href;
    closeDropdown();
    hideAnchor(true);
    showInpageToast("Savitar Bar Closed", "Click the Savitar extension icon anytime to show it again.");
  });

  // In-page Toast Notification Container (inside same isolated Shadow Root)
  const toast = document.createElement("div");
  toast.id = "savitar-inpage-toast";

  const toastIcon = document.createElement("div");
  toastIcon.className = "savitar-toast-icon";
  toastIcon.textContent = "✓";

  const toastBody = document.createElement("div");
  const toastTitle = document.createElement("div");
  toastTitle.className = "savitar-toast-title";
  toastTitle.id = "savitar-toast-title";
  toastTitle.textContent = "Dispatched to Savitar!";

  const toastDesc = document.createElement("div");
  toastDesc.className = "savitar-toast-desc";
  toastDesc.id = "savitar-toast-desc";
  toastDesc.textContent = "Queued in 16-thread turbo engine.";

  toastBody.appendChild(toastTitle);
  toastBody.appendChild(toastDesc);
  toast.appendChild(toastIcon);
  toast.appendChild(toastBody);
  shadowRoot.appendChild(toast);

  (document.documentElement || document.body).appendChild(shadowHost);

  function isEventInsideSavitar(e) {
    if (!e) return false;
    if (e.target === shadowHost || e.target === anchor) return true;
    try {
      if (typeof e.composedPath === "function") {
        const path = e.composedPath();
        return path.includes(shadowHost) || path.includes(anchor) || path.includes(toast);
      }
    } catch (_) {}
    return false;
  }

  // ── Bulletproof Ad Shield & Click Isolation (IDM Style) ───────────────────
  // Stop events from bubbling out of the Shadow DOM host to the page (paired with
  // document_start MAIN-world capture shield in inpage_universal.js).
  const stopBubbling = (e) => {
    e.stopPropagation();
  };

  ["click", "dblclick", "auxclick", "pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "contextmenu"].forEach(type => {
    anchor.addEventListener(type, stopBubbling);
    toast.addEventListener(type, stopBubbling);
    shadowHost.addEventListener(type, stopBubbling);
  });

  function openDropdown() {
    if (dropdownMenu) dropdownMenu.classList.add("savitar-open");
    if (pillTrigger) pillTrigger.classList.add("savitar-open");
    loadFormatsForCurrentVideo();
  }

  function closeDropdown() {
    if (dropdownMenu) dropdownMenu.classList.remove("savitar-open");
    if (pillTrigger) pillTrigger.classList.remove("savitar-open");
  }

  function ensureAnchorInDOM() {
    if (!shadowHost) return;
    const targetParent = document.documentElement || document.body;
    if (!targetParent) return;
    if (shadowHost.parentElement !== targetParent) {
      try {
        targetParent.appendChild(shadowHost);
      } catch (_) {}
    }
  }

  function showAnchor() {
    if (isBarSuppressed()) return;
    ensureAnchorInDOM();
    if (anchor) anchor.classList.add("savitar-visible");
  }

  function hideAnchor(force = false) {
    if (!force && dropdownMenu && dropdownMenu.classList.contains("savitar-open")) return;
    if (anchor) {
      anchor.classList.remove("savitar-visible");
      closeDropdown();
    }
  }

  function isSameVideoUrl(url1, url2) {
    return Shared.isSameVideoPage(url1, url2);
  }

  function resetOnVideoTransition(newUrl) {
    const samePage = isSameVideoUrl(newUrl, lastKnownUrl);
    lastKnownUrl = newUrl;
    if (samePage) return;
    dismissedForUrl = null;
    closeDropdown();
    hideAnchor(true);
    cachedFormatsUrl = null;
    cachedFormatsData = null;
    renderedKey = "";
    pageExtraction = null;
    inpageYtData = null;
    prewarmUrl = null;
    lastReports.clear();
    inspectedStreams.clear();
    // The next video's playlist may have been requested just before the address changed
    resourcesSince = Math.max(0, performance.now() - 3000);
    renderNotice("Looking for the video on this page…");
    scheduleRefresh(250);
  }

  let toastTimer = null;
  function showInpageToast(title, desc, durationMs = 3200) {
    toastTitle.textContent = title;
    toastDesc.textContent = desc;
    toast.classList.add("savitar-toast-active");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("savitar-toast-active"), durationMs);
  }

  // ── Whole-Pill Drag & Reposition Handlers ─────────────────────────────────
  let isDragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let anchorStartLeft = 0;
  let anchorStartTop = 0;
  let hasMoved = false;

  function updateDropdownOrientation(left, top) {
    if (!dropdownMenu) return;
    const isBottomHalf = top > window.innerHeight * 0.55;
    const isLeftEdge = left < 280;

    if (isBottomHalf) {
      dropdownMenu.classList.add("savitar-dropdown-up");
    } else {
      dropdownMenu.classList.remove("savitar-dropdown-up");
    }

    if (isLeftEdge) {
      dropdownMenu.classList.add("savitar-dropdown-left");
    } else {
      dropdownMenu.classList.remove("savitar-dropdown-left");
    }
  }

  function applyCustomPosition(docLeft, docTop) {
    const barW = anchor.offsetWidth || 185;
    const barH = anchor.offsetHeight || 26;
    const docW = Math.max(window.innerWidth, document.documentElement.scrollWidth || 0);
    const docH = Math.max(window.innerHeight, document.documentElement.scrollHeight || 0);

    const clampedLeft = Math.max(8, Math.min(Math.max(8, docW - barW - 8), docLeft));
    const clampedTop = Math.max(8, Math.min(Math.max(8, docH - barH - 8), docTop));

    anchor.style.position = "absolute";
    anchor.style.left = `${clampedLeft}px`;
    anchor.style.top = `${clampedTop}px`;
    anchor.style.right = "auto";
    anchor.style.bottom = "auto";

    updateDropdownOrientation(clampedLeft - window.scrollX, clampedTop - window.scrollY);
  }

  // Drag anywhere on the pill trigger button
  pillTrigger.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    isDragging = false;
    hasMoved = false;
    justDragged = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;

    const rect = anchor.getBoundingClientRect();
    anchorStartLeft = rect.left + window.scrollX;
    anchorStartTop = rect.top + window.scrollY;

    try {
      pillTrigger.setPointerCapture(e.pointerId);
    } catch (_) {}
    e.stopPropagation();
  });

  pillTrigger.addEventListener("pointermove", (e) => {
    if (!pillTrigger.hasPointerCapture(e.pointerId)) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;

    if (!hasMoved && (Math.abs(dx) > 5 || Math.abs(dy) > 5)) {
      hasMoved = true;
      isDragging = true;
      anchor.classList.add("savitar-dragging");
    }

    if (isDragging) {
      e.stopPropagation();
      e.preventDefault();
      applyCustomPosition(anchorStartLeft + dx, anchorStartTop + dy);
    }
  });

  pillTrigger.addEventListener("pointerup", (e) => {
    try {
      pillTrigger.releasePointerCapture(e.pointerId);
    } catch (_) {}

    anchor.classList.remove("savitar-dragging");

    if (hasMoved || isDragging) {
      justDragged = true;
      setTimeout(() => { justDragged = false; }, 250);
      const rect = anchor.getBoundingClientRect();
      const docLeft = rect.left + window.scrollX;
      const docTop = rect.top + window.scrollY;
      // Remember offset relative to active player so it STILL stays glued to the player on scroll & reload (IDM style!)
      const pEl = activeIframeEl || activePlayerContainer || findActivePlayerElement();
      if (pEl && pEl.isConnected) {
        const pRect = pEl.getBoundingClientRect();
        userPlayerOffset = {
          dx: Math.round(docLeft - (pRect.left + window.scrollX)),
          dy: Math.round(docTop - (pRect.top + window.scrollY))
        };
        userCustomPos = null;
        try {
          chrome.storage.local.get(["savitar_custom_offsets"], (res) => {
            const map = (res && res.savitar_custom_offsets && typeof res.savitar_custom_offsets === "object") ? { ...res.savitar_custom_offsets } : {};
            if (currentHostKey) {
              map[currentHostKey] = userPlayerOffset;
              chrome.storage.local.set({ savitar_custom_offsets: map });
            }
          });
        } catch (_) {}
      } else {
        userCustomPos = { left: docLeft, top: docTop };
      }
      isDragging = false;
      hasMoved = false;
      e.stopPropagation();
      return;
    }

    isDragging = false;
    hasMoved = false;
  });

  pillTrigger.addEventListener("pointercancel", (e) => {
    try {
      pillTrigger.releasePointerCapture(e.pointerId);
    } catch (_) {}
    isDragging = false;
    hasMoved = false;
    anchor.classList.remove("savitar-dragging");
  });

  // Double-click anywhere on pill to reset position to active player
  pillTrigger.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    userCustomPos = null;
    userPlayerOffset = null;
    try {
      chrome.storage.local.get(["savitar_custom_offsets"], (res) => {
        if (res && res.savitar_custom_offsets && currentHostKey && res.savitar_custom_offsets[currentHostKey]) {
          const map = { ...res.savitar_custom_offsets };
          delete map[currentHostKey];
          chrome.storage.local.set({ savitar_custom_offsets: map });
        }
      });
    } catch (_) {}
    positionAnchor();
    showInpageToast("Savitar Position Reset", "Restored grabber to default player corner.");
  });

  // Standard, clean click event to toggle dropdown
  pillTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (justDragged) {
      justDragged = false;
      return;
    }
    if (dropdownMenu.classList.contains("savitar-open")) {
      closeDropdown();
    } else {
      openDropdown();
    }
  });

  // ── Video Detection & Anchor Positioning ─────────────────────────────────
  function isPreviewVideo(el) {
    if (!el) return false;
    return Boolean(el.closest("ytd-video-preview, ytd-thumbnail, #inline-preview-player, ytd-compact-video-renderer, .ytd-thumbnail-overlay-hover-card-renderer, [class*='hover-preview']"));
  }

  function isGenuineMediaVideo(v) {
    if (!v || v.tagName !== "VIDEO") return false;
    // 1. Never show on YouTube thumbnail previews, sidebar cards, or inline hover players
    if (isPreviewVideo(v)) return false;

    // YouTube main video player bypass
    if (IS_YOUTUBE) {
      if (v.closest("#movie_player, .html5-video-player, ytd-watch-flexy, ytd-player, #player-container")) {
        return true;
      }
    }

    // 2. Never show on advertisements, ad slots, or sponsor trackers
    if (v.closest('.ad, .ads, [id*="google_ads"], [class*="advertisement"], [id*="aswift"], [class*="sponsored"], [data-ad]')) {
      return false;
    }

    // 3. Dimension check: real content videos must have sufficient visible surface
    const rect = v.getBoundingClientRect();
    const w = rect.width || v.offsetWidth || v.videoWidth || 0;
    const h = rect.height || v.offsetHeight || v.videoHeight || 0;
    const isLandscape = (w >= 140 && h >= 80);
    const isPortrait = (w >= 100 && h >= 160);
    if (!isLandscape && !isPortrait) {
      if (!v.currentSrc && !v.src && v.readyState === 0) {
        return false;
      }
    }

    // 4. Never show on tiny decorative background loops (muted, autoplay, loop, no controls)
    if (v.loop && v.muted && v.autoplay && !v.controls) {
      if ((v.duration && v.duration <= 5) || v.closest('header, nav, .hero-bg, [class*="bg-video"], [class*="background"]')) {
        return false;
      }
    }

    // 5. Must be visible in viewport / layout (unless still buffering initial source)
    if (rect.width === 0 && rect.height === 0 && v.readyState >= 1 && (v.currentSrc || v.src)) {
      // Allow video that has source even if layout dimensions not rendered yet
    } else if (rect.width === 0 && rect.height === 0) {
      return false;
    }

    try {
      const style = window.getComputedStyle(v);
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) < 0.1) {
        return false;
      }
    } catch (_) {}

    return true;
  }

  function extractCanonicalPostUrl(video) {
    if (!video) return window.location.href;
    video = lightElementOf(video);

    // 1. YouTube
    if (PLATFORM === "youtube") {
      const shortsMatch = window.location.pathname.match(/\/shorts\/([A-Za-z0-9_-]{11})/);
      if (shortsMatch) return `https://www.youtube.com/shorts/${shortsMatch[1]}`;
      const urlParams = new URLSearchParams(window.location.search);
      const v = urlParams.get("v");
      if (v && v.length === 11) return `https://www.youtube.com/watch?v=${v}`;
      return window.location.href;
    }

    // 2. Twitter / X
    if (PLATFORM === "twitter") {
      const tweet = video.closest('article[data-testid="tweet"], article');
      if (tweet) {
        const statusLink = tweet.querySelector('a[href*="/status/"]');
        if (statusLink && statusLink.href) {
          return statusLink.href.split("?")[0];
        }
      }
    }

    // 3. Instagram
    if (PLATFORM === "instagram") {
      const postContainer = video.closest('article, div[role="presentation"], div[class*="x1lliihq"]');
      if (postContainer) {
        const postLink = postContainer.querySelector('a[href*="/reel/"], a[href*="/p/"]');
        if (postLink && postLink.href) {
          return postLink.href.split("?")[0];
        }
      }
      if (window.location.pathname.includes("/reel/") || window.location.pathname.includes("/p/")) {
        return window.location.href.split("?")[0];
      }
    }

    // 4. Facebook
    if (PLATFORM === "facebook") {
      const fbPost = video.closest('[role="article"], div[data-pagelet*="FeedUnit"], div[class*="userContentWrapper"]');
      if (fbPost) {
        const fbLink = fbPost.querySelector('a[href*="/watch"], a[href*="/reel/"], a[href*="/videos/"]');
        if (fbLink && fbLink.href) {
          return fbLink.href.split("&")[0];
        }
      }
    }

    // 5. TikTok
    if (PLATFORM === "tiktok") {
      const ttContainer = video.closest('[data-e2e="feed-item"], div[class*="DivItemContainer"], div[class*="DivVideoWrapper"]');
      if (ttContainer) {
        const ttLink = ttContainer.querySelector('a[href*="/video/"]');
        if (ttLink && ttLink.href) {
          return ttLink.href.split("?")[0];
        }
      }
      if (window.location.pathname.includes("/video/")) {
        return window.location.href.split("?")[0];
      }
    }

    // 6. Reddit
    if (PLATFORM === "reddit") {
      const rPost = video.closest('shreddit-post, [data-testid="post-container"], .Post');
      if (rPost) {
        const rLink = rPost.querySelector('a[data-click-id="body"], a[href*="/comments/"]');
        if (rLink && rLink.href) {
          return rLink.href.split("?")[0];
        }
        if (rPost.hasAttribute("permalink")) {
          return `https://www.reddit.com${rPost.getAttribute("permalink")}`.split("?")[0];
        }
      }
    }

    return window.location.href;
  }

  const cleanTitleString = Shared.cleanTitle;

  function getSafeTopDoc() {
    try {
      if (window.top && window.top.document && window.top.document.body) {
        return window.top.document;
      }
    } catch (_) {}
    return document;
  }

  function isGenericTitle(s) {
    if (!s || typeof s !== "string") return true;
    let clean = s.trim().toLowerCase();
    clean = clean.replace(/^\(\d+\)\s*/, "").replace(/\s*[-–|—]\s*youtube$/i, "").trim();
    clean = clean.replace(/\.(m3u8|mpd|mp4|webm|ts|m4s)$/i, "").trim();
    return (
      clean.length < 3 ||
      clean === "youtube" ||
      clean === "youtube video" ||
      clean === "youtube shorts" ||
      clean === "youtu.be" ||
      clean === "stream" ||
      clean === "player" ||
      clean === "video" ||
      clean === "embed" ||
      clean === "watch" ||
      clean === "index" ||
      clean === "master" ||
      clean === "playlist" ||
      clean === "manifest" ||
      clean === "hls" ||
      clean === "dash" ||
      clean === "segment" ||
      clean === "chunk" ||
      clean === "media" ||
      clean === "genre" ||
      clean === "genres" ||
      clean === "category" ||
      clean === "categories" ||
      clean === "home" ||
      clean === "anime" ||
      clean === "movies" ||
      clean === "tv shows" ||
      clean === "tv series" ||
      clean === "most popular" ||
      clean === "top upcoming" ||
      clean === "all episodes" ||
      clean === "episodes" ||
      clean === "web video" ||
      clean === "video download" ||
      clean === "rapidcloud" ||
      clean === "megaplay" ||
      clean === "abyss" ||
      clean === "html5 player" ||
      clean === "menu" ||
      clean === "search" ||
      clean === "trending" ||
      clean.startsWith("blob:") ||
      clean.startsWith("http://") ||
      clean.startsWith("https://")
    );
  }

  function getBestPageTitle(candidateTitle = "", fallbackMetaTitle = "") {
    const candidateClean = cleanTitleString(candidateTitle);
    if (!isGenericTitle(candidateClean)) {
      return candidateClean;
    }

    const topDoc = getSafeTopDoc();
    const isYt = IS_YOUTUBE;

    // 0. On YouTube, check in-memory player response and live DOM H1 before og:title (og:title is stale on SPA nav)
    if (isYt) {
      if (inpageYtData && inpageYtData.title) {
        const ytInpageClean = cleanTitleString(inpageYtData.title);
        if (!isGenericTitle(ytInpageClean)) return ytInpageClean;
      }
      try {
        const ytHeading = topDoc.querySelector(
          "ytd-watch-metadata h1 yt-formatted-string, #title h1 yt-formatted-string, ytd-reel-video-renderer[is-active] h2, .ytp-title-link"
        );
        if (ytHeading && ytHeading.textContent) {
          const ytDomClean = cleanTitleString(ytHeading.textContent);
          if (!isGenericTitle(ytDomClean)) return ytDomClean;
        }
      } catch (_) {}
      try {
        const docClean = cleanTitleString(topDoc.title || document.title);
        if (!isGenericTitle(docClean)) return docClean;
      } catch (_) {}
    }

    // 1. Social Meta tags are author-curated canonical titles for the episode/movie
    try {
      const ogTitle = topDoc.querySelector('meta[property="og:title"]')?.getAttribute("content")
        || topDoc.querySelector('meta[name="twitter:title"]')?.getAttribute("content");
      if (ogTitle) {
        const ogClean = cleanTitleString(ogTitle);
        if (!isGenericTitle(ogClean)) {
          return ogClean;
        }
      }
    } catch (_) {}

    // 2. Exact media title elements on movie/anime/streaming sites
    try {
      const heading = topDoc.querySelector(
        ".film-name a, .film-name, .anime-title, h2.film-name, h1.film-name, .entry-title, .video-title, [class*='episode-title'], [class*='video-name'], [data-testid='video-title']"
      );
      if (heading && heading.textContent) {
        const hClean = cleanTitleString(heading.textContent);
        if (!isGenericTitle(hClean)) {
          return hClean;
        }
      }
    } catch (_) {}

    // 3. Document title cleaned
    try {
      const docClean = cleanTitleString(topDoc.title || document.title);
      if (!isGenericTitle(docClean)) {
        return docClean;
      }
    } catch (_) {}

    // 4. Tab title passed from background.js via sniffed stream meta
    if (fallbackMetaTitle) {
      const fbClean = cleanTitleString(fallbackMetaTitle);
      if (!isGenericTitle(fbClean)) {
        return fbClean;
      }
    }

    // 5. Main content h1 heading (strictly avoiding nav/sidebar headers like "Genre")
    try {
      const h1List = topDoc.querySelectorAll("h1");
      for (const h of h1List) {
        if (h.closest("nav, header, aside, .sidebar, [class*='menu'], [class*='nav']")) continue;
        const text = cleanTitleString(h.textContent);
        if (!isGenericTitle(text)) {
          return text;
        }
      }
    } catch (_) {}

    const finalDoc = cleanTitleString(document.title || "");
    return !isGenericTitle(finalDoc) ? finalDoc : "Web Video";
  }

  function extractYtVideoId(rawUrl) {
    try {
      const u = new URL(rawUrl || window.location.href);
      const h = (u.hostname || "").toLowerCase();
      if (!h.includes("youtube.com") && !h.includes("youtu.be")) return "";
      if (h.includes("youtu.be")) return u.pathname.slice(1).split("/")[0] || "";
      const p = u.pathname || "";
      if (p.startsWith("/shorts/") || p.startsWith("/embed/") || p.startsWith("/live/")) return p.split("/")[2] || "";
      return u.searchParams.get("v") || "";
    } catch (_) {
      return "";
    }
  }

  function isLikelySiteLogoUrl(u) {
    if (!u || typeof u !== "string") return true;
    const low = u.trim().toLowerCase();
    if (!low.startsWith("http://") && !low.startsWith("https://")) return true;
    if (
      low.includes("yt_1200.png") ||
      low.includes("youtube.com/img/") ||
      low.includes("logo") ||
      low.includes("favicon") ||
      low.includes("apple-touch") ||
      low.includes("site-icon") ||
      low.includes("site_icon") ||
      low.includes("brand") ||
      low.includes("avatar") ||
      low.includes("placeholder") ||
      low.includes("default-og") ||
      low.includes("og-default") ||
      low.includes("og_default") ||
      low.includes("share-image") ||
      low.includes("social-share") ||
      low.includes("/icons/") ||
      low.includes("/icon.") ||
      low.includes("android-chrome")
    ) {
      return true;
    }
    const pathOnly = low.split("?")[0];
    if (pathOnly.endsWith(".svg") || pathOnly.endsWith(".ico")) return true;
    return false;
  }

  function getBestPageThumbnail(videoOrPoster = null) {
    const isValidThumb = (u) => typeof u === "string" && !isLikelySiteLogoUrl(u);
    if (isValidThumb(videoOrPoster)) {
      return videoOrPoster;
    }
    if (videoOrPoster && typeof videoOrPoster === "object" && isValidThumb(videoOrPoster.poster)) {
      return videoOrPoster.poster;
    }
    const vidId = extractYtVideoId(window.location.href);
    if (vidId) {
      return `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg`;
    }
    const topDoc = getSafeTopDoc();
    // 1. Prefer real movie/anime/video poster elements BEFORE og:image (many sites put their brand logo in og:image!)
    try {
      const posterImgs = topDoc.querySelectorAll(
        '.film-poster img, .anime-poster img, .movie-poster img, .poster img, [class*="poster"] img, [class*="cover"] img, [class*="thumbnail"] img'
      );
      for (const img of posterImgs) {
        if (img.closest("header, nav, footer, .navbar, .brand, .logo, [class*='logo']")) continue;
        const alt = (img.getAttribute("alt") || "").toLowerCase();
        const cls = (img.className || "").toLowerCase();
        if (alt.includes("logo") || cls.includes("logo")) continue;
        const src = img.getAttribute("data-src") || img.getAttribute("data-lazy-src") || img.getAttribute("data-original") || img.src;
        if (isValidThumb(src)) {
          const nw = img.naturalWidth || img.width || 0;
          const nh = img.naturalHeight || img.height || 0;
          if ((nw === 0 && nh === 0) || (nw >= 120 && nh >= 90)) {
            return src;
          }
        }
      }
    } catch (_) {}
    // 2. Fallback to og:image / twitter:image ONLY when it doesn't look like a generic site logo
    try {
      const metaImg = topDoc.querySelector('meta[property="og:image"]')?.getAttribute("content")
        || topDoc.querySelector('meta[name="twitter:image"]')?.getAttribute("content")
        || topDoc.querySelector('meta[name="twitter:image:src"]')?.getAttribute("content")
        || topDoc.querySelector('link[rel="image_src"]')?.getAttribute("href");
      if (isValidThumb(metaImg)) {
        // Avoid site-wide brand PNG cards (let Savitar extract a real live video frame instead!)
        const lowMeta = metaImg.toLowerCase().split("?")[0];
        if (!lowMeta.endsWith(".png") || lowMeta.includes("poster") || lowMeta.includes("thumb") || lowMeta.includes("episode") || lowMeta.includes("movie")) {
          return metaImg;
        }
      }
    } catch (_) {}
    return "";
  }

  function isElementFixedOrSticky(el) {
    let cur = el;
    while (cur && cur !== document.documentElement && cur !== document.body) {
      try {
        const pos = window.getComputedStyle(cur).position;
        if (pos === "fixed") return true;
      } catch (_) {}
      cur = cur.parentElement;
    }
    return false;
  }

  function findActivePlayerElement() {
    // 1. YouTube player
    if (IS_YOUTUBE) {
      const yt = document.getElementById("movie_player");
      if (yt && yt.offsetWidth >= 200) return yt;
    }

    // 2. Direct <video> elements on page (pick largest visible genuine video so we glue to exact video box)
    const videos = genuineVideos();
    if (videos.length > 0) {
      videos.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return (rb.width * rb.height) - (ra.width * ra.height);
      });
      return videos[0];
    }

    // 3. Video player iframes (prioritize exact iframe rect BEFORE outer wrapper divs that may include Overview/tabs!)
    const iframes = Array.from(document.querySelectorAll("iframe")).filter(f => {
      const r = f.getBoundingClientRect();
      if (r.width < 220 || r.height < 130) return false;
      const src = (f.src || "").toLowerCase();
      if (/googleads|doubleclick|adnxs|googlesyndication|facebook\.com\/plugins|disqus|recaptcha/i.test(src)) return false;
      return true;
    });
    if (iframes.length > 0) {
      iframes.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return (rb.width * rb.height) - (ra.width * ra.height);
      });
      return iframes[0];
    }

    // 4. Common video player containers in DOM (only when neither <video> nor <iframe> was found)
    const containers = [
      document.querySelector(".jwplayer"),
      document.querySelector(".video-js"),
      document.getElementById("player"),
      document.querySelector(".watch-player"),
      document.querySelector(".video-player"),
      document.getElementById("player-wrapper"),
      document.querySelector(".player-wrapper")
    ].filter(Boolean);

    for (const c of containers) {
      if (c.offsetWidth >= 200 && c.offsetHeight >= 120) {
        return c;
      }
    }

    return null;
  }

  function getBestPlayerContainer(video) {
    if (!video) return findActivePlayerElement();
    if (video.getRootNode() instanceof ShadowRoot) return lightElementOf(video);
    if (IS_YOUTUBE) {
      if (isPreviewVideo(video)) {
        return document.getElementById("movie_player") || null;
      }
      const ytPlayer = video.closest("#movie_player, .html5-video-player");
      if (ytPlayer) return ytPlayer;
    }
    const xPlayer = video.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]');
    if (xPlayer) return xPlayer;
    const socialPlayer = video.closest('[role="dialog"], article, .x1y1aw1k, .xgplayer-container, [data-e2e="feed-item"]');
    if (socialPlayer) return socialPlayer;

    const parent = video.parentElement;
    if (parent && parent.offsetWidth >= 200 && parent.offsetHeight >= 120) {
      return parent;
    }
    return video;
  }

  function positionAnchor(targetEl) {
    if (!anchor) return;
    ensureAnchorInDOM();

    if (userCustomPos) {
      applyCustomPosition(userCustomPos.left, userCustomPos.top);
      return;
    }

    let player = targetEl || activeIframeEl || activePlayerContainer || findActivePlayerElement();
    if (player && !player.isConnected) {
      player = findActivePlayerElement();
    }
    if (!player && IS_YOUTUBE) {
      player = document.getElementById("movie_player") || document.querySelector("ytd-player, .html5-video-player, video");
    }

    if (player) {
      if (!activePlayerContainer && player.tagName !== "IFRAME") activePlayerContainer = player;
      if (!activeIframeEl && player.tagName === "IFRAME") activeIframeEl = player;
      const rect = player.getBoundingClientRect();
      if (rect.width >= 100 && rect.height >= 60) {
        const barW = anchor.offsetWidth || 185;
        if (isElementFixedOrSticky(player)) {
          // Player itself is fixed (e.g. fullscreen/lightbox modal): glue fixed to player rim
          const top = rect.top >= 32 ? (rect.top - 28) : Math.max(8, rect.top + 8);
          const left = Math.max(8, Math.min(window.innerWidth - barW - 8, rect.right - barW));
          anchor.style.position = "fixed";
          anchor.style.top = `${top}px`;
          anchor.style.left = `${left}px`;
          anchor.style.right = "auto";
          anchor.style.bottom = "auto";
          anchor.style.zIndex = "2147483647";
          updateDropdownOrientation(left, top);
        } else {
          // True IDM Behavior: glue in DOCUMENT coordinates (position: absolute) directly on the
          // top-right rim of the video player (or remembered relative offset) so it stays locked on scroll!
          const docTop = rect.top + window.scrollY;
          const docLeft = rect.left + window.scrollX;
          const docRight = rect.right + window.scrollX;
          let top, left;
          if (userPlayerOffset && Number.isFinite(userPlayerOffset.dx) && Number.isFinite(userPlayerOffset.dy)) {
            left = Math.max(8, docLeft + userPlayerOffset.dx);
            top = Math.max(4, docTop + userPlayerOffset.dy);
          } else {
            top = docTop >= 30 ? (docTop - 28) : (docTop + 6);
            left = Math.max(8, docRight - barW);
          }

          anchor.style.position = "absolute";
          anchor.style.top = `${top}px`;
          anchor.style.left = `${left}px`;
          anchor.style.right = "auto";
          anchor.style.bottom = "auto";
          anchor.style.zIndex = "2147483647";
          updateDropdownOrientation(left - window.scrollX, top - window.scrollY);
        }
        return;
      }
      // Player exists in DOM but is currently collapsed/hidden (0x0) -> hide bar instead of stranding it
      hideAnchor(true);
      return;
    }

    // Fallback: If on YouTube watch page, anchor to top-right of player area in document coordinates
    if (IS_YOUTUBE && (window.location.pathname.includes("/watch") || window.location.pathname.includes("/shorts/"))) {
      anchor.style.position = "absolute";
      anchor.style.top = "70px";
      anchor.style.left = `${Math.max(8, window.innerWidth - (anchor.offsetWidth || 185) - 24)}px`;
      anchor.style.right = "auto";
      anchor.style.bottom = "auto";
      anchor.style.zIndex = "2147483647";
      updateDropdownOrientation(window.innerWidth - 200, 70);
      return;
    }

    // Fallback: If a verified in-page stream was detected with no detectable player box, anchor at current scroll top-right (non-following)
    if (cachedFormatsData && (cachedFormatsData.inpage_verified || cachedFormatsData.stream_type === "hls" || cachedFormatsData.stream_type === "dash")) {
      anchor.style.position = "absolute";
      anchor.style.top = `${window.scrollY + 14}px`;
      anchor.style.left = `${Math.max(8, window.scrollX + window.innerWidth - (anchor.offsetWidth || 185) - 14)}px`;
      anchor.style.right = "auto";
      anchor.style.bottom = "auto";
      anchor.style.zIndex = "2147483647";
      updateDropdownOrientation(window.innerWidth - 200, 14);
      return;
    }

    // Only hide if page has no player candidate and no cached formats (never hide on YouTube watch/shorts)
    const isYtVideoPage = IS_YOUTUBE && (window.location.pathname.includes("/watch") || window.location.pathname.includes("/shorts/"));
    if (!isYtVideoPage && !hasPlayerOrIframeCandidate() && !cachedFormatsData) {
      hideAnchor();
    }
  }

  function positionAnchorForIframe(iframeEl) {
    if (iframeEl) activeIframeEl = iframeEl;
    positionAnchor(iframeEl);
  }

  function isYouTubeVideoPage() {
    return IS_YOUTUBE && /^\/(watch|shorts\/|live\/|embed\/)/.test(window.location.pathname);
  }

  function liveDuration() {
    const d = activeVideoEl ? activeVideoEl.duration : 0;
    return Number.isFinite(d) && d > 0 ? Math.round(d) : 0;
  }

  function mergedSubtitles(...lists) {
    const byUrl = new Map();
    for (const s of lists.flat()) if (s && s.url && !byUrl.has(s.url)) byUrl.set(s.url, s);
    return [...byUrl.values()];
  }

  /** Make `data` the current download target and draw it only when it really changed. */
  function showMedia(key, data) {
    cachedFormatsUrl = key;
    cachedFormatsData = data;
    const renderKey = JSON.stringify([key, data.formats, data.is_drm, data.is_live, data.pending, (data.subtitles || []).length]);
    if (renderKey !== renderedKey) {
      renderMenu(data);
      renderedKey = renderKey;
    }
    positionAnchor();
    showAnchor();
  }

  /**
   * Media whose download link is a page rather than a stream: platform posts and
   * embedded platform players. The desktop app supplies the real qualities.
   */
  function showPageMedia(url, info = {}) {
    const known = cachedFormatsUrl === url ? cachedFormatsData : null;
    if (known && !known.pending) {
      positionAnchor();
      showAnchor();
      return;
    }
    const vidId = extractYtVideoId(url);
    showMedia(url, {
      ok: true,
      via_page: true,
      pending: true,
      url,
      page_url: url,
      title: info.title || getBestPageTitle(),
      duration: info.duration || liveDuration(),
      thumbnail: vidId ? `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg` : getBestPageThumbnail(info.poster || activeVideoEl),
      platform: Shared.platformOf(url) || "web",
      formats: Shared.placeholderFormats(url)
    });
    proactivePrewarm(url);
  }

  function showStream(stream) {
    const duration = stream.duration || liveDuration();
    showMedia(stream.url, {
      ok: true,
      url: stream.url,
      page_url: window.location.href,
      cdn_referer: stream.documentUrl || stream.initiator || window.location.href,
      title: getBestPageTitle("", stream.tabTitle || stream.title || ""),
      tabTitle: stream.tabTitle || "",
      duration,
      thumbnail: getBestPageThumbnail(stream.poster || activeVideoEl),
      platform: "web",
      stream_type: stream.streamType,
      format_ext: Shared.fileExtension(stream),
      inpage_verified: Boolean(stream.inpageVerified),
      is_drm: Boolean(stream.isDrm),
      is_live: Boolean(stream.isLive),
      formats: Shared.formatsFor({ ...stream, duration }),
      subtitles: mergedSubtitles(stream.subtitles || [], findInPageSubtitles())
    });
  }

  let refreshTimer = null;
  let refreshRunning = false;
  let refreshAgain = false;

  /** Look again soon. Bursts of page changes collapse into one look. */
  function scheduleRefresh(delayMs = 300) {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refreshDetection();
    }, delayMs);
  }

  async function refreshDetection() {
    if (refreshRunning) {
      refreshAgain = true;
      return;
    }
    refreshRunning = true;
    try {
      await detectMedia();
    } catch (err) {
      console.debug("Savitar detection error:", err);
    } finally {
      refreshRunning = false;
      if (refreshAgain) {
        refreshAgain = false;
        scheduleRefresh();
      }
    }
  }

  async function detectMedia() {
    const pageUrl = window.location.href;
    const video = pickVideo(activeVideoEl);
    activeVideoEl = video;
    activePlayerContainer = video ? getBestPlayerContainer(video) : null;
    if (activeIframeEl && !activeIframeEl.isConnected) activeIframeEl = null;

    // Known platforms: the post or watch page itself is the download link
    if (PLATFORM) {
      if (isYouTubeVideoPage()) showPageMedia(cleanMediaUrl(pageUrl));
      else if (video) showPageMedia(cleanMediaUrl(extractCanonicalPostUrl(video)));
      return;
    }

    if (video) await reportVideo(video, !video.paused && !video.ended && video.readyState >= 2 && !lastReports.has(httpSourceOf(video) || "blob"));
    // The other players on the page are listed in the toolbar popup
    const others = genuineVideos().filter(v => v !== video && httpSourceOf(v));
    await Promise.all(others.slice(0, 10).map(v => reportVideo(v, false)));
    if (video || activeIframeEl) reportLoadedResources();

    const res = await chrome.runtime.sendMessage({ type: "GET_SNIFFED_STREAMS" });
    if (!isSameVideoUrl(pageUrl, window.location.href)) return; // the page moved on meanwhile
    const streams = (res && res.ok && res.streams) || [];
    const src = httpSourceOf(video);
    const stream = streams.find(s => src && s.url === src)
      || (video && !src && streams.find(s => s.streamType !== "embed"))
      || streams[0];

    if (!stream) {
      if (video) {
        // A real player whose stream has not been seen yet: the menu asks the desktop app
        if (cachedFormatsData && !cachedFormatsData.via_page) {
          cachedFormatsData = null;
          cachedFormatsUrl = null;
          renderedKey = "";
        }
        positionAnchor();
        showAnchor();
      } else if (!cachedFormatsData || !cachedFormatsData.via_page) {
        cachedFormatsData = null;
        cachedFormatsUrl = null;
        renderedKey = "";
        hideAnchor();
      }
      return;
    }

    if (stream.streamType === "embed") {
      showPageMedia(stream.url, {
        title: cleanTitleString(isGenericTitle(stream.title) ? "" : stream.title) || getBestPageTitle(),
        duration: stream.duration,
        poster: stream.poster
      });
      return;
    }
    // Without a player on screen, only a verified playlist is worth interrupting for
    if (!video && !activeIframeEl && !stream.inpageVerified && !findActivePlayerElement()) return;
    showStream(stream);

    const adaptive = stream.streamType === "hls" || stream.streamType === "dash";
    if (adaptive && (!stream.hasManifest || !stream.duration) && !inspectedStreams.has(stream.url)) {
      inspectedStreams.add(stream.url);
      chrome.runtime.sendMessage({ type: "INSPECT_STREAM", url: stream.url })
        .then(() => scheduleRefresh(50))
        .catch(() => {});
    }
  }

  let hideAnchorTimer = null;
  function scheduleHideAnchor() {
    // IDM Behavior: Never auto-hide when active media or stream exists
    if (activeVideoEl || activeIframeEl || cachedFormatsData) return;
    if (IS_YOUTUBE && (window.location.pathname.includes("/watch") || window.location.pathname.includes("/shorts/"))) return;
    if (hideAnchorTimer) clearTimeout(hideAnchorTimer);
    hideAnchorTimer = setTimeout(() => {
      if (dropdownMenu && dropdownMenu.classList.contains("savitar-open")) return;
      hideAnchor();
    }, 2500);
  }

  function cancelHideAnchor() {
    if (hideAnchorTimer) {
      clearTimeout(hideAnchorTimer);
      hideAnchorTimer = null;
    }
  }

  function hasPlayerOrIframeCandidate() {
    if (IS_YOUTUBE) {
      if (window.location.pathname.includes("/watch") || window.location.pathname.includes("/shorts/") || window.location.pathname.includes("/embed/")) {
        return true;
      }
    }

    if (activeVideoEl && !activeVideoEl.isConnected) {
      activeVideoEl = null;
      activePlayerContainer = null;
    }
    if (activeIframeEl && !activeIframeEl.isConnected) {
      activeIframeEl = null;
    }
    if (activePlayerContainer && !activePlayerContainer.isConnected) {
      activePlayerContainer = null;
    }

    if (genuineVideos().length) {
      return true;
    }

    const iframes = Array.from(document.querySelectorAll("iframe"));
    const hasPlayerIframe = iframes.some(f => {
      const src = (f.src || "").toLowerCase();
      const isKnown = /megaplay|abyss|embed|stream|player|video|cdn|plyr|jwplayer|hls/i.test(src);
      const isInside = Boolean(f.closest("#player, #player-wrapper, .player, .video-player, .watch-player"));
      const fs = f.hasAttribute("allowfullscreen");
      const hasSize = (f.offsetWidth >= 140 && f.offsetHeight >= 80);
      return (isKnown || isInside || fs) && (hasSize || isInside || fs);
    });
    if (hasPlayerIframe) return true;

    return Boolean(
      (activeIframeEl && activeIframeEl.isConnected) ||
      (activePlayerContainer && activePlayerContainer.isConnected) ||
      findActivePlayerElement()
    );
  }

  // ── When to look ─────────────────────────────────────────────────────────
  if (hasPlayerOrIframeCandidate() || isYouTubeVideoPage()) refreshDetection();
  if (IS_YOUTUBE) [250, 700, 1600].forEach(delay => setTimeout(refreshDetection, delay));
  window.addEventListener("load", () => scheduleRefresh(0));

  // Players inserted or removed later
  try {
    const mo = new MutationObserver(() => scheduleRefresh(400));
    mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
  } catch (_) {}

  // Steady check: keeps the bar on its player, and keeps looking while there is nothing to show
  setInterval(() => {
    if (document.hidden) return;
    ensureAnchorInDOM();
    if (anchor.classList.contains("savitar-visible") && cachedFormatsData) positionAnchor();
    else if (hasPlayerOrIframeCandidate()) scheduleRefresh(0);
  }, 1500);

  // Pointing at or playing another video switches the bar to it
  function followVideo(video) {
    if (!video || !isGenuineMediaVideo(video)) return;
    cancelHideAnchor();
    if (video === activeVideoEl && cachedFormatsData && anchor.classList.contains("savitar-visible")) return;
    activeVideoEl = video;
    scheduleRefresh(50);
  }

  document.addEventListener("mouseover", (e) => {
    if (isEventInsideSavitar(e)) {
      cancelHideAnchor();
      return;
    }
    const target = e.target;
    if (!target || isPreviewVideo(target)) return;
    if (target.tagName === "VIDEO") followVideo(target);
    else if (activePlayerContainer && activePlayerContainer.contains(target)) cancelHideAnchor();
    else if (!cachedFormatsData && target.tagName === "IFRAME") scheduleRefresh(100);
  }, { passive: true });

  document.addEventListener("click", (e) => {
    if (!isEventInsideSavitar(e) && !cachedFormatsData) scheduleRefresh(400);
  }, { passive: true });

  onMediaEvent = (e) => {
    const video = e.target;
    if (!video || video.tagName !== "VIDEO" || !isGenuineMediaVideo(video)) return;
    if (e.type === "playing") {
      activeVideoEl = video;
      if (!PLATFORM) reportVideo(video, true);
    }
    scheduleRefresh(50);
  };
  // "loadedmetadata" also covers a player that swaps its source without leaving the page
  ["loadedmetadata", "durationchange", "playing"].forEach(type => {
    document.addEventListener(type, onMediaEvent, { capture: true, passive: true });
  });

  document.addEventListener("ended", (e) => {
    if (e.target && e.target === activeVideoEl) scheduleHideAnchor();
  }, { capture: true, passive: true });

  // ── SPA Navigation & Video Transition Watchers ───────────────────────────
  ["yt-navigate-start", "yt-navigate-finish", "popstate", "hashchange"].forEach(type => {
    window.addEventListener(type, () => {
      resetOnVideoTransition(window.location.href);
      scheduleRefresh(250);
    });
  });

  // URL Watchdog in case navigation doesn't trigger standard events
  setInterval(() => {
    if (window.location.href !== lastKnownUrl) resetOnVideoTransition(window.location.href);
  }, 400);

  // Element source change (loadstart / emptied): an open menu would describe the old video
  document.addEventListener("loadstart", (e) => {
    if (!e.target || e.target !== activeVideoEl || PLATFORM) return;
    const src = httpSourceOf(e.target);
    if (src && src !== cachedFormatsUrl) closeDropdown();
  }, { capture: true, passive: true });

  document.addEventListener("emptied", (e) => {
    if (e.target && e.target === activeVideoEl) closeDropdown();
  }, { capture: true, passive: true });

  // Escape key closes open dropdown
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeDropdown();
    }
  });

  let scrollSyncRaf = 0;
  function scheduleAnchorResync() {
    if (scrollSyncRaf || !anchor.classList.contains("savitar-visible") || userCustomPos) return;
    scrollSyncRaf = requestAnimationFrame(() => {
      scrollSyncRaf = 0;
      if (anchor.classList.contains("savitar-visible") && !userCustomPos) {
        positionAnchor();
      }
    });
  }

  // Capture-phase scroll listener handles both window scroll and inner scrollable containers
  document.addEventListener("scroll", scheduleAnchorResync, { capture: true, passive: true });
  window.addEventListener("resize", scheduleAnchorResync, { passive: true });

  // True IDM Fullscreen Behavior: auto-hide floating bar when entering fullscreen, restore on exit
  const onFullscreenChange = () => {
    if (isFullscreenActive()) {
      closeDropdown();
      hideAnchor(true);
    } else if (!isBarSuppressed() && cachedFormatsData) {
      setTimeout(() => {
        positionAnchor();
        showAnchor();
      }, 120);
    }
  };
  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);

  // Instant 0ms layout-shift resync (e.g. clicking 'Read More' above player or toggling Theater mode)
  try {
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => scheduleAnchorResync());
      if (document.body) ro.observe(document.body);
      if (document.documentElement) ro.observe(document.documentElement);
    }
  } catch (_) {}

  // ── In-Page & Iframe Messaging Listener ──────────────────────────────────
  window.addEventListener("message", (e) => {
    // 1. YouTube In-Page Sniffer Listener (0ms Stream Extraction)
    if (e.source === window && e.data && e.data.source === "savitar_inpage_yt" && e.data.type === "YT_STREAM_DATA") {
      const payload = e.data.payload;
      if (!payload || payload.videoId !== extractYtVideoId(window.location.href)) return; // previous video
      inpageYtData = payload;
      const parsed = parseInpageYtFormats(inpageYtData);
      if (parsed && parsed.formats.length) showMedia(cleanMediaUrl(window.location.href), parsed);
      return;
    }

    // 2. Iframe Video Detection Probe
    if (e.data && e.data.source === "savitar_iframe_probe" && e.data.type === "SAVITAR_IFRAME_VIDEO_READY") {
      const frames = Array.from(document.querySelectorAll("iframe"));
      const owner = frames.find(f => f.contentWindow === e.source)
        // A player nested two frames deep: use the largest frame on the page
        || frames.sort((a, b) => (b.offsetWidth * b.offsetHeight) - (a.offsetWidth * a.offsetHeight))[0];
      if (owner && owner.offsetWidth >= 200) activeIframeEl = owner;
      scheduleRefresh(100);
      return;
    }
  });

  function parseInpageYtFormats(data) {
    if (!data || !data.streamingData) return null;
    const sd = data.streamingData;
    const rawFormats = [...(sd.formats || []), ...(sd.adaptiveFormats || [])];
    if (!rawFormats.length) return null;

    const formats = [];
    const seenHeights = new Set();

    let bestAudioBytes = 0;
    for (const af of sd.adaptiveFormats || []) {
      if ((af.mimeType || "").startsWith("audio/")) {
        const ab = parseInt(af.contentLength, 10) || 0;
        if (ab > bestAudioBytes) bestAudioBytes = ab;
      }
    }

    // Muxed formats (audio + video together)
    for (const f of sd.formats || []) {
      const h = f.height || 0;
      if (h && !seenHeights.has(h)) {
        seenHeights.add(h);
        const fBytes = parseInt(f.contentLength, 10) || 0;
        formats.push({
          format_id: String(f.itag || `${h}p`),
          label: `${h}p (MP4)`,
          sublabel: `${h}p`,
          height: h,
          filesize_bytes: fBytes,
          filesize: fBytes,
          filesize_approx: fBytes,
          url: f.url || "",
          has_audio: true,
          audio_only: false,
          needs_merge: false,
          kind: "preset"
        });
      }
    }

    // Adaptive formats (1080p, 1440p, 4K)
    for (const f of sd.adaptiveFormats || []) {
      const isVideo = (f.mimeType || "").startsWith("video/");
      const isAudio = (f.mimeType || "").startsWith("audio/");
      const h = f.height || 0;

      if (isVideo && h && !seenHeights.has(h)) {
        seenHeights.add(h);
        const vBytes = parseInt(f.contentLength, 10) || 0;
        const mergedBytes = vBytes > 0 ? (vBytes + bestAudioBytes) : 0;
        formats.push({
          format_id: `${f.itag}+140/bestvideo[height<=${h}]+bestaudio/best`,
          label: `${h}p (MP4)`,
          sublabel: `${h}p`,
          height: h,
          filesize_bytes: mergedBytes,
          filesize: mergedBytes,
          filesize_approx: mergedBytes,
          url: f.url || "",
          has_audio: true,
          audio_only: false,
          needs_merge: true,
          kind: "preset"
        });
      }

      if (isAudio && !formats.some(item => item.audio_only)) {
        const aBytes = parseInt(f.contentLength, 10) || 0;
        formats.push({
          format_id: "mp3:bestaudio/best",
          label: "Audio Only (MP3)",
          sublabel: "MP3",
          height: 0,
          filesize_bytes: aBytes,
          filesize: aBytes,
          filesize_approx: aBytes,
          url: f.url || "",
          has_audio: true,
          audio_only: true,
          needs_merge: false,
          kind: "preset"
        });
      }
    }

    const url = cleanMediaUrl(data.url || window.location.href);
    return {
      ok: true,
      via_page: true,
      url,
      page_url: url,
      title: data.title || document.title,
      duration: parseInt(data.duration, 10) || 0,
      thumbnail: data.thumbnail || "",
      platform: "youtube",
      formats: formats
    };
  }

  // ── Proactive Pre-Warming (Background Instant Cache) ──────────────────────
  function proactivePrewarm(url) {
    if (!url || prewarmUrl === url) return;
    prewarmUrl = url;

    // YouTube: the player already holds its quality list in page memory
    if (IS_YOUTUBE) window.postMessage({ source: "savitar_content", type: "REQ_YT_DATA" }, "*");

    chrome.runtime.sendMessage({ type: "EXTRACT_URL", url }).then(resp => {
      if (cachedFormatsUrl !== url) return; // the user has moved on to another video
      if (resp && resp.ok && resp.formats && resp.formats.length) {
        showMedia(url, { ...resp, via_page: true, url, page_url: url });
      } else if (cachedFormatsData && cachedFormatsData.pending) {
        // The ladder is unknown, so only "Best available" stays on offer
        showMedia(url, { ...cachedFormatsData, pending: false });
        if (resp && resp.offline) prewarmUrl = null; // try again once the app is running
      }
    }).catch(() => {});
  }

  // ── Format Menu Rendering & Download Handling ────────────────────────────
  async function loadFormatsForCurrentVideo() {
    if (cachedFormatsData) return; // already on screen
    await refreshDetection();
    if (cachedFormatsData) return;

    // Nothing detected in the page: yt-dlp in the desktop app knows 1,800+ sites
    const url = cleanMediaUrl(window.location.href);
    if (pageExtraction && pageExtraction.url === url && pageExtraction.state === "loading") return;
    pageExtraction = { url, state: "loading" };
    renderNotice("Asking Savitar Desktop about this page…");
    let resp;
    try {
      resp = await chrome.runtime.sendMessage({ type: "EXTRACT_URL", url });
    } catch (err) {
      resp = { ok: false, error: err.message };
    }
    if (!pageExtraction || pageExtraction.url !== url || cachedFormatsData) return;
    if (resp && resp.ok && resp.formats && resp.formats.length) {
      pageExtraction = null;
      showMedia(url, { ...resp, via_page: true, url, page_url: url });
      return;
    }
    pageExtraction = { url, state: "failed" };
    if (resp && resp.offline) {
      renderNotice("Savitar Desktop is not running.", "Open Savitar", async () => {
        renderNotice("Opening Savitar…");
        const started = await chrome.runtime.sendMessage({ type: "LAUNCH_SAVITAR_APP" }).catch(() => null);
        pageExtraction = null;
        if (started && started.ok) loadFormatsForCurrentVideo();
        else renderNotice((started && started.error) || "Savitar Desktop did not start.");
      });
      return;
    }
    renderNotice("No downloadable video found yet. Play the video, then try again.", "Try again", () => {
      pageExtraction = null;
      loadFormatsForCurrentVideo();
    });
  }

  /** A plain message in the menu, with at most one action. */
  function renderNotice(message, actionLabel = "", onAction = null) {
    safeSetInnerHTML(menuContent, `
      <div class="savitar-notice"></div>
      ${actionLabel ? '<button type="button" class="savitar-menu-item savitar-notice-action"></button>' : ""}
      <div class="savitar-divider"></div>
      <button type="button" class="savitar-hide-site-btn" id="savitar-hide-site-btn">✕ Hide bar on this site</button>
    `);
    menuContent.querySelector(".savitar-notice").textContent = message;
    const btn = menuContent.querySelector(".savitar-notice-action");
    if (btn) {
      btn.textContent = actionLabel;
      btn.addEventListener("click", onAction);
    }
    attachHideSiteHandler();
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
  }

  function attachHideSiteHandler() {
    const hideSiteBtn = menuContent ? menuContent.querySelector("#savitar-hide-site-btn") : null;
    if (!hideSiteBtn) return;
    ["pointerdown", "mousedown", "mouseup", "touchstart", "touchend"].forEach(evtName => {
      hideSiteBtn.addEventListener(evtName, (e) => e.stopPropagation());
    });
    hideSiteBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      hiddenOnThisSite = true;
      closeDropdown();
      hideAnchor(true);
      try {
        chrome.storage.local.get(["savitar_hidden_hosts"], (res) => {
          const list = Array.isArray(res && res.savitar_hidden_hosts) ? [...res.savitar_hidden_hosts] : [];
          if (currentHostKey && !list.includes(currentHostKey)) {
            list.push(currentHostKey);
            chrome.storage.local.set({ savitar_hidden_hosts: list });
          }
        });
      } catch (_) {}
      showInpageToast("Hidden on " + (currentHostKey || "this site"), "Re-enable anytime from the Savitar extension icon.");
    });
  }

  function renderMenu(data) {
    if (data && data.is_drm) {
      safeSetInnerHTML(menuContent, `
        <div class="savitar-drm-banner">
          <strong>🔒 DRM-Protected Video</strong><br>
          This stream uses DRM encryption (Widevine / PlayReady / FairPlay) and cannot be downloaded.
        </div>
        <div class="savitar-divider"></div>
        <button type="button" class="savitar-hide-site-btn" id="savitar-hide-site-btn">✕ Hide bar on this site</button>
      `);
      attachHideSiteHandler();
      return;
    }

    const formats = data.formats || [];
    const presets = formats.filter(f => f.kind === "preset");
    const candidates = presets.length ? presets : formats;

    let html = "";
    if (data.is_live) html += `<div class="savitar-notice">Live now. The full video can be saved after the broadcast ends.</div>`;
    else if (data.pending) html += `<div class="savitar-notice">Reading available qualities…</div>`;
    html += `<div style="max-height: 320px; overflow-y: auto; overflow-x: hidden; padding-right: 2px;">`;

    const seenHeights = new Set();
    const videoItems = [];
    const audioItems = [];

    for (const f of candidates) {
      if (f.audio_only || f.tier === "audio") {
        audioItems.push(f);
      } else {
        const h = f.height || 0;
        if (h && seenHeights.has(h)) continue;
        if (h) seenHeights.add(h);
        videoItems.push(f);
      }
    }

    videoItems.sort((a, b) => (b.height || 0) - (a.height || 0));

    const hasSubs = Array.isArray(data.subtitles) && data.subtitles.length > 0;
    const subBadge = hasSubs ? `<span class="savitar-badge-res" style="background: rgba(16, 185, 129, 0.2); color: #10b981; border: 1px solid rgba(16, 185, 129, 0.3); font-size: 10px; margin-left: 4px;">+CC</span>` : "";

    // Display ALL available video qualities (no slice truncation)
    for (const f of videoItems) {
      const label = f.sublabel || (f.height ? `${f.height}p` : "Best");
      const badge = f.height >= 2160 ? "4K" : (f.height >= 1440 ? "2K" : (f.height ? `${f.height}p` : label));
      const fSize = f.filesize_bytes || f.filesize || 0;
      const sizeStr = fSize ? (f.needs_merge ? `~${formatBytes(fSize)}` : formatBytes(fSize)) : (f.filesize_approx ? `~${formatBytes(f.filesize_approx)}` : "");

      const displayLabel = f.label || `${label} (MP4)`;
      html += `
        <button class="savitar-menu-item" data-index="${candidates.indexOf(f)}">
          <div class="savitar-menu-left">
            <span class="savitar-badge-res">${escapeHtml(badge)}</span>
            <span>${escapeHtml(displayLabel)}</span>
            ${subBadge}
          </div>
          <span class="savitar-size">${sizeStr}</span>
        </button>
      `;
    }

    // Display ALL available audio options (MP3, M4A, etc.)
    if (audioItems.length) {
      html += `<div class="savitar-divider"></div>`;
      for (const a of audioItems) {
        const aSize = a.filesize_bytes || a.filesize || 0;
        const sizeStr = aSize ? formatBytes(aSize) : (a.filesize_approx ? `~${formatBytes(a.filesize_approx)}` : "");
        const badge = a.sublabel || (a.format_id && a.format_id.includes("m4a") ? "M4A" : "MP3");
        const displayLabel = a.label || `Audio Only (${badge})`;
        html += `
          <button class="savitar-menu-item" data-index="${candidates.indexOf(a)}">
            <div class="savitar-menu-left">
              <span class="savitar-badge-res savitar-badge-audio">${escapeHtml(badge)}</span>
              <span>${escapeHtml(displayLabel)}</span>
            </div>
            <span class="savitar-size">${sizeStr}</span>
          </button>
        `;
      }
    }

    html += `</div><div class="savitar-divider"></div><button type="button" class="savitar-hide-site-btn" id="savitar-hide-site-btn">✕ Hide bar on this site</button>`;
    safeSetInnerHTML(menuContent, html);
    attachHideSiteHandler();

    // Attach click handlers with complete ad shield isolation
    menuContent.querySelectorAll(".savitar-menu-item").forEach(btn => {
      ["pointerdown", "mousedown", "mouseup", "touchstart", "touchend"].forEach(evtName => {
        btn.addEventListener(evtName, (e) => {
          e.stopPropagation();
        });
      });

      btn.addEventListener("click", async (e) => {
        if (e) {
          e.preventDefault();
          e.stopPropagation();
        }
        const targetFormat = candidates[Number(btn.dataset.index)] || candidates[0];
        closeDropdown();

        const finalTitle = getBestPageTitle(data.title, data.tabTitle);
        const payload = Shared.pageDownloadPayload({
          ...data,
          page_url: data.page_url || window.location.href,
          title: finalTitle,
          thumbnail: getBestPageThumbnail(data.thumbnail),
          duration: data.duration || liveDuration()
        }, targetFormat);

        if (!data.via_page) {
          // Always the stream itself (for a playlist, its master, which also lists the audio);
          // the chosen quality travels in variant_url and the format.
          const adaptive = data.stream_type === "hls" || data.stream_type === "dash";
          payload.video_url = payload.direct_url = data.url;
          payload.stream_type = data.stream_type;
          if (adaptive) payload.total_bytes = 0;
          else if (!String(payload.format_id).startsWith("mp3:")) payload.format_ext = data.format_ext;
          if (adaptive && !targetFormat.audio_only && targetFormat.url && targetFormat.url !== data.url) payload.variant_url = targetFormat.url;
        }

        showInpageToast("Sending to Savitar…", finalTitle, 6000);
        let resp;
        try {
          resp = await chrome.runtime.sendMessage({ type: "DISPATCH_DOWNLOAD", payload });
        } catch (_) {
          // The extension was updated or reloaded while this page stayed open
          resp = { ok: false, error: "Reload this page, then try again." };
        }
        if (resp && resp.ok) {
          showInpageToast("⚡ Sent to Savitar!", `Queued: ${finalTitle}`);
        } else if (resp && resp.error === "DRM_PROTECTED") {
          showInpageToast("🔒 DRM-Protected Video", "Widevine / PlayReady / FairPlay streams cannot be downloaded.", 5000);
        } else {
          showInpageToast("Download not started", (resp && resp.error) || "Savitar Desktop did not answer.", 7000);
        }
      });
    });
  }

  /** Ask Windows to open the app. Resolves false when the page's security policy forbids it. */
  function triggerSavitarProtocol(protocolUrl) {
    return new Promise((resolve) => {
      let blocked = false;
      const onViolation = (e) => {
        if (String(e.blockedURI || "").startsWith("savitar")) blocked = true;
      };
      document.addEventListener("securitypolicyviolation", onViolation);
      const frame = document.createElement("iframe");
      frame.style.display = "none";
      frame.src = protocolUrl;
      (document.body || document.documentElement).appendChild(frame);
      setTimeout(() => {
        document.removeEventListener("securitypolicyviolation", onViolation);
        resolve(!blocked);
      }, 400);
      setTimeout(() => frame.remove(), 2500);
    });
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "";
    const units = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return (bytes / Math.pow(1024, i)).toFixed(1) + " " + units[i];
  }

  // Close dropdown on outside click (capture phase guarantees event interception)
  document.addEventListener("pointerdown", (e) => {
    if (dropdownMenu && dropdownMenu.classList.contains("savitar-open")) {
      if (!isEventInsideSavitar(e)) {
        closeDropdown();
      }
    }
  }, true);

  // Close on Escape key
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeDropdown();
    }
  });

  // Close on window blur (e.g. clicking into player iframe)
  window.addEventListener("blur", () => {
    closeDropdown();
  });

  // ── Messaging from Service Worker ──────────────────────────────────
  chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
    if (req.type === "SAVITAR_TOAST") {
      showInpageToast(req.title || "Savitar", req.message || "");
      sendResponse({ ok: true });
    } else if (req.type === "SAVITAR_LAUNCH_PROTOCOL" && req.url) {
      triggerSavitarProtocol(req.url).then(ok => sendResponse({ ok }));
      return true; // answered asynchronously
    } else if (req.type === "SAVITAR_STREAM_SNIFFED" && req.stream) {
      scheduleRefresh(150);
      sendResponse({ ok: true });
    } else if (req.type === "SAVITAR_SHOW_BAR") {
      dismissedForUrl = null;
      hiddenOnThisSite = false;
      overlayEnabled = true;
      refreshDetection();
      positionAnchor();
      showAnchor();
      sendResponse({ ok: true });
    }
  });
})();
