/**
 * Savitar Video Grabber - YouTube In-Page Sniffer (Runs in MAIN world context)
 * Extracts in-memory YouTube player response directly from page memory in 0ms.
 */

(function () {
  if (window.__savitar_yt_inpage_injected) return;
  window.__savitar_yt_inpage_injected = true;

  let lastSentVideoId = null;

  function extractVideoId(url) {
    try {
      const u = new URL(url || window.location.href);
      if (u.hostname.includes("youtu.be")) {
        return u.pathname.slice(1).split("?")[0] || null;
      }
      if (u.pathname.startsWith("/embed/")) {
        return u.pathname.split("/")[2] || null;
      }
      if (u.pathname.startsWith("/shorts/")) {
        return u.pathname.split("/")[2] || null;
      }
      if (u.pathname.startsWith("/live/")) {
        return u.pathname.split("/")[2] || null;
      }
      return u.searchParams.get("v") || null;
    } catch (_) {
      return null;
    }
  }

  function emitYtData(force = false) {
    const videoId = extractVideoId();
    if (!videoId) return;

    if (!force && lastSentVideoId === videoId) {
      // Don't spam if unchanged, unless requested
      return;
    }

    let response = null;
    const playerEl = document.getElementById("movie_player");

    if (playerEl && typeof playerEl.getPlayerResponse === "function") {
      try {
        const pr = playerEl.getPlayerResponse();
        if (pr && (!pr.videoDetails || pr.videoDetails.videoId === videoId)) {
          response = pr;
        }
      } catch (_) {}
    }

    if (!response && window.ytInitialPlayerResponse) {
      const ipr = window.ytInitialPlayerResponse;
      if (!ipr.videoDetails || ipr.videoDetails.videoId === videoId) {
        response = ipr;
      }
    }

    if (!response) {
      const watchFlexy = document.querySelector("ytd-watch-flexy");
      if (watchFlexy && watchFlexy.playerData) {
        const wpr = watchFlexy.playerData;
        if (!wpr.videoDetails || wpr.videoDetails.videoId === videoId) {
          response = wpr;
        }
      }
    }

    if (!response || !response.streamingData) {
      return;
    }

    const details = response.videoDetails || {};
    const thumbs = details.thumbnail?.thumbnails || [];
    const bestThumb = thumbs.length ? thumbs[thumbs.length - 1].url : "";

    lastSentVideoId = videoId;

    window.postMessage(
      {
        source: "savitar_inpage_yt",
        type: "YT_STREAM_DATA",
        payload: {
          videoId: videoId,
          url: window.location.href,
          title: details.title || document.title,
          duration: parseInt(details.lengthSeconds, 10) || 0,
          author: details.author || "",
          thumbnail: bestThumb,
          streamingData: response.streamingData
        }
      },
      "*"
    );
  }

  // 1. Initial sniff when script runs
  emitYtData();

  // 2. Sniff on YouTube SPA navigation
  window.addEventListener("yt-navigate-finish", () => {
    lastSentVideoId = null;
    setTimeout(() => emitYtData(true), 150);
    setTimeout(() => emitYtData(true), 600);
  });

  // 3. Listen for player state changes
  window.addEventListener("yt-player-updated", () => {
    emitYtData();
  });

  // 4. Respond to explicit pull requests from isolated world content script
  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data) return;
    if (e.data.source === "savitar_content" && e.data.type === "REQ_YT_DATA") {
      emitYtData(true);
    }
  });

  // 5. Light observer in case player element attaches late
  let checkCount = 0;
  const interval = setInterval(() => {
    checkCount++;
    if (checkCount > 15 || lastSentVideoId === extractVideoId()) {
      clearInterval(interval);
      return;
    }
    emitYtData();
  }, 400);
})();
