/**
 * Savitar Video Grabber - Shared rules
 *
 * One copy of the decisions every part of the extension has to agree on: which
 * sites are blocked, which are known platforms, what counts as media, which
 * detected stream is the real video, and which qualities it genuinely offers.
 *
 * Loaded by the service worker (importScripts), the content script, the popup,
 * and the MAIN-world detector. It has no side effects and touches no browser API.
 * The adult lists mirror core/adult_filter.py; tests/test_adult_filter.py
 * compares the two.
 */
(function () {
  "use strict";

  // ── Adult content filter (hostname only) ──────────────────────────────────
  const RESTRICTED_ADULT_DOMAINS = [
    "beeg.com", "bangbros.com", "cam4.com", "camsoda.com", "cliphunter.com",
    "daftsex.com", "drtuber.com", "empflix.com", "erome.com", "fansly.com",
    "fapello.com", "heavy-r.com", "jerkmate.com", "motherless.com",
    "myfreecams.com", "naughtyamerica.com", "nuvid.com", "realitykings.com",
    "spankwire.com", "sunporno.com", "thisvid.com", "thumbzilla.com",
    "tnaflix.com", "tube8.com", "tubegalore.com", "txxx.com", "youjizz.com"
  ];
  const RESTRICTED_ADULT_TLDS = ["xxx", "porn", "sex", "adult"];
  const RESTRICTED_HOST_PATTERNS = [
    "porn(?!ic)",
    "xxx(?!l)",
    "hentai",
    "xvideos",
    "xnxx",
    "xhamster",
    "spankbang",
    "redtube",
    "brazzers",
    "chaturbate",
    "onlyfans",
    "stripchat",
    "bongacams",
    "livejasmin",
    "rule34",
    "hanime\\.",
    "missav",
    "javhd",
    "(^|[^a-z])nudes?([^a-z]|$)",
    "(^|[^a-z])erotica?([^a-z]|$)"
  ];
  const RESTRICTED_HOST_RE = new RegExp(RESTRICTED_HOST_PATTERNS.join("|"));

  function hostOf(rawUrl) {
    try {
      return new URL(rawUrl).hostname.toLowerCase().replace(/^\.+|\.+$/g, "");
    } catch (_) {
      return "";
    }
  }

  function hostIs(host, domain) {
    return host === domain || host.endsWith("." + domain);
  }

  function isRestrictedAdultUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    const text = rawUrl.trim();
    const host = hostOf(text) || (text.includes("://") ? "" : hostOf("http://" + text));
    if (!host) return false;
    if (RESTRICTED_ADULT_DOMAINS.some(d => hostIs(host, d))) return true;
    if (host.includes(".") && RESTRICTED_ADULT_TLDS.includes(host.split(".").pop())) return true;
    return RESTRICTED_HOST_RE.test(host);
  }

  /** Sites that label themselves adult (RTA / ICRA style rating tags). */
  function isRatedAdultDocument(doc) {
    try {
      for (const tag of doc.querySelectorAll('meta[name="rating" i], meta[http-equiv="rating" i]')) {
        const value = (tag.getAttribute("content") || "").trim().toLowerCase();
        if (value === "adult" || value.includes("rta-5042-1996-1400-1577-rta")) return true;
      }
    } catch (_) {}
    return false;
  }

  // ── Known platforms: the page link is the download link ───────────────────
  const PLATFORM_HOSTS = {
    youtube: ["youtube.com", "youtu.be"],
    instagram: ["instagram.com"],
    tiktok: ["tiktok.com"],
    twitter: ["twitter.com", "x.com"],
    facebook: ["facebook.com", "fb.watch"],
    reddit: ["reddit.com"],
    vimeo: ["vimeo.com"],
    twitch: ["twitch.tv"],
    dailymotion: ["dailymotion.com", "dai.ly"],
    bilibili: ["bilibili.com"],
    rumble: ["rumble.com"],
    threads: ["threads.net", "threads.com"],
    pinterest: ["pinterest.com", "pin.it"],
    kick: ["kick.com"],
    streamable: ["streamable.com"]
  };

  function platformOf(rawUrl) {
    const host = hostOf(rawUrl);
    if (!host) return "";
    for (const [id, domains] of Object.entries(PLATFORM_HOSTS)) {
      if (domains.some(d => hostIs(host, d))) return id;
    }
    return "";
  }

  // ── URL helpers ───────────────────────────────────────────────────────────
  function isHttpUrl(rawUrl) {
    return typeof rawUrl === "string" && /^https?:\/\//i.test(rawUrl);
  }

  function cleanMediaUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    if (/^(blob|data|javascript):/i.test(rawUrl)) return "";
    const noHash = rawUrl.split("#")[0].trim();
    let u;
    try {
      u = new URL(noHash);
    } catch (_) {
      return noHash;
    }
    const host = u.hostname.toLowerCase();
    if (hostIs(host, "youtu.be")) {
      const id = u.pathname.replace(/^\/+/, "").split("/")[0];
      if (id.length === 11) return `https://www.youtube.com/watch?v=${id}`;
    }
    if (hostIs(host, "youtube.com")) {
      const v = u.searchParams.get("v");
      if (v && v.length === 11) return `https://www.youtube.com/watch?v=${v}`;
      const id = u.pathname.split("/")[2] || "";
      if (id.length === 11 && id !== "videoseries") {
        if (u.pathname.startsWith("/shorts/")) return `https://www.youtube.com/shorts/${id}`;
        if (u.pathname.startsWith("/live/") || u.pathname.startsWith("/embed/")) {
          return `https://www.youtube.com/watch?v=${id}`;
        }
      }
    }
    // Photo hosts: ask for the original upload instead of the resized copy
    if (hostIs(host, "twimg.com") && u.pathname.includes("/media/")) {
      u.searchParams.set("name", "orig");
      return u.toString();
    }
    if (hostIs(host, "pinimg.com") && /\/\d+x\//.test(u.pathname)) {
      u.pathname = u.pathname.replace(/\/\d+x\//, "/originals/");
      return u.toString();
    }
    return noHash;
  }

  /** Turn a player iframe address into the link the video can be downloaded from. */
  function canonicalEmbedUrl(rawUrl) {
    let u;
    try {
      u = new URL(rawUrl);
    } catch (_) {
      return "";
    }
    const host = u.hostname.toLowerCase();
    const path = u.pathname;
    let m;
    if (hostIs(host, "youtube.com") || hostIs(host, "youtube-nocookie.com")) {
      m = path.match(/^\/embed\/([\w-]{11})(?:\/|$)/);
      return m && m[1] !== "videoseries" ? `https://www.youtube.com/watch?v=${m[1]}` : "";
    }
    if (host === "player.vimeo.com") {
      m = path.match(/^\/video\/(\d+)/);
      if (!m) return "";
      const hash = u.searchParams.get("h");
      return `https://player.vimeo.com/video/${m[1]}${hash ? `?h=${encodeURIComponent(hash)}` : ""}`;
    }
    if (hostIs(host, "dailymotion.com")) {
      m = path.match(/^\/embed\/video\/(\w+)/);
      const id = m ? m[1] : (path.startsWith("/player") ? u.searchParams.get("video") : "");
      return id && /^\w+$/.test(id) ? `https://www.dailymotion.com/video/${id}` : "";
    }
    if (hostIs(host, "facebook.com") && path.startsWith("/plugins/video")) {
      const href = u.searchParams.get("href") || "";
      return platformOf(href) === "facebook" ? href : "";
    }
    if (hostIs(host, "streamable.com")) {
      m = path.match(/^\/[eo]\/(\w+)/);
      return m ? `https://streamable.com/${m[1]}` : "";
    }
    if (hostIs(host, "rumble.com")) {
      m = path.match(/^\/embed\/([\w.]+)/);
      return m ? `https://rumble.com/embed/${m[1]}/` : "";
    }
    if (host === "player.twitch.tv") {
      const id = (u.searchParams.get("video") || "").replace(/^v/, "");
      return /^\d+$/.test(id) ? `https://www.twitch.tv/videos/${id}` : "";
    }
    if (hostIs(host, "tiktok.com")) {
      m = path.match(/^\/(?:embed(?:\/v\d+)?|player\/v\d+)\/(\d+)/);
      return m ? `https://www.tiktok.com/@_/video/${m[1]}` : "";
    }
    if (hostIs(host, "instagram.com")) {
      m = path.match(/^\/(p|reel|tv)\/([\w-]+)\/embed/);
      return m ? `https://www.instagram.com/${m[1]}/${m[2]}/` : "";
    }
    return "";
  }

  const VOLATILE_PARAM_RE = /^(utm_.*|t|time|time_continue|start|si|feature|pp|ref|fbclid|gclid|autoplay|_)$/i;

  /** Same page showing the same video? "?ep=2" is a different video, "?t=90" is not. */
  function isSameVideoPage(a, b) {
    if (!a || !b) return false;
    try {
      const ua = new URL(a);
      const ub = new URL(b);
      if (ua.origin !== ub.origin || ua.pathname !== ub.pathname) return false;
      const key = u => {
        if (hostIs(u.hostname.toLowerCase(), "youtube.com")) return u.searchParams.get("v") || "";
        return [...u.searchParams.entries()]
          .filter(([k]) => !VOLATILE_PARAM_RE.test(k))
          .map(([k, v]) => `${k}=${v}`)
          .sort()
          .join("&");
      };
      return key(ua) === key(ub);
    } catch (_) {
      return a === b;
    }
  }

  // ── Media classification ──────────────────────────────────────────────────
  const VIDEO_EXT = "mp4|webm|m4v|mov|mkv|flv|ogv|avi|3gp";
  const AUDIO_EXT = "mp3|m4a|aac|ogg|opus|wav|flac";
  const FILE_RE = new RegExp(`\\.(${VIDEO_EXT}|${AUDIO_EXT})$`, "i");
  const FILE_IN_QUERY_RE = new RegExp(`=[^&]*\\.(${VIDEO_EXT}|${AUDIO_EXT})(?:&|$)`, "i");
  const NON_MEDIA_RE = /\.(gif|png|jpe?g|webp|avif|svg|ico|css|m?js|json|xml|txt|html?|woff2?|vtt|srt)$/i;
  const TRACKER_PATH_RE = /\/(ping|beacon|analytics|telemetry)(\/|\.|$)/i;
  const FRAGMENT_FILE_RE = new RegExp(
    `(?:^|[/_.-])(?:(?:seg|segment|frag|fragment|chunk)[-_]?\\d+|init)(?:[-_.][\\w-]*)?\\.(?:${VIDEO_EXT}|${AUDIO_EXT})$`, "i"
  );

  function pathOf(rawUrl) {
    try {
      return new URL(rawUrl).pathname;
    } catch (_) {
      return "";
    }
  }

  function manifestKind(rawUrl) {
    const low = String(rawUrl || "").split("#")[0].toLowerCase();
    if (low.includes(".m3u8") || low.includes("/m3u8")) return "m3u8";
    if (/\.mpd(?:$|[?&/])/.test(low)) return "mpd";
    return "";
  }

  /** One slice of a stream (.ts, .m4s, seg-12.mp4 …), never the video itself. */
  function isChunkFragmentUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string" || manifestKind(rawUrl)) return false;
    if (hostIs(hostOf(rawUrl), "googlevideo.com")) return true;
    const path = pathOf(rawUrl).toLowerCase();
    return /\.(ts|m4s|cmfv|cmfa|key)$/.test(path)
      || /\/(seg|segment|fragment)-/.test(path)
      || FRAGMENT_FILE_RE.test(path);
  }

  function isBeaconOrTrackingUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    const path = pathOf(rawUrl);
    const host = hostOf(rawUrl);
    return NON_MEDIA_RE.test(path)
      || TRACKER_PATH_RE.test(path)
      || /jwpltx\.com|google-analytics|doubleclick/.test(host);
  }

  /** "m3u8" | "mpd" | "audio" | "mp4" | "webm" … judged from the address, or "". */
  function mediaTypeFromUrl(rawUrl) {
    const manifest = manifestKind(rawUrl);
    if (manifest) return manifest;
    const m = pathOf(rawUrl).match(FILE_RE) || String(rawUrl || "").match(FILE_IN_QUERY_RE);
    if (!m) return "";
    const ext = m[1].toLowerCase();
    return new RegExp(`^(${AUDIO_EXT})$`).test(ext) ? "audio" : ext;
  }

  const EXT_BY_MIME = {
    "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv",
    "video/ogg": "ogv", "video/x-flv": "flv", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a",
    "audio/aac": "aac", "audio/ogg": "ogg", "audio/wav": "wav", "audio/x-wav": "wav", "audio/flac": "flac"
  };

  /** File extension of a detected file: from its address, else from the server's answer. */
  function fileExtension(stream) {
    return mediaExtension(stream.url) || EXT_BY_MIME[stream.mime] || "";
  }

  function streamTypeOf(type) {
    if (type === "m3u8" || type === "hls") return "hls";
    if (type === "mpd" || type === "dash") return "dash";
    return "direct";
  }

  /**
   * Can this address be downloaded as media? `meta` carries what was observed:
   * a verified manifest body, a video/* response, or a playing <video> element.
   * Those outrank the look of the URL, which is all that is left without them.
   */
  function isMediaUrl(rawUrl, meta) {
    const url = cleanMediaUrl(rawUrl);
    if (!isHttpUrl(url) || isRestrictedAdultUrl(url)) return false;
    if (meta && (meta.inpageVerified || meta.streamType === "embed")) return true;
    if (isChunkFragmentUrl(url)) return false;
    if (meta && (meta.mediaVerified || meta.streamType === "hls" || meta.streamType === "dash")) return true;
    if (isBeaconOrTrackingUrl(url)) return false;
    return Boolean(mediaTypeFromUrl(url));
  }

  // ── Manifest parsing ──────────────────────────────────────────────────────
  const DRM_MANIFEST_RE = /METHOD\s*=\s*SAMPLE-AES|com\.widevine\.alpha|com\.microsoft\.playready|com\.apple\.streamingkeydelivery|urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95/i;

  function attr(line, name) {
    const m = line.match(new RegExp(`(?:^|[:,])${name}=(?:"([^"]*)"|([^,]*))`, "i"));
    return m ? (m[1] !== undefined ? m[1] : m[2]).trim() : "";
  }

  function absolute(ref, base) {
    try {
      return new URL(ref, base).href;
    } catch (_) {
      return ref;
    }
  }

  // Same thresholds as variant_height() in core/stream_engine.py
  function heightFromBandwidth(bw) {
    if (bw <= 0) return 0;
    return bw >= 4000000 ? 1080 : (bw >= 2000000 ? 720 : (bw >= 900000 ? 480 : 360));
  }

  /**
   * Read an HLS playlist. A master yields its real variants, separate audio
   * tracks and subtitles; a media playlist yields duration and whether it is
   * live, audio-only or subtitles.
   */
  function parseHls(text, manifestUrl) {
    const out = {
      isMaster: false, variants: [], subtitles: [], childUrls: [],
      isDrm: false, duration: 0, isLive: false, audioOnly: false, isSubtitle: false
    };
    if (!text || typeof text !== "string") return out;
    out.isDrm = DRM_MANIFEST_RE.test(text);
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    out.isMaster = lines.some(l => l.startsWith("#EXT-X-STREAM-INF:"));

    if (!out.isMaster) {
      let firstSegment = "";
      for (const line of lines) {
        if (line.startsWith("#EXTINF:")) out.duration += parseFloat(line.slice(8)) || 0;
        else if (!firstSegment && !line.startsWith("#")) firstSegment = line.split("?")[0].toLowerCase();
      }
      out.duration = Math.round(out.duration);
      out.isLive = Boolean(firstSegment)
        && !text.includes("#EXT-X-ENDLIST")
        && !/#EXT-X-PLAYLIST-TYPE:\s*VOD/i.test(text);
      out.isSubtitle = /\.(web)?vtt$/.test(firstSegment);
      out.audioOnly = /\.(aac|m4a|mp3|ac3|ec3|cmfa)$/.test(firstSegment);
      return out;
    }

    const byHeight = new Map();
    const seenSubs = new Set();
    lines.forEach((line, i) => {
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const next = lines.slice(i + 1).find(l => !l.startsWith("#"));
        if (!next) return;
        const url = absolute(next, manifestUrl);
        out.childUrls.push(url);
        const res = attr(line, "RESOLUTION").match(/(\d+)x(\d+)/i);
        const codecs = attr(line, "CODECS").toLowerCase();
        if (!res && codecs && !/avc|hvc|hev|vp0?[89]|av01|dvh|mp4v/.test(codecs)) return; // audio-only rung
        const bandwidth = parseInt(attr(line, "BANDWIDTH"), 10) || 0;
        const height = res ? parseInt(res[2], 10) : heightFromBandwidth(bandwidth);
        if (!height) return;
        const known = byHeight.get(height);
        if (!known || bandwidth > known.bandwidth) byHeight.set(height, { height, url, bandwidth });
      } else if (line.startsWith("#EXT-X-MEDIA:")) {
        const uri = attr(line, "URI");
        if (!uri) return;
        const url = absolute(uri, manifestUrl);
        out.childUrls.push(url);
        if (attr(line, "TYPE").toUpperCase() !== "SUBTITLES" || seenSubs.has(url)) return;
        seenSubs.add(url);
        const lang = attr(line, "LANGUAGE");
        out.subtitles.push({ name: attr(line, "NAME") || lang || "Subtitles", lang: lang || "en", url });
      }
    });
    out.variants = [...byHeight.values()].sort((a, b) => b.height - a.height);
    return out;
  }

  /** Read the qualities, duration and protection of a DASH manifest. */
  function parseDash(text, manifestUrl) {
    const out = {
      isMaster: true, variants: [], subtitles: [], childUrls: [],
      isDrm: false, duration: 0, isLive: false, audioOnly: false, isSubtitle: false
    };
    if (!text || typeof text !== "string") return out;
    out.isDrm = DRM_MANIFEST_RE.test(text);
    out.isLive = /<MPD[^>]*\btype="dynamic"/i.test(text);
    const dur = text.match(/mediaPresentationDuration="PT(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?"/i);
    if (dur) {
      out.duration = Math.round((parseFloat(dur[1]) || 0) * 3600 + (parseFloat(dur[2]) || 0) * 60 + (parseFloat(dur[3]) || 0));
    }
    const byHeight = new Map();
    for (const tag of text.match(/<Representation\b[^>]*>/gi) || []) {
      const height = parseInt((tag.match(/\bheight="(\d+)"/i) || [])[1], 10) || 0;
      const bandwidth = parseInt((tag.match(/\bbandwidth="(\d+)"/i) || [])[1], 10) || 0;
      if (!height) continue;
      const known = byHeight.get(height);
      if (!known || bandwidth > known.bandwidth) byHeight.set(height, { height, url: manifestUrl, bandwidth });
    }
    out.variants = [...byHeight.values()].sort((a, b) => b.height - a.height);
    return out;
  }

  // ── Choosing the real video among everything a page loaded ────────────────
  function streamScore(s) {
    let score = 0;
    if (s.variants && s.variants.length) score += 16;
    if (s.streamType === "embed") score += 10;
    if (s.inpageVerified) score += 8;
    if (s.streamType === "hls" || s.streamType === "dash") score += 4;
    if (/master/i.test(pathOf(s.url))) score += 2;
    if (s.playing) score += 40; // what the user is actually watching outranks everything
    if (s.type === "audio" || s.audioOnly || /[/_-]audio[/_.-]/i.test(pathOf(s.url))) score -= 14;
    return score;
  }

  /** Drop pieces of other entries (quality/audio playlists of a master), best first. */
  function rankStreams(streams) {
    const list = (streams || []).filter(s => s && isMediaUrl(s.url, s) && !s.isSubtitle);
    const children = new Set();
    for (const s of list) for (const c of s.childUrls || []) children.add(cleanMediaUrl(c));
    return list
      .filter(s => !children.has(cleanMediaUrl(s.url)))
      .sort((a, b) => (streamScore(b) - streamScore(a))
        || ((a.streamType === "direct" && b.streamType === "direct") ? (b.size || 0) - (a.size || 0) : 0)
        || ((b.timestamp || 0) - (a.timestamp || 0)));
  }

  // ── Qualities ─────────────────────────────────────────────────────────────
  function heightName(h) {
    return h >= 2160 ? "4K" : (h >= 1440 ? "2K" : (h >= 1080 ? "Full HD" : (h >= 720 ? "HD" : "SD")));
  }

  const BEST_SELECTOR = "bestvideo+bestaudio/best";

  function mp3Format(url) {
    return {
      format_id: "mp3:bestaudio/best", label: "Audio Only (MP3)", sublabel: "MP3", height: 0,
      url, has_audio: true, audio_only: true, needs_merge: false, kind: "preset"
    };
  }

  /**
   * The qualities a detected stream genuinely has. A single file has one; a
   * playlist has what its manifest lists. Nothing is guessed: when the ladder
   * is unknown the only entry is "Best available".
   */
  function formatsFor(stream) {
    const duration = Number(stream.duration) > 0 ? Number(stream.duration) : 0;
    const adaptive = stream.streamType === "hls" || stream.streamType === "dash";

    if (adaptive && stream.variants && stream.variants.length) {
      return stream.variants.map((v, i) => ({
        format_id: `bestvideo[height<=${v.height}]+bestaudio/best[height<=${v.height}]/best`,
        label: `${v.height}p ${heightName(v.height)} (MP4)`,
        sublabel: `${v.height}p`,
        height: v.height,
        filesize_approx: duration && v.bandwidth ? Math.round((v.bandwidth / 8) * duration) : 0,
        url: v.url,
        has_audio: true, audio_only: false, needs_merge: true, kind: "preset", recommended: i === 0
      })).concat(mp3Format(stream.url));
    }

    const height = Number(stream.height) > 0 ? Math.round(Number(stream.height)) : 0;
    const type = String(stream.type || "").toLowerCase();
    const single = {
      format_id: adaptive ? BEST_SELECTOR : "best",
      height,
      url: stream.url,
      filesize_bytes: adaptive ? 0 : (stream.size || 0),
      has_audio: true, audio_only: false, needs_merge: adaptive, kind: "preset", recommended: true
    };
    if (type === "audio") {
      const ext = (fileExtension(stream) || "audio").toUpperCase();
      const original = { ...single, label: `Original Audio (${ext})`, sublabel: ext, height: 0, audio_only: true, original_audio: true };
      return ext === "MP3" ? [original] : [original, mp3Format(stream.url)];
    }
    if (adaptive) {
      single.label = height ? `${height}p, best available (MP4)` : "Best available (MP4)";
    } else {
      const ext = (fileExtension(stream) || "mp4").toUpperCase();
      single.label = `Original file (${ext})`;
    }
    single.sublabel = height ? `${height}p` : "Best";
    return [single, mp3Format(stream.url)];
  }

  /** Until a platform's real ladder arrives, only promise what is certain. */
  function placeholderFormats(url) {
    return [{
      format_id: BEST_SELECTOR, label: "Best available (MP4)", sublabel: "Best", height: 0,
      url: "", has_audio: true, audio_only: false, needs_merge: true, kind: "preset", recommended: true
    }, { ...mp3Format(url), url: "" }];
  }

  function mediaExtension(rawUrl) {
    const m = pathOf(rawUrl).match(FILE_RE) || String(rawUrl || "").match(FILE_IN_QUERY_RE);
    return m ? m[1].toLowerCase() : "";
  }

  /** Download request for media whose link is its page (platform posts, embeds, yt-dlp sites). */
  function pageDownloadPayload(data, format) {
    const pageUrl = data.page_url || data.url;
    const audioOnly = Boolean(format.audio_only || format.tier === "audio");
    const payload = {
      video_url: cleanMediaUrl(pageUrl),
      page_url: pageUrl,
      cdn_referer: data.cdn_referer || pageUrl,
      format_id: format.format_id || "best",
      format_label: format.label || format.sublabel || "",
      quality: format.sublabel || format.quality || (format.height ? `${format.height}p` : "Best"),
      title: data.title || "",
      thumbnail: data.thumbnail || "",
      platform: data.platform || "web",
      media_kind: data.media_kind || "video",
      duration: Math.round(Number(data.duration) || 0),
      needs_merge: Boolean(format.needs_merge),
      has_audio: format.has_audio !== false,
      total_bytes: Math.round(Number(format.filesize_bytes || format.filesize || format.filesize_approx) || 0),
      is_drm: Boolean(data.is_drm),
      subtitles: data.subtitles || []
    };
    // Platform media links expire or carry no sound, so one is only passed along when it is
    // a complete file.
    const direct = format.url || "";
    if (isMediaUrl(direct) && !manifestKind(direct) && !format.needs_merge && !audioOnly) payload.direct_url = direct;
    return payload;
  }

  // ── Titles ────────────────────────────────────────────────────────────────
  const TITLE_JUNK_RE = /^(youtube|watch (now|online|free|all episodes)\b.*|(free stream|stream online)\b.*|(anikoto|hianime|aniwatch|gogoanime|9anime|kickassanime|zoro\.\w+)(\.\w+)?( .*)?|(full )?hd|full (episode|movie)s?|(english |hindi )?(subbed|dubbed)( .*)?)$/i;
  const TITLE_TAIL_RE = /\s+(watch now in|watch all episodes (at|on)|watch online|watch free|free stream|english (subbed|dubbed) free)\b.*$/i;

  /** Remove site decoration around a title without cutting into the title itself. */
  function cleanTitle(raw) {
    if (!raw || typeof raw !== "string") return "";
    let s = raw.trim().replace(/\s+/g, " ").replace(/^\(\d+\)\s*/, "");
    for (;;) {
      const m = s.match(/^(.+)(?:\s[-–—]\s|\s?\|\s?)([^|]+?)$/);
      if (!m || !TITLE_JUNK_RE.test(m[2].trim())) break;
      s = m[1].trim();
    }
    const cut = s.replace(TITLE_TAIL_RE, "").trim();
    return cut.length >= 3 ? cut : s;
  }

  globalThis.SavitarShared = Object.freeze({
    RESTRICTED_ADULT_DOMAINS, RESTRICTED_ADULT_TLDS, RESTRICTED_HOST_PATTERNS,
    isRestrictedAdultUrl, isRatedAdultDocument,
    platformOf, canonicalEmbedUrl, cleanMediaUrl, isHttpUrl, isSameVideoPage,
    manifestKind, mediaTypeFromUrl, fileExtension, streamTypeOf,
    isMediaUrl, isChunkFragmentUrl, isBeaconOrTrackingUrl,
    DRM_MANIFEST_RE, parseHls, parseDash,
    rankStreams, formatsFor, placeholderFormats, pageDownloadPayload, cleanTitle
  });
})();
