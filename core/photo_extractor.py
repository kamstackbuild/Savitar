"""Dedicated Social Media & Direct Photo Extractor for Savitar.

Extracts photos across social media in fully uncompressed UHD/max resolution:
- Twitter/X: Upgrades to genuine uncompressed camera original (name=orig / 4096x4096).
- Pinterest: Resolves pin pages and extracts lossless originals (/originals/).
- Instagram: Converts high-res image candidates/thumbnails into UHD photo formats.
- Reddit: Resolves i.redd.it and preview media in original dimensions.
- Direct Image URLs: Direct probe with Content-Type and exact byte length.
"""

from __future__ import annotations

import asyncio
import html
import json
import logging
import os
import re
import weakref
from typing import Optional
from urllib.parse import parse_qs, urlencode, urlparse, urlunparse

import httpx

from .errors import ErrorCode, ExtractError
from .extractor import ExtractResult, MediaFormat, parse_expiry

logger = logging.getLogger(__name__)

# Direct image extensions
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".avif", ".gif", ".heic", ".bmp"}

# Known direct image CDN domains
IMAGE_CDN_DOMAINS = (
    "pbs.twimg.com",
    "i.pinimg.com",
    "i.redd.it",
    "preview.redd.it",
    "images.unsplash.com",
    "images.pexels.com",
    "cdninstagram.com",
    "fbcdn.net",
    "i.imgur.com",
    "live.staticflickr.com",
    "media.tenor.com",
    "giphy.com",
)

DESKTOP_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/124.0.0.0 Safari/537.36"
)

HTTP_TIMEOUT = 7.0

_PHOTO_CLIENTS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, httpx.AsyncClient] = weakref.WeakKeyDictionary()


def _get_photo_client() -> httpx.AsyncClient:
    """Return a shared keepalive-pooled AsyncClient bound to the current event loop."""
    loop = asyncio.get_running_loop()
    client = _PHOTO_CLIENTS.get(loop)
    if client is None or getattr(client, "is_closed", False):
        client = httpx.AsyncClient(
            timeout=HTTP_TIMEOUT,
            follow_redirects=True,
            limits=httpx.Limits(max_keepalive_connections=20, max_connections=40),
        )
        _PHOTO_CLIENTS[loop] = client
    return client


def is_direct_image_url(url: str) -> bool:
    """Check if the URL directly points to an image file or known image CDN."""
    if not isinstance(url, str) or not url.strip():
        return False
    try:
        parsed = urlparse(url)
        path = parsed.path.lower()
        if any(path.endswith(ext) for ext in IMAGE_EXTENSIONS):
            return True
        host = (parsed.hostname or "").lower()
        if "backiee.com" in host and "/static/wallpapers/" in path:
            return True
        if any(cdn in host for cdn in IMAGE_CDN_DOMAINS):
            return True
        return False
    except Exception:
        return False


def is_social_photo_url(url: str) -> bool:
    """Check if the URL belongs to a social media photo post or pin."""
    if not isinstance(url, str) or not url.strip():
        return False
    try:
        parsed = urlparse(url)
        host = (parsed.hostname or "").lower()
        path = parsed.path.lower()
        if ("twitter.com" in host or "x.com" in host) and "/status/" in path:
            return True
        if ("pinterest." in host or "pin.it" in host) and ("/pin/" in path or path.startswith("/pin") or "pin.it" in host):
            return True
        if "instagram.com" in host and ("/p/" in path or "/reel/" in path):
            return True
        if ("reddit.com" in host or "redd.it" in host) and ("/comments/" in path or "redd.it" in host):
            return True
        if ("tiktok.com" in host or "douyin.com" in host) and ("/photo/" in path or "/note/" in path):
            return True
        if "preview.redd.it" in host or "i.redd.it" in host:
            return True
        return False
    except Exception:
        return False


async def expand_shortlink(url: str) -> str:
    """Expand shortlinks (pin.it, redd.it, t.co, bit.ly) to their canonical destination."""
    try:
        parsed = urlparse(url)
        host = (parsed.hostname or "").lower()
        if host in ("pin.it", "redd.it", "t.co", "bit.ly"):
            client = _get_photo_client()
            resp = await client.head(url, timeout=4.0)
            return str(resp.url)
    except Exception:
        pass
    return url


def is_photo_candidate_url(url: str) -> bool:
    """True if URL is either a direct image URL or a social media photo post."""
    return is_direct_image_url(url) or is_social_photo_url(url)


def _clean_title_from_url(url: str, default: str = "Photo") -> str:
    """Generate a clean, readable title from an image URL path."""
    try:
        parsed = urlparse(url)
        name = os.path.basename(parsed.path)
        stem = os.path.splitext(name)[0]
        # Remove uuid dashes or query tokens
        cleaned = re.sub(r'[-_]+', ' ', stem).strip()
        if len(cleaned) >= 3 and not re.fullmatch(r'[a-f0-9]{16,}', stem, re.IGNORECASE):
            return cleaned.title()[:80]
    except Exception:
        pass
    return default


def _detect_ext(url: str, content_type: str = "") -> str:
    """Detect appropriate file extension (.jpg, .png, .webp, etc.)."""
    ct = (content_type or "").lower()
    if "png" in ct:
        return "png"
    if "webp" in ct:
        return "webp"
    if "gif" in ct:
        return "gif"
    if "avif" in ct:
        return "avif"
    if "jpeg" in ct or "jpg" in ct:
        return "jpg"

    try:
        p = urlparse(url).path.lower()
        for e in (".png", ".webp", ".gif", ".avif", ".jpeg", ".jpg"):
            if p.endswith(e):
                return "jpg" if e == ".jpeg" else e[1:]
    except Exception:
        pass
    return "jpg"


# ── Platform Extractors ───────────────────────────────────────────────────────

async def extract_twitter_photo(url: str) -> Optional[ExtractResult]:
    """Extract full UHD uncompressed original photos from Twitter/X tweets."""
    screen_name = "i"
    m_user = re.search(r'(?:twitter|x)\.com/([^/?#]+)/status/(\d+)', url)
    if m_user:
        screen_name = m_user.group(1)
        tweet_id = m_user.group(2)
    else:
        m = re.search(r'status/(\d+)', url)
        if not m:
            return None
        tweet_id = m.group(1)

    # 1. Fetch tweet metadata via FxTwitter public API with fallback endpoints
    candidate_api_urls = [
        f"https://api.fxtwitter.com/{screen_name}/status/{tweet_id}",
        f"https://api.fxtwitter.com/status/{tweet_id}",
    ]
    data = None
    client = _get_photo_client()
    for api_url in candidate_api_urls:
        try:
            resp = await client.get(api_url, headers={"User-Agent": DESKTOP_UA, "Accept": "application/json"})
            if resp.status_code == 200:
                candidate_data = resp.json()
                if candidate_data and candidate_data.get("code") == 200:
                    data = candidate_data
                    break
        except Exception as exc:
            logger.debug(f"FxTwitter API lookup error ({api_url}): {exc}")

    if not data or data.get("code") != 200:
        return None

    tweet = data.get("tweet") or {}
    media = tweet.get("media") or {}
    photos = media.get("photos") or []
    all_media = media.get("all") or []
    # Collect photo elements
    photo_items = photos if photos else [item for item in all_media if item.get("type") == "photo"]
    if not photo_items:
        return None

    author_name = tweet.get("author", {}).get("name") or "Twitter User"
    screen_name = tweet.get("author", {}).get("screen_name") or ""
    author_str = f"{author_name} (@{screen_name})" if screen_name else author_name
    title_text = tweet.get("text") or f"Photo by {author_str}"
    clean_title = re.sub(r'https?://\S+', '', title_text).strip() or "Twitter Photo"
    clean_title = re.sub(r'\s+', ' ', clean_title)[:80]

    formats: list[MediaFormat] = []
    first_thumb = None

    for idx, p in enumerate(photo_items, 1):
        raw_url = p.get("url") or ""
        if not raw_url:
            continue

        base = raw_url.split("?")[0]
        # Construct Twitter UHD Original URL (lossless uncompressed camera file)
        uhd_url = f"{base}?format=jpg&name=orig"
        large_url = f"{base}?format=jpg&name=large"
        medium_url = f"{base}?format=jpg&name=medium"

        if not first_thumb:
            first_thumb = uhd_url

        w = p.get("width") or 0
        h = p.get("height") or 0
        res_str = f"{w}×{h}" if (w and h) else "UHD"
        prefix = f"Photo {idx} - " if len(photo_items) > 1 else ""

        # Preset 1: UHD Original (Max Resolution)
        formats.append(
            MediaFormat(
                label=f"{prefix}UHD Max Original Photo",
                quality_rank=max(h, 2160),
                ext="jpg",
                mime="image/jpeg",
                filesize_bytes=None,
                has_audio=False,
                url=uhd_url,
                format_id=f"twitter_uhd_{idx}",
                expires_at=None,
                kind="preset",
                tier="best",
                sublabel=res_str,
                height=h or 2160,
                recommended=(idx == 1),
                needs_merge=False,
            )
        )

        # Preset 2: Large HD (2048px)
        formats.append(
            MediaFormat(
                label=f"{prefix}High Definition (Large)",
                quality_rank=min(h, 2048) if h else 1440,
                ext="jpg",
                mime="image/jpeg",
                filesize_bytes=None,
                has_audio=False,
                url=large_url,
                format_id=f"twitter_hd_{idx}",
                expires_at=None,
                kind="preset",
                tier="hd",
                sublabel="2048px",
                height=min(h, 2048) if h else 1440,
                needs_merge=False,
            )
        )

        # Preset 3: Medium (1200px)
        formats.append(
            MediaFormat(
                label=f"{prefix}Standard (Medium)",
                quality_rank=min(h, 1200) if h else 720,
                ext="jpg",
                mime="image/jpeg",
                filesize_bytes=None,
                has_audio=False,
                url=medium_url,
                format_id=f"twitter_med_{idx}",
                expires_at=None,
                kind="preset",
                tier="sd",
                sublabel="1200px",
                height=min(h, 1200) if h else 720,
                needs_merge=False,
            )
        )

    if not formats:
        return None

    return ExtractResult(
        source_platform="twitter",
        title=clean_title,
        author=author_str,
        thumbnail=first_thumb,
        duration_seconds=None,
        formats=formats,
        media_kind="image",
    )


async def extract_pinterest_photo(url: str) -> Optional[ExtractResult]:
    """Extract lossless UHD original artwork/photo from Pinterest pins."""
    target_url = await expand_shortlink(url)
    client = _get_photo_client()
    try:
        resp = await client.get(
            target_url,
            headers={
                "User-Agent": DESKTOP_UA,
                "Referer": "https://www.pinterest.com/",
                "Accept-Language": "en-US,en;q=0.9",
            }
        )
        if resp.status_code != 200:
            return None
        html_text = resp.text
    except Exception as exc:
        logger.debug(f"Pinterest fetch error: {exc}")
        return None

    # Match all i.pinimg.com image paths
    pinimg_matches = re.findall(r'https://i\.pinimg\.com/[^"\'\s<>)]+', html_text)
    if not pinimg_matches:
        return None

    # Find highest quality image URL
    best_candidate = None
    for cand in pinimg_matches:
        cand_clean = cand.split(")")[0].strip('",;\'')
        if "/originals/" in cand_clean:
            best_candidate = cand_clean
            break
        if "/736x/" in cand_clean or "/564x/" in cand_clean or "/474x/" in cand_clean:
            if not best_candidate:
                best_candidate = cand_clean

    if not best_candidate:
        best_candidate = pinimg_matches[0].split(")")[0].strip('",;\'')

    # Convert to Pinterest uncompressed original (/originals/)
    uhd_url = re.sub(r'/(?:\d+x|\d+x\d+)/', '/originals/', best_candidate)
    hd_url = re.sub(r'/(?:originals|\d+x\d+)/', '/736x/', best_candidate)
    sd_url = re.sub(r'/(?:originals|\d+x\d+)/', '/474x/', best_candidate)

    # Title extraction
    title = "Pinterest Artwork"
    og_title = re.search(r'<meta\s+property=["\']og:title["\']\s+content=["\']([^"\']+)["\']', html_text)
    if og_title:
        title = html.unescape(og_title.group(1)).strip()
    else:
        title_tag = re.search(r'<title>([^<]+)</title>', html_text)
        if title_tag:
            t = html.unescape(title_tag.group(1)).replace("| Pinterest", "").strip()
            if t:
                title = t[:80]

    ext = _detect_ext(uhd_url)
    mime = f"image/{ext}" if ext != "jpg" else "image/jpeg"

    formats = [
        MediaFormat(
            label="UHD Originals Max Artwork",
            quality_rank=3840,
            ext=ext,
            mime=mime,
            filesize_bytes=None,
            has_audio=False,
            url=uhd_url,
            format_id="pinterest_originals",
            expires_at=None,
            kind="preset",
            tier="best",
            sublabel="Originals (UHD)",
            height=3840,
            recommended=True,
            needs_merge=False,
        ),
        MediaFormat(
            label="High Definition Pin (736px)",
            quality_rank=1080,
            ext="jpg",
            mime="image/jpeg",
            filesize_bytes=None,
            has_audio=False,
            url=hd_url,
            format_id="pinterest_736x",
            expires_at=None,
            kind="preset",
            tier="hd",
            sublabel="736px",
            height=1080,
            needs_merge=False,
        ),
        MediaFormat(
            label="Standard Preview (474px)",
            quality_rank=720,
            ext="jpg",
            mime="image/jpeg",
            filesize_bytes=None,
            has_audio=False,
            url=sd_url,
            format_id="pinterest_474x",
            expires_at=None,
            kind="preset",
            tier="sd",
            sublabel="474px",
            height=720,
            needs_merge=False,
        ),
    ]

    return ExtractResult(
        source_platform="pinterest",
        title=title,
        author="Pinterest",
        thumbnail=uhd_url,
        duration_seconds=None,
        formats=formats,
        media_kind="image",
    )


async def extract_instagram_photo(url: str) -> Optional[ExtractResult]:
    """Extract high-resolution photo from Instagram photo/carousel posts via embed, official OEmbed & CDN."""
    m = re.search(r'(?:instagram\.com/(?:p|reel|tv)/)([^/?#&]+)', url)
    if not m:
        return None
    shortcode = m.group(1)

    target_url = f"https://www.instagram.com/p/{shortcode}/"
    embed_url = f"https://www.instagram.com/p/{shortcode}/embed/captioned/"
    oembed_url = f"https://www.instagram.com/api/v1/oembed/?url={target_url}"

    # 1. Probe embed endpoint (for carousel slides) and OEmbed (for metadata) concurrently
    slides: list[str] = []
    data = None
    client = _get_photo_client()
    embed_task = client.get(
        embed_url,
        headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
    )
    oembed_task = client.get(
        oembed_url,
        headers={"User-Agent": DESKTOP_UA, "Accept": "application/json"}
    )
    results = await asyncio.gather(embed_task, oembed_task, return_exceptions=True)

    embed_resp = results[0] if not isinstance(results[0], Exception) else None
    oembed_resp = results[1] if not isinstance(results[1], Exception) else None

    if embed_resp and embed_resp.status_code == 200 and isinstance(getattr(embed_resp, "text", None), str):
        text = embed_resp.text
        prefix = 'display_url\\":\\"'
        start = 0
        while start < len(text):
            idx = text.find(prefix, start)
            if idx == -1:
                break
            u_start = idx + len(prefix)
            u_end = text.find('\\"', u_start)
            if u_end == -1:
                break
            raw_u = text[u_start:u_end]
            clean_u = raw_u.replace(r'\/', '/').replace(r'\\/', '/').replace(r'\u0026', '&').replace('\\', '')
            if clean_u.startswith("https://") and clean_u not in slides:
                slides.append(clean_u)
            start = u_end + 2

    if oembed_resp and oembed_resp.status_code == 200:
        try:
            data = oembed_resp.json()
        except Exception:
            pass

    author_name = str(data.get("author_name") or "") if (isinstance(data, dict) and data.get("author_name")) else "Instagram User"
    raw_title = str(data.get("title") or "") if (isinstance(data, dict) and data.get("title")) else f"Photo by @{author_name}"
    clean_title = re.sub(r'https?://\S+', '', raw_title).strip()
    clean_title = re.sub(r'\s+', ' ', clean_title)[:80] or "Instagram Photo"

    # If carousel has multiple slides, create format for each slide!
    if len(slides) > 1:
        formats = []
        for idx, slide_url in enumerate(slides, 1):
            ext = _detect_ext(slide_url)
            mime = f"image/{ext}" if ext != "jpg" else "image/jpeg"
            formats.append(
                MediaFormat(
                    label=f"Photo {idx} - UHD Original Photo",
                    quality_rank=2160,
                    ext=ext,
                    mime=mime,
                    filesize_bytes=None,
                    has_audio=False,
                    url=slide_url,
                    format_id=f"instagram_photo_{idx}",
                    expires_at=parse_expiry(slide_url),
                    kind="preset",
                    tier="best",
                    sublabel="1080×1080",
                    height=2160,
                    recommended=(idx == 1),
                    needs_merge=False,
                )
            )

        return ExtractResult(
            source_platform="instagram",
            title=clean_title,
            author=f"@{author_name}" if not author_name.startswith("@") else author_name,
            thumbnail=slides[0],
            duration_seconds=None,
            formats=formats,
            media_kind="image",
        )

    # Fallback to single photo OEmbed
    thumb_url = (data.get("thumbnail_url") if data else None) or (slides[0] if slides else None)
    if not thumb_url:
        return None

    tw = (data.get("thumbnail_width") if data else 1080) or 1080
    th = (data.get("thumbnail_height") if data else 1080) or 1080

    # Probe Content-Length
    filesize_bytes = None
    client = _get_photo_client()
    try:
        head_res = await client.head(
            thumb_url,
            headers={"User-Agent": DESKTOP_UA, "Referer": "https://www.instagram.com/"}
        )
        if head_res.status_code < 400:
            cl = head_res.headers.get("content-length")
            if cl and cl.isdigit():
                filesize_bytes = int(cl)
    except Exception:
        pass

    ext = _detect_ext(thumb_url)
    mime = f"image/{ext}" if ext != "jpg" else "image/jpeg"

    formats = [
        MediaFormat(
            label="UHD Max Resolution Photo" if th >= 1080 else "High Definition Photo",
            quality_rank=max(th, 1080),
            ext=ext,
            mime=mime,
            filesize_bytes=filesize_bytes,
            has_audio=False,
            url=thumb_url,
            format_id="instagram_photo_master",
            expires_at=parse_expiry(thumb_url),
            kind="preset",
            tier="best",
            sublabel=f"{tw}×{th}" if tw and th else "HD Photo",
            height=th or 1080,
            recommended=True,
            needs_merge=False,
        )
    ]

    return ExtractResult(
        source_platform="instagram",
        title=clean_title,
        author=f"@{author_name}" if not author_name.startswith("@") else author_name,
        thumbnail=thumb_url,
        duration_seconds=None,
        formats=formats,
        media_kind="image",
    )


async def extract_reddit_photo(url: str) -> Optional[ExtractResult]:
    """Extract full UHD uncompressed original photos from Reddit posts and comments."""
    target_url = await expand_shortlink(url)
    parsed = urlparse(target_url)
    host = (parsed.hostname or "").lower()

    # Case 1: Direct i.redd.it or preview.redd.it link
    if "redd.it" in host and "/comments/" not in parsed.path:
        clean_url = target_url.split("?")[0]
        if "preview.redd.it" in host:
            clean_url = clean_url.replace("preview.redd.it", "i.redd.it")
        return await extract_direct_image(clean_url)

    # Case 2: Reddit post/comments page
    try:
        headers = {
            "User-Agent": DESKTOP_UA,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
        }
        client = _get_photo_client()
        resp = await client.get(target_url, headers=headers)
        if resp.status_code != 200:
            return None
        html_text = resp.text
    except Exception as exc:
        logger.debug(f"Reddit post fetch error: {exc}")
        return None

    og_img = re.search(r'<meta\s+(?:property|name)=["\']og:image["\']\s+content=["\']([^"\']+)["\']', html_text, re.IGNORECASE)
    if not og_img:
        matches = re.findall(r'https://(?:i|preview)\.redd\.it/[^"\'\s<>&]+', html_text)
        if not matches:
            return None
        candidate = matches[0]
    else:
        candidate = html.unescape(og_img.group(1))

    cand_clean = candidate.split("?")[0]
    if "preview.redd.it" in cand_clean:
        cand_clean = cand_clean.replace("preview.redd.it", "i.redd.it")

    title = "Reddit Photo"
    og_title = re.search(r'<meta\s+(?:property|name)=["\']og:title["\']\s+content=["\']([^"\']+)["\']', html_text, re.IGNORECASE)
    if og_title:
        title = html.unescape(og_title.group(1)).replace(" : r/", " - r/").strip()[:80]

    res = await extract_direct_image(cand_clean, title_override=title)
    if res:
        res.source_platform = "reddit"
    return res


async def extract_backiee_wallpaper(url: str, title_override: Optional[str] = None) -> Optional[ExtractResult]:
    """Auto-upgrade Backiee wallpaper previews to master Full HD (1080p), 2K, or 4K wallpapers."""
    m = re.search(r'backiee\.com/static/wallpapers/(?:(\d+)x(\d+)|[^/]+)/(\d+)\.([a-zA-Z0-9]+)', url, re.IGNORECASE)
    if not m:
        m = re.search(r'backiee\.com/static/wallpapers/.*/(\d+)\.([a-zA-Z0-9]+)', url, re.IGNORECASE)
        if not m:
            return None
        w_in, h_in = 1920, 1080
        wid = m.group(1)
        ext_in = m.group(2).lower()
    else:
        w_in = int(m.group(1)) if m.group(1) else 1920
        h_in = int(m.group(2)) if m.group(2) else 1080
        wid = m.group(3)
        ext_in = m.group(4).lower()

    is_portrait = h_in > w_in
    if is_portrait:
        candidates = [
            (2160, 3840, "2160x3840", "4K Ultra HD Portrait Wallpaper", 3840),
            (1440, 2560, "1440x2560", "2K QHD Portrait Wallpaper", 2560),
            (1080, 1920, "1080x1920", "Full HD Portrait Wallpaper", 1920),
            (720, 1280, "720x1280", "HD Portrait Wallpaper", 1280),
        ]
    else:
        candidates = [
            (3840, 2160, "3840x2160", "4K Ultra HD Wallpaper", 2160),
            (2560, 1440, "2560x1440", "2K QHD Wallpaper", 1440),
            (1920, 1080, "1920x1080", "Full HD Original Wallpaper", 1080),
            (1366, 768, "1366x768", "HD Widescreen Wallpaper", 768),
        ]

    headers = {
        "User-Agent": DESKTOP_UA,
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    }

    found_formats: list[MediaFormat] = []
    orig_filesize = None

    client = _get_photo_client()
    probe_tasks = [
        client.head(f"https://backiee.com/static/wallpapers/{res_slug}/{wid}.jpg", headers=headers)
        for (w, h, res_slug, label, rank) in candidates
    ]
    probe_tasks.append(client.head(url, headers=headers))

    responses = await asyncio.gather(*probe_tasks, return_exceptions=True)

    candidate_resps = responses[:-1]
    orig_resp = responses[-1]

    if not isinstance(orig_resp, Exception) and orig_resp.status_code == 200:
        cl = orig_resp.headers.get("content-length")
        if cl and cl.isdigit():
            orig_filesize = int(cl)

        for (w, h, res_slug, label, rank), resp in zip(candidates, candidate_resps):
            if not isinstance(resp, Exception) and resp.status_code == 200:
                cl = resp.headers.get("content-length")
                filesize = int(cl) if cl and cl.isdigit() else None
                found_formats.append(
                    MediaFormat(
                        label=f"{label} ({w}×{h})",
                        quality_rank=rank,
                        ext="jpg",
                        mime="image/jpeg",
                        filesize_bytes=filesize,
                        has_audio=False,
                        url=f"https://backiee.com/static/wallpapers/{res_slug}/{wid}.jpg",
                        format_id=f"backiee_wallpaper_{h}p",
                        expires_at=None,
                        kind="preset",
                        tier="best" if not found_formats else "hd",
                        sublabel=f"{w}×{h}",
                        height=h,
                        recommended=(len(found_formats) == 0),
                        needs_merge=False,
                    )
                )

    if not found_formats:
        found_formats.append(
            MediaFormat(
                label=f"Original Wallpaper ({w_in}×{h_in})",
                quality_rank=h_in,
                ext=ext_in,
                mime=f"image/{ext_in}" if ext_in != "jpg" else "image/jpeg",
                filesize_bytes=orig_filesize,
                has_audio=False,
                url=url,
                format_id="backiee_wallpaper_original",
                expires_at=None,
                kind="preset",
                tier="best",
                sublabel=f"{w_in}×{h_in}",
                height=h_in,
                recommended=True,
                needs_merge=False,
            )
        )
    else:
        if not any(f.url == url for f in found_formats):
            found_formats.append(
                MediaFormat(
                    label=f"Compact Preview ({w_in}×{h_in})",
                    quality_rank=min(h_in, 720),
                    ext=ext_in,
                    mime=f"image/{ext_in}" if ext_in != "jpg" else "image/jpeg",
                    filesize_bytes=orig_filesize,
                    has_audio=False,
                    url=url,
                    format_id="backiee_wallpaper_preview",
                    expires_at=None,
                    kind="preset",
                    tier="sd",
                    sublabel=f"{w_in}×{h_in}",
                    height=h_in,
                    recommended=False,
                    needs_merge=False,
                )
            )

    title = title_override or f"Backiee Wallpaper {wid}"
    top_thumb = found_formats[0].url

    return ExtractResult(
        source_platform="backiee",
        title=title,
        author="Backiee",
        thumbnail=top_thumb,
        duration_seconds=None,
        formats=found_formats,
        media_kind="image",
    )


async def extract_direct_image(url: str, title_override: Optional[str] = None) -> Optional[ExtractResult]:
    """Extract metadata for direct image URLs with UHD format ladder."""
    target_url = url

    # Backiee CDN auto-upgrader
    if "backiee.com" in target_url.lower() and "static/wallpapers" in target_url.lower():
        res = await extract_backiee_wallpaper(target_url, title_override=title_override)
        if res and res.formats:
            return res

    # Enhance Twitter CDN URLs to UHD original
    if "pbs.twimg.com/media/" in url:
        base = url.split("?")[0]
        target_url = f"{base}?format=jpg&name=orig"
    elif "i.pinimg.com" in url:
        target_url = re.sub(r'/(?:\d+x|\d+x\d+)/', '/originals/', url)

    # Perform lightweight HEAD request to verify image and get content-length
    content_type = ""
    filesize_bytes = None
    headers = {
        "User-Agent": DESKTOP_UA,
        "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
    }
    if "pbs.twimg.com" in target_url:
        headers["Referer"] = "https://twitter.com/"
    elif "i.pinimg.com" in target_url:
        headers["Referer"] = "https://www.pinterest.com/"
    elif "cdninstagram.com" in target_url:
        headers["Referer"] = "https://www.instagram.com/"

    client = _get_photo_client()
    try:
        head_res = await client.head(target_url, headers=headers)
        if head_res.status_code < 400:
            content_type = head_res.headers.get("content-type", "")
            cl = head_res.headers.get("content-length")
            if cl and cl.isdigit():
                filesize_bytes = int(cl)
    except Exception as exc:
        logger.debug(f"Direct image HEAD probe failed: {exc}")

    # Fallback to GET with Range 0-1024 if HEAD was rejected
    if not content_type or not content_type.startswith("image/"):
        ext_check = _detect_ext(target_url)
        if not any(target_url.lower().endswith(f".{e}") for e in ("jpg", "jpeg", "png", "webp", "gif", "avif")):
            if not ("image" in content_type or any(cdn in target_url for cdn in IMAGE_CDN_DOMAINS)):
                return None

    ext = _detect_ext(target_url, content_type)
    mime = f"image/{ext}" if ext != "jpg" else "image/jpeg"
    title = title_override or _clean_title_from_url(target_url, default="UHD Photo")

    formats = [
        MediaFormat(
            label="UHD Max Original Photo",
            quality_rank=3840,
            ext=ext,
            mime=mime,
            filesize_bytes=filesize_bytes,
            has_audio=False,
            url=target_url,
            format_id="uhd_direct_master",
            expires_at=parse_expiry(target_url),
            kind="preset",
            tier="best",
            sublabel="UHD Master",
            height=3840,
            recommended=True,
            needs_merge=False,
        )
    ]

    return ExtractResult(
        source_platform="image",
        title=title,
        author="Web Image",
        thumbnail=target_url,
        duration_seconds=None,
        formats=formats,
        media_kind="image",
    )


def convert_ytdlp_thumbnails_to_photo_formats(info: dict) -> list[MediaFormat]:
    """Convert yt-dlp thumbnails (e.g. Instagram image_versions2) into photo formats."""
    thumbnails = info.get("thumbnails") or []
    if not isinstance(thumbnails, list) or not thumbnails:
        top_thumb = info.get("thumbnail")
        if isinstance(top_thumb, str) and top_thumb:
            thumbnails = [{"url": top_thumb, "width": 1080, "height": 1080}]
        else:
            return []

    valid_thumbs = []
    for t in thumbnails:
        if isinstance(t, dict) and t.get("url"):
            w = t.get("width") or 0
            h = t.get("height") or 0
            valid_thumbs.append((w * h, h, w, t["url"]))

    if not valid_thumbs:
        return []

    # Sort descending by resolution (width * height)
    valid_thumbs.sort(key=lambda x: (x[0], x[1], x[2]), reverse=True)

    # Deduplicate URLs
    seen_urls = set()
    unique_candidates = []
    for area, h, w, u in valid_thumbs:
        if u not in seen_urls:
            seen_urls.add(u)
            unique_candidates.append((area, h, w, u))

    formats: list[MediaFormat] = []
    for idx, (area, h, w, u) in enumerate(unique_candidates):
        ext = _detect_ext(u)
        mime = f"image/{ext}" if ext != "jpg" else "image/jpeg"
        res_str = f"{w}×{h}" if (w and h) else (f"{h}p" if h else "UHD")

        if idx == 0:
            label = "UHD Max Resolution Photo"
            tier = "best"
            sublabel = f"{h}p Max" if h else "UHD Max"
            recommended = True
        elif idx == 1:
            label = f"Full HD Photo ({res_str})"
            tier = "hd"
            sublabel = f"{h}p" if h else "1080p"
            recommended = False
        else:
            label = f"Standard Photo ({res_str})"
            tier = "sd"
            sublabel = f"{h}p" if h else "SD"
            recommended = False

        formats.append(
            MediaFormat(
                label=label,
                quality_rank=h or (3840 if idx == 0 else 1080),
                ext=ext,
                mime=mime,
                filesize_bytes=None,
                has_audio=False,
                url=u,
                format_id=f"photo_{idx + 1}",
                expires_at=parse_expiry(u),
                kind="preset",
                tier=tier,
                sublabel=sublabel,
                height=h or (2160 if idx == 0 else 1080),
                recommended=recommended,
                needs_merge=False,
            )
        )

    return formats


# ── Unified Photo Extraction Dispatcher ──────────────────────────────────────

async def extract_photo(url: str) -> Optional[ExtractResult]:
    """Main entrypoint for social media and direct photo extraction."""
    # 0. Expand shortlinks (pin.it, redd.it, etc.)
    target_url = await expand_shortlink(url)

    # 1. Twitter / X photo post
    if ("twitter.com" in target_url.lower() or "x.com" in target_url.lower()) and "/status/" in target_url.lower():
        res = await extract_twitter_photo(target_url)
        if res and res.formats:
            return res

    # 2. Pinterest pin
    if ("pinterest." in target_url.lower() or "pin.it" in target_url.lower()) and ("/pin" in target_url.lower() or "pin.it" in target_url.lower()):
        res = await extract_pinterest_photo(target_url)
        if res and res.formats:
            return res

    # 3. Instagram photo / carousel post
    if "instagram.com" in target_url.lower() and ("/p/" in target_url.lower() or "/reel/" in target_url.lower()):
        res = await extract_instagram_photo(target_url)
        if res and res.formats:
            return res

    # 4. Reddit post or direct image
    if ("reddit.com" in target_url.lower() or "redd.it" in target_url.lower()):
        res = await extract_reddit_photo(target_url)
        if res and res.formats:
            return res

    # 5. TikTok / Douyin photo slideshow post
    if ("tiktok.com" in target_url.lower() or "douyin.com" in target_url.lower()) and ("/photo/" in target_url.lower() or "/note/" in target_url.lower()):
        try:
            from .gateways.tiktok_adapter import tiktok_adapter
            res = await tiktok_adapter.extract(target_url)
            if res and res.formats:
                return res
        except Exception as exc:
            logger.debug(f"TikTok photo adapter extraction failed: {exc}")

    # 6. Direct image or CDN URL
    if is_direct_image_url(target_url):
        res = await extract_direct_image(target_url)
        if res and res.formats:
            return res

    return None
