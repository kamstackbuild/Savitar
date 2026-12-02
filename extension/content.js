/**
 * Savitar Video Grabber - Content Script
 * Injects the IDM-style draggable floating video grabber onto active players.
 * Features 0ms instant analysis via in-page stream sniffing and proactive pre-warming.
 */

(function () {
  const isYouTubeHost = (h) => {
    const host = (h || window.location.hostname || "").toLowerCase();
    return host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be" || host.endsWith(".youtu.be");
  };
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
    const trimmed = rawUrl.split("#")[0].trim();
    try {
      const u = new URL(trimmed);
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
    } catch (_) {}
    return trimmed;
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

  function isValidMediaUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    const clean = cleanMediaUrl(rawUrl);
    if (!clean) return false;
    if (clean.startsWith("blob:") || clean.startsWith("data:") || clean.startsWith("javascript:")) return false;
    if (isRestrictedAdultUrl(clean)) return false;
    if (isChunkFragmentUrl(clean)) return false;

    // Filter out image files, tracking beacons, and analytics pixels
    try {
      const u = new URL(clean);
      const p = u.pathname.toLowerCase();
      if (
        /\.(gif|png|jpe?g|webp|svg|ico|css|js|json|xml|txt|html|htm)(\?.*)?$/i.test(p) ||
        p.includes("/ping") || p.includes("/beacon") || p.includes("/analytics") || p.includes("/telemetry") ||
        u.hostname.includes("jwpltx.com") || u.hostname.includes("google-analytics") || u.hostname.includes("doubleclick")
      ) {
        return false;
      }
    } catch (_) {}

    const low = clean.toLowerCase();
    return (
      low.includes(".m3u8") ||
      low.includes("/m3u8") ||
      low.includes(".mpd") ||
      low.includes(".mp4") ||
      low.includes(".webm") ||
      low.includes(".m4v") ||
      low.includes(".flv") ||
      low.includes(".mp3") ||
      low.includes(".m4a") ||
      low.includes(".aac") ||
      low.includes(".wav") ||
      low.includes(".ogg") ||
      low.includes("googlevideo.com/videoplayback") ||
      low.includes("video.twimg.com") ||
      low.includes("video.xx.fbcdn.net") ||
      low.includes("tiktokcdn.com") ||
      low.includes("/uwu/") ||
      low.includes("aniwatch") ||
      low.includes("crystaldrift") ||
      low.includes("megaplay.buzz/stream")
    );
  }

  // Strictly block injection on adult websites
  if (isRestrictedAdultUrl(window.location.href)) {
    return;
  }

  if (window.__savitar_grabber_injected) return;
  window.__savitar_grabber_injected = true;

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

  const isTopFrame = (window === window.top);

  if (!isTopFrame) {
    // ── IFRAME DETECTOR / PROBE ──────────────────────────────────────────────
    // Inside player iframes, NEVER inject DOM elements.
    // Instead, detect the active <video> and streams, and notify window.top.
    let lastReportedKey = null;

    function reportVideoToTop(v) {
      if (!v) return;
      const rawDirect = (v.currentSrc && !v.currentSrc.startsWith("blob:") && !v.currentSrc.startsWith("data:"))
        ? v.currentSrc
        : (v.src && !v.src.startsWith("blob:") && !v.src.startsWith("data:") ? v.src : "");
      const directSrc = cleanMediaUrl(rawDirect);

      let streamCandidate = isValidMediaUrl(directSrc) ? directSrc : "";
      if (!streamCandidate) {
        try {
          const entries = performance.getEntriesByType("resource") || [];
          for (let i = entries.length - 1; i >= 0; i--) {
            const name = cleanMediaUrl(entries[i].name || "");
            if (isValidMediaUrl(name)) {
              if (!/\.(ts|m4s|aac|key)(\?.*)?$/i.test(name)) {
                streamCandidate = name;
                break;
              }
            }
          }
        } catch (_) {}
      }

      function sendReport(streamUrl) {
        if (!streamUrl) return;
        const h = (v.videoHeight && v.videoHeight >= 360) ? Math.min(v.videoHeight, 1080) : 1080;
        const w = (v.videoWidth && v.videoWidth >= 360) ? Math.min(v.videoWidth, 1920) : 1920;
        const dur = (Number.isFinite(v.duration) && v.duration > 0) ? v.duration : 0;

        const reportKey = `${streamUrl}_${h}_${dur}`;
        if (reportKey === lastReportedKey) return;
        lastReportedKey = reportKey;

        try {
          window.top.postMessage({
            source: "savitar_iframe_probe",
            type: "SAVITAR_IFRAME_VIDEO_READY",
            payload: {
              streamUrl: streamUrl,
              videoHeight: h,
              videoWidth: w,
              duration: dur,
              pageUrl: window.location.href,
              title: document.title,
              poster: v.poster || "",
              subtitles: findInPageSubtitles()
            }
          }, "*");
        } catch (_) {}
      }

      if (streamCandidate) {
        sendReport(streamCandidate);
      } else {
        // Query background sniffer for streams recorded for this tab
        try {
          chrome.runtime.sendMessage({ type: "GET_SNIFFED_STREAMS" }, (res) => {
            if (res && res.ok && res.streams && res.streams.length > 0) {
              const valid = res.streams.map(s => cleanMediaUrl(s.url)).filter(u => isValidMediaUrl(u));
              if (valid.length > 0) {
                sendReport(valid[0]);
              }
            }
          });
        } catch (_) {}
      }
    }

    function probeIframe() {
      const videos = Array.from(document.querySelectorAll("video"));
      if (videos.length > 0) {
        reportVideoToTop(videos[0]);
        return;
      }
      try {
        const entries = performance.getEntriesByType("resource") || [];
        for (let i = entries.length - 1; i >= 0; i--) {
          const name = cleanMediaUrl(entries[i].name || "");
          if (isValidMediaUrl(name)) {
            if (!/\.(ts|m4s|aac|key)(\?.*)?$/i.test(name)) {
              reportVideoToTop({ videoHeight: 1080, videoWidth: 1920, duration: 0, poster: "" });
              return;
            }
          }
        }
      } catch (_) {}
    }

    document.addEventListener("play", (e) => {
      if (e.target && e.target.tagName === "VIDEO") reportVideoToTop(e.target);
    }, { capture: true, passive: true });

    document.addEventListener("loadedmetadata", (e) => {
      if (e.target && e.target.tagName === "VIDEO") reportVideoToTop(e.target);
    }, { capture: true, passive: true });

    document.addEventListener("playing", (e) => {
      if (e.target && e.target.tagName === "VIDEO") reportVideoToTop(e.target);
    }, { capture: true, passive: true });

    document.addEventListener("timeupdate", (e) => {
      if (!lastReportedKey && e.target && e.target.tagName === "VIDEO") {
        reportVideoToTop(e.target);
      }
    }, { capture: true, passive: true });

    document.addEventListener("pointerdown", () => {
      setTimeout(probeIframe, 300);
    }, { capture: true, passive: true });

    document.addEventListener("pointermove", () => {
      if (!lastReportedKey) probeIframe();
    }, { capture: true, passive: true });

    probeIframe();
    // Continuous probe every 1.5s until stream is successfully reported
    const probeInterval = setInterval(() => {
      if (!lastReportedKey) {
        probeIframe();
      } else {
        clearInterval(probeInterval);
      }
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
  let lastVideoSrc = null;
  let prewarmUrl = null;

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

  // ── Build DOM Elements in Top Window (Native Nodes to bypass YouTube Trusted Types) ──
  const anchor = document.createElement("div");
  anchor.id = "savitar-floating-anchor";

  const pillBtn = document.createElement("button");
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

  anchor.appendChild(pillBtn);
  anchor.appendChild(dropdownMenu);
  (document.body || document.documentElement).appendChild(anchor);

  const pillTrigger = pillBtn;

  // In-page Toast Notification Container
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
  (document.body || document.documentElement).appendChild(toast);

  // ── Bulletproof Ad Shield & Click Isolation (IDM Style) ───────────────────
  // Stop clicks on the Savitar floating anchor and toast from bubbling up to the host page
  // so rogue ad scripts or clickjack overlays on document/window never intercept Savitar interactions.
  const stopBubbling = (e) => {
    e.stopPropagation();
  };

  ["click", "dblclick", "pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "contextmenu"].forEach(type => {
    anchor.addEventListener(type, stopBubbling);
    toast.addEventListener(type, stopBubbling);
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
    if (!anchor) return;
    const targetParent = document.body || document.documentElement;
    if (!targetParent) return;
    if (anchor.parentElement !== targetParent) {
      try {
        targetParent.appendChild(anchor);
      } catch (_) {}
    }
    if (toast && toast.parentElement !== targetParent) {
      try {
        targetParent.appendChild(toast);
      } catch (_) {}
    }
  }

  function showAnchor() {
    ensureAnchorInDOM();
    if (anchor) anchor.classList.add("savitar-visible");
  }

  function hideAnchor() {
    if (dropdownMenu && dropdownMenu.classList.contains("savitar-open")) return;
    if (anchor) {
      anchor.classList.remove("savitar-visible");
      closeDropdown();
    }
  }

  function updatePillBadge(badge) {
    // Keep button label as 'Download this video' (IDM style)
  }

  function isSameVideoUrl(url1, url2) {
    if (!url1 || !url2) return false;
    try {
      const u1 = new URL(url1);
      const u2 = new URL(url2);
      if (u1.origin !== u2.origin) return false;
      if (u1.pathname !== u2.pathname) return false;
      if (u1.hostname.includes("youtube.com")) {
        return u1.searchParams.get("v") === u2.searchParams.get("v");
      }
      return true;
    } catch (_) {
      return url1.split("?")[0] === url2.split("?")[0];
    }
  }

  function resetOnVideoTransition(newUrl, newSrc = null) {
    if (isSameVideoUrl(newUrl, lastKnownUrl)) {
      lastKnownUrl = newUrl;
      return;
    }
    closeDropdown();
    hideAnchor();
    cachedFormatsUrl = null;
    cachedFormatsData = null;
    inpageYtData = null;
    prewarmUrl = null;
    if (menuContent) {
      safeSetInnerHTML(menuContent, `
        <div style="padding: 8px 10px; font-size: 11px; color: #94a3b8; text-align: center;">
          ⚡ Probing streams...
        </div>
      `);
    }
    lastKnownUrl = newUrl;
    if (newSrc) lastVideoSrc = newSrc;
  }

  function showInpageToast(title, desc) {
    document.getElementById("savitar-toast-title").textContent = title;
    document.getElementById("savitar-toast-desc").textContent = desc;
    toast.classList.add("savitar-toast-active");
    setTimeout(() => {
      toast.classList.remove("savitar-toast-active");
    }, 3200);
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

  function applyCustomPosition(left, top) {
    const minLeft = 8;
    const maxLeft = Math.max(8, window.innerWidth - (anchor.offsetWidth || 180) - 8);
    const minTop = 8;
    const maxTop = Math.max(8, window.innerHeight - (anchor.offsetHeight || 38) - 8);

    const clampedLeft = Math.max(minLeft, Math.min(maxLeft, left));
    const clampedTop = Math.max(minTop, Math.min(maxTop, top));

    anchor.style.position = "fixed";
    anchor.style.left = `${clampedLeft}px`;
    anchor.style.top = `${clampedTop}px`;
    anchor.style.right = "auto";
    anchor.style.bottom = "auto";

    updateDropdownOrientation(clampedLeft, clampedTop);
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
    anchorStartLeft = rect.left;
    anchorStartTop = rect.top;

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
      userCustomPos = { left: rect.left, top: rect.top };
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
    positionAnchor();
    showInpageToast("Savitar Position Reset", "Restored grabber to default position.");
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
    if (window.location.hostname.includes("youtube.com")) {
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
    const host = window.location.hostname.toLowerCase();

    // 1. YouTube
    if (host.includes("youtube.com")) {
      const shortsMatch = window.location.pathname.match(/\/shorts\/([A-Za-z0-9_-]{11})/);
      if (shortsMatch) return `https://www.youtube.com/shorts/${shortsMatch[1]}`;
      const urlParams = new URLSearchParams(window.location.search);
      const v = urlParams.get("v");
      if (v && v.length === 11) return `https://www.youtube.com/watch?v=${v}`;
      return window.location.href;
    }

    // 2. Twitter / X
    if (host.includes("twitter.com") || host.includes("x.com")) {
      const tweet = video.closest('article[data-testid="tweet"], article');
      if (tweet) {
        const statusLink = tweet.querySelector('a[href*="/status/"]');
        if (statusLink && statusLink.href) {
          return statusLink.href.split("?")[0];
        }
      }
    }

    // 3. Instagram
    if (host.includes("instagram.com")) {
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
    if (host.includes("facebook.com")) {
      const fbPost = video.closest('[role="article"], div[data-pagelet*="FeedUnit"], div[class*="userContentWrapper"]');
      if (fbPost) {
        const fbLink = fbPost.querySelector('a[href*="/watch"], a[href*="/reel/"], a[href*="/videos/"]');
        if (fbLink && fbLink.href) {
          return fbLink.href.split("&")[0];
        }
      }
    }

    // 5. TikTok
    if (host.includes("tiktok.com")) {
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
    if (host.includes("reddit.com")) {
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

  function cleanTitleString(str) {
    if (!str || typeof str !== "string") return "";
    let s = str.trim().replace(/\s+/g, " ");
    // Strip leading notification count e.g. "(1) " or "(24) " and trailing " - YouTube"
    s = s.replace(/^\(\d+\)\s*/, "");
    s = s.replace(/\s*[-–|—]\s*YouTube$/i, "");
    s = s.replace(/\s*[-–|—:]\s*(watch\s+all\s+episodes|watch\s+online|watch\s+free|free\s+stream|stream\s+online|anikoto|hianime|aniwatch|gogoanime|9anime|zoro|kickassanime|hd|full\s+episode|english\s+subbed|dubbed).*$/i, "");
    s = s.replace(/\s*(watch\s+all\s+episodes\s+(at|on)\s+\w+|watch\s+online|watch\s+free|free\s+stream|full\s+hd|english\s+subbed\s+free|english\s+dubbed\s+free).*$/i, "");
    return s.trim();
  }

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
    const isYt = window.location.hostname.includes("youtube.com") || window.location.hostname.includes("youtu.be");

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
      if (p.startsWith("/shorts/") || p.startsWith("/embed/")) return p.split("/")[2] || "";
      return u.searchParams.get("v") || "";
    } catch (_) {
      return "";
    }
  }

  function getBestPageThumbnail(videoOrPoster = null) {
    const isValidThumb = (u) => typeof u === "string" && (u.startsWith("http://") || u.startsWith("https://")) && !u.includes("yt_1200.png") && !u.includes("youtube.com/img/");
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
    try {
      const metaImg = topDoc.querySelector('meta[property="og:image"]')?.getAttribute("content")
        || topDoc.querySelector('meta[name="twitter:image"]')?.getAttribute("content")
        || topDoc.querySelector('meta[name="twitter:image:src"]')?.getAttribute("content")
        || topDoc.querySelector('link[rel="image_src"]')?.getAttribute("href");
      if (isValidThumb(metaImg)) {
        return metaImg;
      }
    } catch (_) {}
    try {
      const posterImg = topDoc.querySelector(
        '.film-poster img, .anime-poster img, .poster img, [class*="poster"] img, [class*="thumbnail"] img, img[class*="cover"]'
      );
      if (posterImg) {
        const src = posterImg.getAttribute("data-src") || posterImg.getAttribute("data-lazy-src") || posterImg.getAttribute("data-original") || posterImg.src;
        if (isValidThumb(src)) {
          return src;
        }
      }
    } catch (_) {}
    return "";
  }

  function findActivePlayerElement() {
    // 1. YouTube player
    if (window.location.hostname.includes("youtube.com")) {
      const yt = document.getElementById("movie_player");
      if (yt && yt.offsetWidth >= 200) return yt;
    }

    // 2. Direct <video> elements on page
    const videos = Array.from(document.querySelectorAll("video"));
    for (const v of videos) {
      if (isGenuineMediaVideo(v)) {
        const parentPlayer = v.closest("#player, #player-wrapper, .player, .video-player, .watch-player, [data-testid='videoPlayer'], article");
        return parentPlayer || v.parentElement || v;
      }
    }

    // 3. Common video player containers in DOM (Anikoto, anime sites, embed hosts)
    const containers = [
      document.getElementById("player"),
      document.getElementById("player-wrapper"),
      document.querySelector(".watch-player"),
      document.querySelector(".video-player"),
      document.querySelector(".player-wrapper"),
      document.querySelector(".jwplayer"),
      document.querySelector(".video-js")
    ].filter(Boolean);

    for (const c of containers) {
      if (c.offsetWidth >= 200 && c.offsetHeight >= 120) {
        return c;
      }
    }

    // 4. Video player iframes (MegaPlay, AbyssPlayer, embeds, etc.)
    const iframes = Array.from(document.querySelectorAll("iframe"));
    const playerIframe = iframes.find(f => {
      const src = (f.src || "").toLowerCase();
      const isKnown = /megaplay|abyss|embed|stream|player|video|cdn|plyr|jwplayer|hls/i.test(src);
      const isInside = Boolean(f.closest("#player, #player-wrapper, .player, .video-player, .watch-player"));
      const fs = f.hasAttribute("allowfullscreen");
      const hasSize = (f.offsetWidth >= 200 && f.offsetHeight >= 120);
      return (isKnown || isInside || fs) && hasSize;
    }) || iframes.find(f => f.offsetWidth >= 280 && f.offsetHeight >= 160);

    if (playerIframe) return playerIframe;

    return null;
  }

  function getBestPlayerContainer(video) {
    if (!video) return findActivePlayerElement();
    if (window.location.hostname.includes("youtube.com")) {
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
    if (!player && window.location.hostname.includes("youtube.com")) {
      player = document.getElementById("movie_player") || document.querySelector("ytd-player, .html5-video-player, video");
    }

    if (player) {
      const rect = player.getBoundingClientRect();
      if (rect.width >= 100 && rect.height >= 60) {
        if (anchor.parentElement !== document.documentElement && anchor.parentElement !== document.body) {
          (document.body || document.documentElement).appendChild(anchor);
        }

        const top = Math.max(12, rect.top + 14);
        const right = Math.max(14, window.innerWidth - rect.right + 14);

        anchor.style.position = "fixed";
        anchor.style.top = `${top}px`;
        anchor.style.right = `${right}px`;
        anchor.style.left = "auto";
        anchor.style.bottom = "auto";
        anchor.style.zIndex = "2147483647";
        updateDropdownOrientation(window.innerWidth - right, top);
        return;
      }
    }

    // Fallback: If on YouTube watch page, anchor to top-right of player viewport
    if (window.location.hostname.includes("youtube.com") && (window.location.pathname.includes("/watch") || window.location.pathname.includes("/shorts/"))) {
      if (anchor.parentElement !== document.documentElement && anchor.parentElement !== document.body) {
        (document.body || document.documentElement).appendChild(anchor);
      }
      anchor.style.position = "fixed";
      anchor.style.top = "70px";
      anchor.style.right = "24px";
      anchor.style.left = "auto";
      anchor.style.bottom = "auto";
      anchor.style.zIndex = "2147483647";
      updateDropdownOrientation(window.innerWidth - 24, 70);
      return;
    }

    // Only hide if page has no player candidate and no cached formats (never hide on YouTube watch/shorts)
    const isYtVideoPage = window.location.hostname.includes("youtube.com") && (window.location.pathname.includes("/watch") || window.location.pathname.includes("/shorts/"));
    if (!isYtVideoPage && !hasPlayerOrIframeCandidate() && !cachedFormatsData) {
      hideAnchor();
    }
  }

  function positionAnchorForIframe(iframeEl) {
    if (iframeEl) activeIframeEl = iframeEl;
    positionAnchor(iframeEl);
  }

  async function handleIframeVideoReady(payload, iframeSourceWindow) {
    if (!payload || !payload.streamUrl) return;
    if (!isValidMediaUrl(payload.streamUrl)) return;

    let targetIframe = null;
    const iframes = Array.from(document.querySelectorAll("iframe"));
    for (const f of iframes) {
      try {
        if (f.contentWindow === iframeSourceWindow) {
          targetIframe = f;
          break;
        }
      } catch (_) {}
    }
    if (!targetIframe && iframes.length > 0) {
      targetIframe = iframes.find(f => {
        const src = (f.src || "").toLowerCase();
        return (/megaplay|abyss|embed|stream|player|video|cdn/i.test(src) || f.hasAttribute("allowfullscreen")) && f.offsetWidth >= 200;
      }) || iframes.find(f => f.offsetWidth >= 280 && f.offsetHeight >= 160) || iframes[0];
    }
    if (targetIframe) {
      activeIframeEl = targetIframe;
    }

    const h = (payload.videoHeight && payload.videoHeight >= 360) ? Math.min(payload.videoHeight, 1080) : 1080;
    const streamCandidate = payload.streamUrl;
    const dur = (Number.isFinite(payload.duration) && payload.duration > 0) ? payload.duration : 0;
    const pageTitle = getBestPageTitle(payload.title);
    const posterUrl = getBestPageThumbnail(payload.poster);

    const isHls = streamCandidate.includes(".m3u8") || streamCandidate.includes("/m3u8") || streamCandidate.includes("/uwu/") || streamCandidate.includes("aniwatch") || streamCandidate.includes("crystaldrift");
    // Build initial ladder immediately (0ms instant UI)
    let formats = isHls ? buildHlsLadder(streamCandidate, h) : buildUniversalQualityLadder(streamCandidate, h, dur, pageTitle);

    const iframeSrc = (activeIframeEl && activeIframeEl.src) ? activeIframeEl.src : (targetIframe ? targetIframe.src : "");

    const combinedSubs = [];
    const seenSubUrls = new Set();
    const addSub = (s) => {
      if (s && s.url && !seenSubUrls.has(s.url)) {
        seenSubUrls.add(s.url);
        combinedSubs.push(s);
      }
    };
    if (Array.isArray(payload.subtitles)) payload.subtitles.forEach(addSub);
    findInPageSubtitles().forEach(addSub);

    const readyData = {
      ok: true,
      url: streamCandidate,
      page_url: window.location.href,
      cdn_referer: iframeSrc || window.location.href,
      title: pageTitle,
      duration: dur,
      thumbnail: posterUrl,
      platform: "web",
      formats: formats,
      subtitles: combinedSubs
    };

    cachedFormatsUrl = streamCandidate;
    cachedFormatsData = readyData;

    renderMenu(readyData);
    positionAnchorForIframe(activeIframeEl);
    showAnchor();

    // Background non-blocking manifest parsing for multi-resolution master playlists & subtitles
    if (isHls) {
      chrome.runtime.sendMessage({
        type: "PARSE_HLS_MANIFEST",
        url: streamCandidate
      }).then(manifestRes => {
        if (manifestRes && manifestRes.ok) {
          let updated = false;
          if (manifestRes.variants && manifestRes.variants.length > 0) {
            const enriched = buildHlsLadderFromVariants(streamCandidate, manifestRes.variants);
            if (enriched && enriched.length > 0) {
              readyData.formats = enriched;
              updated = true;
            }
          }
          if (manifestRes.subtitles && manifestRes.subtitles.length > 0) {
            manifestRes.subtitles.forEach(addSub);
            readyData.subtitles = combinedSubs;
            updated = true;
          }
          if (updated) {
            cachedFormatsData = readyData;
            renderMenu(readyData);
          }
        }
      }).catch(() => {});
    }
  }

  async function checkSniffedStreamsAndShow() {
    if (cachedFormatsData && anchor && anchor.classList.contains("savitar-visible")) return;
    if (window.location.hostname.includes("youtube.com")) return;

    // Strict Player Guard: NEVER show floating bar on pages without a genuine player element!
    const player = activeIframeEl || activePlayerContainer || findActivePlayerElement();
    if (!player) return;

    try {
      const sniffRes = await chrome.runtime.sendMessage({ type: "GET_SNIFFED_STREAMS" });
      if (sniffRes && sniffRes.ok && sniffRes.streams && sniffRes.streams.length > 0) {
        const validStreams = sniffRes.streams
          .map(s => ({ ...s, url: cleanMediaUrl(s.url) }))
          .filter(s => isValidMediaUrl(s.url));
        if (validStreams.length > 0) {
          validStreams.sort((a, b) => {
            const aMaster = isMasterUrl(a.url);
            const bMaster = isMasterUrl(b.url);
            if (aMaster && !bMaster) return -1;
            if (!aMaster && bMaster) return 1;
            const aM3u8 = a.url.includes(".m3u8");
            const bM3u8 = b.url.includes(".m3u8");
            if (aM3u8 && !bM3u8) return -1;
            if (!aM3u8 && bM3u8) return 1;
            return (b.size || 0) - (a.size || 0);
          });
          const bestStreamObj = validStreams[0];
          const bestStream = bestStreamObj.url;
          const isHls = bestStream.includes(".m3u8") || bestStream.includes("/m3u8") || bestStream.includes("/uwu/") || bestStream.includes("aniwatch") || bestStream.includes("crystaldrift");
          const dur = (activeVideoEl && Number.isFinite(activeVideoEl.duration) && activeVideoEl.duration > 0) ? activeVideoEl.duration : 0;
          const bestTitle = getBestPageTitle();
          const bestThumb = getBestPageThumbnail(activeVideoEl);
          const iframeSrc = (activeIframeEl && activeIframeEl.src) ? activeIframeEl.src : "";
          const cdnRef = bestStreamObj.initiator || bestStreamObj.documentUrl || iframeSrc || window.location.href;

          const combinedSubs = [];
          const seenSubUrls = new Set();
          const addSub = (s) => {
            if (s && s.url && !seenSubUrls.has(s.url)) {
              seenSubUrls.add(s.url);
              combinedSubs.push(s);
            }
          };
          findInPageSubtitles().forEach(addSub);

          // Build initial ladder in 0ms (instant UI)
          let formats = isHls ? buildHlsLadder(bestStream, 1080) : buildUniversalQualityLadder(bestStream, 1080, dur, bestTitle);

          const readyData = {
            ok: true,
            url: bestStream,
            page_url: window.location.href,
            cdn_referer: cdnRef,
            title: bestTitle,
            duration: dur,
            thumbnail: bestThumb,
            platform: "web",
            formats: formats,
            subtitles: combinedSubs
          };

          cachedFormatsUrl = bestStream;
          cachedFormatsData = readyData;
          renderMenu(readyData);

          // Position over active player container / iframe and show immediately
          positionAnchor();
          showAnchor();

          // Non-blocking background manifest parsing for multi-resolution master playlists & subtitles
          if (isHls) {
            chrome.runtime.sendMessage({
              type: "PARSE_HLS_MANIFEST",
              url: bestStream
            }).then(manifestRes => {
              if (manifestRes && manifestRes.ok) {
                let updated = false;
                if (manifestRes.variants && manifestRes.variants.length > 0) {
                  const enriched = buildHlsLadderFromVariants(bestStream, manifestRes.variants);
                  if (enriched && enriched.length > 0) {
                    readyData.formats = enriched;
                    updated = true;
                  }
                }
                if (manifestRes.subtitles && manifestRes.subtitles.length > 0) {
                  manifestRes.subtitles.forEach(addSub);
                  readyData.subtitles = combinedSubs;
                  updated = true;
                }
                if (updated) {
                  cachedFormatsData = readyData;
                  renderMenu(readyData);
                }
              }
            }).catch(() => {});
          }
        }
      }
    } catch (_) {}
  }

  let hideAnchorTimer = null;
  function scheduleHideAnchor() {
    // IDM Behavior: Never auto-hide when active media or stream exists
    if (activeVideoEl || activeIframeEl || cachedFormatsData) return;
    if (window.location.hostname.includes("youtube.com") && (window.location.pathname.includes("/watch") || window.location.pathname.includes("/shorts/"))) return;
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

  async function analyzeAndShowForDirectVideo(video) {
    if (!video || !isGenuineMediaVideo(video)) return;
    activeVideoEl = video;
    activePlayerContainer = getBestPlayerContainer(video);

    // Immediately position and display the grabber bar over the genuine video player
    positionAnchor(activePlayerContainer);
    showAnchor();

    const host = window.location.hostname.toLowerCase();
    const isYt = host.includes("youtube.com") || host.includes("youtu.be");
    const canonicalSocialUrl = isYt ? cleanMediaUrl(window.location.href) : (extractCanonicalPostUrl(video) || cleanMediaUrl(window.location.href));
    const isKnownPlatform = isYt || /instagram\.com|tiktok\.com|twitter\.com|x\.com|facebook\.com|reddit\.com|vimeo\.com|twitch\.tv|dailymotion\.com|bilibili\.com|rumble\.com|threads\.net|pinterest\.com|kick\.com/i.test(canonicalSocialUrl || host);

    if (isKnownPlatform) {
      let platformName = "web";
      if (isYt) platformName = "youtube";
      else if (host.includes("twitter.com") || host.includes("x.com")) platformName = "twitter";
      else if (host.includes("instagram.com")) platformName = "instagram";
      else if (host.includes("tiktok.com")) platformName = "tiktok";
      else if (host.includes("facebook.com")) platformName = "facebook";
      else if (host.includes("reddit.com")) platformName = "reddit";
      else if (host.includes("vimeo.com")) platformName = "vimeo";
      else if (host.includes("dailymotion.com")) platformName = "dailymotion";

      let vidId = "";
      if (isYt) {
        try {
          const u = new URL(canonicalSocialUrl);
          vidId = u.searchParams.get("v") || (u.pathname.startsWith("/shorts/") ? u.pathname.split("/")[2] : (u.pathname.startsWith("/embed/") ? u.pathname.split("/")[2] : u.pathname.slice(1)));
        } catch (_) {}
      }

      const defaultSocialData = {
        ok: true,
        url: canonicalSocialUrl,
        page_url: canonicalSocialUrl,
        title: getBestPageTitle() || document.title || (isYt ? "YouTube Video" : "Video"),
        duration: (Number.isFinite(video.duration) && video.duration > 0) ? Math.round(video.duration) : 0,
        thumbnail: getBestPageThumbnail(video) || (vidId ? `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg` : ""),
        platform: platformName,
        formats: [
          {
            format_id: "bestvideo[height<=1080]+bestaudio/best",
            label: "1080p Full HD (MP4)",
            sublabel: "1080p",
            height: 1080,
            has_audio: true,
            audio_only: false,
            needs_merge: true,
            kind: "preset"
          },
          {
            format_id: "bestvideo[height<=720]+bestaudio/best",
            label: "720p HD (MP4)",
            sublabel: "720p",
            height: 720,
            has_audio: true,
            audio_only: false,
            needs_merge: true,
            kind: "preset",
            recommended: true
          },
          {
            format_id: "bestvideo[height<=480]+bestaudio/best",
            label: "480p (MP4)",
            sublabel: "480p",
            height: 480,
            has_audio: true,
            audio_only: false,
            needs_merge: true,
            kind: "preset"
          },
          {
            format_id: "bestvideo[height<=360]+bestaudio/best",
            label: "360p (MP4)",
            sublabel: "360p",
            height: 360,
            has_audio: true,
            audio_only: false,
            needs_merge: false,
            kind: "preset"
          },
          {
            format_id: "mp3:bestaudio/best",
            label: "Audio Only (MP3)",
            sublabel: "MP3",
            height: 0,
            has_audio: true,
            audio_only: true,
            needs_merge: false,
            kind: "preset"
          }
        ]
      };
      cachedFormatsUrl = canonicalSocialUrl;
      cachedFormatsData = defaultSocialData;
      renderMenu(defaultSocialData);
      updatePillBadge("1080p");
      positionAnchor(activePlayerContainer);
      showAnchor();
      proactivePrewarm(canonicalSocialUrl);
      return;
    }

    const directSrc = (video.currentSrc && !video.currentSrc.startsWith("blob:") && !video.currentSrc.startsWith("data:"))
      ? video.currentSrc
      : (video.src && !video.src.startsWith("blob:") && !video.src.startsWith("data:") ? video.src : "");

    let finalStream = isValidMediaUrl(directSrc) ? directSrc : "";
    if (!finalStream) {
      const localStreams = findInPageMediaStreams();
      for (const s of localStreams) {
        if (isValidMediaUrl(s.url)) {
          finalStream = s.url;
          break;
        }
      }
    }

    if (!finalStream) {
      // MSE / Blob streams (e.g. Twitter/X, Instagram, TikTok, Reddit, live streams)
      proactivePrewarm();
      await checkSniffedStreamsAndShow();
      return;
    }

    const h = (video.videoHeight && video.videoHeight >= 360) ? Math.min(video.videoHeight, 1080) : 1080;
    const dur = (Number.isFinite(video.duration) && video.duration > 0) ? video.duration : 0;
    const pageTitle = getBestPageTitle();
    const pageThumb = getBestPageThumbnail(video);

    let formats = [];
    const isHls = finalStream.includes(".m3u8") || finalStream.includes("/m3u8");
    const combinedSubs = [];
    const seenSubUrls = new Set();
    const addSub = (s) => {
      if (s && s.url && !seenSubUrls.has(s.url)) {
        seenSubUrls.add(s.url);
        combinedSubs.push(s);
      }
    };
    findInPageSubtitles().forEach(addSub);

    if (isHls) {
      try {
        const manifestRes = await chrome.runtime.sendMessage({
          type: "PARSE_HLS_MANIFEST",
          url: finalStream
        });
        if (manifestRes && manifestRes.ok) {
          if (manifestRes.variants && manifestRes.variants.length > 0) {
            formats = buildHlsLadderFromVariants(finalStream, manifestRes.variants);
          }
          if (manifestRes.subtitles && manifestRes.subtitles.length > 0) {
            manifestRes.subtitles.forEach(addSub);
          }
        }
      } catch (_) {}
      if (!formats.length) {
        formats = buildHlsLadder(finalStream, h);
      }
    } else {
      formats = buildUniversalQualityLadder(finalStream, h, dur, pageTitle);
    }

    const readyData = {
      ok: true,
      url: finalStream,
      page_url: extractCanonicalPostUrl(video),
      title: pageTitle,
      duration: dur,
      thumbnail: pageThumb,
      platform: "web",
      formats: formats,
      subtitles: combinedSubs
    };

    cachedFormatsUrl = finalStream;
    cachedFormatsData = readyData;
    renderMenu(readyData);

    const topTier = formats[0];
    const topBadge = topTier ? (topTier.sublabel || `${topTier.height}p`) : `${h}p`;
    updatePillBadge(topBadge);

    positionAnchor(activePlayerContainer);
    showAnchor();
  }

  function hasPlayerOrIframeCandidate() {
    if (window.location.hostname.includes("youtube.com")) {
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

    const videos = Array.from(document.querySelectorAll("video"));
    if (videos.some(v => isGenuineMediaVideo(v))) {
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

  function initYouTubeGrabber() {
    const host = window.location.hostname.toLowerCase();
    const isYt = host.includes("youtube.com") || host.includes("youtu.be");
    if (!isYt) return;
    const path = window.location.pathname.toLowerCase();
    if (!path.includes("/watch") && !path.includes("/shorts/") && !path.includes("/embed/") && !path.includes("/live/")) return;

    const canonicalUrl = cleanMediaUrl(window.location.href);
    let vidId = "";
    try {
      const u = new URL(canonicalUrl);
      vidId = u.searchParams.get("v") || (path.startsWith("/shorts/") ? path.split("/")[2] : (path.startsWith("/live/") || path.startsWith("/embed/") ? path.split("/")[2] : ""));
    } catch (_) {}

    const ytVideoEl = document.querySelector("#movie_player video, video");
    const ytLiveDur = (ytVideoEl && Number.isFinite(ytVideoEl.duration) && ytVideoEl.duration > 0) ? Math.round(ytVideoEl.duration) : 0;

    const defaultSocialData = {
      ok: true,
      url: canonicalUrl,
      page_url: canonicalUrl,
      title: getBestPageTitle() || document.title || "YouTube Video",
      duration: ytLiveDur,
      thumbnail: vidId ? `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg` : "",
      platform: "youtube",
      formats: [
        {
          format_id: "bestvideo[height<=1080]+bestaudio/best",
          label: "1080p Full HD (MP4)",
          sublabel: "1080p",
          height: 1080,
          has_audio: true,
          audio_only: false,
          needs_merge: true,
          kind: "preset"
        },
        {
          format_id: "bestvideo[height<=720]+bestaudio/best",
          label: "720p HD (MP4)",
          sublabel: "720p",
          height: 720,
          has_audio: true,
          audio_only: false,
          needs_merge: true,
          kind: "preset",
          recommended: true
        },
        {
          format_id: "bestvideo[height<=480]+bestaudio/best",
          label: "480p (MP4)",
          sublabel: "480p",
          height: 480,
          has_audio: true,
          audio_only: false,
          needs_merge: true,
          kind: "preset"
        },
        {
          format_id: "bestvideo[height<=360]+bestaudio/best",
          label: "360p (MP4)",
          sublabel: "360p",
          height: 360,
          has_audio: true,
          audio_only: false,
          needs_merge: false,
          kind: "preset"
        },
        {
          format_id: "mp3:bestaudio/best",
          label: "Audio Only (MP3)",
          sublabel: "MP3",
          height: 0,
          has_audio: true,
          audio_only: true,
          needs_merge: false,
          kind: "preset"
        }
      ]
    };
    lastKnownUrl = canonicalUrl;
    if (cachedFormatsData && cachedFormatsUrl === canonicalUrl) {
      const freshTitle = getBestPageTitle();
      if (!isGenericTitle(freshTitle)) {
        cachedFormatsData.title = freshTitle;
      }
      if (!cachedFormatsData.thumbnail || cachedFormatsData.thumbnail.includes("yt_1200.png")) {
        cachedFormatsData.thumbnail = vidId ? `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg` : getBestPageThumbnail();
      }
      positionAnchor();
      showAnchor();
      proactivePrewarm(canonicalUrl);
      return;
    }
    cachedFormatsUrl = canonicalUrl;
    cachedFormatsData = defaultSocialData;
    renderMenu(defaultSocialData);
    updatePillBadge("1080p");
    positionAnchor();
    showAnchor();
    proactivePrewarm(canonicalUrl);
  }

  function scanAndAttachVideos() {
    if (cachedFormatsData && anchor.classList.contains("savitar-visible")) {
      return;
    }
    const isYt = window.location.hostname.includes("youtube.com") || window.location.hostname.includes("youtu.be");
    if (isYt && (window.location.pathname.includes("/watch") || window.location.pathname.includes("/shorts/") || window.location.pathname.includes("/live/") || window.location.pathname.includes("/embed/"))) {
      initYouTubeGrabber();
      return;
    }
    const videos = Array.from(document.querySelectorAll("video"));
    for (const v of videos) {
      if (isGenuineMediaVideo(v)) {
        if (v.readyState >= 1 || v.videoHeight >= 360 || v.currentSrc) {
          analyzeAndShowForDirectVideo(v);
        } else {
          v.addEventListener("loadedmetadata", () => analyzeAndShowForDirectVideo(v), { once: true });
          v.addEventListener("play", () => analyzeAndShowForDirectVideo(v), { once: true });
        }
        return;
      }
    }
    // Only check background sniffer if a candidate player container or iframe exists on the page
    if (hasPlayerOrIframeCandidate()) {
      checkSniffedStreamsAndShow();
    }
  }

  // On YouTube, trigger proactive handshake and instant grabber initialization
  if (window.location.hostname.includes("youtube.com") || window.location.hostname.includes("youtu.be")) {
    initYouTubeGrabber();
    proactivePrewarm();
    [250, 700, 1600].forEach(delay => setTimeout(() => {
      initYouTubeGrabber();
      proactivePrewarm();
    }, delay));
  }

  // Scan immediately if page has potential media
  if (hasPlayerOrIframeCandidate()) {
    initYouTubeGrabber();
    scanAndAttachVideos();
  }

  // Scan on DOM load
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      initYouTubeGrabber();
      if (window.location.hostname.includes("youtube.com")) proactivePrewarm();
      if (hasPlayerOrIframeCandidate()) scanAndAttachVideos();
    });
  }
  window.addEventListener("load", () => {
    initYouTubeGrabber();
    if (window.location.hostname.includes("youtube.com")) proactivePrewarm();
    if (hasPlayerOrIframeCandidate()) scanAndAttachVideos();
  });

  // Scan on dynamic player insertions and clean up if all players were removed from page (e.g. WhatsApp status closed)
  try {
    const mo = new MutationObserver(() => {
      ensureAnchorInDOM();
      if (hasPlayerOrIframeCandidate()) {
        scanAndAttachVideos();
        if (cachedFormatsData && anchor && !anchor.classList.contains("savitar-visible")) {
          positionAnchor();
          showAnchor();
        }
      }
    });
    mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
  } catch (_) {}

  // Continuous heartbeat scan while bar is hidden: 600ms initial burst, then steady 1000ms
  const burstTimer = setInterval(() => {
    if (anchor && anchor.classList.contains("savitar-visible") && cachedFormatsData) {
      clearInterval(burstTimer);
      return;
    }
    if (hasPlayerOrIframeCandidate()) {
      scanAndAttachVideos();
    }
  }, 600);
  setTimeout(() => clearInterval(burstTimer), 4000);

  const heartbeatTimer = setInterval(() => {
    ensureAnchorInDOM();
    if (hasPlayerOrIframeCandidate()) {
      if (!anchor.classList.contains("savitar-visible") || !cachedFormatsData) {
        scanAndAttachVideos();
      } else {
        positionAnchor();
      }
    }
  }, 1000);

  // Monitor video hover, iframe interactions and playback
  document.addEventListener("mouseover", (e) => {
    const target = e.target;
    if (anchor && anchor.contains(target)) {
      cancelHideAnchor();
      return;
    }
    if (window.location.hostname.includes("youtube.com") && isPreviewVideo(target)) return;

    const video = target.tagName === "VIDEO" ? target : target.querySelector?.("video");
    if (video && isGenuineMediaVideo(video)) {
      cancelHideAnchor();
      analyzeAndShowForDirectVideo(video);
    } else if (activePlayerContainer && activePlayerContainer.contains(target)) {
      cancelHideAnchor();
    } else if (target.tagName === "IFRAME" || target.closest?.("iframe, .player, .video-player, #player")) {
      cancelHideAnchor();
      checkSniffedStreamsAndShow();
    }
  }, { passive: true });

  document.addEventListener("mouseout", (e) => {
    // IDM Behavior: Grabber bar stays persistent on active media players
  }, { passive: true });

  document.addEventListener("click", (e) => {
    if (anchor && anchor.contains(e.target)) return;
    setTimeout(() => {
      if (!cachedFormatsData || !anchor.classList.contains("savitar-visible")) {
        checkSniffedStreamsAndShow();
      }
    }, 400);
  }, { passive: true });

  // Hook playback events for instant pre-warming
  document.addEventListener("play", (e) => {
    if (e.target && e.target.tagName === "VIDEO") {
      if (isGenuineMediaVideo(e.target)) {
        cancelHideAnchor();
        analyzeAndShowForDirectVideo(e.target);
      }
    }
  }, { capture: true, passive: true });

  document.addEventListener("ended", (e) => {
    if (e.target && e.target.tagName === "VIDEO") {
      if (e.target === activeVideoEl) {
        scheduleHideAnchor();
      }
    }
  }, { capture: true, passive: true });

  // ── SPA Navigation & Video Transition Watchers ───────────────────────────
  window.addEventListener("yt-navigate-start", () => {
    resetOnVideoTransition(window.location.href);
  });

  window.addEventListener("yt-navigate-finish", () => {
    resetOnVideoTransition(window.location.href);
    initYouTubeGrabber();
    setTimeout(() => {
      initYouTubeGrabber();
      const video = document.getElementById("movie_player")?.querySelector("video") || document.querySelector("video");
      if (video && !isPreviewVideo(video)) {
        analyzeAndShowForDirectVideo(video);
      }
    }, 250);
  });

  window.addEventListener("popstate", () => resetOnVideoTransition(window.location.href));
  window.addEventListener("hashchange", () => resetOnVideoTransition(window.location.href));

  // URL Watchdog in case navigation doesn't trigger standard events
  setInterval(() => {
    const currentUrl = window.location.href;
    if (currentUrl !== lastKnownUrl) {
      if (!isSameVideoUrl(currentUrl, lastKnownUrl)) {
        resetOnVideoTransition(currentUrl);
        setTimeout(scanAndAttachVideos, 250);
      } else {
        lastKnownUrl = currentUrl;
      }
    }
  }, 400);

  // Hook media changes on HTML5 players
  document.addEventListener("loadstart", (e) => {
    if (e.target && e.target.tagName === "VIDEO") {
      if (window.location.hostname.includes("youtube.com") && isPreviewVideo(e.target)) {
        return;
      }
      if (window.location.hostname.includes("youtube.com")) {
        return; // YouTube navigations are handled cleanly by yt-navigate and URL watchdog
      }
      const src = e.target.currentSrc || e.target.src;
      // Ignore blob / MSE starts so we don't wipe active grabber session
      if (src && !src.startsWith("blob:") && !src.startsWith("data:") && src !== lastVideoSrc) {
        resetOnVideoTransition(window.location.href, src);
      }
    }
  }, { capture: true, passive: true });

  document.addEventListener("emptied", (e) => {
    if (e.target && e.target.tagName === "VIDEO") {
      closeDropdown();
    }
  }, { capture: true, passive: true });

  // Escape key closes open dropdown
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeDropdown();
    }
  });

  window.addEventListener("scroll", () => {
    if (anchor.classList.contains("savitar-visible") && !userCustomPos) {
      if (activeIframeEl) {
        positionAnchorForIframe(activeIframeEl);
      } else if (activePlayerContainer) {
        positionAnchor(activePlayerContainer);
      }
    }
  }, { passive: true });

  window.addEventListener("resize", () => {
    if (anchor.classList.contains("savitar-visible") && !userCustomPos) {
      if (activeIframeEl) {
        positionAnchorForIframe(activeIframeEl);
      } else if (activePlayerContainer) {
        positionAnchor(activePlayerContainer);
      }
    }
  }, { passive: true });

  // ── In-Page & Iframe Messaging Listener ──────────────────────────────────
  window.addEventListener("message", (e) => {
    // 1. YouTube In-Page Sniffer Listener (0ms Stream Extraction)
    if (e.source === window && e.data && e.data.source === "savitar_inpage_yt" && e.data.type === "YT_STREAM_DATA") {
      inpageYtData = e.data.payload;
      const parsed = parseInpageYtFormats(inpageYtData);
      if (parsed && parsed.formats && parsed.formats.length) {
        cachedFormatsUrl = getCurrentMediaUrl();
        cachedFormatsData = parsed;
        const topTier = parsed.formats[0];
        const topBadge = topTier ? (topTier.sublabel || `${topTier.height}p`) : "HD";
        updatePillBadge(topBadge);
        renderMenu(parsed);
        positionAnchor();
        showAnchor();
      }
      return;
    }

    // 2. Iframe Video Detection Probe
    if (e.data && e.data.source === "savitar_iframe_probe" && e.data.type === "SAVITAR_IFRAME_VIDEO_READY") {
      handleIframeVideoReady(e.data.payload, e.source);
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
          format_id: `${f.itag}/bestaudio/best`,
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

    return {
      ok: true,
      url: data.url || window.location.href,
      title: data.title || document.title,
      duration: parseInt(data.duration, 10) || 0,
      thumbnail: data.thumbnail || "",
      platform: "youtube",
      formats: formats
    };
  }

  // ── Proactive Pre-Warming (Background Instant Cache) ──────────────────────
  function proactivePrewarm(explicitUrl = "") {
    const rawUrl = explicitUrl || getCurrentMediaUrl();
    const url = cleanMediaUrl(rawUrl) || rawUrl;
    if (prewarmUrl === url) return;
    prewarmUrl = url;

    // 1. If on YouTube, request in-page player response from MAIN world AND pre-warm backend
    if (window.location.hostname.includes("youtube.com")) {
      window.postMessage({ source: "savitar_content", type: "REQ_YT_DATA" }, "*");
    }

    const isKnownPlatform = /youtube\.com|youtu\.be|instagram\.com|tiktok\.com|twitter\.com|x\.com|facebook\.com|reddit\.com|vimeo\.com|twitch\.tv|dailymotion\.com|bilibili\.com|rumble\.com|threads\.net|pinterest\.com|kick\.com/i.test(url);
    const isDirectManifest = url.includes(".m3u8") || url.includes(".mpd");

    // Only pre-warm backend for platforms where yt-dlp is genuinely supported
    if (!isKnownPlatform && !isDirectManifest) {
      return;
    }

    // 2. Proactively probe background service worker (returns in 1ms if cached, ~2.2s uncached)
    chrome.runtime.sendMessage({
      type: "EXTRACT_URL",
      url: url
    }).then(resp => {
      if (resp && resp.ok && resp.formats && resp.formats.length) {
        cachedFormatsUrl = url;
        cachedFormatsData = resp;
        const presets = resp.formats.filter(f => f.kind === "preset" && !f.audio_only);
        const topTier = presets.length ? presets[0] : resp.formats[0];
        if (topTier && topTier.height) {
          const topBadge = topTier.height >= 2160 ? "4K" : (topTier.height >= 1440 ? "2K" : `${topTier.height}p`);
          updatePillBadge(topBadge);
        }
        renderMenu(resp);
      }
    }).catch(() => {});
  }

  // ── Format Menu Rendering & Download Handling ────────────────────────────
  function getCurrentMediaUrl() {
    // 1. Direct media URL on <video> element (if not a local blob / data URI)
    if (activeVideoEl && activeVideoEl.currentSrc) {
      const src = activeVideoEl.currentSrc;
      if (!src.startsWith("blob:") && !src.startsWith("data:") && (src.startsWith("http://") || src.startsWith("https://"))) {
        return src;
      }
    }
    // 2. Direct media URL on child <source> tag
    if (activeVideoEl) {
      const srcTag = activeVideoEl.querySelector("source[src]");
      if (srcTag && srcTag.src && !srcTag.src.startsWith("blob:") && !srcTag.src.startsWith("data:")) {
        return srcTag.src;
      }
    }
    // 3. Extract exact canonical post/tweet/reel URL for social platforms
    if (activeVideoEl) {
      const canonical = extractCanonicalPostUrl(activeVideoEl);
      if (canonical) return canonical;
    }
    // 4. Clean canonical page URL for backend extraction (yt-dlp supports 1,800+ sites)
    return window.location.href;
  }

  function findInPageMediaStreams() {
    try {
      const entries = performance.getEntriesByType("resource") || [];
      const media = [];
      const seen = new Set();
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        const name = e.name || "";
        if (!name || name.startsWith("blob:") || name.startsWith("data:") || isRestrictedAdultUrl(name) || isChunkFragmentUrl(name)) continue;
        const isHls = /\.m3u8(\?.*)?$/i.test(name) || name.includes("/m3u8") || name.includes(".m3u8");
        const isMpd = /\.mpd(\?.*)?$/i.test(name) || name.includes(".mpd");
        const isMp4 = /\.(mp4|webm|m4v)(\?.*)?$/i.test(name);
        if (/\.(ts|m4s|aac|key)(\?.*)?$/i.test(name) || isChunkFragmentUrl(name)) continue;

        if ((isHls || isMpd || isMp4) && !seen.has(name)) {
          seen.add(name);
          media.push({
            url: name,
            type: isHls ? "m3u8" : (isMpd ? "mpd" : "mp4"),
            size: e.transferSize || e.decodedBodySize || 0
          });
        }
      }
      return media;
    } catch (_) {
      return [];
    }
  }

  function isMasterUrl(u) {
    if (!u || typeof u !== "string") return false;
    const low = u.toLowerCase();
    return low.includes("master") || low.includes("playlist") || low.includes("manifest");
  }

  function buildHlsLadderFromVariants(m3u8Url, variants) {
    const ladder = [...variants].sort((a, b) => b.height - a.height);
    const dur = (activeVideoEl && Number.isFinite(activeVideoEl.duration) && activeVideoEl.duration > 0) ? activeVideoEl.duration : 0;
    const formats = [];

    for (let i = 0; i < ladder.length; i++) {
      const item = ladder[i];
      const h = item.height;
      const approxBytes = dur > 0 && item.bandwidth > 0 ? Math.round((item.bandwidth / 8) * dur) : 0;
      const isTop = i === 0;
      formats.push({
        format_id: `bestvideo[height<=${h}]+bestaudio[ext=m4a]/bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`,
        label: `${h}p ${h >= 2160 ? '4K' : (h >= 1440 ? '2K' : (h >= 1080 ? 'Full HD' : (h >= 720 ? 'HD' : 'SD')))} (MP4)`,
        sublabel: `${h}p`,
        height: h,
        filesize: approxBytes,
        filesize_approx: approxBytes,
        url: item.url,
        has_audio: true,
        audio_only: false,
        needs_merge: true,
        kind: "preset",
        recommended: isTop
      });
    }

    const approxAudioBytes = dur > 0 ? Math.round((160000 / 8) * dur) : 0;
    formats.push({
      format_id: "mp3:bestaudio/best",
      label: "Audio Only (MP3)",
      sublabel: "MP3",
      height: 0,
      filesize: approxAudioBytes,
      filesize_approx: approxAudioBytes,
      url: m3u8Url,
      has_audio: true,
      audio_only: true,
      needs_merge: false,
      kind: "preset"
    });

    return formats;
  }

  function buildUniversalQualityLadder(streamUrl, detectedH = 1080, duration = 0, pageTitle = "") {
    const isHls = streamUrl && (streamUrl.includes(".m3u8") || streamUrl.includes("/m3u8"));
    const standardTiers = [
      { height: 1080, label: "1080p Full HD", sublabel: "1080p", badge: "1080p", bw: 4500000 },
      { height: 720,  label: "720p HD", sublabel: "720p", badge: "720p", bw: 2500000 },
      { height: 480,  label: "480p SD", sublabel: "480p", badge: "480p", bw: 1200000 },
      { height: 360,  label: "360p SD", sublabel: "360p", badge: "360p", bw: 600000 }
    ];

    const maxH = Math.min(Math.max(detectedH || 1080, 360), 1080);
    const applicable = standardTiers.filter(t => t.height <= maxH);
    if (!applicable.some(t => t.height === maxH) && maxH >= 360) {
      applicable.unshift({
        height: maxH,
        label: `${maxH}p HD`,
        sublabel: `${maxH}p`,
        badge: `${maxH}p`,
        bw: 3500000
      });
    }
    if (!applicable.length) {
      applicable.push(standardTiers[0]);
    }

    const dur = (Number.isFinite(duration) && duration > 0) ? duration : 0;
    const formats = [];

    for (let i = 0; i < applicable.length; i++) {
      const tier = applicable[i];
      const approxBytes = dur > 0 ? Math.round((tier.bw / 8) * dur) : 0;
      const isTop = i === 0;

      formats.push({
        format_id: isHls ? "best" : `bestvideo[height<=${tier.height}]+bestaudio[ext=m4a]/bestvideo[height<=${tier.height}]+bestaudio/best[height<=${tier.height}]/best`,
        label: `${tier.label} (MP4)`,
        sublabel: tier.sublabel,
        height: tier.height,
        filesize: approxBytes,
        filesize_approx: approxBytes,
        url: streamUrl,
        has_audio: true,
        audio_only: false,
        needs_merge: Boolean(isHls),
        kind: "preset",
        recommended: isTop
      });
    }

    // Audio Only option (MP3)
    const approxAudioBytes = dur > 0 ? Math.round((160000 / 8) * dur) : 0;
    formats.push({
      format_id: "mp3:bestaudio/best",
      label: "Audio Only (MP3)",
      sublabel: "MP3",
      height: 0,
      filesize: approxAudioBytes,
      filesize_approx: approxAudioBytes,
      url: streamUrl,
      has_audio: true,
      audio_only: true,
      needs_merge: false,
      kind: "preset"
    });

    return formats;
  }

  function buildHlsLadder(m3u8Url, activeH = 1080, manifestText = "") {
    const ladder = [];
    const seenHeights = new Set();

    if (manifestText) {
      const lines = manifestText.split("\n");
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
              subUrl = new URL(nextLine, m3u8Url).href;
            } catch (_) {}
            if (!seenHeights.has(h)) {
              seenHeights.add(h);
              ladder.push({
                height: h,
                url: subUrl,
                bandwidth: bw
              });
            }
          }
        }
      }
    }

    // If master manifest didn't list sub-resolutions, cap standard heights at 1080p
    if (!ladder.length) {
      const standardHeights = [1080, 720, 480, 360];
      const maxH = Math.min(Math.max(activeH || 1080, 360), 1080);
      for (const h of standardHeights) {
        if (h <= maxH || h === 1080) {
          ladder.push({
            height: h,
            url: m3u8Url,
            bandwidth: h === 1080 ? 4500000 : (h === 720 ? 2500000 : (h === 480 ? 1200000 : 600000))
          });
        }
      }
    }

    ladder.sort((a, b) => b.height - a.height);

    const dur = (activeVideoEl && Number.isFinite(activeVideoEl.duration) && activeVideoEl.duration > 0) ? activeVideoEl.duration : 0;
    const formats = [];

    for (let i = 0; i < ladder.length; i++) {
      const item = ladder[i];
      const h = item.height;
      const approxBytes = dur > 0 && item.bandwidth > 0 ? Math.round((item.bandwidth / 8) * dur) : 0;
      const isTop = i === 0;
      formats.push({
        format_id: `bestvideo[height<=${h}]+bestaudio[ext=m4a]/bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`,
        label: `${h}p ${h >= 2160 ? '4K' : (h >= 1440 ? '2K' : (h >= 1080 ? 'Full HD' : (h >= 720 ? 'HD' : 'SD')))} (MP4)`,
        sublabel: `${h}p`,
        height: h,
        filesize: approxBytes,
        filesize_approx: approxBytes,
        url: item.url,
        has_audio: true,
        audio_only: false,
        needs_merge: true,
        kind: "preset",
        recommended: isTop
      });
    }

    // Always offer Audio Only option
    const approxAudioBytes = dur > 0 ? Math.round((160000 / 8) * dur) : 0;
    formats.push({
      format_id: "mp3:bestaudio/best",
      label: "Audio Only (MP3)",
      sublabel: "MP3",
      height: 0,
      filesize: approxAudioBytes,
      filesize_approx: approxAudioBytes,
      url: m3u8Url,
      has_audio: true,
      audio_only: true,
      needs_merge: false,
      kind: "preset"
    });

    return formats;
  }

  function buildSniffedData(streams, fallbackUrl, parsedVariants = null) {
    if (!streams || !streams.length) return null;
    const sorted = [...streams].sort((a, b) => {
      const aIsMaster = isMasterUrl(a.url);
      const bIsMaster = isMasterUrl(b.url);
      if (aIsMaster && !bIsMaster) return -1;
      if (!aIsMaster && bIsMaster) return 1;

      const aIsM3u8 = a.type === "m3u8" || a.url.includes(".m3u8");
      const bIsM3u8 = b.type === "m3u8" || b.url.includes(".m3u8");
      if (aIsM3u8 && !bIsM3u8) return -1;
      if (!aIsM3u8 && bIsM3u8) return 1;

      return (b.size || 0) - (a.size || 0);
    });

    const primary = sorted[0];
    const isHls = primary.type === "m3u8" || primary.url.includes(".m3u8") || primary.url.includes("/m3u8");
    const h = (activeVideoEl && activeVideoEl.videoHeight) ? Math.min(activeVideoEl.videoHeight, 1080) : 1080;

    let formats = [];
    if (isHls) {
      if (parsedVariants && parsedVariants.length > 0) {
        formats = buildHlsLadderFromVariants(primary.url, parsedVariants);
      } else {
        formats = buildHlsLadder(primary.url, h);
      }
    } else {
      formats = buildUniversalQualityLadder(primary.url, h, activeVideoEl?.duration);
    }

    const iframeSrc = (activeIframeEl && activeIframeEl.src) ? activeIframeEl.src : "";
    const cdnRef = primary.initiator || primary.documentUrl || iframeSrc || window.location.href;

    return {
      ok: true,
      url: primary.url,
      page_url: window.location.href,
      cdn_referer: cdnRef,
      title: getBestPageTitle(document.title),
      duration: (activeVideoEl && Number.isFinite(activeVideoEl.duration) && activeVideoEl.duration > 0) ? activeVideoEl.duration : 0,
      thumbnail: getBestPageThumbnail(activeVideoEl?.poster),
      platform: "web",
      formats: formats
    };
  }

  async function loadFormatsForCurrentVideo() {
    const url = getCurrentMediaUrl();

    // Cache hit: 0ms Instant Render!
    if (cachedFormatsUrl === url && cachedFormatsData) {
      renderMenu(cachedFormatsData);
      return;
    }

    // In-page YouTube stream hit: 0ms Instant Render!
    if (inpageYtData && inpageYtData.url === url) {
      const parsed = parseInpageYtFormats(inpageYtData);
      if (parsed) {
        cachedFormatsUrl = url;
        cachedFormatsData = parsed;
        renderMenu(parsed);
        return;
      }
    }

    // If cachedFormatsData is already populated, render it
    if (cachedFormatsData) {
      renderMenu(cachedFormatsData);
      return;
    }

    // Fast synchronous path: check if active video or local stream is a valid media URL
    if (activeVideoEl && !url.includes("youtube.com")) {
      const directSrc = (activeVideoEl.currentSrc && !activeVideoEl.currentSrc.startsWith("blob:") && !activeVideoEl.currentSrc.startsWith("data:") && isValidMediaUrl(activeVideoEl.currentSrc))
        ? activeVideoEl.currentSrc
        : (activeVideoEl.src && !activeVideoEl.src.startsWith("blob:") && !activeVideoEl.src.startsWith("data:") && isValidMediaUrl(activeVideoEl.src) ? activeVideoEl.src : "");
      let streamCandidate = directSrc;
      if (!streamCandidate) {
        const localStreams = findInPageMediaStreams();
        if (localStreams.length > 0 && isValidMediaUrl(localStreams[0].url)) {
          streamCandidate = localStreams[0].url;
        }
      }

      if (streamCandidate) {
        const h = (activeVideoEl.videoHeight && activeVideoEl.videoHeight >= 360) ? Math.min(activeVideoEl.videoHeight, 1080) : 1080;
        const instantLadder = buildUniversalQualityLadder(streamCandidate, h, activeVideoEl.duration || 0, document.title);
        const instantData = {
          ok: true,
          url: streamCandidate,
          page_url: window.location.href,
          title: document.title || "Web Video",
          duration: (Number.isFinite(activeVideoEl.duration) && activeVideoEl.duration > 0) ? activeVideoEl.duration : 0,
          thumbnail: activeVideoEl.poster || "",
          platform: "web",
          formats: instantLadder
        };
        cachedFormatsUrl = streamCandidate;
        cachedFormatsData = instantData;
        renderMenu(instantData);
        return;
      }
    }

    // Check background sniffer for streams
    try {
      const sniffRes = await chrome.runtime.sendMessage({ type: "GET_SNIFFED_STREAMS" });
      if (sniffRes && sniffRes.ok && sniffRes.streams && sniffRes.streams.length > 0) {
        const validStreams = sniffRes.streams.filter(s => isValidMediaUrl(s.url));
        if (validStreams.length > 0) {
          const bestStream = validStreams[0].url;
          const sniffData = buildSniffedData(validStreams, bestStream);
          if (sniffData) {
            cachedFormatsUrl = bestStream;
            cachedFormatsData = sniffData;
            renderMenu(sniffData);
            return;
          }
        }
      }
    } catch (_) {}

    // Only send to backend extract if it's a known supported platform
    const isKnownPlatform = /youtube\.com|youtu\.be|instagram\.com|tiktok\.com|twitter\.com|x\.com|facebook\.com|reddit\.com|vimeo\.com|twitch\.tv|dailymotion\.com|bilibili\.com|rumble\.com|threads\.net|pinterest\.com|kick\.com/i.test(url);
    if (!isKnownPlatform && !isValidMediaUrl(url)) {
      renderFallbackMenu(url, "Waiting for stream playback. Please click Play on the video.");
      return;
    }

    if (!cachedFormatsData) {
      safeSetInnerHTML(menuContent, `
        <div style="padding: 10px; font-size: 11px; color: #00e5ff; text-align: center; display: flex; align-items: center; justify-content: center; gap: 6px;">
          <span style="animation: spin 1s linear infinite;">⚡</span> Analyzing video qualities...
        </div>
      `);
    }

    const localStreams = findInPageMediaStreams();
    const bestExtractUrl = isKnownPlatform ? url : ((localStreams.length > 0 && localStreams[0].url) ? localStreams[0].url : url);

    try {
      const extractTimeout = 10000;
      const extractPromise = new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "EXTRACT_URL", url: bestExtractUrl })
          .then(resolve)
          .catch(e => resolve({ ok: false, error: e.message }));
        setTimeout(() => resolve({ ok: false, error: "TIMEOUT" }), extractTimeout);
      });

      const resp = await extractPromise;

      if (resp && resp.ok && resp.formats && resp.formats.length && (resp.formats.length > 1 || !cachedFormatsData)) {
        if (isKnownPlatform) resp.url = url;
        cachedFormatsUrl = url;
        cachedFormatsData = resp;
        renderMenu(resp);
      } else if (!cachedFormatsData) {
        renderFallbackMenu(url, resp?.error === "TIMEOUT" ? "Custom stream detected. Send link to Savitar." : (resp?.error || resp?.message || "Could not probe stream ladder."));
      }
    } catch (err) {
      if (!cachedFormatsData) {
        renderFallbackMenu(url, "Desktop app offline or unreachable.");
      }
    }
  }

  function renderMenu(data) {
    const formats = data.formats || [];
    const presets = formats.filter(f => f.kind === "preset");
    const candidates = presets.length ? presets : formats;

    let html = `<div style="max-height: 320px; overflow-y: auto; overflow-x: hidden; padding-right: 2px;">`;

    const seenHeights = new Set();
    const videoItems = [];
    const audioItems = [];

    for (const f of candidates) {
      if (f.audio_only || f.tier === "audio") {
        audioItems.push(f);
      } else {
        const h = f.height || 0;
        if (h && !seenHeights.has(h)) {
          seenHeights.add(h);
          videoItems.push(f);
        }
      }
    }

    videoItems.sort((a, b) => (b.height || 0) - (a.height || 0));

    const hasSubs = Array.isArray(data.subtitles) && data.subtitles.length > 0;
    const subBadge = hasSubs ? `<span class="savitar-badge-res" style="background: rgba(16, 185, 129, 0.2); color: #10b981; border: 1px solid rgba(16, 185, 129, 0.3); font-size: 10px; margin-left: 4px;">+CC</span>` : "";

    // Display ALL available video qualities (no slice truncation)
    for (const f of videoItems) {
      const label = f.sublabel || `${f.height}p`;
      const badge = f.height >= 2160 ? "4K" : (f.height >= 1440 ? "2K" : (f.height >= 1080 ? "1080p" : `${f.height}p`));
      const fSize = f.filesize_bytes || f.filesize || 0;
      const sizeStr = fSize ? (f.needs_merge ? `~${formatBytes(fSize)}` : formatBytes(fSize)) : (f.filesize_approx ? `~${formatBytes(f.filesize_approx)}` : "");

      const displayLabel = f.label || `${label} (MP4)`;
      html += `
        <button class="savitar-menu-item" data-fid="${f.format_id}" data-flabel="${displayLabel}">
          <div class="savitar-menu-left">
            <span class="savitar-badge-res">${badge}</span>
            <span>${displayLabel}</span>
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
          <button class="savitar-menu-item" data-fid="${a.format_id}" data-flabel="${displayLabel}">
            <div class="savitar-menu-left">
              <span class="savitar-badge-res savitar-badge-audio">${badge}</span>
              <span>${displayLabel}</span>
            </div>
            <span class="savitar-size">${sizeStr}</span>
          </button>
        `;
      }
    }

    html += `</div>`;
    safeSetInnerHTML(menuContent, html);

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
        const fid = btn.dataset.fid;
        const flabel = btn.dataset.flabel;
        const targetFormat = candidates.find(c => c.format_id === fid) || candidates[0];

        closeDropdown();

        const pageRefUrl = data.page_url || window.location.href;
        const isKnown = /youtube\.com|youtu\.be|instagram\.com|tiktok\.com|twitter\.com|x\.com|facebook\.com|reddit\.com|vimeo\.com|twitch\.tv|dailymotion\.com|bilibili\.com|rumble\.com|threads\.net|pinterest\.com|kick\.com/i.test(pageRefUrl);

        let streamUrl = "";
        let directUrl = "";

        if (isKnown) {
          // For known platforms, the primary download URL MUST ALWAYS be the canonical webpage/post URL!
          // Raw chunk streams (googlevideo, twimg, fbcdn) must NEVER hijack the task URL.
          streamUrl = cleanMediaUrl(pageRefUrl);
          if (targetFormat.url && isValidMediaUrl(targetFormat.url) && !targetFormat.url.includes("googlevideo.com") && !targetFormat.needs_merge) {
            directUrl = targetFormat.url;
          }
        } else {
          streamUrl = targetFormat.url || data.url;
          if (!isValidMediaUrl(streamUrl)) {
            try {
              const sniffRes = await chrome.runtime.sendMessage({ type: "GET_SNIFFED_STREAMS" });
              if (sniffRes && sniffRes.ok && sniffRes.streams) {
                const valid = sniffRes.streams.filter(s => isValidMediaUrl(s.url));
                if (valid.length > 0) streamUrl = valid[0].url;
              }
            } catch (_) {}
          }
          if (!isValidMediaUrl(streamUrl)) {
            showInpageToast("Stream Not Ready", "Please play the video first so Savitar can capture the stream.", 3500);
            return;
          }
          directUrl = streamUrl;
        }

        const isHls = streamUrl && (streamUrl.includes(".m3u8") || streamUrl.includes("/m3u8"));
        const iframeSrc = (activeIframeEl && activeIframeEl.src) ? activeIframeEl.src : "";
        const cdnRef = targetFormat.cdn_referer || targetFormat.initiator || data.cdn_referer || iframeSrc || pageRefUrl;

        const liveVidEl = activeVideoEl || document.querySelector("#movie_player video, video");
        const durNum = Number(data.duration || (liveVidEl && Number.isFinite(liveVidEl.duration) ? liveVidEl.duration : 0));
        const cleanDuration = (Number.isFinite(durNum) && durNum > 0) ? Math.round(durNum) : 0;

        const rawBytes = Number(targetFormat.filesize_bytes || targetFormat.filesize || targetFormat.filesize_approx || 0);
        const cleanBytes = (Number.isFinite(rawBytes) && rawBytes > 0) ? Math.round(rawBytes) : 0;
        const finalTitle = getBestPageTitle(data.title, data.tabTitle);
        const finalThumb = getBestPageThumbnail(data.thumbnail);

        const resp = await chrome.runtime.sendMessage({
          type: "DISPATCH_DOWNLOAD",
          payload: {
            video_url: streamUrl,
            page_url: pageRefUrl,
            cdn_referer: cdnRef,
            initiator: targetFormat.initiator || data.cdn_referer || iframeSrc || "",
            format_id: isHls ? "best" : (targetFormat.format_id || fid || "best"),
            title: finalTitle,
            format_label: flabel,
            thumbnail: finalThumb,
            platform: data.platform || (isKnown ? "web" : "web"),
            quality: targetFormat.sublabel || targetFormat.quality || `${targetFormat.height || 1080}p`,
            duration: cleanDuration,
            direct_url: directUrl,
            needs_merge: isHls || Boolean(targetFormat.needs_merge),
            has_audio: Boolean(targetFormat.has_audio !== false),
            total_bytes: isHls ? 0 : cleanBytes,
            subtitles: data.subtitles || []
          }
        });

        if (resp && resp.ok) {
          if (resp.launched) {
            showInpageToast("🚀 Opening Savitar...", "Savitar Desktop is launching to download your video.");
          } else {
            showInpageToast("⚡ Sent to Savitar!", `Queued: ${(finalTitle || "video").substring(0, 32)}...`);
          }
        } else {
          // If offline or error, automatically trigger desktop protocol launch
          const protoUrl = `savitar://download?url=${encodeURIComponent(streamUrl || pageRefUrl)}`;
          triggerSavitarProtocol(protoUrl);
          showInpageToast("🚀 Launching Savitar...", "Opening Savitar Desktop to download this video.", 4500);
        }
      });
    });
  }

  function triggerSavitarProtocol(protocolUrl) {
    if (!protocolUrl) return false;
    try {
      const ifr = document.createElement("iframe");
      ifr.style.display = "none";
      ifr.src = protocolUrl;
      (document.body || document.documentElement).appendChild(ifr);
      setTimeout(() => {
        if (ifr && ifr.parentNode) ifr.parentNode.removeChild(ifr);
      }, 2500);
      return true;
    } catch (_) {
      try {
        const a = document.createElement("a");
        a.href = protocolUrl;
        a.style.display = "none";
        (document.body || document.documentElement).appendChild(a);
        a.click();
        setTimeout(() => {
          if (a && a.parentNode) a.parentNode.removeChild(a);
        }, 1200);
        return true;
      } catch (err) {
        window.location.href = protocolUrl;
        return true;
      }
    }
  }

  function renderFallbackMenu(url, reason) {
    safeSetInnerHTML(menuContent, `
      <div style="padding: 8px 10px; font-size: 11px; text-align: left;">
        <div style="color: #94a3b8; margin-bottom: 6px;">${reason}</div>
        <button class="savitar-menu-item" id="savitar-quick-best" style="justify-content: center; background: rgba(0,229,255,0.15); color: #00e5ff; font-weight: 700;">
          ⬇ Send Link to Savitar App
        </button>
      </div>
    `);
    const btn = document.getElementById("savitar-quick-best");
    if (btn) {
      btn.addEventListener("click", async () => {
        closeDropdown();
        const resp = await chrome.runtime.sendMessage({
          type: "QUICK_DOWNLOAD",
          url: url,
          quality: "best"
        });
        if (resp && resp.ok) {
          if (resp.launched) {
            showInpageToast("🚀 Opening Savitar...", "Savitar Desktop is launching to download your video.");
          } else {
            showInpageToast("⚡ Sent to Savitar!", "Dispatched current link to desktop app.");
          }
        } else {
          const protoUrl = `savitar://download?url=${encodeURIComponent(url || window.location.href)}`;
          triggerSavitarProtocol(protoUrl);
          showInpageToast("🚀 Launching Savitar...", "Opening Savitar Desktop to download this video.", 4500);
        }
      });
    }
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
      if (anchor && !anchor.contains(e.target)) {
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
      triggerSavitarProtocol(req.url);
      sendResponse({ ok: true });
    } else if (req.type === "SAVITAR_STREAM_SNIFFED" && req.stream) {
      if (isValidMediaUrl(req.stream.url)) {
        checkSniffedStreamsAndShow();
      }
      sendResponse({ ok: true });
    }
  });
})();
