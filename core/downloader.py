"""Savitar downloader.

yt-dlp drives the download and aria2c is plugged in as its external downloader
(``--downloader aria2c``). That is deliberately different from resolving URLs
ourselves and shelling out to aria2c directly: yt-dlp keeps handling
per-format headers, HLS/DASH fragments, merging and post-processing, while
aria2c supplies the many-connection speed. Progress is read from yt-dlp's
``--newline`` output, which stays accurate for both engines.

Notes on things that previously made this slow or silent:
  * aria2c writes its progress to the *console readout*; with
    ``--show-console-readout=false`` there is nothing to parse, so speed and
    percentage sat at zero. yt-dlp's own progress line is used instead.
  * aria2c cannot report progress for HLS/DASH fragment downloads, so those are
    handled by yt-dlp with concurrent fragments.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import sys
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from typing import Callable, Optional

from urllib.parse import urlparse, parse_qs

import httpx

from . import binaries as _binaries
from .binaries import app_dir, aria2c_path, data_dir, ffmpeg_dir, js_runtime_argv, popen_kwargs, ytdlp_argv, ytdlp_cache_dir
from .platforms import cdn_referer_for_host, find_platform, platform_folder_name
from .segmented import SegmentedDownloader
from .updater import FFMPEG_WAIT_S, ensure_ffmpeg

logger = logging.getLogger(__name__)
_ORIG_BINARIES_DATA_DIR = data_dir


def _effective_data_dir() -> str:
    """Resolve data_dir honoring patches on either core.downloader or core.binaries."""
    if data_dir is not _ORIG_BINARIES_DATA_DIR:
        return str(data_dir())
    return str(_binaries.data_dir())


# Match intermediate download/merge/subtitle files tied to a specific video stem.
_TEMP_ARTIFACT_SUFFIX_RE = re.compile(
    r"^(?:\.f\d+(?:\.[^.]+)?|\.(?:[a-z]{2,3}(?:-[A-Za-z0-9]+)?\.)?(?:vtt|srt|ass|lrc|ttml|sbv)|"
    r"\.temp(?:\.[^.]+)?|\.(?:part|ytdl|aria2|meta\.json)(?:.*)?)$",
    re.IGNORECASE,
)


def _safe_temp_task_id(task_id: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "_", (task_id or "").strip()).strip("._-")
    return cleaned or "task"


def download_temp_root(create: bool = False) -> str:
    """Return user-cache temp_downloads root (%LOCALAPPDATA%/Savitar/temp_downloads)."""
    root = os.path.join(_effective_data_dir(), "temp_downloads")
    if create:
        os.makedirs(root, exist_ok=True)
    return root


def _on_other_drive(output_dir: str) -> bool:
    """True when downloads are saved on another drive than the app's own data."""
    def drive(path: str) -> str:
        return os.path.splitdrive(os.path.abspath(path))[0].lower()
    return bool(output_dir) and drive(output_dir) != drive(_effective_data_dir())


def _task_temp_dirs(task_id: str, output_dir: str = "") -> list[str]:
    """Every folder that can hold the unfinished files of a task."""
    name = _safe_temp_task_id(task_id)
    dirs = [os.path.join(download_temp_root(), name)]
    if output_dir:
        dirs.append(os.path.join(output_dir, ".savitar_temp", name))
    return dirs


def download_temp_dir(task_id: str = "", create: bool = True, output_dir: str = "") -> str:
    """Folder for the unfinished files of a task, on the drive the download is saved to.

    That is the app's own temp_downloads, or an invisible folder inside ``output_dir``
    when that is on another drive: a full system drive must not stop a download to D:.
    """
    if not task_id:
        return download_temp_root(create=create)
    target, *near = _task_temp_dirs(task_id, output_dir)
    # Parts an earlier version saved in temp_downloads are continued there
    if near and _on_other_drive(output_dir) and not (os.path.isdir(target) and os.listdir(target)):
        if not create:
            return near[0]
        try:
            _ensure_hidden_temp_dir(output_dir)
            os.makedirs(near[0], exist_ok=True)
            return near[0]
        except OSError as exc:
            logger.warning(f"Could not keep unfinished files in {output_dir}: {exc}")
    if create:
        os.makedirs(target, exist_ok=True)
    return target


def _ensure_hidden_temp_dir(output_dir: str) -> str:
    """Create the .savitar_temp folder of a download folder, invisible in Explorer.

    Hidden alone is not enough: "Show hidden files" would list it. Hidden and System
    together are left out there too.
    """
    temp_dir = os.path.join(output_dir, ".savitar_temp")
    os.makedirs(temp_dir, exist_ok=True)
    if sys.platform == "win32":
        try:
            import ctypes
            HIDDEN_AND_SYSTEM = 0x02 | 0x04
            attrs = ctypes.windll.kernel32.GetFileAttributesW(str(temp_dir))
            if attrs != -1 and attrs & HIDDEN_AND_SYSTEM != HIDDEN_AND_SYSTEM:
                ctypes.windll.kernel32.SetFileAttributesW(str(temp_dir), attrs | HIDDEN_AND_SYSTEM)
        except Exception:
            pass
    return temp_dir


def _cleanup_savitar_temp_if_empty(temp_or_output_dir: str) -> None:
    """Remove empty task folder in temp_downloads or empty legacy .savitar_temp."""
    if not temp_or_output_dir:
        return
    norm = os.path.normpath(temp_or_output_dir)
    base = os.path.basename(norm)
    if base == ".savitar_temp":
        target = norm
    elif "temp_downloads" in norm.lower() and base != "temp_downloads":
        target = norm
    else:
        target = os.path.join(norm, ".savitar_temp")
    if os.path.isdir(target):
        try:
            if not os.listdir(target):
                os.rmdir(target)
        except OSError:
            pass


def _remove_empty_temp_dirs(task: "DownloadTask") -> None:
    """Leave no empty folders behind; saved parts stay."""
    for folder in _task_temp_dirs(task.id, task.output_dir):
        try:
            os.rmdir(folder)
        except OSError:
            pass
    _cleanup_savitar_temp_if_empty(task.output_dir)


# aria2c connection tuning. 16 connections per server is the practical ceiling
# most CDNs allow before they start throttling or resetting.
ARIA2_CONNECTIONS = 16
ARIA2_SPLIT = 16
ARIA2_MIN_SPLIT = "1M"
CONCURRENT_FRAGMENTS = 16

# Task-level retry: when yt-dlp exits non-zero due to a transient network
# error, retry the whole download up to MAX_TASK_RETRIES times with
# exponential backoff (RETRY_BASE_DELAY * 2^attempt seconds).
#
# Kept deliberately low: _run() already walks a multi-step fallback cascade
# (aria2c -> native -> direct stream -> re-extract) internally, so every extra
# task-level attempt multiplies that whole cascade. With the old value of 3 a
# dead link could take tens of minutes to report a failure.
MAX_TASK_RETRIES = 3
RETRY_BASE_DELAY = 2          # seconds before first retry (2s, 4s, 8s exponential backoff)
RETRY_MAX_DELAY = 10          # cap on the exponential backoff

# Stall watchdog. yt-dlp/aria2c print progress continuously, so a long silence
# means the transfer is wedged. Without this the reader below awaits forever,
# permanently occupying one of MAX_CONCURRENT_DOWNLOADS slots and leaving every
# queued download displaying "Pending".
STALL_TIMEOUT_S = 120         # no output at all while downloading
STARTUP_STALL_TIMEOUT_S = 180  # before the first byte: extraction is quiet
MERGE_STALL_TIMEOUT_S = 900   # ffmpeg merge/extract runs quietly for a while
STALL_CHECK_INTERVAL_S = 5

# How long a retrying task may wait for a concurrency slot before it is handed
# back to the queue instead of holding this coroutine open.
SLOT_WAIT_TIMEOUT_S = 60

# Statuses that mean "this task is working" — used for the queue's
# sequential-batch check and mirrored by the UI.
ACTIVE_STATUSES = ("preparing", "downloading", "merging", "retrying")


def _bytes_from_value(value: str, unit: str) -> int:
    multipliers = {
        "B": 1, "KiB": 1024, "MiB": 1024**2, "GiB": 1024**3, "TiB": 1024**4,
        "K": 1024, "M": 1024**2, "G": 1024**3, "T": 1024**4,
        "KB": 1000, "MB": 1000**2, "GB": 1000**3, "TB": 1000**4,
        "k": 1024, "m": 1024**2, "g": 1024**3,
        "kb": 1000, "mb": 1000**2, "gb": 1000**3,
        "kib": 1024, "mib": 1024**2, "gib": 1024**3,
    }
    try:
        val = str(value).lstrip("~").strip()
        u = str(unit).strip()
        return int(float(val) * multipliers.get(u, 1))
    except (ValueError, TypeError):
        return 0


def _seconds_from_eta(value: str) -> int:
    parts = value.split(":")
    try:
        if len(parts) == 2:
            return int(parts[0]) * 60 + int(parts[1])
        if len(parts) == 3:
            return int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])
    except (ValueError, IndexError):
        pass
    return 0


MAX_CONCURRENT_DOWNLOADS = 5


def sanitize_folder_name(name: str) -> str:
    """Strip illegal filesystem characters and limit length for Windows folder names."""
    cleaned = re.sub(r'[\\/*?:"<>|]', "", name).strip().rstrip(". ")
    return cleaned[:60] or "YouTube Playlist"


def _safe_kill_process(proc) -> None:
    """Safely terminate a subprocess and close its open Windows pipe transports."""
    if proc is None:
        return
    if sys.platform == "win32" and getattr(proc, "pid", None):
        try:
            import subprocess
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                timeout=3,
                creationflags=subprocess.CREATE_NO_WINDOW if hasattr(subprocess, "CREATE_NO_WINDOW") else 0,
            )
        except Exception:
            pass
    try:
        proc.kill()
    except Exception:
        pass
    try:
        transport = getattr(proc, "_transport", None)
        if transport and hasattr(transport, "close"):
            transport.close()
    except Exception:
        pass


def _clean_quality_tag(task: "DownloadTask") -> str:
    """Extract a clean quality badge for the filename (e.g. '1080p', '720p', '4K', 'MP3', 'UHD Photo')
    replacing noisy video IDs like [dQw4w9WgXcQ]."""
    q = str(getattr(task, "quality", "") or "").strip()
    lbl = str(getattr(task, "format_label", "") or "").strip()
    fid = str(getattr(task, "format_id", "") or "").strip()
    is_photo = (getattr(task, "media_kind", "") == "image") or any(k in q.lower() or k in lbl.lower() or k in fid.lower() for k in ("photo", "image", "jpg", "png", "webp", "uhd"))
    if is_photo:
        if any("uhd" in x.lower() or "orig" in x.lower() or "4k" in x.lower() for x in (q, lbl, fid)):
            return "UHD Photo"
        return "Photo"
    if q:
        m = re.search(r'\b(8K|4K|2K|2160p|1440p|1080p|720p|480p|360p|240p|144p|MP3|M4A)\b', q, re.IGNORECASE)
        if m:
            val = m.group(1)
            return val.lower() if val.lower().endswith("p") else val.upper()
    if lbl:
        m = re.search(r'\b(8K|4K|2K|2160p|1440p|1080p|720p|480p|360p|240p|144p|MP3|M4A)\b', lbl, re.IGNORECASE)
        if m:
            val = m.group(1)
            return val.lower() if val.lower().endswith("p") else val.upper()
    if "mp3" in fid.lower():
        return "MP3"
    m = re.search(r'height<=(\d+)', fid)
    if m:
        return f"{m.group(1)}p"
    if q and len(q) <= 12:
        return re.sub(r'[\\/*?:"<>|]', "", q).strip()
    return ""


def _safe_title(title: str, default: str) -> str:
    """Title as a Windows file name: no illegal or control characters, no reserved device name."""
    name = re.sub(r'[\\/*?:"<>|\x00-\x1f\x7f]', "", title or "").strip()[:120].rstrip(". ") or default
    return f"_{name}" if re.fullmatch(r"(?i)con|prn|aux|nul|com\d|lpt\d", name) else name


def _looks_like_site_logo(url: str) -> bool:
    """True when a thumbnail URL looks like a generic website logo/favicon instead of a movie/video poster."""
    if not url or not isinstance(url, str):
        return True
    low = url.strip().lower()
    if low.startswith("/api/thumbnail/"):
        return False
    if any(k in low for k in (
        "logo", "favicon", "apple-touch", "site-icon", "site_icon",
        "brand", "avatar", "placeholder", "default-og", "og-default",
        "og_default", "share-image", "social-share", "yt_1200",
        "/icons/", "/icon.", "android-chrome", "mstile-",
    )):
        return True
    path_only = low.split("?", 1)[0]
    if path_only.endswith((".svg", ".ico")):
        return True
    return False


def _is_manifest_url(url: str) -> bool:
    """True when URL points to an HLS or DASH manifest rather than a direct media file."""
    u = (url or "").lower()
    return ".m3u8" in u or ".mpd" in u or "manifest" in u


def _is_twitter_url(url: str) -> bool:
    """True for X/Twitter hosts only ("x.com" is also the tail of dropbox.com, vox.com…)."""
    try:
        host = (urlparse(url or "").hostname or "").lower()
    except ValueError:
        return False
    return any(host == d or host.endswith("." + d) for d in ("x.com", "twitter.com", "twimg.com"))


_MEDIA_FILE_EXTS = ("mp4", "webm", "mkv", "mov", "m4v", "avi", "flv", "ogv", "3gp", "mp3", "m4a", "aac", "flac", "ogg", "opus", "wav")



@dataclass
class DownloadTask:
    id: str
    video_url: str
    format_id: str
    title: str
    file_path: str = ""
    # pending    → queued, waiting for a concurrency slot
    # preparing  → slot taken, fetching a prerequisite (ffmpeg) before starting
    # downloading/merging → yt-dlp is working
    # retrying   → transient failure, waiting out the backoff (slot released)
    # completed|failed|cancelled|paused → terminal / user controlled
    status: str = "pending"
    progress: float = 0.0
    downloaded_bytes: int = 0
    total_bytes: int = 0
    expected_bytes: int = 0
    speed_bps: float = 0.0
    eta_seconds: int = 0
    error: str = ""
    # Rich metadata for UI cards
    format_label: str = ""
    thumbnail: str = ""
    platform: str = ""
    quality: str = ""
    duration: int = 0
    engine: str = "ytdlp"     # "aria2c" | "ytdlp" | "direct"
    direct_url: str = ""      # Direct fallback media stream URL
    # True when the selection merges separate video+audio streams. Falling
    # back to ``direct_url`` for such a task would save a silent video-only
    # stream, so the direct path is only allowed for self-contained media.
    needs_merge: bool = False
    has_audio: bool = True
    # 0 = original download, 1 = second time this video is saved here (" 1"
    # appended to the name), and so on. Keeps repeat downloads from colliding
    # with the file already on disk (yt-dlp would otherwise skip them).
    copy_index: int = 0
    # Playlist / batch metadata
    playlist_id: str = ""
    playlist_title: str = ""
    batch_id: str = ""
    index: int = 0
    output_dir: str = ""
    queue_position: int = 0
    media_kind: str = "video"
    format_ext: str = ""
    page_url: str = ""
    cdn_referer: str = ""
    subtitles: list[dict] = field(default_factory=list)
    stream_type: str = ""
    request_headers: dict[str, str] = field(default_factory=dict)
    manifest_body: str = ""
    variant_url: str = ""

    def to_dict(self) -> dict:
        d = {
            k: v
            for k, v in self.__dict__.items()
            if not k.startswith("_") and k not in ("request_headers", "manifest_body", "variant_url")
        }
        d["progress"] = round(self.progress, 1)
        return d


class TokenBucketRateLimiter:
    """Cooperative global token-bucket rate limiter for downloads.

    Operates globally across all active downloads and worker coroutines.
    speed_limit_kbps: 0 = unlimited, > 0 = maximum aggregate speed in KB/s.
    """

    def __init__(self, speed_limit_kbps: int = 0):
        self.speed_limit_kbps = max(0, speed_limit_kbps)
        self._tokens: float = float(self.rate_bytes_per_sec)
        self._last_time: float = time.monotonic()
        self._lock = asyncio.Lock()

    @property
    def rate_bytes_per_sec(self) -> int:
        return self.speed_limit_kbps * 1024

    def set_speed_limit(self, speed_limit_kbps: int) -> None:
        self.speed_limit_kbps = max(0, speed_limit_kbps)
        rate = float(self.rate_bytes_per_sec)
        if rate > 0:
            self._tokens = min(self._tokens, rate)

    async def acquire(self, num_bytes: int) -> None:
        if self.speed_limit_kbps <= 0 or num_bytes <= 0:
            return

        rate = float(self.rate_bytes_per_sec)
        max_capacity = max(rate, float(num_bytes))

        while True:
            sleep_time = 0.0
            async with self._lock:
                if self.speed_limit_kbps <= 0:
                    return
                now = time.monotonic()
                elapsed = now - self._last_time
                self._last_time = now

                self._tokens = min(max_capacity, self._tokens + (elapsed * rate))

                if self._tokens >= num_bytes:
                    self._tokens -= num_bytes
                    return

                needed = num_bytes - self._tokens
                sleep_time = max(0.001, needed / rate)

            await asyncio.sleep(min(sleep_time, 0.25))


class DownloadManager:
    def __init__(self):
        self._tasks: dict[str, DownloadTask] = {}
        self._queue: deque[tuple[DownloadTask, str, str, str, str]] = deque()
        self._running_task_ids: set[str] = set()
        self._processes: dict[str, list[asyncio.subprocess.Process]] = {}
        self._runners: dict[str, asyncio.Task] = {}  # the coroutine working on each task
        self._lock: asyncio.Lock = asyncio.Lock()
        self._sequential_batches: set[str] = set()  # batch_ids that download 1-by-1
        # Next copy number per "{folder}|{title prefix}", so downloading the
        # same link again saves "Title 1", "Title 2", … instead of yt-dlp
        # skipping with "has already been downloaded".
        self._copy_counters: dict[str, int] = {}
        self.rate_limiter = TokenBucketRateLimiter()
        self.on_task_completed: Optional[Callable[[DownloadTask], None]] = None
        self._cached_max_concurrent: Optional[int] = None
        self._load_history()
        self._cleanup_abandoned_temp_files()
        self._update_queue_positions()

    @property
    def max_concurrent_downloads(self) -> int:
        if self._cached_max_concurrent is not None:
            return self._cached_max_concurrent
        try:
            from core.settings import AppSettings
            val = max(1, min(10, getattr(AppSettings.load(), "max_concurrent_downloads", MAX_CONCURRENT_DOWNLOADS)))
            self._cached_max_concurrent = val
            return val
        except Exception:
            return MAX_CONCURRENT_DOWNLOADS

    def set_max_concurrent_downloads(self, val: int) -> None:
        self._cached_max_concurrent = max(1, min(10, val))

    def _update_queue_positions(self) -> None:
        """Update 1-based queue_position for all tasks in _queue, and clear for others."""
        queued_ids = set()
        for idx, entry in enumerate(self._queue, 1):
            task = entry[0]
            task.queue_position = idx
            queued_ids.add(task.id)
        for tid, task in self._tasks.items():
            if tid not in queued_ids and getattr(task, "queue_position", 0) != 0:
                task.queue_position = 0

    def _cleanup_abandoned_temp_files(self) -> None:
        """Clean up incomplete temporary download files (.part, .ytdl, etc.) older than 48 hours."""
        try:
            candidate_dirs: set[str] = set()
            temp_roots = {os.path.normpath(download_temp_root(create=False))}
            for t in self._tasks.values():
                if t.output_dir:
                    candidate_dirs.add(t.output_dir)
                    temp_roots.add(os.path.join(os.path.normpath(t.output_dir), ".savitar_temp"))
                    temp_roots.add(os.path.join(os.path.dirname(os.path.normpath(t.output_dir)), "Converted", ".savitar_temp"))
            for temp_root in temp_roots:
                try:
                    candidate_dirs.update(e.path for e in os.scandir(temp_root) if e.is_dir())
                    candidate_dirs.add(temp_root)
                except OSError:
                    pass

            now = time.time()
            cutoff = now - (48 * 3600)  # 48 hours
            active_paths = {t.file_path for t in self._tasks.values() if t.status in ACTIVE_STATUSES and t.file_path}
            # A paused download keeps its saved part however long the user leaves it
            active_ids = {
                _safe_temp_task_id(t.id) for t in self._tasks.values()
                if t.status in ACTIVE_STATUSES or t.status == "paused"
            }
            for temp_dir in sorted(candidate_dirs, key=len, reverse=True):  # task folders before the folder they are in
                if not temp_dir or not os.path.isdir(temp_dir):
                    continue
                norm_temp = os.path.normpath(temp_dir)
                if os.path.dirname(norm_temp) in temp_roots:
                    if os.path.basename(norm_temp) not in active_ids:
                        files = [os.path.join(root, f) for root, _dirs, names in os.walk(norm_temp) for f in names]
                        if max(map(os.path.getmtime, files or [norm_temp])) < cutoff:
                            shutil.rmtree(norm_temp, ignore_errors=True)
                    continue
                base_temp = os.path.basename(norm_temp)
                is_legacy_hidden = base_temp == ".savitar_temp"
                in_temp_store = is_legacy_hidden or ("temp_downloads" in norm_temp.lower())
                if "temp_downloads" in norm_temp.lower() and base_temp != "temp_downloads" and base_temp in active_ids:
                    continue
                for entry in os.scandir(temp_dir):
                    if not entry.is_file():
                        continue
                    name = entry.name.lower()
                    is_temp = any(name.endswith(ext) for ext in (".part", ".ytdl", ".temp", ".aria2", ".meta.json", ".savitar_moving"))
                    if in_temp_store and not is_temp:
                        is_temp = bool(re.search(r"\.(?:f\d+(?:\.[^.]+)?|vtt|srt|ass|lrc|ttml|sbv|part-frag\d+)$", name))
                    if is_temp:
                        full_path = entry.path
                        if any(act in full_path for act in active_paths if act):
                            continue
                        try:
                            if entry.stat().st_mtime < cutoff:
                                os.remove(full_path)
                                logger.info(f"Cleaned up orphaned temporary file: {entry.name}")
                        except OSError:
                            pass
                if in_temp_store and base_temp != "temp_downloads":
                    _cleanup_savitar_temp_if_empty(temp_dir)
        except Exception as exc:
            logger.debug(f"Temp files cleanup error: {exc}")

    # ── History persistence ───────────────────────────────────────

    @staticmethod
    def _history_path() -> str:
        primary = os.path.join(str(data_dir()), "downloads_history.json")
        if not os.path.isfile(primary):
            legacy_appdata = os.environ.get("APPDATA")
            if legacy_appdata:
                legacy = os.path.join(legacy_appdata, "Savitar", "downloads_history.json")
                if os.path.isfile(legacy):
                    return legacy
        return primary

    def _load_history(self) -> None:
        path = self._history_path()
        if not os.path.isfile(path):
            return
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, list):
                return
            for item in data:
                if not isinstance(item, dict) or not item.get("id"):
                    continue
                status = item.get("status", "completed")
                if status in ("downloading", "merging", "pending", "preparing", "retrying"):
                    status = "cancelled"
                    item["error"] = item.get("error") or "Download stopped when application was closed"
                    item["speed_bps"] = 0.0
                    item["eta_seconds"] = 0

                task_kwargs = {
                    k: v for k, v in item.items()
                    if k in DownloadTask.__dataclass_fields__
                }
                task_kwargs["status"] = status
                task = DownloadTask(**task_kwargs)
                if (task.title or "").strip().lower() in ("", "youtube", "youtube video", "video", "web video") and task.file_path:
                    stem = re.sub(r"(\.f\d+)?\.[a-zA-Z0-9]{2,4}$", "", os.path.basename(task.file_path))
                    stem = re.sub(r"\s*\[[^\]]+\](\s*\(\d+\))?$", "", stem).strip()
                    if stem and stem.lower() not in ("youtube", "video", "web video"):
                        task.title = stem
                if (not task.thumbnail or "yt_1200.png" in task.thumbnail or "youtube.com/img/" in task.thumbnail) and task.video_url:
                    try:
                        pu = urlparse(task.video_url)
                        vid_id = parse_qs(pu.query).get("v", [""])[0]
                        if vid_id and len(vid_id) == 11:
                            task.thumbnail = f"https://i.ytimg.com/vi/{vid_id}/hqdefault.jpg"
                    except Exception:
                        pass
                self._tasks[task.id] = task
        except Exception as exc:
            logger.warning(f"Could not load download history: {exc}")

    def _save_history(self) -> None:
        try:
            path = self._history_path()
            os.makedirs(os.path.dirname(path), exist_ok=True)
            save_list = []
            for t in list(self._tasks.values()):
                d = t.to_dict()
                if t.variant_url:
                    d["variant_url"] = t.variant_url  # so a resume after a restart keeps the chosen quality
                save_list.append(d)
            if len(save_list) > 500:
                save_list = save_list[-500:]
            tmp_path = path + ".tmp"
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(save_list, f, indent=2, ensure_ascii=False)
            if os.path.exists(path):
                try:
                    os.replace(tmp_path, path)
                except OSError:
                    os.remove(path)
                    os.replace(tmp_path, path)
            else:
                os.rename(tmp_path, path)
        except Exception as exc:
            logger.warning(f"Could not save download history: {exc}")

    # ── Repeat-download naming ────────────────────────────────────

    @staticmethod
    def _title_prefix(title: str) -> str:
        """Words of a title only: yt-dlp and Savitar replace punctuation differently."""
        low = (title or "").lower()
        return (re.sub(r"[\W_]+", " ", low).strip() or low.strip())[:120]

    def _next_copy_index(self, target_dir: str, title: str) -> int:
        """Return 0 for the first download of this title in ``target_dir``,
        1 for the second, and so on.

        The count starts from files already on disk (so numbers survive app
        restarts) and is continued in memory while the app runs.
        """
        prefix = self._title_prefix(title)
        if not prefix:
            return 0
        key = f"{os.path.normcase(target_dir)}|{prefix}"
        if key not in self._copy_counters:
            # Highest number in use + 1. Counting files instead would hand out a number
            # that still exists after the user deletes an earlier copy.
            count = max(
                (t.copy_index + 1 for t in self._tasks.values()
                 if t.status != "completed" and os.path.normcase(t.output_dir) == os.path.normcase(target_dir)
                 and self._title_prefix(t.title) == prefix),
                default=0,
            )
            try:
                for name in os.listdir(target_dir) if os.path.isdir(target_dir) else ():
                    stem = os.path.splitext(name)[0].strip()
                    words = self._title_prefix(stem)
                    if words == prefix or words.startswith(prefix if len(prefix) >= 120 else prefix + " "):
                        number = re.search(r"\((\d{1,3})\)$", stem)
                        count = max(count, int(number.group(1)) + 1 if number else 1)
            except OSError:
                pass
            self._copy_counters[key] = count
        self._copy_counters[key] += 1
        return self._copy_counters[key] - 1

    def _release_copy_index(self, task: DownloadTask) -> None:
        """Give back a copy number claimed by a cancelled/removed download.

        Only released when nothing landed on disk — otherwise the next
        download would reuse the number and collide with the existing file.
        """
        if getattr(task, "copy_index", 0) > 0:
            if task.file_path and os.path.isfile(task.file_path):
                return
            prefix = self._title_prefix(task.title)
            key = f"{os.path.normcase(task.output_dir)}|{prefix}"
            # Only the newest number can be taken back; a later copy may still be using the rest
            if self._copy_counters.get(key) == task.copy_index + 1:
                self._copy_counters[key] -= 1
            task.copy_index = 0

    def _unique_path(self, task: DownloadTask, output_dir: str, stem: str, ext: str) -> str:
        """A path in ``output_dir`` that no file on disk and no other unfinished task uses."""
        taken = {
            os.path.normcase(t.file_path) for t in self._tasks.values()
            if t.id != task.id and t.file_path and t.status not in ("completed", "failed", "cancelled")
        }
        number = task.copy_index
        while True:
            path = os.path.join(output_dir, f"{stem} ({number}).{ext}" if number else f"{stem}.{ext}")
            if not os.path.exists(path) and os.path.normcase(path) not in taken:
                return path
            number += 1

    async def _wait_stopped(self, *task_ids: str) -> None:
        """Wait until earlier runs of these tasks have let go of their files.

        A paused or cancelled run only notices at its next chunk. Starting a new
        run before that would put two writers on the same partial file.
        """
        runners = {
            r for tid in task_ids
            if (r := self._runners.get(tid)) and not r.done() and r is not asyncio.current_task()
        }
        if runners:
            _done, busy = await asyncio.wait(runners, timeout=10)
            for runner in busy:
                runner.cancel()
            if busy:
                await asyncio.wait(busy, timeout=5)

    async def _discard_unfinished(self, task: DownloadTask) -> None:
        """Delete what a cancelled download left on disk; a finished file stays."""
        for _ in range(20):
            if task.status != "cancelled":
                return  # already started again
            await asyncio.to_thread(self._cleanup_partial, task.file_path, task.id, task.output_dir)
            if not any(map(os.path.isdir, _task_temp_dirs(task.id, task.output_dir))):
                break
            await asyncio.sleep(0.25)  # a stopped helper program can hold its file a moment longer
        if not os.path.isfile(task.file_path or ""):
            task.file_path = ""
            task.progress = 0.0
            task.downloaded_bytes = 0

    @staticmethod
    def _run_params_for(task: DownloadTask) -> tuple[str, str, str, str]:
        """Arguments of the task's run, rebuilt from saved data after an app restart."""
        params = getattr(task, "_run_params", None)
        if params:
            return params
        from core.settings import AppSettings
        settings = AppSettings.load()
        return (
            task.output_dir or os.path.join(os.path.expanduser("~"), "Downloads"),
            settings.cookies_browser or "",
            settings.cookies_file or "",
            task.cdn_referer or cdn_referer_for_host(task.video_url),
        )

    def stop_all_processes(self) -> None:
        """End the helper programs of running downloads; called when the app exits."""
        for procs in list(self._processes.values()):
            for proc in list(procs):
                if getattr(proc, "returncode", None) is None:
                    _safe_kill_process(proc)

    # ── Public API ────────────────────────────────────────────────

    async def start_download(
        self,
        video_url: str,
        format_id: str,
        title: str,
        output_dir: str,
        cookies_browser: str = "",
        cookies_file: str = "",
        format_label: str = "",
        thumbnail: str = "",
        platform: str = "",
        quality: str = "",
        duration: int = 0,
        playlist_id: str = "",
        playlist_title: str = "",
        batch_id: str = "",
        index: int = 0,
        direct_url: str = "",
        needs_merge: bool = False,
        has_audio: bool = True,
        total_bytes: int = 0,
        media_kind: str = "video",
        format_ext: str = "",
        cdn_referer: str = "",
        page_url: str = "",
        subtitles: list[dict] | None = None,
        request_headers: dict[str, str] | None = None,
        stream_type: str = "",
        manifest_body: str = "",
        variant_url: str = "",
        **kwargs,
    ) -> str:
        task_id = str(uuid.uuid4())
        cdn_referer = cdn_referer or cdn_referer_for_host(video_url)

        # Organize downloads by: {Base Downloads Folder} / Savitar / {Platform}
        base_dir = output_dir or os.path.join(os.path.expanduser("~"), "Downloads")
        plat_folder = platform_folder_name(platform or video_url)
        target_dir = os.path.join(base_dir, "Savitar", plat_folder)
        os.makedirs(target_dir, exist_ok=True)

        # Sanitize incoming URLs: reject raw blob: or data: URIs
        if video_url and (video_url.startswith("blob:") or video_url.startswith("data:")):
            video_url = direct_url if (direct_url and not direct_url.startswith("blob:")) else ""
        if direct_url and (direct_url.startswith("blob:") or direct_url.startswith("data:")):
            direct_url = ""

        # Determine origin webpage URL vs stream URL
        is_explicit_hls = (stream_type or "").lower() in ("hls", "m3u8") or (
            bool(manifest_body) and "#EXTM3U" in manifest_body
        )
        is_stream_url = is_explicit_hls or _is_manifest_url(direct_url) or any(ext in (direct_url or "").lower() for ext in (".m3u8", ".mpd", ".mp4", ".webm", ".m4v"))
        is_page_url = not is_explicit_hls and not _is_manifest_url(video_url) and not any(ext in (video_url or "").lower() for ext in (".m3u8", ".mpd", ".mp4", ".webm", ".m4v"))
        effective_page_url = page_url or (video_url if is_page_url else "")

        # If direct_url is an actual HTTP/HTTPS media stream (.m3u8, .mpd, .mp4) and video_url is a webpage,
        # point video_url to the media stream and use the webpage as the HTTP referer.
        if direct_url and (direct_url.startswith("http://") or direct_url.startswith("https://")):
            if is_stream_url and is_page_url and "youtube.com" not in video_url.lower() and "youtu.be" not in video_url.lower():
                if not cdn_referer:
                    cdn_referer = cdn_referer_for_host(video_url) or video_url
                video_url = direct_url

        is_photo = (
            not is_explicit_hls
            and (stream_type or "").lower() not in ("hls", "dash", "video", "direct")
            and (
                (media_kind == "image")
                or (format_id and "photo" in format_id.lower())
                or (format_label and any(k in format_label.lower() for k in ("photo", "image", "jpg", "png", "webp", "uhd")))
                or any(video_url.lower().endswith(e) for e in (".jpg", ".jpeg", ".png", ".webp", ".avif", ".gif"))
                or any(direct_url.lower().endswith(e) for e in (".jpg", ".jpeg", ".png", ".webp", ".avif", ".gif"))
            )
        )
        is_direct_media = any(ext in (direct_url or "").lower() for ext in (".mp4", ".webm", ".m4v", ".mkv", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".wav")) or ("tikwm.com" in (direct_url or "").lower()) or ("twimg.com" in (direct_url or "").lower()) or ((stream_type or "").lower() == "direct" and bool(direct_url))
        effective_direct = direct_url if (is_photo or _is_manifest_url(direct_url) or (is_direct_media and has_audio and not needs_merge)) else ""
        engine = "direct" if is_photo else ("aria2c" if aria2c_path() else "ytdlp")

        # Fast-start metadata backfill from extraction cache if caller (e.g. Chrome extension) passed 0/empty
        if (not total_bytes or not duration or not thumbnail) and (effective_page_url or video_url):
            try:
                from .extractor import get_cached_extract_result
                cached_meta = get_cached_extract_result(effective_page_url or video_url)
                if not cached_meta and video_url and video_url != (effective_page_url or video_url):
                    cached_meta = get_cached_extract_result(video_url)
                if cached_meta:
                    if not duration and getattr(cached_meta, "duration_seconds", None):
                        duration = int(cached_meta.duration_seconds)
                    if not thumbnail and getattr(cached_meta, "thumbnail", None):
                        thumbnail = cached_meta.thumbnail
                    if not total_bytes and getattr(cached_meta, "formats", None):
                        for fmt in cached_meta.formats:
                            if getattr(fmt, "format_id", "") == format_id and getattr(fmt, "filesize_bytes", None):
                                total_bytes = int(fmt.filesize_bytes)
                                break
            except Exception:
                pass

        # Auto-derive real YouTube thumbnail if missing or generic YouTube banner (yt_1200.png)
        if not thumbnail or "yt_1200.png" in thumbnail or "youtube.com/img/" in thumbnail:
            yt_u = video_url if ("youtube.com" in (video_url or "").lower() or "youtu.be" in (video_url or "").lower()) else effective_page_url
            if yt_u and ("youtube.com" in yt_u.lower() or "youtu.be" in yt_u.lower()):
                try:
                    pu = urlparse(yt_u)
                    vid_id = parse_qs(pu.query).get("v", [""])[0]
                    if not vid_id and "youtu.be" in pu.netloc.lower():
                        vid_id = pu.path.strip("/").split("/")[0]
                    elif not vid_id and ("/shorts/" in pu.path or "/embed/" in pu.path):
                        parts = [x for x in pu.path.split("/") if x]
                        if len(parts) >= 2:
                            vid_id = parts[1]
                    if vid_id and len(vid_id) == 11:
                        thumbnail = f"https://i.ytimg.com/vi/{vid_id}/hqdefault.jpg"
                except Exception:
                    pass

        task = DownloadTask(
            id=task_id,
            video_url=video_url,
            format_id=format_id,
            title=title,
            output_dir=target_dir,
            format_label=format_label,
            thumbnail=thumbnail,
            platform=platform,
            quality=quality,
            duration=duration,
            total_bytes=total_bytes,
            expected_bytes=total_bytes,
            engine=engine,
            direct_url=effective_direct,
            needs_merge=needs_merge,
            has_audio=has_audio,
            copy_index=self._next_copy_index(target_dir, title),
            playlist_id=playlist_id,
            playlist_title=playlist_title,
            batch_id=batch_id,
            index=index,
            status="pending",
            media_kind="image" if is_photo else "video",
            format_ext=format_ext,
            page_url=effective_page_url,
            cdn_referer=cdn_referer,
            subtitles=subtitles or [],
            stream_type=(stream_type or "").lower().strip(),
            request_headers=dict(request_headers) if isinstance(request_headers, dict) else {},
            manifest_body=manifest_body or "",
            variant_url=variant_url or "",
        )
        task._run_params = (target_dir, cookies_browser, cookies_file, cdn_referer)
        self._tasks[task_id] = task
        self._save_history()
        self._queue.append((task, target_dir, cookies_browser, cookies_file, cdn_referer))
        self._update_queue_positions()
        asyncio.create_task(self._pump_queue())
        return task_id

    async def start_batch_download(
        self,
        items: list[dict],
        format_id: str,
        output_dir: str,
        cookies_browser: str = "",
        cookies_file: str = "",
        format_label: str = "",
        playlist_id: str = "",
        playlist_title: str = "",
        subfolder: bool = True,
        numbered: bool = True,
        sequential: bool = False,
    ) -> list[str]:
        """Enqueue multiple playlist/channel videos into the concurrency-managed download queue."""
        batch_id = str(uuid.uuid4())
        base_output_dir = output_dir or os.path.join(os.path.expanduser("~"), "Downloads")

        if sequential:
            self._sequential_batches.add(batch_id)

        first_url = items[0].get("video_url") or items[0].get("url") if items else ""
        first_plat = items[0].get("platform") if items else ""
        plat_folder = platform_folder_name(first_plat or first_url or "YouTube")
        savitar_plat_dir = os.path.join(base_output_dir, "Savitar", plat_folder)

        target_dir = savitar_plat_dir
        if subfolder and playlist_title:
            folder_name = sanitize_folder_name(playlist_title)
            target_dir = os.path.join(savitar_plat_dir, folder_name)
        os.makedirs(target_dir, exist_ok=True)

        task_ids: list[str] = []
        for i, item in enumerate(items, start=1):
            vid_url = item.get("video_url") or item.get("url") or ""
            if not vid_url:
                continue
            item_title = item.get("title") or f"Video {i}"
            item_thumb = item.get("thumbnail") or ""
            item_dur = int(item.get("duration") or 0)
            item_idx = item.get("index") or (i if numbered else 0)

            task_id = str(uuid.uuid4())
            cdn_referer = cdn_referer_for_host(vid_url)
            task = DownloadTask(
                id=task_id,
                video_url=vid_url,
                format_id=format_id,
                title=item_title,
                output_dir=target_dir,
                format_label=format_label,
                thumbnail=item_thumb,
                platform=first_plat or item.get("platform") or "",
                duration=item_dur,
                engine="aria2c" if aria2c_path() else "ytdlp",
                playlist_id=playlist_id,
                playlist_title=playlist_title,
                batch_id=batch_id,
                index=item_idx if numbered else 0,
                status="pending",
            )
            task._run_params = (target_dir, cookies_browser, cookies_file, cdn_referer)
            self._tasks[task_id] = task
            self._queue.append((task, target_dir, cookies_browser, cookies_file, cdn_referer))
            task_ids.append(task_id)

        self._save_history()
        self._update_queue_positions()
        asyncio.create_task(self._pump_queue())
        return task_ids

    async def _pump_queue(self):
        """Dispatch queued downloads while staying within MAX_CONCURRENT_DOWNLOADS.

        For sequential batches (user chose "One by one"), only one task from
        that batch is allowed to run at a time.
        """
        async with self._lock:
            deferred: list[tuple[DownloadTask, str, str, str, str]] = []
            while len(self._running_task_ids) < self.max_concurrent_downloads and self._queue:
                entry = self._queue.popleft()
                task = entry[0]

                # If task was cancelled, removed, or no longer pending, skip it completely!
                if task.status != "pending" or task.id not in self._tasks:
                    continue

                # Sequential batch: strictly 1 active task per batch at a time
                if task.batch_id and task.batch_id in self._sequential_batches:
                    batch_running = any(
                        (t.batch_id == task.batch_id and t.id != task.id)
                        for tid in list(self._running_task_ids)
                        if (t := self._tasks.get(tid)) and t.status not in ("completed", "failed", "cancelled")
                    )
                    if batch_running:
                        deferred.append(entry)
                        continue

                # Mark preparing immediately to prevent subsequent loop iterations from dispatching
                # concurrent downloads from the same sequential batch.
                task.status = "preparing"
                task.queue_position = 0
                self._running_task_ids.add(task.id)
                self._runners[task.id] = asyncio.create_task(
                    self._run_task_wrapper(task, entry[1], entry[2], entry[3], entry[4])
                )

            # Put deferred items back at the front of the queue preserving FIFO order
            for item in reversed(deferred):
                self._queue.appendleft(item)

            self._update_queue_positions()

            # Housekeep finished sequential batches
            if self._sequential_batches:
                active_batches = {
                    t.batch_id for t in self._tasks.values()
                    if t.batch_id and t.status in ("pending", "preparing", "downloading", "merging", "retrying", "paused")
                }
                self._sequential_batches.intersection_update(active_batches)

    async def _acquire_slot(self, task: DownloadTask, timeout: float) -> bool:
        """Wait for a free concurrency slot, polling until ``timeout``.

        Used when a retrying task comes back from its backoff sleep. Returns
        False if the task went away (cancelled/paused/removed) or no slot
        opened in time — the caller then re-queues it.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while True:
            if task.id not in self._tasks or task.status in ("cancelled", "paused"):
                return False
            async with self._lock:
                if len(self._running_task_ids) < self.max_concurrent_downloads:
                    self._running_task_ids.add(task.id)
                    return True
            if loop.time() >= deadline:
                return False
            await asyncio.sleep(0.25)

    async def _run_until_cancelled(self, task: DownloadTask, *args) -> None:
        """Run the download, and end it soon after Cancel.

        On its own a run only notices Cancel when its server sends the next bytes, which
        can take half a minute, and until then its files cannot be deleted.
        """
        run = asyncio.ensure_future(self._run(task, *args))
        try:
            while not (await asyncio.wait({run}, timeout=0.25))[0]:
                if task.status == "cancelled":
                    await asyncio.wait({run}, timeout=1.5)
                    break
        finally:
            if not run.done():
                run.cancel()
                await asyncio.gather(run, return_exceptions=True)
        if not run.cancelled():
            run.result()

    async def _run_task_wrapper(
        self,
        task: DownloadTask,
        output_dir: str,
        cookies_browser: str,
        cookies_file: str,
        cdn_referer: str = "",
    ):
        holds_slot = True
        try:
            for attempt in range(MAX_TASK_RETRIES + 1):
                if task.status in ("cancelled", "paused") or task.id not in self._tasks:
                    break

                if not holds_slot:
                    # Coming back from a backoff sleep — take a slot again.
                    if not await self._acquire_slot(task, SLOT_WAIT_TIMEOUT_S):
                        if task.id in self._tasks and task.status == "retrying":
                            task.status = "pending"
                            task.error = ""
                            self._queue.append(
                                (task, output_dir, cookies_browser, cookies_file, cdn_referer)
                            )
                            self._update_queue_positions()
                        return
                    holds_slot = True
                task.status = "preparing"
                self._save_history()
                await self._run_until_cancelled(task, output_dir, cookies_browser, cookies_file, cdn_referer)

                if task.status != "failed" or attempt >= MAX_TASK_RETRIES:
                    break                          # success, cancelled, or out of attempts
                if self._is_fatal(task.error) or not self._is_retryable(task.error):
                    break                          # nothing a retry would change

                delay = min(RETRY_MAX_DELAY, RETRY_BASE_DELAY * (2 ** attempt))
                task.status = "retrying"
                task.error = f"Retrying in {delay}s ({attempt + 1}/{MAX_TASK_RETRIES})…"
                logger.info(
                    f"Download task {task.id} ('{task.title}') transient failure ({task.error}). "
                    f"Auto-retry attempt {attempt + 1}/{MAX_TASK_RETRIES} in {delay}s..."
                )
                task.speed_bps = 0.0
                task.eta_seconds = 0

                # Hand the slot back for the duration of the wait, otherwise a
                # backing-off task keeps queued downloads stuck at "Pending".
                self._running_task_ids.discard(task.id)
                holds_slot = False
                asyncio.create_task(self._pump_queue())

                for _ in range(delay * 4):
                    if task.status != "retrying":
                        break
                    await asyncio.sleep(0.25)
                if task.status != "retrying":
                    break                          # cancelled/paused/removed mid-wait
        finally:
            self._running_task_ids.discard(task.id)
            if task.status == "retrying":           # never leave this on screen
                task.status = "failed"
            if task.status == "cancelled" or (task.id not in self._tasks and task.status != "completed"):
                # Cancelled or removed while running: its files were still open back then
                await self._discard_unfinished(task)
            elif task.status == "failed":
                _remove_empty_temp_dirs(task)
            if self._runners.get(task.id) is asyncio.current_task():
                self._runners.pop(task.id, None)
            self._save_history()
            if task.status == "completed" and self.on_task_completed:
                try:
                    self.on_task_completed(task)
                except Exception as cb_err:
                    logger.debug(f"on_task_completed callback error: {cb_err}")
            asyncio.create_task(self._pump_queue())

    # Failures that will never resolve on their own. Retrying them just replays
    # the whole fallback cascade and delays the message the user needs to see.
    _FATAL_PHRASES = (
        "404", "not found", "http error 404", "status 404",
        "private or age-restricted", "login required", "age-restricted",
        "video not found", "has been deleted", "no longer available",
        "not supported", "unsupported url", "no media was found",
        "requested format is not available", "quality is no longer available",
        "drm", "protected", "copyright",
        "ffmpeg is needed", "ffprobe",
        "cannot write to the download folder", "permission denied",
        "no space left", "disk full", "not enough space",
    )

    @classmethod
    def _is_fatal(cls, error_msg: str) -> bool:
        """True when retrying cannot possibly help."""
        low = (error_msg or "").lower()
        return any(phrase in low for phrase in cls._FATAL_PHRASES)

    @staticmethod
    def _is_retryable(error_msg: str) -> bool:
        """Return True if the error is a transient network issue worth retrying."""
        low = (error_msg or "").lower()
        retryable_phrases = (
            "network error", "timed out", "timeout", "connection",
            "unable to download", "rate limited", "http error 429",
            "http error 503", "http error 502", "http error 504", "http error 500",
            "503", "502", "504",
            "too many requests", "retrying", "socket", "errno 11",
            "urlopen error", "incomplete read", "reset by peer",
            "broken pipe", "ssl", "certificate", "stalled", "no response",
            "temporary failure", "network is unreachable", "connection refused",
            "service temporarily unavailable", "gateway timeout",
        )
        return any(phrase in low for phrase in retryable_phrases)

    @staticmethod
    def _cleanup_partial(file_path: str, task_id: str = "", output_dir: str = "") -> None:
        """Remove incomplete temporary download files (.part, .ytdl, .vtt, .fXXX, etc.) so retries/cancels stay clean."""
        if task_id:
            for folder in _task_temp_dirs(task_id, output_dir):
                shutil.rmtree(folder, ignore_errors=True)
            if output_dir:
                _cleanup_savitar_temp_if_empty(output_dir)

        if not file_path:
            return
        file_dir = os.path.dirname(file_path)
        dirs_to_check = [file_dir]
        if os.path.basename(file_dir) == ".savitar_temp":
            parent_dir = os.path.dirname(file_dir)
            if parent_dir and parent_dir not in dirs_to_check:
                dirs_to_check.append(parent_dir)
        else:
            st_dir = os.path.join(file_dir, ".savitar_temp")
            if os.path.isdir(st_dir) and st_dir not in dirs_to_check:
                dirs_to_check.append(st_dir)
        t_root = download_temp_root(create=False)
        if t_root and os.path.isdir(t_root) and t_root not in dirs_to_check:
            dirs_to_check.append(t_root)

        base_name = os.path.basename(file_path)
        stem = os.path.splitext(re.sub(r"\.f\d+(?=\.[^.]+$|$)", "", base_name, flags=re.IGNORECASE))[0]
        for d in dirs_to_check:
            if not d or not os.path.isdir(d):
                continue
            in_temp_dir = os.path.basename(d) == ".savitar_temp" or "temp_downloads" in os.path.normpath(d).lower()
            for ext in ("", ".part", ".ytdl", ".temp", ".aria2", ".part.meta.json", ".savitar_moving"):
                if ext == "":
                    # Only remove naked filename if it's inside a temporary directory
                    if in_temp_dir:
                        p = os.path.join(d, base_name)
                    else:
                        continue
                else:
                    p = os.path.join(d, base_name + ext)
                try:
                    if os.path.isfile(p):
                        os.remove(p)
                except OSError:
                    pass

            if stem:
                try:
                    for entry in os.scandir(d):
                        if not entry.is_file():
                            continue
                        if not entry.name.startswith(stem):
                            continue
                        suffix = entry.name[len(stem):]
                        if _TEMP_ARTIFACT_SUFFIX_RE.match(suffix):
                            try:
                                os.remove(entry.path)
                            except OSError:
                                pass
                except OSError:
                    pass

            if os.path.basename(d) == ".savitar_temp":
                _cleanup_savitar_temp_if_empty(d)

    def get_task(self, download_id: str) -> Optional[DownloadTask]:
        return self._tasks.get(download_id)

    def list_tasks(self) -> list[DownloadTask]:
        return list(self._tasks.values())

    def get_queue(self) -> list[DownloadTask]:
        """Return list of tasks currently waiting in the dispatch queue in order."""
        return [entry[0] for entry in self._queue]

    def get_queue_position(self, download_id: str) -> int:
        """Return 1-based index of task in the pending queue, or 0 if not queued."""
        for idx, entry in enumerate(self._queue, 1):
            if entry[0].id == download_id:
                return idx
        return 0

    def move_queued_task(self, download_id: str, direction: str) -> bool:
        """Move a pending task up, down, to top, or to bottom in the queue.

        direction: 'up' | 'down' | 'top' | 'bottom'
        """
        queue_list = list(self._queue)
        target_idx = None
        for i, entry in enumerate(queue_list):
            if entry[0].id == download_id:
                target_idx = i
                break
        if target_idx is None:
            return False

        entry = queue_list.pop(target_idx)
        if direction == "up":
            new_idx = max(0, target_idx - 1)
            queue_list.insert(new_idx, entry)
        elif direction == "down":
            new_idx = min(len(queue_list), target_idx + 1)
            queue_list.insert(new_idx, entry)
        elif direction == "top":
            queue_list.insert(0, entry)
        elif direction == "bottom":
            queue_list.append(entry)
        else:
            queue_list.insert(target_idx, entry)
            return False

        self._queue = deque(queue_list)
        self._update_queue_positions()
        return True

    def reorder_queue(self, task_ids: list[str]) -> bool:
        """Reorder pending tasks in the queue to match the specified task_ids order."""
        queue_dict = {entry[0].id: entry for entry in self._queue}
        new_queue = []
        for tid in task_ids:
            if tid in queue_dict:
                new_queue.append(queue_dict.pop(tid))
        for entry in self._queue:
            if entry[0].id in queue_dict:
                new_queue.append(entry)
                queue_dict.pop(entry[0].id, None)
        self._queue = deque(new_queue)
        self._update_queue_positions()
        return True

    async def cancel_download(self, download_id: str) -> bool:
        task = self._tasks.get(download_id)
        if not task:
            return False
        if task.status in ("completed", "failed"):
            return False
        task.status = "cancelled"
        task.speed_bps = 0.0
        task.eta_seconds = 0
        self._running_task_ids.discard(download_id)
        # Purge from waiting queue immediately
        self._queue = deque([entry for entry in self._queue if entry[0].id != download_id])
        self._update_queue_positions()
        for proc in self._processes.get(download_id, []):
            _safe_kill_process(proc)
        self._processes.pop(download_id, None)
        # Only Pause keeps the unfinished files. A run that is still busy deletes them
        # itself once it has let go of them. The copy number is kept: a retry must not
        # land on the file of an earlier download.
        runner = self._runners.get(download_id)
        if runner is None or runner.done():
            await self._discard_unfinished(task)
        self._save_history()
        asyncio.create_task(self._pump_queue())
        return True

    async def pause_download(self, download_id: str) -> bool:
        """Pause an active download, keeping partial fragments intact."""
        task = self._tasks.get(download_id)
        if not task or task.status not in ("downloading", "pending", "preparing", "retrying"):
            return False
        task.status = "paused"
        task.speed_bps = 0.0
        task.eta_seconds = 0
        self._running_task_ids.discard(download_id)
        # Purge from waiting queue if it was pending
        self._queue = deque([entry for entry in self._queue if entry[0].id != download_id])
        self._update_queue_positions()
        for proc in self._processes.get(download_id, []):
            _safe_kill_process(proc)
        self._processes.pop(download_id, None)
        self._save_history()
        asyncio.create_task(self._pump_queue())
        return True

    async def resume_download(self, download_id: str) -> bool:
        """Resume a paused download."""
        task = self._tasks.get(download_id)
        if not task or task.status != "paused":
            return False
        await self._wait_stopped(download_id)
        if task.status != "paused" or download_id not in self._tasks:
            return False
        task.status = "pending"
        task.error = ""
        self._queue.append((task, *self._run_params_for(task)))
        self._update_queue_positions()
        self._save_history()
        asyncio.create_task(self._pump_queue())
        return True

    async def retry_download(self, download_id: str) -> bool:
        """Retry a failed or cancelled download, from its saved part if there still is one."""
        task = self._tasks.get(download_id)
        if not task or task.status not in ("failed", "cancelled"):
            return False
        await self._wait_stopped(download_id)
        if task.status not in ("failed", "cancelled") or download_id not in self._tasks:
            return False
        task.status = "pending"
        task.error = ""
        task.speed_bps = 0.0
        task.eta_seconds = 0
        self._queue.append((task, *self._run_params_for(task)))
        self._update_queue_positions()
        self._save_history()
        asyncio.create_task(self._pump_queue())
        return True

    async def pause_all(self) -> int:
        """Pause all active and pending downloads, saving partial progress."""
        paused_count = 0
        to_pause = [
            t for t in self._tasks.values()
            if t.status in ("downloading", "pending", "preparing", "retrying")
        ]
        self._queue.clear()
        self._update_queue_positions()

        for task in to_pause:
            task.status = "paused"
            task.speed_bps = 0.0
            task.eta_seconds = 0
            self._running_task_ids.discard(task.id)
            for proc in self._processes.get(task.id, []):
                _safe_kill_process(proc)
            self._processes.pop(task.id, None)
            paused_count += 1

        self._save_history()
        return paused_count

    async def resume_all(self) -> int:
        """Resume all paused downloads, re-queuing them respecting concurrency/sequential limits."""
        resumed_count = 0
        paused_tasks = [
            t for t in self._tasks.values()
            if t.status == "paused"
        ]
        await self._wait_stopped(*(t.id for t in paused_tasks))
        for task in paused_tasks:
            if task.status != "paused" or task.id not in self._tasks:
                continue
            task.status = "pending"
            task.error = ""
            task.speed_bps = 0.0
            task.eta_seconds = 0
            self._queue.append((task, *self._run_params_for(task)))
            resumed_count += 1

        self._update_queue_positions()
        self._save_history()
        asyncio.create_task(self._pump_queue())
        return resumed_count

    def remove_task(self, download_id: str) -> bool:
        """Remove an individual download task from history and queue without deleting the completed file."""
        task = self._tasks.get(download_id)
        if not task:
            return False
        is_completed = task.status == "completed"
        task.status = "cancelled"
        task.speed_bps = 0.0
        task.eta_seconds = 0
        self._running_task_ids.discard(download_id)
        # Purge from waiting queue
        self._queue = deque([entry for entry in self._queue if entry[0].id != download_id])
        self._update_queue_positions()
        for proc in self._processes.get(download_id, []):
            _safe_kill_process(proc)
        self._processes.pop(download_id, None)
        if not is_completed:
            self._cleanup_partial(task.file_path, task.id, task.output_dir)
        self._release_copy_index(task)
        self._tasks.pop(download_id, None)
        self._save_history()
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(self._pump_queue())
        except RuntimeError:
            pass
        return True

    def clear_completed(self, only_completed: bool = False) -> int:
        targets = ("completed",) if only_completed else ("completed", "failed", "cancelled")
        done = [
            tid for tid, t in self._tasks.items()
            if t.status in targets
        ]
        for tid in done:
            t = self._tasks.get(tid)
            if t and t.status in ("failed", "cancelled"):
                self._cleanup_partial(t.file_path, t.id, t.output_dir)
            self._tasks.pop(tid, None)
        self._save_history()
        return len(done)

    def clear_incomplete(self, include_pending: bool = False) -> int:
        """Clear all incomplete (failed, cancelled, paused) download tasks and purge their temporary files.
        If include_pending is True, also clears waiting queued tasks."""
        targets = ("failed", "cancelled", "paused")
        if include_pending:
            targets = ("failed", "cancelled", "paused", "pending")

        incomplete_ids = [
            tid for tid, t in self._tasks.items()
            if t.status in targets
        ]
        if not incomplete_ids:
            return 0

        purge_dirs: set[str] = set()
        t_root = download_temp_root(create=False)
        if t_root and os.path.isdir(t_root):
            purge_dirs.add(t_root)
            try:
                for entry in os.scandir(t_root):
                    if entry.is_dir():
                        purge_dirs.add(entry.path)
            except OSError:
                pass

        for tid in incomplete_ids:
            task = self._tasks.get(tid)
            if not task:
                continue
            task.status = "cancelled"
            task.speed_bps = 0.0
            task.eta_seconds = 0
            self._running_task_ids.discard(tid)
            for proc in self._processes.get(tid, []):
                _safe_kill_process(proc)
            self._processes.pop(tid, None)
            self._cleanup_partial(task.file_path, task.id, task.output_dir)
            if task.output_dir:
                purge_dirs.add(task.output_dir)
                st_dir = os.path.join(task.output_dir, ".savitar_temp")
                if os.path.isdir(st_dir):
                    purge_dirs.add(st_dir)
            self._release_copy_index(task)
            self._tasks.pop(tid, None)

        active_paths = {
            t.file_path for t in self._tasks.values()
            if t.status in ACTIVE_STATUSES and t.file_path
        }
        active_ids = {
            _safe_temp_task_id(t.id) for t in self._tasks.values()
            if t.status in ACTIVE_STATUSES or t.status == "pending"
        }
        for d in purge_dirs:
            if not d or not os.path.isdir(d):
                continue
            norm_d = os.path.normpath(d)
            base_d = os.path.basename(norm_d)
            in_temp_store = base_d == ".savitar_temp" or "temp_downloads" in norm_d.lower()
            if "temp_downloads" in norm_d.lower() and base_d != "temp_downloads" and base_d in active_ids:
                continue
            try:
                for entry in os.scandir(d):
                    if not entry.is_file():
                        continue
                    low = entry.name.lower()
                    is_temp = any(low.endswith(ext) for ext in (".part", ".ytdl", ".temp", ".aria2", ".part.meta.json", ".savitar_moving")) or bool(re.search(r"\.part-frag\d+", low))
                    if in_temp_store and not is_temp:
                        is_temp = bool(re.search(r"\.(?:f\d+(?:\.[^.]+)?|vtt|srt|ass|lrc|ttml|sbv)$", low))
                    if is_temp:
                        if any(act in entry.path for act in active_paths if act):
                            continue
                        try:
                            os.remove(entry.path)
                        except OSError:
                            pass
                if in_temp_store and base_d != "temp_downloads":
                    _cleanup_savitar_temp_if_empty(d)
            except OSError:
                pass

        self._queue = deque([entry for entry in self._queue if entry[0].id not in incomplete_ids])
        self._update_queue_positions()
        self._save_history()
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(self._pump_queue())
        except RuntimeError:
            pass
        return len(incomplete_ids)

    # ── Command construction ──────────────────────────────────────

    def _build_argv(
        self,
        task: DownloadTask,
        output_dir: str,
        cookies_browser: str,
        cookies_file: str,
        aria2c: Optional[str],
        ffmpeg: Optional[str],
        cdn_referer: str = "",
    ) -> list[str]:
        selector = task.format_id or "bestvideo+bestaudio/best"
        audio_mp3 = False
        if selector.startswith("mp3:"):
            audio_mp3 = True
            selector = selector[4:] or "bestaudio/best"
        elif selector in ("best", "max", "", "hls_stream", "dash_stream", "direct_stream", "hls_best", "preset"):
            selector = "bestvideo+bestaudio/best"
        elif task.needs_merge and "+" not in selector and not selector.startswith("bestaudio"):
            selector = f"{selector}+bestaudio[ext=m4a]/{selector}+bestaudio/{selector}/best"
        elif "height<=" in selector and "/best" in selector and "/best[height<=" not in selector:
            m = re.search(r"height<=(\d+)", selector)
            if m:
                h = m.group(1)
                selector = selector.replace("/best", f"/best[height<={h}]/best")

        argv = [*ytdlp_argv(), "--cache-dir", ytdlp_cache_dir(), *js_runtime_argv(), "-f", selector]
        argv += ["--format-sort", "res,vcodec:h264,acodec:m4a"]

        host = urlparse(task.video_url).hostname if task.video_url else ""
        platform = find_platform(host)
        if platform and platform.extractor_args:
            argv += ["--extractor-args", platform.extractor_args]

        # Standard Browser User-Agent (prefer real captured browser UA when present).
        # Do not override User-Agent for YouTube because YouTube's Innertube API validates client-specific UAs.
        from .stream_engine import sanitize_request_headers
        safe_req_headers = sanitize_request_headers(
            getattr(task, "request_headers", None),
            fallback_referer=cdn_referer or cdn_referer_for_host(task.video_url),
        )
        if not (platform and platform.id == "youtube"):
            ua = safe_req_headers.get("User-Agent") or "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"
            argv += ["--user-agent", ua]

        # Repeat downloads of the same video get " (1)", " (2)", … appended
        # after the name, so every save lands in its own file instead of
        # yt-dlp skipping with "has already been downloaded". copy_index is
        # fixed once per task, so retries keep the same target filename.
        quality_badge = _clean_quality_tag(task)
        quality_suffix = f" [{quality_badge}]" if quality_badge else ""
        copy_suffix = f" ({task.copy_index})" if task.copy_index > 0 else ""
        # A stream found by the browser extension has no page metadata for yt-dlp to read,
        # so its %(title)s would be the address's file name ("clip", "master").
        title_tpl = "%(title).180B"
        if (task.stream_type or "").lower() in ("direct", "hls", "dash"):
            own_title = _safe_title(task.title, "")
            if own_title:
                title_tpl = own_title.replace("%", "%%")
        if task.index > 0:
            # Dynamic padding: 2 digits for ≤99, 3 for ≤999, 4 for ≤9999
            batch_total = sum(1 for t in self._tasks.values() if t.batch_id and t.batch_id == task.batch_id)
            pad = max(2, len(str(max(task.index, batch_total))))
            filename_tpl = f"{task.index:0{pad}d} - {title_tpl}{quality_suffix}{copy_suffix}.%(ext)s"
        else:
            filename_tpl = f"{title_tpl}{quality_suffix}{copy_suffix}.%(ext)s"

        temp_dir = download_temp_dir(task.id, output_dir=task.output_dir)

        argv += [
            "--paths", f"home:{output_dir}",
            "--paths", f"temp:{temp_dir}",
            "--paths", f"subtitle:{temp_dir}",
            "--newline",
            "--progress",
            "--windows-filenames",
            "--no-playlist",
            "--no-warnings",
            "--no-check-formats",      # Skip redundant format checking — starts download instantly!
            "--no-write-comments",
            "--no-write-thumbnail",
            "--compat-options", "no-youtube-unavailable-videos",
            "--no-part",
            "--no-mtime",
            "--continue",              # resume partial downloads seamlessly
            "--socket-timeout", "15",
            # Kept modest on purpose: yt-dlp's internal retries are multiplied by
            # the fallback cascade in _run() and by the task-level retry, so a
            # large budget here is what turned a dead link into a 20-minute wait.
            "--retries", "3",
            "--fragment-retries", "5",
            "--retry-sleep", "linear=1::2",    # 1s, 3s, 5s… between retries
            "--file-access-retries", "10",
            "--concurrent-fragments", str(CONCURRENT_FRAGMENTS),
            "--write-subs",
            "--write-auto-subs",
            "--embed-subs",
            "--sub-langs", "en.*",
            "--progress-delta", "0.2", # Emit smooth progress updates every 200ms (5x/sec)
            # Rate below which yt-dlp assumes throttling and re-extracts. 100K
            # is above what a genuinely slow link can sustain, which made it
            # re-extract in a loop and never finish; 32K only trips on the real
            # YouTube throttle.
            "--throttled-rate", "32K",
            "--merge-output-format", "mp4",
            "-o", filename_tpl,
        ]

        if audio_mp3:
            argv += ["-x", "--audio-format", "mp3", "--audio-quality", "0"]

        if self.rate_limiter.speed_limit_kbps > 0:
            argv += ["--limit-rate", f"{self.rate_limiter.speed_limit_kbps}K"]

        if aria2c:
            # aria2c only gets plain progressive HTTP(S) streams. Fragmented
            # HLS/DASH stays on yt-dlp's native downloader: aria2c would fetch
            # each fragment as a separate job and report no useful progress,
            # while native + --concurrent-fragments is both faster and visible.
            #
            # Only these protocol keys exist: http, ftp, m3u8, dash, rtsp, rtmp,
            # mms. yt-dlp normalises the real protocol before the lookup, so
            # "http" also covers https and "m3u8" covers m3u8_native. Naming a
            # key it does not know (e.g. "https" or "m3u8_native") makes yt-dlp
            # read the *entire* argument as a downloader name and abort with
            # `No such external downloader "dash,m3u8,m3u8_native:native"`.
            aria2_limit = f" --max-download-limit={self.rate_limiter.speed_limit_kbps}K" if self.rate_limiter.speed_limit_kbps > 0 else ""
            argv += [
                "--downloader", f"http,ftp:{aria2c}",
                "--downloader", "dash,m3u8:native",
                "--downloader-args", (
                    f"aria2c:--max-connection-per-server={ARIA2_CONNECTIONS} "
                    f"--split={ARIA2_SPLIT} --min-split-size={ARIA2_MIN_SPLIT} "
                    "--summary-interval=1 --console-log-level=warn "
                    "--download-result=hide --show-console-readout=true "
                    "--file-allocation=none --retry-wait=2 --max-tries=5 "
                    "--connect-timeout=15 --timeout=30 "
                    f"--auto-file-renaming=false --allow-overwrite=true{aria2_limit}"
                ),
            ]

        if ffmpeg:
            argv += ["--ffmpeg-location", ffmpeg]

        if cookies_browser:
            argv += ["--cookies-from-browser", cookies_browser]
        if cookies_file and os.path.isfile(cookies_file):
            argv += ["--cookies", cookies_file]
        
        referer = safe_req_headers.get("Referer") or cdn_referer or cdn_referer_for_host(task.video_url)
        if referer:
            argv += ["--referer", referer]
        explicit_origin = safe_req_headers.get("Origin", "")
        if explicit_origin:
            argv += ["--add-header", f"Origin: {explicit_origin}"]
        elif referer:
            try:
                p_ref = urlparse(referer)
                if p_ref.scheme and p_ref.netloc:
                    argv += ["--add-header", f"Origin: {p_ref.scheme}://{p_ref.netloc}"]
            except Exception:
                pass
        for extra_hdr in ("Cookie", "Authorization", "Accept-Language"):
            hval = safe_req_headers.get(extra_hdr)
            if hval and not (platform and platform.id == "youtube"):
                argv += ["--add-header", f"{extra_hdr}: {hval}"]

        # Clean YouTube single-video URL if it's not a batch/playlist download
        target_url = task.video_url
        if "googlevideo.com" in target_url and getattr(task, "page_url", "") and "youtube" in task.page_url:
            target_url = task.page_url
        if not getattr(task, "playlist_id", None) and ("youtube.com" in target_url.lower() or "youtu.be" in target_url.lower()):
            try:
                p = urlparse(target_url)
                qs = parse_qs(p.query)
                if "v" in qs and qs["v"] and len(qs["v"][0]) == 11:
                    list_id = qs.get("list", [""])[0]
                    # Strip dynamic radio mixes or playlist query params for single video download
                    if not list_id or list_id.startswith("RD"):
                        target_url = f"https://www.youtube.com/watch?v={qs['v'][0]}"
            except Exception:
                pass

        argv += ["--", target_url]
        return argv

    # ── Core run ──────────────────────────────────────────────────

    async def _run(
        self,
        task: DownloadTask,
        output_dir: str,
        cookies_browser: str,
        cookies_file: str,
        cdn_referer: str = "",
    ):
        output_dir = output_dir or os.path.join(os.path.expanduser("~"), "Downloads")
        try:
            os.makedirs(output_dir, exist_ok=True)
        except OSError as exc:
            task.status = "failed"
            task.error = f"Cannot write to the download folder: {exc}"
            return

        try:
            task.error = ""

            # ffmpeg is only genuinely required when two streams have to be
            # merged or audio has to be transcoded. Everything else must not sit
            # behind a possible ~40 MB ffmpeg download, so ask for it without
            # waiting (timeout=0 = "use it if it is already installed").
            selector = task.format_id or ""
            is_photo = (getattr(task, "media_kind", "") == "image") or selector.startswith("photo:") or selector.startswith("photo_")
            # Direct streams are saved byte-for-byte by _download_direct below,
            # which never shells out to ffmpeg — including photos and the TikTok "mp3:"
            # case, where the CDN URL already points at an mp3.
            is_direct_only = selector in ("direct_stream", "mp3:direct_stream") or is_photo
            needs_ffmpeg = not is_direct_only and not is_photo and (
                task.needs_merge
                or "+" in selector
                or selector.startswith("mp3:")
            )
            if needs_ffmpeg:
                # If ffmpeg is already installed, proceed straight to downloading without delay
                ffmpeg = await ensure_ffmpeg(timeout=0)
                if not ffmpeg:
                    task.status = "preparing"
                    ffmpeg = await ensure_ffmpeg(timeout=FFMPEG_WAIT_S)
                if not ffmpeg:
                    task.status = "failed"
                    task.error = ("FFmpeg is needed to finish this download. "
                                  "Install it from Settings → Engine, or pick a "
                                  "single-file quality such as 720p.")
                    return
                task.status = "downloading"
            else:
                task.status = "downloading"
                ffmpeg = await ensure_ffmpeg(timeout=0)
            f_dir = ffmpeg_dir() if ffmpeg else None

            # Immediate Segmented Download:
            # If a direct media URL is already available for self-contained media (no separate merge needed),
            is_direct_media = (
                any(ext in (task.direct_url or "").lower() for ext in (".mp4", ".webm", ".m4v", ".mkv", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".wav"))
                or (task.direct_url and "tikwm.com" in task.direct_url.lower())
                or (task.direct_url and "twimg.com" in task.direct_url.lower())
                or (task.direct_url and (getattr(task, "stream_type", "") or "") == "direct")
            )
            # "Audio only" on a video file has to be converted, not saved byte-for-byte
            # under an .mp3 name.
            wants_conversion = (
                selector.startswith("mp3:")
                and selector != "mp3:direct_stream"
                and not urlparse(task.direct_url or "").path.lower().endswith(".mp3")
            )
            if (
                task.direct_url
                and not wants_conversion
                and not _is_manifest_url(task.direct_url)
                and (is_photo or (is_direct_media and (is_direct_only or (task.has_audio and not task.needs_merge))))
            ):
                logger.info(f"Triggering instant segmented download: {task.direct_url}")
                await self._download_direct(task, output_dir, cdn_referer=cdn_referer)

                if task.status == "completed":
                    return
                if task.status in ("cancelled", "paused"):
                    return
                if is_photo and task.status == "failed":
                    return

            plat = (task.platform or "").lower()
            url = (task.video_url or "").lower()
            is_yt = any(p in plat or p in url for p in ("youtube", "youtu.be", "googlevideo"))
            is_strict_cdn = any(
                p in plat or p in url
                for p in (
                    "facebook", "fb.watch", "fb.com",
                    "instagram",
                    "tiktok",
                    "twitter",
                    "reddit",
                )
            ) or _is_twitter_url(task.video_url)

            # Universal Stream Engine (v1.2.0): fast 16-thread Chrome-TLS HLS engine
            # for disguised/header-locked/AES-128/fake-PNG-padded streams.
            tried_stream_engine = False
            is_universal_hls = (
                not is_photo
                and not is_yt
                and not is_strict_cdn
                and (
                    (getattr(task, "stream_type", "") or "").lower() in ("hls", "m3u8")
                    or ("#EXTM3U" in (getattr(task, "manifest_body", "") or ""))
                    or (_is_manifest_url(task.video_url) and ".mpd" not in url and bool(getattr(task, "request_headers", None)))
                )
            )
            if is_universal_hls:
                tried_stream_engine = True
                ok_se, fatal_se = await self._download_via_stream_engine(task, output_dir, cdn_referer=cdn_referer)
                if ok_se or fatal_se or task.status in ("completed", "cancelled", "paused"):
                    return
                logger.info(f"UniversalStreamEngine fallback to yt-dlp for {task.video_url}: {task.error}")
                task.error = ""
                task.progress = 0.0
                task.downloaded_bytes = 0
                task.total_bytes = 0
                task.speed_bps = 0.0
                task.eta_seconds = 0
                task.status = "downloading"

            aria2c = None if is_strict_cdn else aria2c_path()
            # Run YouTube primary pass unauthenticated first (~3.1s start vs 12s+ cookie sync);
            # retry with cookies below only if unauthenticated fails (e.g. age-gated/private).
            primary_c_browser = "" if is_yt else cookies_browser
            primary_c_file = "" if is_yt else cookies_file

            await self._download(
                task, output_dir, primary_c_browser, primary_c_file,
                aria2c=aria2c,
                ffmpeg=f_dir,
                cdn_referer=cdn_referer,
            )
            # If external downloader was attempted and failed, retry with native yt-dlp
            if task.status == "failed" and aria2c:
                logger.info(
                    f"Download failed via external downloader ({task.error}). "
                    "Retrying with yt-dlp native downloader."
                )
                task.error = ""
                await self._download(
                    task, output_dir, primary_c_browser, primary_c_file,
                    aria2c=None,
                    ffmpeg=f_dir,
                    cdn_referer=cdn_referer,
                )
            # If YouTube unauthenticated failed and cookies exist, retry authenticated
            if task.status == "failed" and is_yt and (cookies_file or cookies_browser):
                logger.info(f"YouTube unauthenticated download failed ({task.error}). Retrying with cookies.")
                task.error = ""
                await self._download(
                    task, output_dir, cookies_browser, cookies_file,
                    aria2c=aria2c,
                    ffmpeg=f_dir,
                    cdn_referer=cdn_referer,
                )

            # Direct-stream fallback only for self-contained media. A merged
            # (video+audio) selection has no single URL with both tracks, so
            # falling back there would save a muted video-only stream.
            if (
                task.status == "failed"
                and task.direct_url
                and not _is_manifest_url(task.direct_url)
                and not wants_conversion
                and task.has_audio
                and not task.needs_merge
            ):
                logger.info(f"Primary download failed ({task.error}). Attempting direct media stream fallback: {task.direct_url}")
                await self._download_direct(task, output_dir, cdn_referer=cdn_referer)


            # If yt-dlp failed on an HLS stream and we haven't tried UniversalStreamEngine yet,
            # try UniversalStreamEngine (handles Chrome TLS, fake-PNG TS padding & disguised extensions).
            if (
                task.status == "failed"
                and not tried_stream_engine
                and not is_photo
                and not is_yt
                and (_is_manifest_url(task.video_url) or (getattr(task, "stream_type", "") or "").lower() in ("hls", "m3u8"))
                and ".mpd" not in url
            ):
                logger.info(f"yt-dlp failed on HLS ({task.error}). Falling back to UniversalStreamEngine.")
                task.error = ""
                task.status = "downloading"
                ok_se, fatal_se = await self._download_via_stream_engine(task, output_dir, cdn_referer=cdn_referer)
                if ok_se or fatal_se or task.status in ("completed", "cancelled", "paused"):
                    return

            # A fatal error (private video, dead link, unsupported URL, no disk
            # space…) will fail identically on every remaining path, so report
            # it now instead of spending minutes proving it three more times.
            if task.status == "failed" and self._is_fatal(task.error):
                return

            # If task failed and page_url is known and different from video_url,
            # fallback to running yt-dlp against the origin page URL
            target_page = getattr(task, "page_url", "")
            if (
                task.status == "failed"
                and target_page
                and target_page != task.video_url
                and not self._is_fatal(task.error)
            ):
                logger.info(f"Stream download failed ({task.error}). Attempting fallback with page URL: {target_page}")
                task.video_url = target_page
                task.error = ""
                task.status = "downloading"
                task.progress = 0.0
                task.downloaded_bytes = 0
                await self._download(
                    task, output_dir, cookies_browser, cookies_file,
                    aria2c=None,
                    ffmpeg=f_dir,
                    cdn_referer=cdn_referer or target_page,
                )

            # ── Final yt-dlp re-extract retry ─────────────────────────────────
            # Only for non-merge (self-contained) formats — merged formats like
            # YouTube 1440p/1080p are handled correctly by yt-dlp with its own
            # format selector and do NOT need re-extraction.
            target_extract_url = getattr(task, "page_url", "") or task.video_url
            if (
                task.status == "failed"
                and target_extract_url
                and not task.needs_merge
                and not self._is_fatal(task.error)
            ):
                logger.info(f"All attempts failed. Attempting full re-extract retry for: {target_extract_url}")
                try:
                    from .extractor import extract as _re_extract_main
                    fresh_result = await _re_extract_main(target_extract_url)
                    if fresh_result and fresh_result.formats:
                        # Update direct_url with freshly extracted URL
                        for fmt in fresh_result.formats:
                            if getattr(fmt, "format_id", "") == task.format_id and getattr(fmt, "url", ""):
                                task.direct_url = fmt.url
                                break
                        # Reset task state and run yt-dlp one more time
                        task.error = ""
                        task.progress = 0.0
                        task.downloaded_bytes = 0
                        task.total_bytes = 0
                        await self._download(
                            task, output_dir, cookies_browser, cookies_file,
                            aria2c=None,
                            ffmpeg=f_dir,
                            cdn_referer=cdn_referer,
                        )
                except Exception as re_err:
                    logger.debug(f"Final re-extract retry failed: {re_err}")
        except Exception as exc:
            if task.status not in ("cancelled", "completed", "paused"):
                if task.direct_url and task.has_audio and not task.needs_merge:
                    try:
                        logger.info(f"Primary download raised ({exc}). Attempting direct media stream fallback: {task.direct_url}")
                        await self._download_direct(task, output_dir, cdn_referer=cdn_referer)
                        return
                    except Exception as direct_exc:
                        logger.warning(f"Direct stream download also failed: {direct_exc}")
                task.status = "failed"
                task.error = str(exc)
            # Partial files (.part, .aria2, .part.meta.json) are kept on disk
            # so automatic and manual retries resume without wasting bandwidth.
        finally:
            self._processes.pop(task.id, None)

    async def _download_via_stream_engine(
        self,
        task: DownloadTask,
        output_dir: str,
        cdn_referer: str = "",
    ) -> tuple[bool, bool]:
        """Download HLS / disguised stream using UniversalStreamEngine (Chrome TLS + AES-128 + 0x47 strip).

        Returns ``(succeeded, is_fatal)``.
        """
        from .stream_engine import (
            DRMProtectedError,
            LiveStreamError,
            RestrictedContentError,
            StreamCancelledError,
            StreamEngineError,
            UniversalStreamEngine,
            UnsafeURLError,
        )

        ffmpeg = await ensure_ffmpeg(timeout=0)
        if not ffmpeg:
            task.status = "preparing"
            ffmpeg = await ensure_ffmpeg(timeout=FFMPEG_WAIT_S)
        if not ffmpeg:
            task.status = "failed"
            task.error = "FFmpeg is required to finalize HLS stream downloads."
            return False, True

        task.status = "downloading"
        task.engine = "stream_engine"
        task.error = ""

        selector = task.format_id or ""
        audio_only = selector.startswith("mp3:") or (
            bool(task.format_label) and "mp3" in task.format_label.lower()
        )
        ext = "mp3" if audio_only else "mp4"

        target_height = 0
        for candidate_str in (task.quality or "", task.format_label or "", selector):
            m = re.search(r"(\d{3,4})p\b|height<=(\d{3,4})", candidate_str, re.IGNORECASE)
            if m:
                target_height = int(m.group(1) or m.group(2))
                break

        safe_title = _safe_title(task.title, "video")
        quality_badge = _clean_quality_tag(task)
        quality_suffix = f" [{quality_badge}]" if quality_badge else ""
        number = f"{task.index:02d} - " if task.index > 0 else ""
        dest_path = self._unique_path(task, output_dir, f"{number}{safe_title}{quality_suffix}", ext)
        temp_dir = download_temp_dir(task.id, output_dir=task.output_dir)

        def _on_progress(downloaded: int, total: int, speed_bps: float, eta_s: float, pct: float, seg_done: int, seg_total: int) -> None:
            task.downloaded_bytes = downloaded
            if total > 0:
                task.total_bytes = total
            task.progress = min(99.5, float(pct))
            task.speed_bps = float(speed_bps)
            task.eta_seconds = max(0, int(eta_s))

        def _is_cancelled() -> bool:
            return task.status in ("cancelled", "paused")

        # Clear obvious site-logo thumbnails up front so the user never sees a website logo;
        # extract a real video frame live from an early segment (~1s into download)!
        want_live_thumb = (
            not audio_only
            and getattr(task, "media_kind", "") != "image"
            and (not task.thumbnail or _looks_like_site_logo(task.thumbnail))
        )
        if want_live_thumb and task.thumbnail and _looks_like_site_logo(task.thumbnail):
            task.thumbnail = ""

        def _on_first_segment(sample_bytes: bytes, is_fmp4: bool) -> None:
            if not want_live_thumb or not sample_bytes:
                return
            try:
                asyncio.create_task(self._generate_thumbnail_from_bytes(task, sample_bytes, is_fmp4=is_fmp4))
            except Exception:
                pass

        engine = UniversalStreamEngine(concurrency=CONCURRENT_FRAGMENTS, rate_limiter=self.rate_limiter)
        try:
            res = await engine.download_hls(
                url=task.video_url,
                output_path=dest_path,
                temp_dir=temp_dir,
                request_headers=getattr(task, "request_headers", None),
                fallback_referer=cdn_referer or getattr(task, "page_url", ""),
                manifest_body=getattr(task, "manifest_body", ""),
                target_height=target_height,
                variant_url=getattr(task, "variant_url", ""),
                audio_only=audio_only,
                on_progress=_on_progress,
                cancel_check=_is_cancelled,
                on_first_segment=_on_first_segment,
            )
            file_sz = int(res.get("file_size", 0) or 0)
            task.file_path = res.get("file_path", dest_path)
            task.downloaded_bytes = file_sz or task.downloaded_bytes
            task.total_bytes = file_sz or task.total_bytes
            task.progress = 100.0
            task.speed_bps = 0.0
            task.eta_seconds = 0
            task.status = "completed"
            self._save_history()
            if (not task.thumbnail or _looks_like_site_logo(task.thumbnail)) and getattr(task, "media_kind", "") != "image":
                asyncio.create_task(self._generate_and_set_thumbnail(task))
            if getattr(task, "subtitles", None):
                asyncio.create_task(self._download_and_save_subtitles(task, cdn_referer=cdn_referer))
            return True, False
        except StreamCancelledError:
            if task.status not in ("cancelled", "paused"):
                task.status = "cancelled"
            task.speed_bps = 0.0
            task.eta_seconds = 0
            self._save_history()
            return False, True
        except (DRMProtectedError, LiveStreamError, RestrictedContentError, UnsafeURLError) as exc:
            task.status = "failed"
            task.error = str(exc)
            self._save_history()
            return False, True
        except StreamEngineError as exc:
            task.status = "failed"
            task.error = str(exc)
            return False, False
        except Exception as exc:
            task.status = "failed"
            task.error = str(exc)
            return False, False
        finally:
            # Pause and cancel keep the finished segments, so Resume / Retry continues from there
            if task.status not in ("paused", "cancelled"):
                shutil.rmtree(temp_dir, ignore_errors=True)
                _cleanup_savitar_temp_if_empty(task.output_dir)

    async def _download_direct(
        self,
        task: DownloadTask,
        output_dir: str,
        cdn_referer: str = "",
    ):
        """Accelerated direct media stream download using SegmentedDownloader with multi-strategy header fallback."""
        task.status = "downloading"
        task.engine = "direct"
        task.error = ""
        selector = task.format_id or ""
        is_photo = (getattr(task, "media_kind", "") == "image") or selector.startswith("photo:") or selector.startswith("photo_")
        ext = "mp4"
        if is_photo:
            custom_ext = (getattr(task, "format_ext", "") or "").lower().lstrip(".")
            if custom_ext:
                ext = custom_ext
            else:
                u = (task.direct_url or "").lower()
                for img_ext in ("png", "webp", "avif", "gif", "jpeg", "jpg"):
                    if f".{img_ext}" in u or f"format={img_ext}" in u:
                        ext = "jpg" if img_ext == "jpeg" else img_ext
                        break
                else:
                    ext = "jpg"
        elif task.format_label and "mp3" in task.format_label.lower():
            ext = "mp3"
        elif task.format_id and "mp3" in task.format_id.lower():
            ext = "mp3"
        else:
            url_ext = os.path.splitext(urlparse(task.direct_url or "").path)[1].lower().lstrip(".")
            for candidate in ((getattr(task, "format_ext", "") or "").lower().lstrip("."), url_ext):
                if candidate in _MEDIA_FILE_EXTS:
                    ext = candidate
                    break

        safe_title = _safe_title(task.title, "media")
        quality_badge = _clean_quality_tag(task)
        quality_suffix = f" [{quality_badge}]" if quality_badge else ""
        # Same naming rule as the yt-dlp path: repeat saves get " (1)", " (2)"…
        number = f"{task.index:02d} - " if task.index > 0 else ""
        dest_path = self._unique_path(task, output_dir, f"{number}{safe_title}{quality_suffix}", ext)
        task.file_path = dest_path

        # Multi-strategy headers to bypass CDN hotlinking / 403 blocks across different CDNs
        stream_is_tikwm = "tikwm.com" in (task.direct_url or "").lower()
        d_lower = (task.direct_url or "").lower()
        v_lower = (task.video_url or "").lower()
        if stream_is_tikwm:
            ref = "https://www.tikwm.com/"
        elif _is_twitter_url(d_lower) or _is_twitter_url(v_lower):
            ref = "https://twitter.com/"
        elif "pinimg.com" in d_lower or "pinterest.com" in v_lower:
            ref = "https://www.pinterest.com/"
        elif "cdninstagram.com" in d_lower or "instagram.com" in v_lower:
            ref = "https://www.instagram.com/"
        elif "reddit" in v_lower or "redd.it" in d_lower:
            ref = "https://www.reddit.com/"
        else:
            ref = cdn_referer or ("https://www.tiktok.com/" if "tiktok" in v_lower else "")

        accept_hdr = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8" if getattr(task, "media_kind", "") == "image" else "*/*"

        stream_origin = ""
        try:
            parsed_u = urlparse(task.direct_url or "")
            if parsed_u.netloc:
                stream_origin = f"{parsed_u.scheme}://{parsed_u.netloc}/"
        except Exception:
            pass

        header_strategies = []
        raw_req_headers = getattr(task, "request_headers", None)
        if isinstance(raw_req_headers, dict) and raw_req_headers:
            try:
                from .stream_engine import sanitize_request_headers
                captured_hdrs = sanitize_request_headers(raw_req_headers)
                if captured_hdrs:
                    if "User-Agent" not in captured_hdrs:
                        captured_hdrs["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                    if "Accept" not in captured_hdrs:
                        captured_hdrs["Accept"] = accept_hdr
                    header_strategies.append(captured_hdrs)
            except Exception:
                pass

        header_strategies.extend([
            # Strategy 1: Desktop Browser with Referer (most reliable across TikTok, TikWM, Instagram, Twitter CDN)
            {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "Referer": ref,
                "Accept": accept_hdr,
            },
            # Strategy 2: Stream Domain Origin (bypasses CDNs that reject external site referers)
            {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "Referer": stream_origin or ref,
                "Origin": stream_origin.rstrip("/") if stream_origin else "",
                "Accept": accept_hdr,
            },
            # Strategy 3: Clean Desktop Browser without Referer
            {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "Accept": accept_hdr,
            },
            # Strategy 4: Mobile App UA
            {
                "User-Agent": "okhttp/3.14.9",
                "Accept": "*/*",
            },
        ])

        async def _try_download(url: str) -> bool:
            for headers in header_strategies:
                if task.status in ("cancelled", "paused"):
                    return False

                def _progress_cb(downloaded: int, total: int, speed: float, eta: int):
                    task.downloaded_bytes = downloaded
                    if total > 0:
                        task.total_bytes = total
                        task.progress = min(99.0, (downloaded / total) * 100.0)
                    task.speed_bps = speed
                    task.eta_seconds = eta

                downloader = SegmentedDownloader(
                    url=url,
                    dest_path=dest_path,
                    headers=headers,
                    max_connections=16,
                    rate_limiter=self.rate_limiter,
                    on_progress=_progress_cb,
                    is_cancelled=lambda: task.status == "cancelled",
                    is_paused=lambda: task.status == "paused",
                    temp_dir=download_temp_dir(task.id, output_dir=task.output_dir),
                )

                try:
                    success = await downloader.download()
                    if success and os.path.isfile(dest_path):
                        file_sz = os.path.getsize(dest_path)
                        # Reject HTML/XML error pages or empty text responses masquerading as video
                        if not is_photo and file_sz < 5 * 1024 * 1024:
                            try:
                                with open(dest_path, "rb") as probe_f:
                                    head_bytes = probe_f.read(1024).lower()
                                is_corrupt_text = any(
                                    marker in head_bytes
                                    for marker in (
                                        b"<!doctype html",
                                        b"<html",
                                        b"<head",
                                        b"<body",
                                        b"<?xml",
                                        b"<error",
                                        b'{"error"',
                                        b'{"message"',
                                        b"userprojectaccountproblem",
                                        b"accessdenied",
                                    )
                                )
                                if is_corrupt_text:
                                    logger.warning(f"Direct stream download returned text/XML/HTML error page ({file_sz} bytes), not video. Removing corrupt file: {dest_path}")
                                    try:
                                        os.remove(dest_path)
                                    except Exception:
                                        pass
                                    continue
                            except Exception as probe_err:
                                logger.debug(f"Direct stream file probe error: {probe_err}")
                        task.status = "completed"
                        task.progress = 100.0
                        task.speed_bps = 0.0
                        task.eta_seconds = 0
                        task.total_bytes = file_sz
                        task.downloaded_bytes = task.total_bytes
                        self._cleanup_completed_temp_leftovers(task, output_dir)
                        if not task.thumbnail and getattr(task, "media_kind", "") != "image":
                            asyncio.create_task(self._generate_and_set_thumbnail(task))
                        if getattr(task, "subtitles", None):
                            asyncio.create_task(self._download_and_save_subtitles(task, cdn_referer=cdn_referer))
                        return True
                except Exception as e:
                    logger.debug(f"Direct stream download strategy error: {e}")

                if task.status in ("cancelled", "paused"):
                    return False

            return False

        # Attempt 1: primary direct URL with header strategies
        if task.direct_url and await _try_download(task.direct_url):
            return

        if task.status in ("cancelled", "paused"):
            return

        # Attempt 2: Fresh TikTok stream fetch if applicable
        if "tiktok" in (task.platform or "").lower() or "tiktok" in (task.video_url or "").lower():
            try:
                from .gateways.tiktok_adapter import tiktok_adapter
                fresh = await tiktok_adapter.extract(task.video_url)
                if fresh and fresh.formats and fresh.formats[0].url:
                    fresh_url = fresh.formats[0].url
                    task.direct_url = fresh_url
                    if await _try_download(fresh_url):
                        return
            except Exception as re_exc:
                logger.debug(f"Fresh TikTok stream fetch failed: {re_exc}")

        if task.status in ("cancelled", "paused"):
            return

        # Attempt 3: Universal re-extract fallback
        try:
            target_re_extract = getattr(task, "page_url", "") or task.video_url
            logger.info(f"Direct URL exhausted. Re-extracting fresh URL for: {target_re_extract}")
            from .extractor import extract as _re_extract
            fresh_result = await _re_extract(target_re_extract)
            fresh_url = ""
            if fresh_result and fresh_result.formats:
                for fmt in fresh_result.formats:
                    if getattr(fmt, "format_id", "") == task.format_id and getattr(fmt, "url", ""):
                        fresh_url = fmt.url
                        break
                if not fresh_url:
                    candidates = [
                        fmt for fmt in fresh_result.formats
                        if (getattr(fmt, "has_audio", True) and not getattr(fmt, "needs_merge", False) and getattr(fmt, "url", ""))
                        and (is_photo or (getattr(fmt, "media_kind", "") != "image" and not (fmt.url or "").lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico"))))
                    ]
                    if candidates:
                        fresh_url = candidates[0].url
                if not fresh_url and fresh_result.formats:
                    candidates = [
                        fmt for fmt in fresh_result.formats
                        if (is_photo or (getattr(fmt, "media_kind", "") != "image" and not (fmt.url or "").lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico"))))
                        and getattr(fmt, "url", "")
                    ]
                    if candidates:
                        fresh_url = candidates[0].url

            if fresh_url:
                task.direct_url = fresh_url
                if await _try_download(fresh_url):
                    return
        except Exception as reex_err:
            logger.debug(f"Re-extract fallback failed: {reex_err}")

        if task.status in ("cancelled", "paused", "completed"):
            return
        task.status = "failed"
        task.speed_bps = 0.0
        task.eta_seconds = 0
        task.error = "Could not download direct media stream. The media link may have expired."

    # yt-dlp: "[download]  42.1% of  12.34MiB at  3.21MiB/s ETA 00:03" or "100% of 15.20MiB in 00:04 at 3.50MiB/s"
    _GENERIC_PROG = re.compile(
        r"\[download\]\s+(?P<dl>[0-9.]+)(?P<dl_u>[KMGT]iB|[KMGT]B|B)\s+at\s+(?P<spd>[0-9.]+)(?P<spd_u>[KMGT]iB|[KMGT]B|B)/s"
    )
    _FRAG_PROG = re.compile(
        r"\[download\]\s+(?:(?P<dl>[0-9.]+)(?P<dl_u>[KMGT]iB|[KMGT]B|B)\s+at\s+(?P<spd>[0-9.]+)(?P<spd_u>[KMGT]iB|[KMGT]B|B)/s)?.*?\b(?:frag(?:ment)?\s+(?P<f_cur>\d+)\s*/\s*(?P<f_tot>\d+)|chunk\s+(?P<c_cur>\d+)\s+of\s+(?P<c_tot>\d+))"
    )

    _YT_PROG = re.compile(
        r"\[download\]\s+(?P<pct>[0-9.]+)%\s+of\s+~?\s*(?P<size>[0-9.]+)(?P<sz_u>[KMGT]iB|[KMGT]B|B)"
        r"(?:\s+(?:at|in)\s+(?:[0-9:]+\s+at\s+)?(?P<spd>[0-9.]+)(?P<spd_u>[KMGT]iB|[KMGT]B|B)/s)?"
        r"(?:\s+ETA\s+(?P<eta>[0-9:]+))?"
    )
    # aria2c readout: "[#1a2b3c 3.5MiB/45MiB(7%) CN:16 DL:4.2MiB ETA:9s]"
    _ARIA_PROG = re.compile(
        r"\[#(?P<gid>\w+)\s+(?P<dl>[0-9.]+)(?P<dl_u>[KMGT]iB|[KMGT]B|B)/(?P<tot>[0-9.]+)(?P<tot_u>[KMGT]iB|[KMGT]B|B)"
        r"\((?P<pct>[0-9]+)%\).*?DL:(?P<spd>[0-9.]+)(?P<spd_u>[KMGT]iB|[KMGT]B|B)(?:/s)?"
        r"(?:.*?ETA:(?P<eta>[0-9dhms]+))?"
    )
    _DEST = re.compile(r"\[download\] Destination: (?P<path>.+)")
    _ALREADY = re.compile(r"\[download\] (?P<path>.+) has already been downloaded")
    _MERGE = re.compile(r'\[Merger\] Merging formats into "(?P<path>.+)"')
    _MOVE = re.compile(r'\[MoveFiles\] Moving file ".*?" to "(?P<path>.+)"')
    _EXTRACT = re.compile(r"\[ExtractAudio\] Destination: (?P<path>.+)")
    _SELECTED = re.compile(r"Downloading \d+ format\(s\): (?P<ids>\S+)")
    _AUX_DEST = re.compile(r"\[info\] (?:Writing video subtitles|Downloading video thumbnail).*?to:\s*(?P<path>.+)")

    async def _download(
        self,
        task: DownloadTask,
        output_dir: str,
        cookies_browser: str,
        cookies_file: str,
        aria2c: Optional[str],
        ffmpeg: Optional[str],
        cdn_referer: str = "",
        use_info_cache: bool = True,
    ):
        task.status = "downloading"
        task.engine = "aria2c" if aria2c else "ytdlp"
        argv = self._build_argv(
            task, output_dir, cookies_browser, cookies_file, aria2c, ffmpeg,
            cdn_referer=cdn_referer,
        )

        used_cached_json = False
        if use_info_cache and not cookies_browser and not cookies_file and not getattr(task, "playlist_id", None):
            try:
                from .extractor import get_cached_info_json
                info_json = get_cached_info_json(task.video_url)
                if info_json and os.path.isfile(info_json) and len(argv) >= 2 and argv[-2] == "--":
                    argv = argv[:-2] + ["--load-info-json", info_json]
                    used_cached_json = True
            except Exception:
                pass

        temp_dir = download_temp_dir(task.id, output_dir=task.output_dir)
        env = dict(os.environ)
        app_bin = str((app_dir() / "bin").resolve())
        ffmpeg_dir_path = os.path.dirname(ffmpeg) if (ffmpeg and os.path.isfile(ffmpeg)) else (ffmpeg if (ffmpeg and os.path.isdir(ffmpeg)) else "")
        bin_paths = [p for p in [app_bin, ffmpeg_dir_path] if p and os.path.isdir(p)]
        if bin_paths:
            env["PATH"] = os.pathsep.join(bin_paths) + os.pathsep + env.get("PATH", "")

        proc = await asyncio.create_subprocess_exec(
            *argv,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            cwd=temp_dir,
            env=env,
            **popen_kwargs(),
        )
        self._processes.setdefault(task.id, []).append(proc)

        # Shared with the watchdog: "last" is bumped on every byte of output.
        io_state: dict = {"last": asyncio.get_running_loop().time(), "stalled": 0}
        watchdog = asyncio.create_task(self._stall_watchdog(proc, task, io_state))

        tail: deque[str] = deque(maxlen=60)
        streams = 2 if ("+" in (task.format_id or "")) else 1  # how many files this format needs
        stream_index = -1  # index of the file currently downloading
        in_auxiliary_download = False
        last_aria_gid = ""
        # Per-stream (downloaded, total).
        sizes: dict[int, tuple[int, int]] = {}

        def _update_speed(new_speed: float) -> None:
            if new_speed > 0:
                if task.speed_bps <= 0:
                    task.speed_bps = new_speed
                else:
                    task.speed_bps = (0.65 * task.speed_bps) + (0.35 * new_speed)

        def record(dl: int, total: int, pct_override: Optional[float] = None) -> None:
            idx = max(stream_index, 0)
            prev_dl, prev_tot = sizes.get(idx, (0, 0))
            eff_tot = total if total > 0 else prev_tot
            eff_dl = max(dl, prev_dl) if eff_tot == prev_tot else dl
            sizes[idx] = (eff_dl, eff_tot)
            task.downloaded_bytes = sum(d for d, _ in sizes.values())

            known_total = sum(t for _, t in sizes.values())
            v_tot = sizes.get(0, (0, 0))[1]
            a_tot = sizes.get(1, (0, 0))[1]

            if streams == 2:
                if v_tot > 0 and a_tot > 0:
                    task.total_bytes = v_tot + a_tot
                elif v_tot > 0:
                    dur = getattr(task, "duration", 0) or 0
                    est_audio = int(dur * 16000) if dur > 0 else int(v_tot * 0.08)
                    est_total = v_tot + max(est_audio, int(v_tot * 0.08))
                    exp = getattr(task, "expected_bytes", 0)
                    task.total_bytes = exp if (exp > v_tot and exp < v_tot * 1.5) else est_total
                elif known_total > 0:
                    task.total_bytes = known_total
                else:
                    exp = getattr(task, "expected_bytes", 0)
                    if exp > 0:
                        task.total_bytes = exp
            elif known_total > 0:
                task.total_bytes = known_total
            else:
                exp = getattr(task, "expected_bytes", 0)
                if exp > 0:
                    task.total_bytes = exp

            if task.total_bytes > 0:
                calc_pct = (task.downloaded_bytes / task.total_bytes) * 99.0
                task.progress = max(task.progress, min(99.0, max(0.0, calc_pct)))
            elif pct_override is not None:
                if streams == 2:
                    scaled = (pct_override * 0.90) if idx == 0 else (90.0 + pct_override * 0.09)
                    task.progress = max(task.progress, min(99.0, max(0.0, scaled)))
                else:
                    task.progress = max(task.progress, min(99.0, max(0.0, pct_override * 0.99)))

        async for line in self._lines(proc, task, io_state):
            if not line:
                continue
            tail.append(line)

            m = self._SELECTED.search(line)
            if m:
                streams = max(1, len(m.group("ids").split("+")))
                in_auxiliary_download = False
                continue

            if self._AUX_DEST.search(line):
                in_auxiliary_download = True
                continue

            m = self._DEST.search(line) or self._ALREADY.search(line)
            if m:
                path = m.group("path").strip()
                is_sub = path.lower().endswith(('.vtt', '.srt', '.ass', '.lrc', '.sub', '.json', '.jpg', '.png', '.webp'))
                if is_sub:
                    in_auxiliary_download = True
                    continue

                in_auxiliary_download = False
                # If moving to the next media stream, ensure previous stream was recorded at full
                if stream_index >= 0 and stream_index in sizes:
                    prev_dl, prev_tot = sizes[stream_index]
                    if prev_tot > 0:
                        sizes[stream_index] = (prev_tot, prev_tot)
                stream_index += 1
                last_aria_gid = ""
                if streams == 1 or stream_index == 0:
                    task.file_path = path
                if (task.title or "").strip().lower() in ("", "youtube", "youtube video", "video", "web video", "video download", "watch"):
                    stem = re.sub(r"(\.f\d+)?\.[a-zA-Z0-9]{2,4}$", "", os.path.basename(path))
                    stem = re.sub(r"\s*\[[^\]]+\](\s*\(\d+\))?$", "", stem).strip()
                    if stem and stem.lower() not in ("youtube", "video", "web video"):
                        task.title = stem
                        self._save_history()
                continue

            m = self._MOVE.search(line) or self._MERGE.search(line) or self._EXTRACT.search(line)
            if m:
                in_auxiliary_download = False
                cand_path = m.group("path").strip().strip('"')
                if not cand_path.lower().endswith(('.vtt', '.srt', '.ass', '.lrc', '.sub', '.json', '.jpg', '.png', '.webp')):
                    task.file_path = cand_path
                    if (task.title or "").strip().lower() in ("", "youtube", "youtube video", "video", "web video", "video download", "watch"):
                        stem = re.sub(r"(\.f\d+)?\.[a-zA-Z0-9]{2,4}$", "", os.path.basename(cand_path))
                        stem = re.sub(r"\s*\[[^\]]+\](\s*\(\d+\))?$", "", stem).strip()
                        if stem and stem.lower() not in ("youtube", "video", "web video"):
                            task.title = stem
                task.status = "merging"
                task.progress = 99.0
                task.speed_bps = 0.0
                task.eta_seconds = 0
                if task.total_bytes > 0:
                    task.downloaded_bytes = task.total_bytes
                continue

            if "[Merger]" in line or "[ExtractAudio]" in line or "[FixupM3u8]" in line:
                in_auxiliary_download = False
                task.status = "merging"
                task.progress = 99.0
                task.speed_bps = 0.0
                task.eta_seconds = 0
                if task.total_bytes > 0:
                    task.downloaded_bytes = task.total_bytes
                continue

            if in_auxiliary_download:
                continue

            m = self._YT_PROG.search(line)
            if m:
                pct = float(m.group("pct"))
                total = _bytes_from_value(m.group("size"), m.group("sz_u"))
                dl_bytes = int(total * pct / 100)
                record(dl_bytes, total, pct_override=pct)
                if m.group("spd"):
                    _update_speed(float(_bytes_from_value(m.group("spd"), m.group("spd_u"))))
                if m.group("eta"):
                    task.eta_seconds = _seconds_from_eta(m.group("eta"))
                if task.status == "merging":
                    task.status = "downloading"
                continue

            m = self._ARIA_PROG.search(line)
            if m:
                gid = m.group("gid") or ""
                dl = _bytes_from_value(m.group("dl"), m.group("dl_u"))
                total = _bytes_from_value(m.group("tot"), m.group("tot_u"))
                pct = float(m.group("pct"))
                # Ignore tiny <150 KB auxiliary transfers if stream_index hasn't started yet
                if stream_index < 0 and total > 0 and total < 150 * 1024 and streams == 2:
                    continue
                if last_aria_gid and gid and gid != last_aria_gid:
                    cur_idx = max(stream_index, 0)
                    prev_dl, prev_tot = sizes.get(cur_idx, (0, 0))
                    if prev_tot > 0 and cur_idx + 1 < streams:
                        sizes[cur_idx] = (prev_tot, prev_tot)
                        stream_index = cur_idx + 1
                if gid:
                    last_aria_gid = gid
                record(dl, total, pct_override=pct)
                if m.group("spd"):
                    _update_speed(float(_bytes_from_value(m.group("spd"), m.group("spd_u"))))
                if m.group("eta"):
                    task.eta_seconds = _parse_aria2_eta(m.group("eta") or "")
                if task.status == "merging":
                    task.status = "downloading"
                continue

            m = self._FRAG_PROG.search(line)
            if m:
                dl_bytes = _bytes_from_value(m.group("dl"), m.group("dl_u")) if m.group("dl") else task.downloaded_bytes
                cur_f = int(m.group("f_cur") or m.group("c_cur") or 0)
                tot_f = int(m.group("f_tot") or m.group("c_tot") or 0)
                frag_pct = (cur_f / tot_f * 100.0) if (tot_f > 0 and cur_f >= 0) else None
                est_total = int(dl_bytes * tot_f / cur_f) if (cur_f >= 2 and tot_f >= cur_f and dl_bytes > 0) else 0
                record(dl_bytes, est_total, pct_override=frag_pct)
                if m.group("spd"):
                    _update_speed(float(_bytes_from_value(m.group("spd"), m.group("spd_u"))))
                if task.status == "merging":
                    task.status = "downloading"
                continue

            m = self._GENERIC_PROG.search(line)
            if m:
                dl_bytes = _bytes_from_value(m.group("dl"), m.group("dl_u"))
                record(dl_bytes, 0)
                if m.group("spd"):
                    _update_speed(float(_bytes_from_value(m.group("spd"), m.group("spd_u"))))
                if task.status == "merging":
                    task.status = "downloading"
                continue

        await proc.wait()
        watchdog.cancel()

        # If fast-start cached info.json failed (e.g. expired stream URL), evict and retry once with live URL extraction
        if used_cached_json and proc.returncode != 0 and task.status not in ("cancelled", "paused"):
            try:
                from .extractor import invalidate_cached_info_json
                invalidate_cached_info_json(task.video_url)
            except Exception:
                pass
            task.error = ""
            await self._download(
                task, output_dir, cookies_browser, cookies_file, aria2c, ffmpeg,
                cdn_referer=cdn_referer, use_info_cache=False,
            )
            return

        # "paused" was missing here, so pausing killed the process and then the
        # non-zero exit code immediately overwrote the status with "failed".
        if task.status in ("cancelled", "paused"):
            return

        if io_state["stalled"]:
            task.status = "failed"
            secs = io_state["stalled"]
            if task.downloaded_bytes > 0:
                task.error = (f"Download stalled — no data for {secs}s. "
                              "The server stopped responding; try again.")
            else:
                task.error = (f"No response for {secs}s. The site or CDN never "
                              "started sending data; try again in a moment.")
            task.speed_bps = 0.0
            task.eta_seconds = 0
            self._cleanup_partial(task.file_path, task.id, task.output_dir)
            return

        if proc.returncode == 0:
            task.status = "completed"
            task.progress = 100.0
            task.speed_bps = 0.0
            task.eta_seconds = 0
            if not task.file_path or not os.path.isfile(task.file_path) or "temp_downloads" in task.file_path or ".savitar_temp" in task.file_path:
                found = _guess_output(output_dir, task.title) or _guess_output(output_dir, task.file_path)
                if found:
                    task.file_path = found
                elif os.path.isdir(output_dir):
                    task.file_path = output_dir

            self._cleanup_completed_temp_leftovers(task, output_dir)

            if task.file_path and os.path.isfile(task.file_path):
                try:
                    actual_sz = os.path.getsize(task.file_path)
                    task.total_bytes = actual_sz
                    task.downloaded_bytes = actual_sz
                except OSError:
                    pass
            elif task.total_bytes:
                task.downloaded_bytes = task.total_bytes
        else:
            task.status = "failed"
            task.speed_bps = 0.0
            task.eta_seconds = 0
            task.error = _friendly_error("\n".join(tail))

    def _cleanup_completed_temp_leftovers(self, task: DownloadTask, output_dir: str) -> None:
        """Delete any leftover subtitle/fragment/intermediate files for a finished task and remove empty temp dirs."""
        final_abs = os.path.abspath(task.file_path) if (task.file_path and os.path.isfile(task.file_path)) else ""
        stem = os.path.splitext(os.path.basename(final_abs))[0] if final_abs else ""
        if not stem and task.title:
            stem = task.title.strip()

        other_active_files = {
            os.path.abspath(t.file_path)
            for t in self._tasks.values()
            if t.id != task.id and t.status in ACTIVE_STATUSES and t.file_path
        }

        for task_temp_dir in _task_temp_dirs(task.id, task.output_dir) if task.id else ():
            if not final_abs.startswith(os.path.abspath(task_temp_dir) + os.sep):
                shutil.rmtree(task_temp_dir, ignore_errors=True)

        legacy_temp_dir = os.path.join(output_dir, ".savitar_temp") if output_dir else ""
        temp_root = download_temp_root(create=False)
        scan_targets: list[tuple[str, bool]] = []
        if output_dir and os.path.isdir(output_dir):
            scan_targets.append((output_dir, False))
        if legacy_temp_dir and os.path.isdir(legacy_temp_dir):
            scan_targets.append((legacy_temp_dir, True))
        if temp_root and os.path.isdir(temp_root):
            scan_targets.append((temp_root, True))

        for scan_dir, in_temp_store in scan_targets:
            if not stem:
                continue
            try:
                for entry in os.scandir(scan_dir):
                    if not entry.is_file():
                        continue
                    ent_abs = os.path.abspath(entry.path)
                    if ent_abs == final_abs or ent_abs in other_active_files:
                        continue
                    if not entry.name.startswith(stem):
                        continue
                    suffix = entry.name[len(stem):]
                    if _TEMP_ARTIFACT_SUFFIX_RE.match(suffix) or (in_temp_store and suffix.startswith(".")):
                        try:
                            os.remove(entry.path)
                        except OSError:
                            pass
            except OSError:
                pass

        if legacy_temp_dir:
            _cleanup_savitar_temp_if_empty(legacy_temp_dir)


    @staticmethod
    def _clean_fallback_title(title: str, page_url: str = "") -> str:
        manifest_names = {"master.m3u8", "master", "playlist.m3u8", "playlist", "stream", "stream.m3u8", "manifest.mpd", "hls", "dash"}
        t_low = (title or "").lower().strip()
        if not title or t_low in manifest_names or any(t_low.startswith(m) for m in ("master", "playlist")):
            if page_url:
                try:
                    p = urlparse(page_url)
                    path = p.path.rstrip("/")
                    parts = [pt for pt in path.split("/") if pt and pt not in ("watch", "v", "video", "episodes", "episode")]
                    if parts:
                        show_part = parts[0]
                        ep_part = parts[1] if len(parts) > 1 else ""
                        show_clean = re.sub(r"-\d+$", "", show_part).replace("-", " ").title()
                        if ep_part:
                            ep_clean = ep_part.replace("-", " ").title()
                            return f"{show_clean} {ep_clean}".strip()
                        return show_clean.strip()
                except Exception:
                    pass
        return title or "Media Stream"

    @staticmethod
    def _vtt_to_srt(vtt_text: str) -> str:
        """Convert WebVTT subtitle text to standard SubRip (.srt) format."""
        lines = vtt_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
        output_blocks = []
        current_block = []
        block_idx = 1
        
        ts_pattern = re.compile(r"^(?:(\d{1,2}):)?(\d{2}):(\d{2})\.(\d{3})\s+-->\s+(?:(\d{1,2}):)?(\d{2}):(\d{2})\.(\d{3})")
        
        def format_ts(h, m, s, ms):
            hours = int(h) if h else 0
            return f"{hours:02d}:{int(m):02d}:{int(s):02d},{ms}"

        for line in lines:
            line_str = line.strip()
            if not line_str or line_str.startswith("WEBVTT") or line_str.startswith("Kind:") or line_str.startswith("Language:") or line_str.startswith("NOTE"):
                if current_block:
                    output_blocks.append(f"{block_idx}\n" + "\n".join(current_block))
                    block_idx += 1
                    current_block = []
                continue
                
            m = ts_pattern.match(line_str)
            if m:
                h1, m1, s1, ms1, h2, m2, s2, ms2 = m.groups()
                start_ts = format_ts(h1, m1, s1, ms1)
                end_ts = format_ts(h2, m2, s2, ms2)
                current_block.append(f"{start_ts} --> {end_ts}")
            elif current_block:
                current_block.append(line_str)

        if current_block:
            output_blocks.append(f"{block_idx}\n" + "\n".join(current_block))

        return "\n\n".join(output_blocks) + ("\n" if output_blocks else "")

    async def _generate_thumbnail_from_bytes(self, task: DownloadTask, sample_bytes: bytes, is_fmp4: bool = False) -> None:
        """Extract a live JPEG frame from an early HLS video segment while downloading."""
        sample_file = ""
        try:
            from .binaries import ffmpeg_path
            ff = ffmpeg_path()
            if not ff or not sample_bytes:
                return
            thumb_dir = os.path.join(_effective_data_dir(), "thumbnails")
            os.makedirs(thumb_dir, exist_ok=True)
            thumb_file = os.path.join(thumb_dir, f"{task.id}.jpg")
            ext = "mp4" if is_fmp4 else "ts"
            sample_file = os.path.join(thumb_dir, f".sample_{task.id}.{ext}")
            with open(sample_file, "wb") as f:
                f.write(sample_bytes)
            cmd = [
                ff, "-y", "-hide_banner", "-loglevel", "error",
                "-i", sample_file,
                "-vframes", "1",
                "-vf", "scale=320:-2",
                "-q:v", "3",
                thumb_file,
            ]
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
                **popen_kwargs(),
            )
            await asyncio.wait_for(proc.wait(), timeout=8.0)
            if os.path.isfile(thumb_file) and os.path.getsize(thumb_file) > 100:
                task.thumbnail = f"/api/thumbnail/{task.id}?v=1"
                self._save_history()
        except Exception as e:
            logger.debug(f"Live segment thumbnail error: {e}")
        finally:
            if sample_file and os.path.isfile(sample_file):
                try:
                    os.remove(sample_file)
                except OSError:
                    pass

    async def _generate_and_set_thumbnail(self, task: DownloadTask) -> None:
        try:
            if not task.file_path or not os.path.isfile(task.file_path):
                return
            from .binaries import ffmpeg_path
            ff = ffmpeg_path()
            if not ff:
                return
            thumb_dir = os.path.join(_effective_data_dir(), "thumbnails")
            os.makedirs(thumb_dir, exist_ok=True)
            thumb_file = os.path.join(thumb_dir, f"{task.id}.jpg")
            cmd = [
                ff, "-y",
                "-ss", "00:00:01",
                "-i", task.file_path,
                "-vframes", "1",
                "-q:v", "2",
                thumb_file
            ]
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
                **popen_kwargs()
            )
            await proc.wait()
            if os.path.isfile(thumb_file) and os.path.getsize(thumb_file) > 100:
                task.thumbnail = f"/api/thumbnail/{task.id}"
                self._save_history()
        except Exception as e:
            logger.debug(f"Thumbnail generation error: {e}")

    async def _download_and_save_subtitles(self, task: DownloadTask, cdn_referer: str = "") -> None:
        try:
            if not task.file_path or not os.path.isfile(task.file_path):
                return
            if not getattr(task, "subtitles", None):
                return

            subs = task.subtitles
            target_sub = next((s for s in subs if s.get("lang", "").lower().startswith("en")), subs[0])
            sub_url = target_sub.get("url")
            if not sub_url:
                return

            lang = target_sub.get("lang") or "en"
            base_stem, _ = os.path.splitext(task.file_path)
            out_srt = f"{base_stem}.{lang}.srt"
            if os.path.isfile(out_srt):
                return

            import urllib.request
            headers = {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
            }
            ref = cdn_referer or getattr(task, "cdn_referer", "") or getattr(task, "page_url", "")
            if ref:
                headers["Referer"] = ref
                try:
                    p_ref = urlparse(ref)
                    if p_ref.scheme and p_ref.netloc:
                        headers["Origin"] = f"{p_ref.scheme}://{p_ref.netloc}"
                except Exception:
                    pass

            req = urllib.request.Request(sub_url, headers=headers)
            loop = asyncio.get_running_loop()
            sub_content = await loop.run_in_executor(None, lambda: urllib.request.urlopen(req, timeout=10).read().decode("utf-8", errors="ignore"))

            if not sub_content or len(sub_content.strip()) < 10:
                return

            final_text = self._vtt_to_srt(sub_content) if "WEBVTT" in sub_content.upper() else sub_content

            with open(out_srt, "w", encoding="utf-8") as f:
                f.write(final_text)
        except Exception as e:
            logger.debug(f"Subtitle download error: {e}")

    async def _stall_watchdog(self, proc, task: DownloadTask, state: dict) -> None:
        """Kill the subprocess if it stops producing output.

        yt-dlp and aria2c both print progress continuously, so silence means the
        transfer is wedged (dead socket, CDN black hole). Killing it closes
        stdout, which ends ``_lines`` naturally and frees the concurrency slot —
        without this the reader awaits forever and every queued download stays
        on "Pending".
        """
        loop = asyncio.get_running_loop()
        while True:
            await asyncio.sleep(STALL_CHECK_INTERVAL_S)
            if proc.returncode is not None:
                return                      # finished on its own
            if task.status in ("cancelled", "paused"):
                return                      # the caller already killed it
            # Post-processing is quiet by nature: ffmpeg can spend minutes
            # merging a large file without printing anything. So is the stretch
            # before the first byte, where yt-dlp is resolving the page and
            # negotiating with the CDN.
            if task.status == "merging":
                limit = MERGE_STALL_TIMEOUT_S
            elif task.downloaded_bytes <= 0:
                limit = STARTUP_STALL_TIMEOUT_S
            else:
                limit = STALL_TIMEOUT_S
            if loop.time() - state["last"] > limit:
                # max(1, …) so the flag stays truthy even if a test shrinks the
                # limit below a second.
                state["stalled"] = max(1, int(limit))
                logger.warning(f"Download stalled for {limit}s, killing: {task.title[:60]}")
                _safe_kill_process(proc)
                return

    async def _lines(self, proc, task: DownloadTask, state: Optional[dict] = None):
        """Yield output lines, splitting on both \n and \r.

        aria2c redraws its readout with carriage returns instead of newlines, so
        ``readline()`` alone would block until the download finished.
        """
        buf = b""
        while True:
            chunk = await proc.stdout.read(512)
            if not chunk:
                break
            if state is not None:
                state["last"] = asyncio.get_running_loop().time()
            if task.status in ("cancelled", "paused"):
                _safe_kill_process(proc)
                return
            buf += chunk
            buf = buf.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                yield raw.decode("utf-8", "replace").strip()
        # Flush whatever is left once the pipe closes. The old code yielded the
        # partial buffer on *every* chunk without clearing it, so the same
        # half-line was re-parsed over and over and the completed line arrived
        # again behind it. Both progress engines terminate their lines (yt-dlp
        # with --newline, aria2c with the carriage return normalised above), so
        # nothing is lost by waiting for EOF here.
        if buf:
            yield buf.decode("utf-8", "replace").strip()


# ── Utilities ────────────────────────────────────────────────────────────────

MEDIA_EXTS = ('.mp4', '.mkv', '.webm', '.avi', '.mov', '.flv', '.ts', '.m4v', '.mp3', '.m4a', '.aac', '.opus', '.flac', '.wav', '.ogg')

def _guess_output(output_dir: str, expected: str) -> str:
    """Find the real file in output_dir."""
    if not output_dir or not os.path.isdir(output_dir):
        return ""
    stem = os.path.splitext(os.path.basename(expected))[0] if expected else ""
    try:
        if stem:
            clean_stem = re.sub(r'[\\/*?:"<>|]', "", stem).strip()[:40]
            matches = [
                os.path.join(output_dir, name)
                for name in os.listdir(output_dir)
                if not name.endswith(('.part', '.ytdl', '.temp', '.aria2'))
                and os.path.isfile(os.path.join(output_dir, name))
                and (os.path.splitext(name)[0] == stem or (clean_stem and clean_stem in name))
            ]
            if matches:
                media_matches = [m for m in matches if m.lower().endswith(MEDIA_EXTS)]
                if media_matches:
                    return max(media_matches, key=os.path.getmtime)
                return max(matches, key=os.path.getmtime)

        # Fallback: get the newest media file created in output_dir
        matches = [
            os.path.join(output_dir, name)
            for name in os.listdir(output_dir)
            if not name.endswith(('.part', '.ytdl', '.temp', '.aria2'))
            and os.path.isfile(os.path.join(output_dir, name))
        ]
        if matches:
            media_matches = [m for m in matches if m.lower().endswith(MEDIA_EXTS)]
            if media_matches:
                return max(media_matches, key=os.path.getmtime)
            return max(matches, key=os.path.getmtime)
    except OSError:
        pass
    return ""


def _parse_aria2_eta(eta_str: str) -> int:
    """Parse aria2c ETA strings like '1m30s', '45s', '2h'."""
    if not eta_str:
        return 0
    total = 0
    for num, unit in re.findall(r"(\d+)([dhms])", eta_str):
        n = int(num)
        total += n * {"d": 86400, "h": 3600, "m": 60, "s": 1}[unit]
    return total


def _friendly_error(output: str) -> str:
    """Convert raw yt-dlp/aria2c output into a user-readable message."""
    low = output.lower()

    if any(p in low for p in ("private video", "this video is private", "video is private",
                              "login required", "sign in to confirm your age", "age-restricted",
                              "confirm your age", "account is private")):
        return "This video is private or age-restricted. Go to Settings → Privacy & Cookies, select your browser (e.g. Chrome), and retry."
    if "sign in to confirm you" in low:
        return "YouTube anti-bot verification triggered. Go to Settings → Privacy & Cookies, select your browser (e.g. Chrome), and retry."
    # Checked before the "not found" branch below, which would otherwise claim a
    # missing ffmpeg meant a missing video.
    if "ffmpeg" in low or "ffprobe" in low:
        return "FFmpeg is needed to finish this download. Install it from Settings → Engine."
    if any(p in low for p in ("video unavailable", "has been deleted", "video not found",
                              "no longer available", "404")):
        return "Video not found. It may have been deleted or removed."
    if any(p in low for p in ("unsupported url", "no video formats found", "unable to extract")):
        return "This URL is not supported, or no media was found at the link."
    if "requested format is not available" in low:
        return "That quality is no longer available. Fetch the link again and pick another option."
    if any(p in low for p in ("http error 429", "too many requests", "rate-limit")):
        return "Rate limited by the server. Wait a moment and try again."
    if any(p in low for p in ("timed out", "timeout", "connection", "network",
                              "unable to download", "errorcode=")):
        return "Network error. Check your internet connection and try again."
    if "permission denied" in low or "errno 13" in low:
        return "Cannot write to the download folder. Pick a different folder in Settings."

    for line in reversed(output.splitlines()):
        if "error" in line.lower() and len(line.strip()) > 8:
            return line.strip().removeprefix("ERROR:").strip()[:200]

    return "Download failed. Please check the URL and try again."
