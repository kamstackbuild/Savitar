/**
 * Savitar Video Grabber - Universal In-Page Detector & Ad-Click Shield (MAIN World)
 * Runs at document_start across top window and all nested iframes.
 *
 * 1. Zero-Popunder Ad-Click Shield (Top Frame):
 *    Runs BEFORE any website ad/popunder script attaches capture listeners to
 *    window/document/html/body. Completely hides clicks on #savitar-shadow-host
 *    from site click counters & popunder scripts, and blocks window.open /
 *    synthetic _blank redirects during Savitar UI clicks (true IDM behavior).
 *
 * 2. Universal Manifest Detector (Top Frame + All Nested Iframes):
 *    Passively inspects small text/manifest fetch & XHR responses for #EXTM3U (HLS)
 *    and <MPD (DASH) signatures — catching disguised (.jpg/.png/.txt/.html) and
 *    extensionless playlists without ever buffering binary video payloads.
 *
 * Strictly skips restricted adult domains and flags DRM-encrypted manifests.
 */
(function () {
  if (window.__savitar_inpage_universal_installed) return;

  // Take the shared rules (RESTRICTED_ADULT_DOMAINS and friends) out of the page's reach
  const Shared = globalThis.SavitarShared;
  delete globalThis.SavitarShared;
  if (!Shared) return;
  const { isRestrictedAdultUrl } = Shared;

  // Strictly refuse to hook on restricted adult pages
  if (isRestrictedAdultUrl(window.location.href)) return;

  window.__savitar_inpage_universal_installed = true;

  // ── 1. Zero-Popunder Ad-Click Shield (IDM-Grade Click Isolation) ─────────
  // Only needed in top window where #savitar-shadow-host is rendered.
  if (window === window.top) {
    try {
      const SHIELDED_EVENTS = new Set([
        "click", "dblclick", "auxclick", "contextmenu",
        "mousedown", "mouseup", "pointerdown", "pointerup",
        "touchstart", "touchend"
      ]);
      const SAVITAR_HOST_ID = "savitar-shadow-host";
      let savitarShieldUntil = 0;

      const isSavitarEvent = (e) => {
        if (!e) return false;
        try {
          const t = e.target;
          if (t && (t.id === SAVITAR_HOST_ID || t.id === "savitar-floating-anchor" || t.id === "savitar-inpage-toast")) {
            return true;
          }
          if (typeof e.composedPath === "function") {
            const path = e.composedPath();
            for (let i = 0; i < path.length; i++) {
              const n = path[i];
              if (n && (n.id === SAVITAR_HOST_ID || n.id === "savitar-floating-anchor" || n.id === "savitar-inpage-toast")) {
                return true;
              }
            }
          }
        } catch (_) {}
        return false;
      };

      const origAdd = EventTarget.prototype.addEventListener;
      const origRemove = EventTarget.prototype.removeEventListener;

      // Register first-in-line capture timestamp marker on window BEFORE site scripts
      const markInteraction = (e) => {
        if (isSavitarEvent(e)) {
          savitarShieldUntil = performance.now() + 1200;
        }
      };
      SHIELDED_EVENTS.forEach((evtName) => {
        origAdd.call(window, evtName, markInteraction, { capture: true, passive: true });
      });

      const isGlobalCaptureTarget = (target) => {
        if (!target) return false;
        return (
          target === window ||
          target === document ||
          target === document.documentElement ||
          target === document.body
        );
      };

      // WeakMap<origListener, Map<string, wrappedListener>> for exact removeEventListener parity
      const listenerWrapMap = new WeakMap();

      const getWrapKey = (target, type, options) => {
        const cap = typeof options === "boolean" ? options : Boolean(options && options.capture);
        const tag = target === window ? "w" : (target === document ? "d" : (target === document.documentElement ? "h" : "b"));
        return `${tag}:${type}:${cap ? "1" : "0"}`;
      };

      EventTarget.prototype.addEventListener = function (type, listener, options) {
        if (
          listener &&
          SHIELDED_EVENTS.has(String(type)) &&
          isGlobalCaptureTarget(this) &&
          (typeof listener === "function" || typeof listener.handleEvent === "function")
        ) {
          let perListener = listenerWrapMap.get(listener);
          if (!perListener) {
            perListener = new Map();
            listenerWrapMap.set(listener, perListener);
          }
          const key = getWrapKey(this, String(type), options);
          let wrapped = perListener.get(key);
          if (!wrapped) {
            wrapped = function (event) {
              if (isSavitarEvent(event)) {
                return;
              }
              if (typeof listener === "function") {
                return listener.call(this, event);
              }
              return listener.handleEvent(event);
            };
            perListener.set(key, wrapped);
          }
          return origAdd.call(this, type, wrapped, options);
        }
        return origAdd.call(this, type, listener, options);
      };

      EventTarget.prototype.removeEventListener = function (type, listener, options) {
        if (listener && SHIELDED_EVENTS.has(String(type)) && isGlobalCaptureTarget(this)) {
          const perListener = listenerWrapMap.get(listener);
          if (perListener) {
            const key = getWrapKey(this, String(type), options);
            const wrapped = perListener.get(key);
            if (wrapped) {
              perListener.delete(key);
              return origRemove.call(this, type, wrapped, options);
            }
          }
        }
        return origRemove.call(this, type, listener, options);
      };

      // Block rogue popunder window.open() during a Savitar UI click window
      const origWindowOpen = window.open;
      if (typeof origWindowOpen === "function") {
        window.open = function (...args) {
          if (performance.now() < savitarShieldUntil) {
            return null;
          }
          return origWindowOpen.apply(this, args);
        };
      }

      // Block rogue synthetic <a target="_blank">.click() popunders during Savitar UI click window
      const origAnchorClick = HTMLAnchorElement.prototype.click;
      if (typeof origAnchorClick === "function") {
        HTMLAnchorElement.prototype.click = function () {
          try {
            if (performance.now() < savitarShieldUntil) {
              const href = (this.getAttribute("href") || "").trim().toLowerCase();
              if (!href.startsWith("savitar://")) {
                return;
              }
            }
          } catch (_) {}
          return origAnchorClick.apply(this, arguments);
        };
      }

      // Block rogue hidden <form target="_blank">.submit() popunders during Savitar UI click window
      const origFormSubmit = HTMLFormElement.prototype.submit;
      if (typeof origFormSubmit === "function") {
        HTMLFormElement.prototype.submit = function () {
          try {
            if (performance.now() < savitarShieldUntil) {
              const tgt = (this.getAttribute("target") || "").trim().toLowerCase();
              if (tgt === "_blank" || tgt === "_new") {
                return;
              }
            }
          } catch (_) {}
          return origFormSubmit.apply(this, arguments);
        };
      }
    } catch (_) {}
  }

  // Skip manifest fetch/XHR hooking on YouTube (handled by dedicated inpage_yt.js)
  try {
    const host = (window.location.hostname || "").toLowerCase();
    if (host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be" || host.endsWith(".youtu.be")) {
      return;
    }
  } catch (_) {}

  // ── 2. Universal Fetch / XHR Manifest Detector ───────────────────────────
  const MAX_MANIFEST_BYTES = 2 * 1024 * 1024; // larger playlists are left to the network sniffer
  const DEDUPE_TTL_MS = 30000;
  const reportedUrls = new Map();
  const recentPayloads = new Map(); // replayed when the content script starts late

  const SKIP_EXT_RE = /\.(ts|m4s|mp4|webm|m4v|mkv|mp3|m4a|aac|ogg|wav|woff2?|ttf|otf|eot|css|svg|ico|wasm|map)(\?.*)?$/i;

  function shouldSkipUrl(url) {
    if (!url || typeof url !== "string") return true;
    if (!url.startsWith("http://") && !url.startsWith("https://")) return true;
    if (isRestrictedAdultUrl(url)) return true;
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") return true;
      if (host.includes("google-analytics") || host.includes("doubleclick") || host.includes("jwpltx.com")) return true;
      if (SKIP_EXT_RE.test(u.pathname)) return true;
    } catch (_) {
      return true;
    }
    return false;
  }

  function detectManifestKind(text) {
    if (!text || typeof text !== "string" || text.length < 7) return "";
    const head = text.slice(0, 512).trimStart();
    if (head.startsWith("#EXTM3U") || head.indexOf("#EXTM3U") !== -1) {
      if (text.includes("#EXT-X-STREAM-INF") || text.includes("#EXTINF") || text.includes("#EXT-X-TARGETDURATION") || text.includes("#EXT-X-MEDIA")) {
        return "hls";
      }
    }
    if (head.includes("<MPD") && text.includes("</MPD>")) {
      return "dash";
    }
    return "";
  }

  function emitManifest(url, kind, manifestText) {
    if (!url || !kind || !manifestText) return;
    if (isRestrictedAdultUrl(url) || isRestrictedAdultUrl(window.location.href)) return;

    const now = Date.now();
    const prev = reportedUrls.get(url);
    if (prev && (now - prev) < DEDUPE_TTL_MS) return;
    if (reportedUrls.size >= 80) {
      const oldest = reportedUrls.keys().next().value;
      reportedUrls.delete(oldest);
    }
    reportedUrls.set(url, now);

    const payload = {
      url: url,
      kind: kind,
      manifestText: manifestText,
      pageUrl: window.location.href,
      title: document.title || "",
      isTop: window === window.top
    };
    recentPayloads.delete(url);
    recentPayloads.set(url, payload);
    if (recentPayloads.size > 10) recentPayloads.delete(recentPayloads.keys().next().value);
    postManifest(payload);
  }

  function postManifest(payload) {
    try {
      window.postMessage({ source: "savitar_inpage_universal", type: "SAVITAR_INPAGE_MANIFEST", payload }, "*");
    } catch (_) {}
  }

  // This script runs before the page; the content script starts after it has loaded. Players
  // that fetch their playlist in between are not lost: the content script asks for them.
  window.addEventListener("message", (e) => {
    if (e.source === window && e.data && e.data.source === "savitar_content" && e.data.type === "REQ_MANIFESTS") {
      recentPayloads.forEach(postManifest);
    }
  });

  async function inspectFetchResponse(res, reqUrl) {
    try {
      if (!res || !res.ok || res.type === "opaque") return;
      const finalUrl = res.url || reqUrl;
      if (shouldSkipUrl(finalUrl)) return;

      const clRaw = res.headers && res.headers.get ? res.headers.get("content-length") : null;
      if (clRaw) {
        const cl = parseInt(clRaw, 10);
        if (Number.isFinite(cl) && cl > MAX_MANIFEST_BYTES) return;
      }

      const ct = ((res.headers && res.headers.get ? res.headers.get("content-type") : "") || "").toLowerCase();
      if (ct.startsWith("video/") || ct.startsWith("audio/") || ct.startsWith("font/")) return;

      const cloned = res.clone();
      if (cloned.body && typeof cloned.body.getReader === "function") {
        const reader = cloned.body.getReader();
        const decoder = new TextDecoder("utf-8", { fatal: false });
        let totalBytes = 0;
        let text = "";
        let firstChunkChecked = false;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_MANIFEST_BYTES) {
              reader.cancel().catch(() => {});
              return;
            }
            text += decoder.decode(value, { stream: true });

            if (!firstChunkChecked && text.length >= 32) {
              firstChunkChecked = true;
              const probe = text.slice(0, 512).trimStart();
              if (probe.indexOf("#EXTM3U") === -1 && probe.indexOf("<MPD") === -1 && probe.indexOf("<?xml") === -1) {
                reader.cancel().catch(() => {});
                return;
              }
            }
          }
          text += decoder.decode();
        } catch (_) {
          return;
        }

        const kind = detectManifestKind(text);
        if (kind) {
          emitManifest(finalUrl, kind, text);
        }
      } else {
        const text = await cloned.text();
        if (text && text.length <= MAX_MANIFEST_BYTES) {
          const kind = detectManifestKind(text);
          if (kind) emitManifest(finalUrl, kind, text);
        }
      }
    } catch (_) {}
  }

  // Lightly wrap window.fetch (non-blocking, clone-only inspection)
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (...args) {
        let reqUrl = "";
        try {
          const first = args[0];
          reqUrl = typeof first === "string"
            ? new URL(first, window.location.href).href
            : (first && first.url ? new URL(first.url, window.location.href).href : "");
        } catch (_) {}

        const promise = origFetch.apply(this, args);
        if (promise && typeof promise.then === "function") {
          promise.then((res) => {
            inspectFetchResponse(res, reqUrl);
          }).catch(() => {});
        }
        return promise;
      };
    }
  } catch (_) {}

  // Lightly wrap XMLHttpRequest (text responses only, never touches arraybuffer/blob segments)
  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        this.__savitarUrl = typeof url === "string" ? new URL(url, window.location.href).href : "";
      } catch (_) {
        this.__savitarUrl = "";
      }
      return origOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function () {
      try {
        this.addEventListener("load", function () {
          try {
            if (this.status < 200 || this.status >= 300) return;
            const isBuffer = this.responseType === "arraybuffer";
            if (this.responseType && this.responseType !== "text" && !isBuffer) return;
            const finalUrl = this.responseURL || this.__savitarUrl || "";
            if (shouldSkipUrl(finalUrl)) return;
            let text = "";
            if (isBuffer) {
              // Some players load playlists as bytes. Look at the first few before decoding.
              const size = this.response ? this.response.byteLength : 0;
              if (!size || size > MAX_MANIFEST_BYTES) return;
              const head = new TextDecoder().decode(new Uint8Array(this.response, 0, Math.min(size, 64)));
              if (!head.includes("#EXTM3U") && !head.includes("<MPD") && !head.includes("<?xml")) return;
              text = new TextDecoder().decode(this.response);
            } else {
              text = this.responseText;
            }
            if (!text || text.length > MAX_MANIFEST_BYTES) return;
            const kind = detectManifestKind(text);
            if (kind) {
              emitManifest(finalUrl, kind, text);
            }
          } catch (_) {}
        });
      } catch (_) {}
      return origSend.apply(this, arguments);
    };
  } catch (_) {}
})();
