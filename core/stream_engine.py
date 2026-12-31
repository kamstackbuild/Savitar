"""Universal Stream Engine for Savitar Desktop (v1.2.0).

Handles tough non-DRM streaming video hosts where standard yt-dlp / ffmpeg fail:
- Disguised / extensionless HLS manifests served as .jpg, .png, .txt, .js, .html
- Strict Referer / Origin / Cookie / User-Agent / Authorization header enforcement
- Cloudflare / CDN TLS fingerprint checks via curl_cffi (Chrome impersonation)
- Disguised HLS segments with fake PNG / GIF / JPEG / garbage prefix padding
  before MPEG-TS sync byte 0x47 (aligned cleanly across 188-byte packet stride)
- fMP4 (#EXT-X-MAP) + separate #EXT-X-MEDIA audio tracks + #EXT-X-BYTERANGE
- Standard RFC 8216 #EXT-X-KEY:METHOD=AES-128 decryption (PKCS7 unpad + seq IV)
- Explicit rejection of DRM-encrypted streams (Widevine/PlayReady/SAMPLE-AES)
  and restricted adult domains.
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging
import os
import re
import shutil
import socket
import time
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import urljoin, urlparse

from .adult_filter import is_adult_url
from .binaries import find_tool, popen_kwargs

logger = logging.getLogger(__name__)

DEFAULT_CONCURRENCY = 16
SEGMENT_RETRIES = 8
DEFAULT_CHROME_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/136.0.0.0 Safari/537.36"
)

_ALLOWED_HEADERS = frozenset(
    {
        "user-agent",
        "referer",
        "origin",
        "cookie",
        "authorization",
        "accept",
        "accept-language",
        "sec-ch-ua",
        "sec-ch-ua-mobile",
        "sec-ch-ua-platform",
        "sec-fetch-dest",
        "sec-fetch-mode",
        "sec-fetch-site",
        "x-requested-with",
    }
)

_DRM_MARKERS = (
    "method=sample-aes",
    "method=sample-aes-ctr",
    "method=sample-aes-cenc",
    "com.widevine.alpha",
    "com.microsoft.playready",
    "com.apple.streamingkeydelivery",
    "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",
    "urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95",
)

_FMP4_BOX_TYPES = (b"ftyp", b"styp", b"moof", b"mdat", b"sidx", b"moov", b"free")

ProgressCB = Optional[Callable[[int, int, float, float, float, int, int], None]]
CancelCheck = Optional[Callable[[], bool]]
FirstSegmentCB = Optional[Callable[[bytes, bool], None]]


class StreamEngineError(RuntimeError):
    """Base error raised by UniversalStreamEngine."""


class DRMProtectedError(StreamEngineError):
    """Raised when an HLS/DASH manifest uses Widevine/PlayReady/SAMPLE-AES DRM."""


class RestrictedContentError(StreamEngineError):
    """Raised when a manifest or segment URL points to a blocked adult domain."""


class UnsafeURLError(StreamEngineError):
    """Raised when a manifest or segment URL targets loopback/private networks (SSRF)."""


class LiveStreamError(StreamEngineError):
    """Raised for a broadcast that is still running, so it has no complete file yet."""


class StreamCancelledError(StreamEngineError):
    """Raised when the user cancels an active stream download."""


def is_restricted_url(raw_url: str) -> bool:
    """Block adult hosts on manifest, key, and segment URLs."""
    return is_adult_url(raw_url)


def sanitize_request_headers(
    headers: Optional[dict[str, Any]],
    fallback_referer: str = "",
) -> dict[str, str]:
    """Keep only allowlisted HTTP headers and strip CRLF / control chars."""
    clean: dict[str, str] = {}
    if isinstance(headers, dict):
        for raw_k, raw_v in headers.items():
            if not raw_k or raw_v is None:
                continue
            k_low = str(raw_k).strip().lower()
            if k_low not in _ALLOWED_HEADERS:
                continue
            val = re.sub(r"[\r\n\x00]+", " ", str(raw_v)).strip()
            if not val or len(val) > 8192:
                continue
            # Canonical header casing
            canon = "-".join(part.capitalize() for part in k_low.split("-"))
            clean[canon] = val

    if "Referer" not in clean and fallback_referer:
        ref = re.sub(r"[\r\n\x00]+", "", str(fallback_referer)).strip()
        if ref.startswith(("http://", "https://")):
            clean["Referer"] = ref

    if "User-Agent" not in clean:
        clean["User-Agent"] = DEFAULT_CHROME_UA

    if "Accept" not in clean:
        clean["Accept"] = "*/*"

    return clean


def _validate_target_url(url: str, allow_loopback: bool = False) -> None:
    """Validate URL scheme, adult filter, and SSRF protection."""
    if not url or not isinstance(url, str):
        raise UnsafeURLError("Missing URL.")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise UnsafeURLError(f"Unsupported URL scheme: {parsed.scheme!r}")
    if is_restricted_url(url):
        raise RestrictedContentError("Content Restricted: Adult content downloads are disabled in Savitar.")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise UnsafeURLError("URL has no hostname.")
    if allow_loopback:
        return
    if host in ("localhost", "localhost.localdomain"):
        raise UnsafeURLError(f"Loopback host blocked: {host}")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise UnsafeURLError(f"Private/local IP blocked: {host}")
    except ValueError:
        # Hostname — resolve and check against private/loopback ranges
        try:
            infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
            for info in infos:
                ip_str = info[4][0]
                ip = ipaddress.ip_address(ip_str)
                if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                    raise UnsafeURLError(f"Hostname {host} resolved to private/local IP {ip_str}")
        except UnsafeURLError:
            raise
        except OSError:
            # DNS lookup failure will be surfaced cleanly by the HTTP client
            pass


def detect_drm(manifest_text: str) -> Optional[str]:
    """Return DRM marker name if the manifest requires Widevine/PlayReady/SAMPLE-AES."""
    if not manifest_text:
        return None
    low = manifest_text.lower()
    for marker in _DRM_MARKERS:
        if marker in low:
            return marker
    return None


def strip_fake_ts_prefix(data: bytes) -> bytes:
    """Strip fake PNG/GIF/JPEG/garbage prefix bytes before MPEG-TS sync byte 0x47.

    Many third-party HLS hosts disguise .ts segments as .png/.jpg/.gif by
    prepending fake image headers before valid 188-byte MPEG-TS packets.
    Genuine fMP4 segments (ftyp/styp/moof/mdat/sidx) are left untouched.
    """
    if not data or len(data) < 16:
        return data

    # 1. Preserve genuine fMP4 / ISO-BMFF segments
    if len(data) >= 8 and data[4:8] in _FMP4_BOX_TYPES:
        return data

    # 2. Fast-path: already aligned MPEG-TS
    if data[0] == 0x47:
        if len(data) < 189 or data[188] == 0x47:
            return data

    # 3. Scan leading bytes for verified 188-byte MPEG-TS sync stride (0x47)
    max_scan = min(len(data) - 188, 4096)
    if max_scan <= 0:
        return data

    # Prefer triple-verified stride (i, i+188, i+376) to eliminate false positives
    for i in range(max_scan):
        if data[i] == 0x47 and data[i + 188] == 0x47:
            if i + 376 < len(data):
                if data[i + 376] == 0x47:
                    return data[i:]
            else:
                return data[i:]

    # 4. Also check 192-byte M2TS packets (4-byte timestamp + 0x47)
    max_m2ts = min(len(data) - 384, 2048)
    for i in range(max_m2ts):
        if data[i] == 0x47 and data[i + 192] == 0x47 and data[i + 384] == 0x47:
            return data[i:]

    return data


def _parse_attrs(attr_str: str) -> dict[str, str]:
    """Parse HLS tag attributes (KEY=VALUE or KEY="QUOTED VALUE")."""
    attrs: dict[str, str] = {}
    for m in re.finditer(r'([A-Z0-9-]+)=("([^"]*)"|([^,]*))', attr_str):
        key = m.group(1)
        val = m.group(3) if m.group(3) is not None else (m.group(4) or "")
        attrs[key] = val.strip()
    return attrs


def _parse_byterange(spec: str, prev_end: int) -> tuple[int, int]:
    """Parse HLS BYTERANGE 'length[@offset]' -> (start, end_inclusive)."""
    if "@" in spec:
        length_s, offset_s = spec.split("@", 1)
        length = int(length_s.strip())
        start = int(offset_s.strip())
    else:
        length = int(spec.strip())
        start = prev_end
    return start, start + length - 1


@dataclass
class HLSVariant:
    url: str
    bandwidth: int = 0
    width: int = 0
    height: int = 0
    audio_group: str = ""
    codecs: str = ""


@dataclass
class HLSKey:
    method: str
    uri: str = ""
    iv: Optional[bytes] = None


@dataclass
class HLSSegment:
    index: int
    url: str
    duration: float = 0.0
    key: Optional[HLSKey] = None
    byterange: Optional[tuple[int, int]] = None


@dataclass
class ParsedMediaPlaylist:
    segments: list[HLSSegment] = field(default_factory=list)
    init_url: str = ""
    init_byterange: Optional[tuple[int, int]] = None
    media_sequence: int = 0
    total_duration: float = 0.0
    is_fmp4: bool = False


def parse_master_playlist(
    manifest_text: str,
    base_url: str,
) -> tuple[list[HLSVariant], dict[str, str]]:
    """Parse HLS master playlist into (variants, audio_group_to_url)."""
    variants: list[HLSVariant] = []
    audio_groups: dict[str, str] = {}
    lines = [ln.strip() for ln in manifest_text.splitlines() if ln.strip()]

    for i, line in enumerate(lines):
        if line.startswith("#EXT-X-MEDIA:"):
            attrs = _parse_attrs(line[len("#EXT-X-MEDIA:") :])
            if attrs.get("TYPE", "").upper() == "AUDIO" and attrs.get("URI"):
                gid = attrs.get("GROUP-ID", "")
                uri = urljoin(base_url, attrs["URI"])
                if gid and (gid not in audio_groups or attrs.get("DEFAULT", "").upper() == "YES"):
                    audio_groups[gid] = uri
        elif line.startswith("#EXT-X-STREAM-INF:"):
            attrs = _parse_attrs(line[len("#EXT-X-STREAM-INF:") :])
            # Find next non-comment URI line
            uri_line = ""
            for j in range(i + 1, len(lines)):
                if not lines[j].startswith("#"):
                    uri_line = lines[j]
                    break
            if not uri_line:
                continue
            width = height = 0
            res = attrs.get("RESOLUTION", "")
            if "x" in res.lower():
                parts = res.lower().split("x", 1)
                if parts[0].isdigit() and parts[1].isdigit():
                    width, height = int(parts[0]), int(parts[1])
            bw = int(attrs.get("BANDWIDTH", "0") or 0) if (attrs.get("BANDWIDTH", "0") or "0").isdigit() else 0
            variants.append(
                HLSVariant(
                    url=urljoin(base_url, uri_line),
                    bandwidth=bw,
                    width=width,
                    height=height,
                    audio_group=attrs.get("AUDIO", ""),
                    codecs=attrs.get("CODECS", ""),
                )
            )
    return variants, audio_groups


def variant_height(variant: HLSVariant) -> int:
    """Declared height, or an estimate from bandwidth when RESOLUTION is absent.

    The browser extension labels such variants with the same thresholds, so a
    quality picked there maps back to the same variant here.
    """
    if variant.height > 0 or variant.bandwidth <= 0:
        return variant.height
    if variant.bandwidth >= 4_000_000:
        return 1080
    if variant.bandwidth >= 2_000_000:
        return 720
    if variant.bandwidth >= 900_000:
        return 480
    return 360


def select_variant(
    variants: list[HLSVariant],
    target_height: int = 0,
    preferred_url: str = "",
) -> HLSVariant:
    """Pick the variant the user chose: exact URL, then height, then highest quality."""
    if not variants:
        raise StreamEngineError("Master playlist contains no playable variants.")
    if preferred_url:
        for v in variants:
            if v.url == preferred_url:
                return v
    sorted_v = sorted(variants, key=lambda v: (variant_height(v), v.bandwidth), reverse=True)
    if target_height and target_height > 0:
        exact = [v for v in sorted_v if variant_height(v) == target_height]
        if exact:
            return exact[0]
        under = [v for v in sorted_v if 0 < variant_height(v) <= target_height]
        if under:
            return under[0]
    return sorted_v[0]


def is_complete_manifest(manifest_text: str) -> bool:
    """True for a master playlist, or a media playlist that declares its own end.

    A media playlist without #EXT-X-ENDLIST is either cut short or still live;
    treating it as finished would save part of a video and call it complete.
    """
    if not manifest_text or "#EXTM3U" not in manifest_text:
        return False
    return "#EXT-X-STREAM-INF" in manifest_text or "#EXT-X-ENDLIST" in manifest_text


def parse_media_playlist(manifest_text: str, base_url: str) -> ParsedMediaPlaylist:
    """Parse an HLS media playlist (including disguised segment extensions & AES-128)."""
    result = ParsedMediaPlaylist()
    lines = [ln.strip() for ln in manifest_text.splitlines() if ln.strip()]

    current_key: Optional[HLSKey] = None
    pending_dur = 0.0
    pending_br: Optional[tuple[int, int]] = None
    prev_br_end = 0
    seq = 0

    for line in lines:
        if line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            try:
                result.media_sequence = int(line.split(":", 1)[1].strip())
                seq = result.media_sequence
            except ValueError:
                pass
        elif line.startswith("#EXT-X-MAP:"):
            attrs = _parse_attrs(line[len("#EXT-X-MAP:") :])
            if attrs.get("URI"):
                result.init_url = urljoin(base_url, attrs["URI"])
                result.is_fmp4 = True
                if attrs.get("BYTERANGE"):
                    br = _parse_byterange(attrs["BYTERANGE"], 0)
                    result.init_byterange = br
                    prev_br_end = br[1] + 1
        elif line.startswith("#EXT-X-KEY:"):
            attrs = _parse_attrs(line[len("#EXT-X-KEY:") :])
            method = attrs.get("METHOD", "NONE").upper()
            if method == "NONE":
                current_key = None
            elif method == "AES-128":
                uri = urljoin(base_url, attrs["URI"]) if attrs.get("URI") else ""
                iv_bytes = None
                raw_iv = attrs.get("IV", "")
                if raw_iv:
                    hex_iv = raw_iv[2:] if raw_iv.lower().startswith("0x") else raw_iv
                    hex_iv = hex_iv.zfill(32)[-32:]
                    try:
                        iv_bytes = bytes.fromhex(hex_iv)
                    except ValueError:
                        iv_bytes = None
                current_key = HLSKey(method="AES-128", uri=uri, iv=iv_bytes)
            else:
                raise DRMProtectedError(f"Unsupported/DRM encryption method in HLS stream: {method}")
        elif line.startswith("#EXTINF:"):
            dur_str = line[len("#EXTINF:") :].split(",", 1)[0].strip()
            try:
                pending_dur = float(dur_str)
            except ValueError:
                pending_dur = 0.0
        elif line.startswith("#EXT-X-BYTERANGE:"):
            br_spec = line[len("#EXT-X-BYTERANGE:") :].strip()
            pending_br = _parse_byterange(br_spec, prev_br_end)
            prev_br_end = pending_br[1] + 1
        elif not line.startswith("#"):
            seg_url = urljoin(base_url, line)
            result.segments.append(
                HLSSegment(
                    index=seq,
                    url=seg_url,
                    duration=pending_dur,
                    key=current_key,
                    byterange=pending_br,
                )
            )
            result.total_duration += pending_dur
            seq += 1
            pending_dur = 0.0
            pending_br = None

    return result


def decrypt_aes128_cbc(data: bytes, key: bytes, iv: bytes) -> bytes:
    """Decrypt RFC 8216 HLS AES-128-CBC segment with PKCS7 unpadding."""
    if len(key) != 16:
        raise StreamEngineError(f"Invalid AES-128 key length: {len(key)} bytes")
    if len(iv) != 16:
        raise StreamEngineError(f"Invalid AES-128 IV length: {len(iv)} bytes")
    if not data or len(data) % 16 != 0:
        # Trim any trailing non-block garbage if present
        usable = (len(data) // 16) * 16
        if usable == 0:
            return data
        data = data[:usable]

    try:
        from Cryptodome.Cipher import AES
    except ImportError:
        from Crypto.Cipher import AES  # type: ignore

    cipher = AES.new(key, AES.MODE_CBC, iv)
    plain = cipher.decrypt(data)
    if plain:
        pad = plain[-1]
        if 1 <= pad <= 16 and plain.endswith(bytes([pad]) * pad):
            plain = plain[:-pad]
    return plain


def _make_async_client(headers: dict[str, str], timeout_s: float = 25.0):
    """Create a curl_cffi Chrome-impersonating AsyncSession (or httpx fallback)."""
    try:
        from curl_cffi.requests import AsyncSession
        return ("curl_cffi", AsyncSession(impersonate="chrome", headers=headers, timeout=timeout_s))
    except Exception:
        import httpx
        return ("httpx", httpx.AsyncClient(headers=headers, timeout=timeout_s, follow_redirects=True))


async def _fetch_bytes(client_kind: str, client: Any, url: str, **kwargs: Any) -> bytes:
    content, _final_url = await _fetch_resource(client_kind, client, url, **kwargs)
    return content


def _write_segment(path: str, data: bytes) -> None:
    with open(f"{path}.tmp", "wb") as fh:
        fh.write(data)
    os.replace(f"{path}.tmp", path)


async def _fetch_resource(
    client_kind: str,
    client: Any,
    url: str,
    extra_headers: Optional[dict[str, str]] = None,
    allow_loopback: bool = False,
    retries: int = SEGMENT_RETRIES,
    cancel_check: CancelCheck = None,
) -> tuple[bytes, str]:
    """Fetch a URL, returning its body and the address it was finally served from."""
    await asyncio.to_thread(_validate_target_url, url, allow_loopback=allow_loopback)  # looks up the host
    last_err: Optional[Exception] = None
    for attempt in range(retries):
        if cancel_check and cancel_check():
            raise StreamCancelledError("Download cancelled.")
        try:
            resp = await client.get(url, headers=extra_headers or None)
            status = getattr(resp, "status_code", 0)
            if status in (200, 206):
                body = resp.content
                wanted = re.fullmatch(r"bytes=(\d+)-(\d+)", (extra_headers or {}).get("Range", ""))
                if wanted and status == 200:
                    # The server ignored the range and sent the whole file
                    first, last = int(wanted.group(1)), int(wanted.group(2))
                    if len(body) > last - first + 1:
                        body = body[first:last + 1]
                final_url = str(getattr(resp, "url", "") or url)
                if final_url != url:
                    await asyncio.to_thread(_validate_target_url, final_url, allow_loopback=allow_loopback)
                return body, final_url
            if status in (401, 403, 404, 410):
                last_err = StreamEngineError(f"HTTP {status} fetching stream resource")
                if status in (404, 410):
                    break
            else:
                last_err = StreamEngineError(f"HTTP {status} fetching stream resource")
        except StreamEngineError:
            raise
        except Exception as exc:
            last_err = exc
        if attempt < retries - 1:
            delay = min(8.0, 0.5 * (2 ** min(attempt, 4)))
            await asyncio.sleep(delay)
    raise StreamEngineError(f"Failed to fetch stream data: {last_err}")


class UniversalStreamEngine:
    """16-thread Chrome-TLS universal HLS & direct stream downloader."""

    def __init__(
        self,
        concurrency: int = DEFAULT_CONCURRENCY,
        allow_loopback: bool = False,
        rate_limiter: Any = None,
    ):
        self.concurrency = max(1, min(int(concurrency), 32))
        self.rate_limiter = rate_limiter
        self.allow_loopback = allow_loopback

    async def _load_media_playlist(
        self,
        client_kind: str,
        client: Any,
        url: str,
        text: str = "",
        cancel_check: CancelCheck = None,
    ) -> tuple[ParsedMediaPlaylist, str]:
        """Return a finished media playlist and its base URL, or raise.

        ``text`` is used when it is already complete; otherwise the playlist is
        fetched. One without #EXT-X-ENDLIST is fetched twice: if it grows it is
        a running broadcast, if it stays the same the host simply omits the tag.
        """
        base_url = url

        async def _fetch() -> tuple[str, str]:
            raw, final = await _fetch_resource(
                client_kind, client, url,
                allow_loopback=self.allow_loopback, cancel_check=cancel_check,
            )
            return raw.decode("utf-8", "replace"), final

        if not is_complete_manifest(text):
            text, base_url = await _fetch()
        if "#EXTM3U" not in text:
            raise StreamEngineError("URL did not return a valid #EXTM3U HLS playlist.")
        drm = detect_drm(text)
        if drm:
            raise DRMProtectedError(f"This video is DRM-protected ({drm}) and cannot be downloaded.")

        playlist = parse_media_playlist(text, base_url)
        if not playlist.segments:
            raise StreamEngineError("HLS playlist contained zero media segments.")
        if "#EXT-X-ENDLIST" in text or re.search(r"#EXT-X-PLAYLIST-TYPE:\s*VOD", text):
            return playlist, base_url

        target = re.search(r"#EXT-X-TARGETDURATION:\s*(\d+)", text)
        deadline = time.monotonic() + min(12.0, (int(target.group(1)) if target else 4) + 1.0)
        while time.monotonic() < deadline:
            if cancel_check and cancel_check():
                raise StreamCancelledError("Download cancelled.")
            await asyncio.sleep(0.25)
        text2, base_url = await _fetch()
        later = parse_media_playlist(text2, base_url)
        if "#EXT-X-ENDLIST" not in text2 and (
            later.media_sequence != playlist.media_sequence
            or len(later.segments) != len(playlist.segments)
        ):
            raise LiveStreamError(
                "This is a live stream that is still running. Savitar can download it after the broadcast ends."
            )
        return later, base_url

    async def _estimate_track_bytes(
        self,
        client_kind: str,
        client: Any,
        playlist: ParsedMediaPlaylist,
        bandwidth_bps: int = 0,
        cancel_check: CancelCheck = None,
    ) -> tuple[int, bool]:
        """Estimate total track size once before downloading so total MB stays rock-steady.

        Returns ``(estimated_bytes, is_exact)``.
        """
        segs = playlist.segments
        n = len(segs)
        if n == 0:
            return 0, False

        # 1. Exact sum from explicit BYTERANGE annotations if present on all segments
        if all(s.byterange is not None for s in segs):
            total_br = sum((s.byterange[1] - s.byterange[0] + 1) for s in segs if s.byterange)
            if total_br > 0:
                return total_br, True

        # 2. Fast parallel HEAD probe:
        #    - For short/medium playlists (<= 40 segments): probe ALL segments -> 100% exact byte total
        #    - For full movies/episodes: probe 24 evenly-spaced segments across 0%..99% -> accurate steady whole-movie total
        if n <= 40:
            sample_indices = list(range(n))
        else:
            sample_indices = sorted({int(round(i * (n - 1) / 23.0)) for i in range(24)})

        head_sem = asyncio.Semaphore(min(self.concurrency, 16))

        async def _head_len(seg: HLSSegment) -> int:
            if cancel_check and cancel_check():
                return 0
            async with head_sem:
                try:
                    await asyncio.to_thread(_validate_target_url, seg.url, allow_loopback=self.allow_loopback)
                    resp = await asyncio.wait_for(client.head(seg.url), timeout=3.5)
                    if getattr(resp, "status_code", 0) in (200, 206):
                        cl = resp.headers.get("content-length") or resp.headers.get("Content-Length")
                        if cl and str(cl).strip().isdigit():
                            val = int(str(cl).strip())
                            if val > 0:
                                return val
                except Exception:
                    pass
                return 0

        try:
            lengths = await asyncio.gather(*(_head_len(segs[idx]) for idx in sample_indices))
        except Exception:
            lengths = []

        valid_lengths = [ln for ln in lengths if ln > 0]
        if len(valid_lengths) == n:
            return sum(valid_lengths), True
        if len(valid_lengths) >= max(3, len(sample_indices) // 2):
            avg_seg = sum(valid_lengths) / len(valid_lengths)
            return int(round(avg_seg * n)), False

        # 3. Fallback to master playlist BANDWIDTH * total_duration
        if bandwidth_bps > 0 and playlist.total_duration > 0:
            return int(round((bandwidth_bps / 8.0) * playlist.total_duration)), False

        return 0, False

    async def download_hls(
        self,
        url: str,
        output_path: str,
        temp_dir: str,
        request_headers: Optional[dict[str, Any]] = None,
        fallback_referer: str = "",
        manifest_body: str = "",
        target_height: int = 0,
        variant_url: str = "",
        audio_only: bool = False,
        on_progress: ProgressCB = None,
        cancel_check: CancelCheck = None,
        on_first_segment: FirstSegmentCB = None,
    ) -> dict[str, Any]:
        """Download an HLS stream (master or media) into a lossless .mp4 (or .mp3)."""
        _validate_target_url(url, allow_loopback=self.allow_loopback)
        headers = sanitize_request_headers(request_headers, fallback_referer=fallback_referer)

        os.makedirs(temp_dir, exist_ok=True)
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)

        client_kind, client = _make_async_client(headers)
        async with client:
            # 1. Load the playlist: the copy captured in the browser if it is complete, else live
            text = manifest_body if is_complete_manifest(manifest_body) else ""
            active_url = url
            if not text:
                raw, active_url = await _fetch_resource(
                    client_kind,
                    client,
                    url,
                    allow_loopback=self.allow_loopback,
                    cancel_check=cancel_check,
                )
                text = raw.decode("utf-8", "replace")

            if "#EXTM3U" not in text:
                raise StreamEngineError("URL did not return a valid #EXTM3U HLS playlist.")

            drm = detect_drm(text)
            if drm:
                raise DRMProtectedError(
                    f"This video is DRM-protected ({drm}) and cannot be downloaded."
                )

            # 2. If master playlist, pick the chosen variant (+ its external audio group)
            audio_playlist_url = ""
            chosen_bandwidth = 0
            if "#EXT-X-STREAM-INF" in text:
                variants, audio_groups = parse_master_playlist(text, active_url)
                chosen = select_variant(variants, target_height=target_height, preferred_url=variant_url)
                chosen_bandwidth = chosen.bandwidth or 0
                if chosen.audio_group and chosen.audio_group in audio_groups:
                    audio_playlist_url = audio_groups[chosen.audio_group]
                elif audio_only and audio_groups:
                    audio_playlist_url = next(iter(audio_groups.values()))
                active_url = chosen.url
                text = ""

            video_pl, _ = await self._load_media_playlist(
                client_kind, client, active_url, text=text, cancel_check=cancel_check
            )

            # A variant that names a separate audio track has no sound of its own, so a
            # failure here must fail the download instead of saving a silent video.
            audio_pl: Optional[ParsedMediaPlaylist] = None
            if audio_playlist_url and audio_playlist_url != active_url:
                audio_pl, _ = await self._load_media_playlist(
                    client_kind, client, audio_playlist_url, cancel_check=cancel_check
                )

            # 2b. Pre-probe stable total file size so the MB indicator stays steady (no jumping!)
            vid_est, vid_exact = await self._estimate_track_bytes(
                client_kind, client, video_pl, bandwidth_bps=chosen_bandwidth, cancel_check=cancel_check
            )
            aud_est = 0
            if audio_pl:
                aud_est, _ = await self._estimate_track_bytes(
                    client_kind, client, audio_pl, bandwidth_bps=128000, cancel_check=cancel_check
                )
            locked_total = (vid_est + aud_est) if vid_est > 0 else 0

            # 3. Download video track (+ audio track if present) in 16 parallel workers
            total_segs = len(video_pl.segments) + (len(audio_pl.segments) if audio_pl else 0)
            state = {
                "done": 0,
                "bytes": 0,
                "start": time.monotonic(),
                "last_cb": 0.0,
                "locked_total": locked_total,
                "exact_total": bool(vid_exact and not audio_pl),
                "thumb_sent": False,
            }
            if on_progress and locked_total > 0:
                try:
                    on_progress(0, locked_total, 0.0, 0.0, 0.0, 0, total_segs)
                except Exception:
                    pass
            key_cache: dict[str, bytes] = {}

            video_raw_path = os.path.join(temp_dir, "video.fmp4" if video_pl.is_fmp4 else "video.ts")
            await self._fetch_track(
                client_kind,
                client,
                video_pl,
                video_raw_path,
                key_cache,
                state,
                total_segs,
                on_progress=on_progress,
                cancel_check=cancel_check,
                on_first_segment=on_first_segment,
            )

            audio_raw_path = ""
            if audio_pl:
                audio_raw_path = os.path.join(temp_dir, "audio.fmp4" if audio_pl.is_fmp4 else "audio.ts")
                await self._fetch_track(
                    client_kind,
                    client,
                    audio_pl,
                    audio_raw_path,
                    key_cache,
                    state,
                    total_segs,
                    on_progress=on_progress,
                    cancel_check=cancel_check,
                )

        # 4. Lossless FFmpeg remux into final .mp4 (or .mp3)
        await self._remux_with_ffmpeg(
            video_raw_path,
            audio_raw_path,
            output_path,
            is_fmp4=video_pl.is_fmp4,
            audio_only=audio_only,
            cancel_check=cancel_check,
        )

        final_size = os.path.getsize(output_path) if os.path.isfile(output_path) else state["bytes"]
        return {
            "ok": True,
            "file_path": output_path,
            "file_size": final_size,
            "segments": total_segs,
            "duration": video_pl.total_duration,
            "client": client_kind,
        }

    async def _fetch_track(
        self,
        client_kind: str,
        client: Any,
        playlist: ParsedMediaPlaylist,
        dest_path: str,
        key_cache: dict[str, bytes],
        state: dict[str, Any],
        total_segs: int,
        on_progress: ProgressCB = None,
        cancel_check: CancelCheck = None,
        on_first_segment: FirstSegmentCB = None,
    ) -> None:
        sem = asyncio.Semaphore(self.concurrency)
        seg_count = len(playlist.segments)
        # Stream each segment to disk in temp_dir instead of holding 1-4 GB in RAM!
        seg_dir = os.path.join(os.path.dirname(dest_path), f".segs_{os.path.basename(dest_path)}")
        os.makedirs(seg_dir, exist_ok=True)
        # Names carry the segment's address, so a resumed download reuses only its own files.
        # Query strings are left out: they are signatures that change on every page load.
        seg_paths = [
            os.path.join(seg_dir, f"seg_{i:06d}_{zlib.crc32(f'{s.url.split(chr(63), 1)[0]}|{s.byterange}'.encode()):08x}.bin")
            for i, s in enumerate(playlist.segments)
        ]
        done_marker = f"{dest_path}.done"
        track_id = f"{zlib.crc32('|'.join(map(os.path.basename, seg_paths)).encode()):08x}"
        try:
            with open(done_marker, encoding="ascii") as mf:
                if mf.read() == track_id and os.path.isfile(dest_path):
                    size = os.path.getsize(dest_path)
                    state["done"] += seg_count
                    state["bytes"] += size
                    state["resumed"] = state.get("resumed", 0) + size
                    return
        except OSError:
            pass
        # Pick an early non-black scene segment (e.g. index 3 or last available) for live thumbnail extraction
        thumb_target_pos = min(3, max(0, seg_count - 1))

        # Fetch optional fMP4 init segment first
        init_bytes = b""
        if playlist.init_url:
            extra = {}
            if playlist.init_byterange:
                s, e = playlist.init_byterange
                extra["Range"] = f"bytes={s}-{e}"
            init_bytes = await _fetch_bytes(
                client_kind,
                client,
                playlist.init_url,
                extra_headers=extra,
                allow_loopback=self.allow_loopback,
                cancel_check=cancel_check,
            )

        # Pre-fetch any unique AES-128 keys
        for seg in playlist.segments:
            if seg.key and seg.key.method == "AES-128" and seg.key.uri and seg.key.uri not in key_cache:
                key_bytes = await _fetch_bytes(
                    client_kind,
                    client,
                    seg.key.uri,
                    allow_loopback=self.allow_loopback,
                    cancel_check=cancel_check,
                )
                key_cache[seg.key.uri] = key_bytes

        async def _worker(pos: int, seg: HLSSegment) -> None:
            async with sem:
                if cancel_check and cancel_check():
                    raise StreamCancelledError("Download cancelled.")
                seg_file = seg_paths[pos]
                if os.path.isfile(seg_file) and os.path.getsize(seg_file) > 0:
                    size = os.path.getsize(seg_file)
                    state["done"] += 1
                    state["bytes"] += size
                    state["resumed"] = state.get("resumed", 0) + size
                    return
                extra = {}
                if seg.byterange:
                    s, e = seg.byterange
                    extra["Range"] = f"bytes={s}-{e}"
                raw = await _fetch_bytes(
                    client_kind,
                    client,
                    seg.url,
                    extra_headers=extra,
                    allow_loopback=self.allow_loopback,
                    cancel_check=cancel_check,
                )
                if self.rate_limiter:
                    await self.rate_limiter.acquire(len(raw))
                    if cancel_check and cancel_check():
                        raise StreamCancelledError("Download cancelled.")
                if seg.key and seg.key.method == "AES-128" and seg.key.uri:
                    key_bytes = key_cache[seg.key.uri]
                    iv = seg.key.iv if seg.key.iv is not None else seg.index.to_bytes(16, "big")
                    raw = await asyncio.to_thread(decrypt_aes128_cbc, raw, key_bytes, iv)

                if not playlist.is_fmp4:
                    raw = strip_fake_ts_prefix(raw)

                # Disk work runs in a thread: a virus scanner can hold each new file for a
                # while, and the app must keep answering its window and the extension.
                await asyncio.to_thread(_write_segment, seg_file, raw)
                seg_len = len(raw)
                state["done"] += 1
                state["bytes"] += seg_len

                # Emit an early real video segment for instant live thumbnail extraction (replaces generic site logos!)
                if on_first_segment and not state.get("thumb_sent") and pos == thumb_target_pos and raw:
                    state["thumb_sent"] = True
                    try:
                        sample_payload = (init_bytes + raw) if (playlist.is_fmp4 and init_bytes) else raw
                        on_first_segment(sample_payload, bool(playlist.is_fmp4))
                    except Exception:
                        pass
                raw = b""  # Release segment RAM immediately

                now = time.monotonic()
                if on_progress and (now - state["last_cb"] >= 0.25 or state["done"] == total_segs):
                    state["last_cb"] = now
                    elapsed = max(0.05, now - state["start"])
                    speed = (state["bytes"] - state.get("resumed", 0)) / elapsed
                    pct = min(98.5, (state["done"] / max(1, total_segs)) * 98.5)

                    # Keep total_bytes rock-steady (never flicker wildly up/down on VBR scenes!)
                    locked = state.get("locked_total", 0)
                    if locked <= 0:
                        if state["done"] >= min(12, total_segs):
                            locked = int(state["bytes"] * (total_segs / max(1, state["done"])))
                            state["locked_total"] = locked
                    elif state["bytes"] > locked:
                        # Only bump cleanly if actual bytes exceed locked total
                        locked = int(state["bytes"] * (total_segs / max(1, state["done"])))
                        state["locked_total"] = locked

                    est_total = locked if locked > 0 else 0
                    eta = ((total_segs - state["done"]) * (elapsed / max(1, state["done"])))
                    try:
                        on_progress(state["bytes"], est_total, speed, eta, pct, state["done"], total_segs)
                    except Exception:
                        pass

        tasks = [asyncio.create_task(_worker(i, s)) for i, s in enumerate(playlist.segments)]
        try:
            await asyncio.gather(*tasks)
        except BaseException:
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)  # nothing may still be writing
            raise

        def _join() -> None:
            with open(dest_path, "wb") as out_f:
                if init_bytes:
                    out_f.write(init_bytes)
                for sp in seg_paths:
                    with open(sp, "rb") as sf:
                        shutil.copyfileobj(sf, out_f, 1024 * 1024)
            with open(done_marker, "w", encoding="ascii") as mf:
                mf.write(track_id)
            shutil.rmtree(seg_dir, ignore_errors=True)

        await asyncio.to_thread(_join)

    @staticmethod
    async def _run_ffmpeg(argv: list[str], cancel_check: CancelCheck = None) -> tuple[int, bytes]:
        """Run ffmpeg to its end, or stop it as soon as the download is cancelled."""
        proc = await asyncio.create_subprocess_exec(
            *argv,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            **popen_kwargs(),
        )
        output = asyncio.ensure_future(proc.communicate())
        try:
            while not (await asyncio.wait({output}, timeout=0.25))[0]:
                if cancel_check and cancel_check():
                    raise StreamCancelledError("Download cancelled.")
            return proc.returncode or 0, output.result()[1] or b""
        finally:
            if proc.returncode is None:
                proc.kill()
                await asyncio.gather(output, return_exceptions=True)

    async def _remux_with_ffmpeg(
        self,
        video_path: str,
        audio_path: str,
        final_path: str,
        is_fmp4: bool = False,
        audio_only: bool = False,
        cancel_check: CancelCheck = None,
    ) -> None:
        ffmpeg = find_tool("ffmpeg")
        if not ffmpeg:
            raise StreamEngineError("FFmpeg is required to finalize HLS stream downloads.")
        # Written next to the segments, so the download folder only ever gets the whole file
        output_path = os.path.join(os.path.dirname(video_path), "output" + os.path.splitext(final_path)[1])

        if audio_only:
            src = audio_path or video_path
            argv = [
                ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                "-i", src, "-vn", "-c:a", "libmp3lame", "-q:a", "0", output_path,
            ]
        elif audio_path:
            argv = [
                ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                "-i", video_path, "-i", audio_path,
                "-c", "copy", "-movflags", "+faststart", output_path,
            ]
        else:
            argv = [
                ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                "-i", video_path, "-c", "copy", "-movflags", "+faststart",
            ]
            if not is_fmp4 and output_path.lower().endswith(".mp4"):
                argv += ["-bsf:a", "aac_adtstoasc"]
            argv.append(output_path)

        code, err = await self._run_ffmpeg(argv, cancel_check)
        if code != 0 and "-bsf:a" in argv:
            # Retry without -bsf:a aac_adtstoasc if stream had non-ADTS audio (e.g. MP3/Opus in TS)
            idx = argv.index("-bsf:a")
            code, err = await self._run_ffmpeg(argv[:idx] + argv[idx + 2 :], cancel_check)
        if code != 0:
            raise StreamEngineError(f"FFmpeg remux failed: {err.decode('utf-8', 'replace').strip()}")
        await asyncio.to_thread(shutil.move, output_path, final_path)
