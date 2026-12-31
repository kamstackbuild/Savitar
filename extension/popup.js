/**
 * Savitar Grabber - Popup Controller
 */

const Shared = globalThis.SavitarShared;

document.addEventListener("DOMContentLoaded", async () => {
  const statusBadge = document.getElementById("status-badge");
  const statusText = document.getElementById("status-text");
  const portLabel = document.getElementById("port-label");
  const mediaCount = document.getElementById("media-count");
  const mediaList = document.getElementById("media-list");
  const mediaMessage = document.getElementById("media-message");
  const manualMessage = document.getElementById("manual-message");
  const manualInput = document.getElementById("manual-url-input");
  const btnManualDownload = document.getElementById("btn-manual-download");
  const btnOpenApp = document.getElementById("btn-open-app");
  const toggleOverlay = document.getElementById("toggle-overlay");
  const toggleMiniMode = document.getElementById("toggle-mini-mode");
  const siteBarControls = document.getElementById("site-bar-controls");
  const toggleHideSite = document.getElementById("toggle-hide-site");
  const hideSiteLabel = document.getElementById("hide-site-label");
  const btnShowBar = document.getElementById("btn-show-bar");

  let activeTabUrl = "";
  let activeTabId = null;
  let activeTabTitle = "";
  let activeHostKey = "";
  let activePort = null;

  // 1. Load preferences
  chrome.storage.local.get(["show_overlay", "savitar_mini_mode", "savitar_hidden_hosts"], (res) => {
    if (typeof res.show_overlay === "boolean") {
      toggleOverlay.checked = res.show_overlay;
    }
    if (toggleMiniMode && typeof res.savitar_mini_mode === "boolean") {
      toggleMiniMode.checked = res.savitar_mini_mode;
    }
    if (activeHostKey && Array.isArray(res.savitar_hidden_hosts) && toggleHideSite) {
      toggleHideSite.checked = res.savitar_hidden_hosts.includes(activeHostKey);
    }
  });

  toggleOverlay.addEventListener("change", () => {
    chrome.storage.local.set({ show_overlay: toggleOverlay.checked });
  });

  if (toggleMiniMode) {
    toggleMiniMode.addEventListener("change", () => {
      chrome.storage.local.set({ savitar_mini_mode: toggleMiniMode.checked });
    });
  }

  if (toggleHideSite) {
    toggleHideSite.addEventListener("change", () => {
      if (!activeHostKey) return;
      chrome.storage.local.get(["savitar_hidden_hosts"], (res) => {
        let list = Array.isArray(res.savitar_hidden_hosts) ? [...res.savitar_hidden_hosts] : [];
        if (toggleHideSite.checked) {
          if (!list.includes(activeHostKey)) list.push(activeHostKey);
        } else {
          list = list.filter(h => h !== activeHostKey);
        }
        chrome.storage.local.set({ savitar_hidden_hosts: list });
      });
    });
  }

  if (btnShowBar) {
    btnShowBar.addEventListener("click", async () => {
      if (!activeTabId) return;
      toggleOverlay.checked = true;
      if (toggleHideSite) toggleHideSite.checked = false;
      chrome.storage.local.get(["savitar_hidden_hosts"], (res) => {
        const list = (Array.isArray(res.savitar_hidden_hosts) ? res.savitar_hidden_hosts : []).filter(h => h !== activeHostKey);
        chrome.storage.local.set({ show_overlay: true, savitar_hidden_hosts: list });
      });
      try {
        await chrome.tabs.sendMessage(activeTabId, { type: "SAVITAR_SHOW_BAR" }, { frameId: 0 });
      } catch (_) {
        try {
          await chrome.tabs.sendMessage(activeTabId, { type: "SAVITAR_SHOW_BAR" });
        } catch (__) {}
      }
      btnShowBar.textContent = "Bar shown";
      setTimeout(() => window.close(), 700);
    });
  }

  const ask = (message) => chrome.runtime.sendMessage(message).catch(err => ({ ok: false, error: err.message }));

  const ERROR_TEXT = {
    DRM_PROTECTED: "This video is DRM-protected and cannot be downloaded.",
    RESTRICTED_ADULT_CONTENT: "Adult content downloads are disabled in Savitar.",
    TIMEOUT: "Savitar Desktop took too long to answer. Try again."
  };
  const errorText = (res) => ERROR_TEXT[res && res.error] || (res && (res.error || res.message)) || "Savitar Desktop did not answer.";

  // 2. Check connection to Savitar Desktop
  const status = await ask({ type: "CHECK_STATUS" });
  activePort = status && status.connected ? status.port : null;
  statusBadge.className = `status-badge ${activePort ? "status-connected" : "status-offline"}`;
  statusText.textContent = activePort ? "Connected" : "App closed";
  portLabel.textContent = activePort ? `Port ${activePort}` : "Opens when you download";
  btnOpenApp.textContent = activePort ? "Show Savitar window" : "Open Savitar";

  // 3. List every video of the active tab
  const items = new Map(); // key -> { key, kind: "stream" | "page", ... , formats, selected, note, state }

  const formatBytes = (bytes) => {
    if (!(bytes > 0)) return "";
    const units = ["B", "KB", "MB", "GB"];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / Math.pow(1024, i)).toFixed(i > 1 ? 1 : 0)} ${units[i]}`;
  };

  const formatDuration = (value) => {
    const total = Math.round(Number(value) || 0);
    if (total <= 0) return "";
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  };

  const optionText = (f) => {
    const exact = f.filesize_bytes || 0;
    const about = f.filesize || f.filesize_approx || 0;
    const size = exact && !f.needs_merge ? formatBytes(exact) : (exact || about ? `~${formatBytes(exact || about)}` : "");
    const name = f.label || f.sublabel || "Best available";
    return size ? `${name}, ${size}` : name;
  };

  const sourceName = (url) => {
    try {
      const u = new URL(url);
      const file = decodeURIComponent(u.pathname.split("/").pop() || "");
      return Shared.mediaTypeFromUrl(url) && file ? file : u.hostname.replace(/^www\./, "");
    } catch (_) {
      return "";
    }
  };

  const describe = (item) => {
    const kind = { hls: "HLS stream", dash: "DASH stream" }[item.streamType] || "";
    const top = Math.max(0, ...item.formats.map(f => f.height || 0));
    return [sourceName(item.url), kind, top ? `${top}p` : "", formatDuration(item.duration)].filter(Boolean).join(" · ");
  };

  function buildRow(item) {
    const row = document.createElement("li");
    row.className = "media-row";
    row.dataset.key = item.key;

    const thumb = document.createElement("div");
    thumb.className = "media-thumb";
    thumb.textContent = "▶";
    if (Shared.isHttpUrl(item.thumbnail)) {
      const img = document.createElement("img");
      img.alt = "";
      img.addEventListener("load", () => thumb.replaceChildren(img), { once: true });
      img.src = item.thumbnail;
    }

    const title = document.createElement("div");
    title.className = "media-title";
    title.textContent = item.title;
    title.title = item.title;
    const meta = document.createElement("div");
    meta.className = "media-meta";
    meta.textContent = describe(item);
    meta.title = item.url;
    const info = document.createElement("div");
    info.className = "media-info";
    info.append(title, meta);

    const select = document.createElement("select");
    select.className = "media-quality";
    select.setAttribute("aria-label", `Quality for ${item.title}`);
    item.formats.forEach((f, i) => select.add(new Option(optionText(f), String(i))));
    select.value = String(item.selected);
    select.addEventListener("change", () => { item.selected = Number(select.value); });

    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-primary media-download";
    button.textContent = item.state === "sending" ? (activePort ? "Sending…" : "Opening app…")
      : (item.state === "queued" ? "Queued" : "Download");
    button.disabled = Boolean(item.isDrm) || item.state === "sending" || item.state === "queued";
    select.disabled = button.disabled;
    button.addEventListener("click", () => download(item));

    row.append(thumb, info, select, button);
    const note = item.isDrm ? ERROR_TEXT.DRM_PROTECTED
      : (item.error || (item.isLive ? "Live now. The full video can be saved after the broadcast ends." : (item.pending ? "Reading available qualities…" : "")));
    if (note) {
      const p = document.createElement("p");
      p.className = item.error || item.isDrm ? "media-note media-note-error" : "media-note";
      p.textContent = note;
      row.append(p);
    }
    return row;
  }

  let drawnKey = "";
  function draw(force = false) {
    const list = [...items.values()];
    const key = JSON.stringify(list);
    // Never rebuild a row under an open quality menu
    if (!force && (key === drawnKey || (document.activeElement && document.activeElement.classList.contains("media-quality")))) return;
    drawnKey = key;
    mediaList.replaceChildren(...list.map(buildRow));
    mediaList.classList.toggle("hidden", !list.length);
    mediaCount.classList.toggle("hidden", list.length < 2);
    mediaCount.textContent = `${list.length} found`;
    mediaMessage.classList.toggle("hidden", list.length > 0);
  }

  const say = (text) => {
    mediaMessage.textContent = text;
    draw();
  };

  async function download(item) {
    item.state = "sending";
    item.error = "";
    draw(true);
    const format = item.formats[item.selected] || item.formats[0];
    let res;
    if (item.kind === "stream") {
      res = await ask({ type: "DOWNLOAD_TAB_MEDIA", tabId: activeTabId, url: item.url, formatIndex: item.selected });
    } else if (item.data) {
      res = await ask({ type: "DISPATCH_DOWNLOAD", tabId: activeTabId, payload: Shared.pageDownloadPayload(item.data, format) });
    } else {
      res = await ask({ type: "QUICK_DOWNLOAD", tabId: activeTabId, url: item.url, quality: format.audio_only ? "audio" : "max" });
    }
    item.state = res && res.ok ? "queued" : "";
    item.error = res && res.ok ? "" : errorText(res);
    draw(true);
  }

  /** A row whose link is a page. Its real qualities come from the desktop app. */
  async function addPageItem(url, info = {}) {
    const key = `page:${url}`;
    if (items.has(key)) return true;
    const item = {
      key, kind: "page", url, title: info.title || activeTabTitle || sourceName(url),
      thumbnail: info.thumbnail || "", duration: info.duration || 0,
      formats: Shared.placeholderFormats(url), selected: 0, state: "", error: "", pending: Boolean(activePort)
    };
    if (!info.onlyIfFound) {
      items.set(key, item);
      draw();
    }
    const res = activePort ? await ask({ type: "EXTRACT_URL", url }) : null;
    item.pending = false;
    if (!res || !res.ok || !res.formats || !res.formats.length) {
      draw();
      return false;
    }
    const presets = res.formats.filter(f => f.kind === "preset");
    const audioFirst = f => (f.audio_only || f.tier === "audio" ? 1 : 0);
    item.data = { ...res, url, page_url: url };
    item.formats = (presets.length ? presets : res.formats).slice()
      .sort((a, b) => audioFirst(a) - audioFirst(b) || (b.height || 0) - (a.height || 0));
    item.title = res.title || item.title;
    item.thumbnail = res.thumbnail || item.thumbnail;
    item.duration = res.duration || item.duration;
    items.set(key, item);
    draw();
    return true;
  }

  async function syncTabMedia() {
    const res = await ask({ type: "GET_TAB_MEDIA", tabId: activeTabId });
    if (!res || !res.ok) return;
    for (const m of res.media) {
      if (m.streamType === "embed") {
        const title = Shared.cleanTitle(m.title || "");
        if ([...items.keys()].filter(k => k.startsWith("page:")).length < 5) addPageItem(m.url, { title, thumbnail: m.poster, duration: m.duration });
        continue;
      }
      const old = items.get(m.url) || { selected: 0, state: "", error: "" };
      items.set(m.url, {
        key: m.url, kind: "stream", url: m.url, title: activeTabTitle || Shared.cleanTitle(m.title || "") || sourceName(m.url),
        thumbnail: m.poster || "", duration: m.duration || 0, streamType: m.streamType,
        isDrm: Boolean(m.isDrm), isLive: Boolean(m.isLive), formats: m.formats,
        selected: old.selected < m.formats.length ? old.selected : 0, state: old.state, error: old.error
      });
    }
    // A file that turned out to be a piece of a playlist is no longer listed
    const listed = new Set(res.media.map(m => m.url));
    for (const [key, item] of items) if (item.kind === "stream" && !listed.has(key) && !item.state) items.delete(key);
    draw();
  }

  async function inspectTab(tab) {
    activeTabUrl = tab.url;
    activeTabId = tab.id;
    activeTabTitle = Shared.cleanTitle(tab.title || "");

    const domain = new URL(tab.url).hostname.replace(/^www\./, "");
    activeHostKey = domain.toLowerCase();
    siteBarControls.classList.remove("hidden");
    hideSiteLabel.textContent = `Hide bar on ${domain}`;
    chrome.storage.local.get(["savitar_hidden_hosts"], (res) => {
      if (Array.isArray(res.savitar_hidden_hosts)) toggleHideSite.checked = res.savitar_hidden_hosts.includes(activeHostKey);
    });

    const restricted = await ask({ type: "CHECK_RESTRICTED", url: tab.url, tabId: tab.id });
    if (restricted && restricted.restricted) {
      say("Adult content downloads are disabled in Savitar.");
      return;
    }

    const pageUrl = Shared.cleanMediaUrl(tab.url);
    if (Shared.platformOf(tab.url)) {
      // A home page or feed has no video of its own, so the row stays only if one is found
      const isYouTubeVideo = Shared.platformOf(tab.url) === "youtube" && /^\/(watch|shorts\/|live\/)/.test(new URL(pageUrl).pathname);
      const found = await addPageItem(pageUrl, { onlyIfFound: !isYouTubeVideo && Boolean(activePort) });
      if (!found) say("No video found on this page. Open the post or video itself, then try again.");
      return;
    }

    await syncTabMedia();
    setInterval(syncTabMedia, 2000); // a video started while the popup is open
    if (items.size) return;
    if (!activePort) {
      say("No video found yet. Play the video, or open Savitar to check this page.");
      return;
    }
    say("Asking Savitar Desktop about this page…");
    if (!await addPageItem(pageUrl, { onlyIfFound: true })) say("No video found yet. Play the video and it will appear here.");
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.url && tab.url.startsWith("http")) {
    inspectTab(tab).catch(err => say(`Could not read this page: ${err.message}`));
  } else {
    say("Open a page with a video to see it here.");
  }

  // 4. Download a pasted link
  btnManualDownload.addEventListener("click", async () => {
    const url = manualInput.value.trim();
    const tell = (text, isError) => {
      manualMessage.textContent = text;
      manualMessage.classList.toggle("hidden", !text);
      manualMessage.classList.toggle("media-note-error", Boolean(isError));
    };
    if (!Shared.isHttpUrl(url)) {
      tell("Paste a link that starts with http:// or https://", true);
      return;
    }
    btnManualDownload.disabled = true;
    tell(activePort ? "Checking the link…" : "Opening Savitar…");
    const res = await ask({ type: "QUICK_DOWNLOAD", url, quality: "max" });
    btnManualDownload.disabled = false;
    if (res && res.ok) tell(`Queued in Savitar${res.title ? `: ${res.title}` : ""}`);
    else tell(errorText(res), true);
  });
  manualInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") btnManualDownload.click();
  });

  // 5. Bring the app forward, or start it
  btnOpenApp.addEventListener("click", async () => {
    btnOpenApp.disabled = true;
    btnOpenApp.textContent = "Opening…";
    if (activePort) {
      await fetch(`http://127.0.0.1:${activePort}/api/app/focus`, { method: "POST" }).catch(() => {});
      window.close();
      return;
    }
    const res = await ask({ type: "LAUNCH_SAVITAR_APP", tabId: activeTabId });
    btnOpenApp.disabled = false;
    btnOpenApp.textContent = res && res.ok ? "Savitar is open" : "Could not open Savitar";
  });
});
