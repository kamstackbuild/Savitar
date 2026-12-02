/**
 * Savitar Grabber - Popup Controller
 */

document.addEventListener("DOMContentLoaded", async () => {
  const statusBadge = document.getElementById("status-badge");
  const statusText = document.getElementById("status-text");
  const portLabel = document.getElementById("port-label");
  const mediaSection = document.getElementById("media-section");
  const fallbackSection = document.getElementById("fallback-section");
  const fallbackMessage = document.getElementById("fallback-message");
  const mediaTitle = document.getElementById("media-title");
  const mediaThumb = document.getElementById("media-thumb");
  const mediaDomain = document.getElementById("media-domain");
  const mediaDuration = document.getElementById("media-duration");
  const btnDownloadBest = document.getElementById("btn-download-best");
  const manualInput = document.getElementById("manual-url-input");
  const btnManualDownload = document.getElementById("btn-manual-download");
  const btnOpenApp = document.getElementById("btn-open-app");
  const toggleOverlay = document.getElementById("toggle-overlay");

  let activeTabUrl = "";
  let detectedMediaData = null;
  let activePort = null;

  // 1. Load preferences
  chrome.storage.local.get(["show_overlay"], (res) => {
    if (typeof res.show_overlay === "boolean") {
      toggleOverlay.checked = res.show_overlay;
    }
  });

  toggleOverlay.addEventListener("change", () => {
    chrome.storage.local.set({ show_overlay: toggleOverlay.checked });
  });

  // 2. Check connection to Savitar Desktop
  try {
    const status = await chrome.runtime.sendMessage({ type: "CHECK_STATUS" });
    if (status && status.connected) {
      activePort = status.port;
      statusBadge.className = "status-badge status-connected";
      statusText.textContent = "Connected";
      portLabel.textContent = `Port: ${status.port}`;
    } else {
      statusBadge.className = "status-badge status-offline";
      statusText.textContent = "Desktop Offline";
      portLabel.textContent = "Offline (Clicking opens app)";
      fallbackMessage.textContent = "Savitar Desktop is offline. Clicking download will launch Savitar automatically.";
      btnOpenApp.innerHTML = "<span>🚀 Launch Savitar App</span>";
    }
  } catch (err) {
    statusBadge.className = "status-badge status-offline";
    statusText.textContent = "Offline";
    btnOpenApp.innerHTML = "<span>🚀 Launch Savitar App</span>";
  }

  const isYouTubeUrl = (raw) => {
    if (!raw) return false;
    try {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase();
      return host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be" || host.endsWith(".youtu.be");
    } catch (_) {
      return false;
    }
  };

  // 3. Inspect active tab
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.url && tab.url.startsWith("http")) {
    activeTabUrl = tab.url;
    manualInput.value = tab.url;

    // Check adult safety filter first
    const restrCheck = await chrome.runtime.sendMessage({ type: "CHECK_RESTRICTED", url: tab.url }).catch(() => ({ restricted: false }));
    if (restrCheck && restrCheck.restricted) {
      mediaSection.classList.add("hidden");
      fallbackSection.classList.remove("hidden");
      fallbackMessage.textContent = "Content Restricted: Adult content downloads are disabled in Savitar.";
      btnDownloadBest.disabled = true;
      btnManualDownload.disabled = true;
      return;
    }

    const u = new URL(tab.url);
    const domain = u.hostname.replace("www.", "");

    // Query backend extract and sniffed streams
    chrome.runtime.sendMessage({ type: "EXTRACT_URL", url: tab.url }, (resp) => {
      if (resp && resp.ok && resp.formats && resp.formats.length) {
        detectedMediaData = resp;
        mediaSection.classList.remove("hidden");
        fallbackSection.classList.add("hidden");
        mediaDomain.textContent = domain;
        mediaTitle.textContent = resp.title || tab.title || "Media Stream";
        if (resp.thumbnail) {
          mediaThumb.src = resp.thumbnail;
          mediaThumb.style.display = "block";
        } else {
          mediaThumb.style.display = "none";
        }
        if (resp.duration) {
          const totalSecs = Math.max(0, Math.floor(Number(resp.duration) || 0));
          const m = Math.floor(totalSecs / 60);
          const s = totalSecs % 60;
          mediaDuration.textContent = `${m}:${s < 10 ? '0' : ''}${s}`;
        }
      } else {
        // Check if passive stream sniffer captured any streams for this tab
        chrome.runtime.sendMessage({ type: "GET_SNIFFED_STREAMS", tabId: tab.id }, (sniffResp) => {
          if (sniffResp && sniffResp.ok && sniffResp.streams && sniffResp.streams.length) {
            mediaSection.classList.remove("hidden");
            fallbackSection.classList.add("hidden");
            mediaDomain.textContent = domain;
            mediaTitle.textContent = tab.title || "Media Stream";
            mediaThumb.style.display = "none";
            mediaDuration.textContent = `${sniffResp.streams.length} stream(s)`;
          } else if (isYouTubeUrl(tab.url)) {
            mediaSection.classList.remove("hidden");
            fallbackSection.classList.add("hidden");
            mediaDomain.textContent = "YouTube";
            mediaTitle.textContent = (tab.title || "YouTube Video").replace(/\s*-\s*YouTube\s*$/i, "");
            mediaThumb.style.display = "none";
            mediaDuration.textContent = activePort ? "Ready" : "App Launch";
            btnDownloadBest.innerHTML = activePort
              ? "<span>⬇ Download in Savitar</span>"
              : "<span>🚀 Launch Savitar & Download</span>";
          } else {
            mediaSection.classList.add("hidden");
            fallbackSection.classList.remove("hidden");
            fallbackMessage.textContent = "Open a video or photo page to grab media, or paste a link below.";
          }
        });
      }
    });
  }

  // 4. Download actions
  btnDownloadBest.addEventListener("click", async () => {
    btnDownloadBest.disabled = true;
    btnDownloadBest.textContent = activePort ? "⏳ Queuing..." : "🚀 Launching Savitar...";
    const res = await chrome.runtime.sendMessage({
      type: "QUICK_DOWNLOAD",
      url: activeTabUrl,
      quality: "max"
    });
    if (res && res.ok) {
      btnDownloadBest.textContent = res.launched ? "🚀 Savitar Opening..." : "✓ Queued in Savitar!";
      setTimeout(() => window.close(), 1500);
    } else {
      await chrome.runtime.sendMessage({ type: "LAUNCH_SAVITAR_APP", url: activeTabUrl });
      btnDownloadBest.textContent = "🚀 Opening Savitar...";
      setTimeout(() => window.close(), 1500);
    }
  });

  btnManualDownload.addEventListener("click", async () => {
    const url = manualInput.value.trim();
    if (!url) return;

    btnManualDownload.disabled = true;
    btnManualDownload.textContent = activePort ? "⏳ Queuing..." : "🚀 Launching...";
    const res = await chrome.runtime.sendMessage({
      type: "QUICK_DOWNLOAD",
      url: url,
      quality: "max"
    });
    btnManualDownload.disabled = false;
    if (res && res.ok) {
      btnManualDownload.textContent = res.launched ? "🚀 Launching..." : "✓ Queued";
      setTimeout(() => window.close(), 1500);
    } else {
      await chrome.runtime.sendMessage({ type: "LAUNCH_SAVITAR_APP", url: url });
      btnManualDownload.textContent = "🚀 Launching...";
      setTimeout(() => window.close(), 1500);
    }
  });

  btnOpenApp.addEventListener("click", async () => {
    btnOpenApp.textContent = "🚀 Opening...";
    if (activePort) {
      try {
        await fetch(`http://127.0.0.1:${activePort}/api/app/focus`, { method: "POST" });
      } catch (_) {}
      setTimeout(() => window.close(), 800);
    } else {
      await chrome.runtime.sendMessage({ type: "LAUNCH_SAVITAR_APP" });
      setTimeout(() => window.close(), 1200);
    }
  });
});
