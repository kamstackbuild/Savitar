import asyncio
import ipaddress
import json
import logging
import os
import pathlib
import re
import socket
import sys
import time
import dataclasses
from datetime import datetime
from typing import Optional, Any
from urllib.parse import urlparse

from contextlib import asynccontextmanager
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, FileResponse, StreamingResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
import httpx

from core.binaries import resource_root, resource_path
BASE_DIR = resource_root()
sys.path.insert(0, str(BASE_DIR))

from core.extractor import (
    extract as run_extract,
    extract_playlist,
    cancel_extraction,
    is_playlist_or_channel_url,
    ExtractResult,
    MediaFormat,
    PlaylistExtractResult,
    PlaylistEntry,
)
from core.errors import ErrorCode, ExtractError
from core.platforms import public_platforms, platform_folder_name
from core.downloader import DownloadManager, DownloadTask, _guess_output
from core.cookies import detect_installed_browsers
from core.reveal import in_temp_store, reveal as reveal_in_file_manager
from core.updater import (
    check_and_update,
    engine_status,
    get_aria2_version,
    get_ytdlp_version,
    update_aria2c,
    update_all,
    update_ffmpeg,
    update_ytdlp,
)
from core.app_updater import check_app_update, APP_VERSION
import webbrowser
from core.adult_filter import is_adult_url
from core.settings import AppSettings

_ALLOWED_ORIGIN_RE = re.compile(
    r"^(?:(?:chrome|moz|edge)-extension://[a-zA-Z0-9._-]+|https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)$",
    re.IGNORECASE,
)
_SAFE_TASK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_ALLOWED_IMAGE_TYPES = {
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "image/gif",
    "image/avif",
    "image/bmp",
    "image/x-icon",
    "image/vnd.microsoft.icon",
}
_PROXY_MAX_BYTES = 20 * 1024 * 1024  # 20 MB ceiling


def _is_disallowed_ip(ip_str: str) -> bool:
    try:
        ip_obj = ipaddress.ip_address(ip_str.split("%", 1)[0])
        return bool(
            ip_obj.is_private
            or ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_multicast
            or ip_obj.is_reserved
            or ip_obj.is_unspecified
        )
    except ValueError:
        return True


def _is_safe_public_http_url(raw_url: str) -> bool:
    if not raw_url or not isinstance(raw_url, str):
        return False
    try:
        parsed = urlparse(raw_url.strip())
    except Exception:
        return False
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        return False
    if host in ("localhost", "ip6-localhost", "ip6-loopback") or host.endswith(
        (".local", ".internal", ".localhost", ".arpa")
    ):
        return False
    try:
        ipaddress.ip_address(host)
        return not _is_disallowed_ip(host)
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
        for info in infos:
            sockaddr = info[4]
            if sockaddr and _is_disallowed_ip(str(sockaddr[0])):
                return False
    except OSError:
        # Offline/DNS-less test environments mock httpx; real sockets will fail safely on connect.
        pass
    return True

def is_restricted_adult_url(raw_url: str) -> bool:
    return is_adult_url(raw_url)

class ExtractRequest(BaseModel):
    url: str
    extract_id: str = ''

class CancelExtractRequest(BaseModel):
    extract_id: str = ''

class CookieItem(BaseModel):
    domain: str
    name: str
    value: str
    path: str = '/'
    secure: bool = False
    httpOnly: bool = False
    expirationDate: Optional[float] = None

class CookieSyncRequest(BaseModel):
    cookies: list[CookieItem]
    platform: str = ''

class DownloadRequest(BaseModel):
    video_url: str
    format_id: str
    title: str
    format_label: str = ''
    thumbnail: str = ''
    platform: str = ''
    quality: str = ''
    duration: float = 0
    direct_url: str = ''
    needs_merge: bool = False
    has_audio: bool = True
    total_bytes: float = 0
    media_kind: str = 'video'
    format_ext: str = ''
    page_url: str = ''
    cdn_referer: str = ''
    subtitles: list[dict] = Field(default_factory=list)
    request_headers: dict[str, str] = Field(default_factory=dict)
    stream_type: str = ''
    manifest_body: str = ''
    variant_url: str = ''

class PlaylistExtractRequest(BaseModel):
    url: str
    max_items: int = 0
    extract_id: str = ''

class PlaylistItemDownload(BaseModel):
    video_url: str
    title: str
    thumbnail: str = ''
    duration: int = 0
    index: int = 0

class PlaylistDownloadRequest(BaseModel):
    playlist_title: str
    playlist_id: str = ''
    format_id: str
    format_label: str = ''
    subfolder: bool = True
    numbered: bool = True
    sequential: bool = False
    items: list[PlaylistItemDownload]

class ConvertRequest(BaseModel):
    source_path: str
    target_format: str
    output_dir: str = ''

class QueueMoveRequest(BaseModel):
    download_id: str
    direction: str

class QueueReorderRequest(BaseModel):
    task_ids: list[str]

def serialize_format(f) -> dict:
    d = dataclasses.asdict(f) if dataclasses.is_dataclass(f) else f.__dict__.copy()
    if d.get("expires_at"):
        if isinstance(d["expires_at"], datetime):
            d["expires_at"] = d["expires_at"].isoformat()
    return d

def serialize_extract_result(res) -> dict:
    # Build from dataclass fields first
    d = dataclasses.asdict(res) if dataclasses.is_dataclass(res) else res.__dict__.copy()
    if hasattr(res, "formats"):
        d["formats"] = [serialize_format(f) for f in res.formats]
    # Expose 'duration' key (alias of duration_seconds) for the frontend
    d["duration"] = d.get("duration_seconds") or 0
    # Expose 'platform' key
    d["platform"] = d.get("source_platform", "")
    d["extractor"] = d.get("source_platform", "")
    return d

def serialize_playlist_result(res: PlaylistExtractResult) -> dict:
    return dataclasses.asdict(res) if dataclasses.is_dataclass(res) else res.__dict__.copy()

@asynccontextmanager
async def lifespan(app: FastAPI):
    def _warm_imports():
        try:
            import yt_dlp  # noqa: F401
        except Exception:
            pass
        from core.segmented import _tls_context
        _tls_context()

    app.state.proxy_http_client = httpx.AsyncClient(
        timeout=8.0,
        follow_redirects=True,
        limits=httpx.Limits(max_keepalive_connections=20, max_connections=40),
    )
    asyncio.create_task(asyncio.to_thread(_warm_imports))
    asyncio.create_task(check_and_update())
    try:
        yield
    finally:
        client = getattr(app.state, "proxy_http_client", None)
        if client is not None and not getattr(client, "is_closed", True):
            try:
                await client.aclose()
            except Exception:
                pass


def create_app() -> FastAPI:
    app = FastAPI(title="Savitar API", docs_url=None, redoc_url=None, lifespan=lifespan)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=[],
        allow_origin_regex=r"^(?:(?:chrome|moz|edge)-extension://[a-zA-Z0-9._-]+|https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)$",
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        allow_private_network=True,
    )

    app.state.settings = AppSettings.load()
    app.state.download_manager = DownloadManager()
    app.state.last_extension_ping = {"ts": 0.0, "version": "", "browser": "", "origin": ""}
    if hasattr(app.state.download_manager, "rate_limiter"):
        app.state.download_manager.rate_limiter.set_speed_limit(app.state.settings.speed_limit_kbps)

    @app.middleware("http")
    async def validate_host_middleware(request: Request, call_next):
        raw_host = request.headers.get("host", "").strip().lower()
        if not raw_host:
            return JSONResponse(
                status_code=403,
                content={"ok": False, "message": "Access forbidden: missing host header."}
            )
        host_name = raw_host.split(":")[0]
        if host_name not in ("127.0.0.1", "localhost", "::1", "testserver", "test"):
            return JSONResponse(
                status_code=403,
                content={"ok": False, "message": "Access forbidden: untrusted host header."}
            )
        origin = request.headers.get("origin", "").strip()
        if origin and not _ALLOWED_ORIGIN_RE.match(origin):
            return JSONResponse(
                status_code=403,
                content={"ok": False, "message": "Access forbidden: untrusted request origin."}
            )
        # These open a window or read the clipboard. A plain link or image on a web page sends
        # no Origin header, so ask the browser where the request came from.
        if (
            request.url.path.startswith(("/api/dialog/", "/api/clipboard"))
            and request.headers.get("sec-fetch-site", "").lower() == "cross-site"
        ):
            return JSONResponse(
                status_code=403,
                content={"ok": False, "message": "Access forbidden: untrusted request origin."}
            )
        if origin and origin.lower().startswith(("chrome-extension://", "edge-extension://", "moz-extension://")):
            app.state.last_extension_ping["ts"] = time.time()
            app.state.last_extension_ping["origin"] = origin

        response = await call_next(request)
        if request.headers.get("access-control-request-private-network", "").strip().lower() == "true":
            response.headers["Access-Control-Allow-Private-Network"] = "true"
        return response

    @app.middleware("http")
    async def no_cache_static_middleware(request: Request, call_next):
        response = await call_next(request)
        path = request.url.path
        if path == "/" or path.startswith("/static"):
            response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
            response.headers["Pragma"] = "no-cache"
            response.headers["Expires"] = "0"
        return response

    static_dir = resource_path("static")
    try:
        static_dir.mkdir(parents=True, exist_ok=True)
    except (OSError, PermissionError):
        pass
    app.mount('/static', StaticFiles(directory=str(static_dir)), name='static')

    @app.exception_handler(Exception)
    async def global_exception_handler(request: Request, exc: Exception):
        logging.error(f"Unhandled exception: {exc}", exc_info=True)
        return JSONResponse(
            status_code=500,
            content={"ok": False, "code": "TEMPORARY_FAILURE", "message": "Something went wrong."}
        )

    @app.get("/")
    async def index():
        index_path = static_dir / "index.html"
        if not index_path.exists():
            try:
                index_path.write_text("<html><body>Savitar Desktop App</body></html>", encoding="utf-8")
            except (OSError, PermissionError):
                pass
        return FileResponse(index_path)

    @app.get("/favicon.ico")
    async def favicon_ico():
        return FileResponse(static_dir / "favicon.ico")

    @app.get("/favicon.svg")
    async def favicon_svg():
        return FileResponse(static_dir / "favicon.svg")

    @app.get("/favicon-96x96.png")
    async def favicon_96():
        return FileResponse(static_dir / "favicon-96x96.png")

    @app.get("/apple-touch-icon.png")
    async def apple_touch_icon():
        return FileResponse(static_dir / "apple-touch-icon.png")

    @app.get("/site.webmanifest")
    async def site_manifest():
        return FileResponse(static_dir / "site.webmanifest")

    @app.get("/api/proxy-image")
    async def proxy_image(url: str):
        if not _is_safe_public_http_url(url):
            return Response(status_code=400, content=b"Invalid URL")

        referer = ""
        url_lower = url.lower()
        if "cdninstagram.com" in url_lower or "instagram" in url_lower:
            referer = "https://www.instagram.com/"
        elif "twimg.com" in url_lower or "twitter" in url_lower or "x.com" in url_lower:
            referer = "https://x.com/"
        elif "pinimg.com" in url_lower or "pinterest" in url_lower:
            referer = "https://www.pinterest.com/"
        elif "reddit" in url_lower or "redd.it" in url_lower:
            referer = "https://www.reddit.com/"

        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        }
        if referer:
            headers["Referer"] = referer

        try:
            proxy_client = getattr(app.state, "proxy_http_client", None)
            if proxy_client is None or getattr(proxy_client, "is_closed", False):
                proxy_client = httpx.AsyncClient(
                    timeout=8.0,
                    follow_redirects=True,
                    limits=httpx.Limits(max_keepalive_connections=20, max_connections=40),
                )
                app.state.proxy_http_client = proxy_client

            resp = await proxy_client.get(url, headers=headers)
            final_url = getattr(resp, "url", None)
            if isinstance(final_url, (str, httpx.URL)) and not _is_safe_public_http_url(str(final_url)):
                return Response(status_code=400, content=b"Disallowed redirect target")

            if resp.status_code == 200:
                body = resp.content or b""
                if len(body) > _PROXY_MAX_BYTES:
                    return Response(status_code=413, content=b"Image too large")
                raw_ct = (resp.headers.get("content-type", "image/jpeg") or "image/jpeg").split(";", 1)[0].strip().lower()
                if raw_ct == "application/octet-stream":
                    media_type = "image/jpeg"
                elif raw_ct in _ALLOWED_IMAGE_TYPES:
                    media_type = raw_ct
                else:
                    return Response(status_code=400, content=b"Unsupported image content-type")
                return Response(
                    content=body,
                    media_type=media_type,
                    headers={
                        "Cache-Control": "public, max-age=86400",
                        "X-Content-Type-Options": "nosniff",
                    },
                )
            return Response(status_code=resp.status_code, content=b"Failed to fetch image")
        except Exception as exc:
            logging.debug(f"Image proxy error for {url}: {exc}")
            return Response(status_code=502, content=b"Proxy error")

    @app.get("/api/thumbnail/{task_id}")
    async def get_task_thumbnail(task_id: str):
        if not _SAFE_TASK_ID_RE.match(task_id or ""):
            return Response(status_code=400, content=b"Invalid task id")
        from core.binaries import data_dir
        thumbs_dir = os.path.realpath(os.path.join(str(data_dir()), "thumbnails"))
        thumb_path = os.path.realpath(os.path.join(thumbs_dir, f"{task_id}.jpg"))
        if not thumb_path.startswith(thumbs_dir + os.sep):
            return Response(status_code=400, content=b"Invalid task id")
        if os.path.isfile(thumb_path):
            return FileResponse(thumb_path, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=86400"})
        return Response(status_code=404)

    @app.get("/api/platforms")
    async def get_platforms():
        return {"ok": True, "platforms": public_platforms()}

    @app.post("/api/extract")
    async def extract_url(req: ExtractRequest):
        if is_restricted_adult_url(req.url):
            return JSONResponse(
                status_code=400,
                content={
                    "ok": False,
                    "code": "RESTRICTED_CONTENT",
                    "message": "Content Restricted: Adult content downloads are disabled in Savitar.",
                    "is_playlist": False,
                }
            )
        try:
            settings = app.state.settings
            result = await run_extract(
                req.url,
                cookies_browser=settings.cookies_browser or '',
                cookies_file=settings.cookies_file or '',
                extract_id=req.extract_id or None,
            )
            data = serialize_extract_result(result)
            data["is_playlist"] = is_playlist_or_channel_url(req.url)
            return {"ok": True, **data}
        except ExtractError as e:
            code_val = e.code.value if hasattr(e.code, 'value') else str(e.code)
            return {"ok": False, "code": code_val, "message": e.user_message, "is_playlist": is_playlist_or_channel_url(req.url)}
        except Exception as e:
            logging.error(f"Extract exception: {e}", exc_info=True)
            return {"ok": False, "code": "TEMPORARY_FAILURE", "message": "Something went wrong.", "is_playlist": is_playlist_or_channel_url(req.url)}

    @app.post("/api/playlist/extract")
    async def extract_playlist_endpoint(req: PlaylistExtractRequest):
        if is_restricted_adult_url(req.url):
            return JSONResponse(
                status_code=400,
                content={
                    "ok": False,
                    "code": "RESTRICTED_CONTENT",
                    "message": "Content Restricted: Adult content downloads are disabled in Savitar.",
                }
            )
        try:
            settings = app.state.settings
            result = await extract_playlist(
                req.url,
                cookies_browser=settings.cookies_browser or '',
                cookies_file=settings.cookies_file or '',
                max_items=req.max_items,
                extract_id=req.extract_id or None,
            )
            data = serialize_playlist_result(result)
            return {"ok": True, **data}
        except ExtractError as e:
            code_val = e.code.value if hasattr(e.code, 'value') else str(e.code)
            return {"ok": False, "code": code_val, "message": e.user_message}
        except Exception as e:
            logging.error(f"Playlist extract exception: {e}", exc_info=True)
            return {"ok": False, "code": "TEMPORARY_FAILURE", "message": "Could not extract playlist. Please try again."}

    @app.post("/api/extract/cancel")
    async def cancel_extract_endpoint(req: CancelExtractRequest | None = None):
        target_id = req.extract_id if req else None
        cancelled = cancel_extraction(target_id)
        return {"ok": True, "cancelled": cancelled}

    @app.post("/api/reveal/extension")
    async def reveal_extension_folder(req: Request):
        from core.extension_setup import (
            copy_extension_path_to_clipboard,
            resolve_extension_dir,
            reveal_extension_folder_selected,
        )

        open_explorer = True
        copy_path = True
        try:
            body = await req.json()
            if isinstance(body, dict):
                open_explorer = bool(body.get("open", True))
                copy_path = bool(body.get("copy_path", True))
        except Exception:
            pass

        ext_path = resolve_extension_dir()
        copied = False
        if copy_path:
            copied, _ = await asyncio.to_thread(copy_extension_path_to_clipboard)
        if open_explorer:
            opened, clean_path = await asyncio.to_thread(reveal_extension_folder_selected, ext_path)
        else:
            opened, clean_path = True, str(ext_path)
        return {
            "ok": bool(opened),
            "path": clean_path,
            "copied": bool(copied),
            "message": "Highlighted extension folder and copied path." if copied else "Highlighted extension folder.",
        }

    @app.get("/api/extension/status")
    async def get_extension_status():
        from core.extension_setup import find_installed_browsers, resolve_extension_dir

        ext_path = resolve_extension_dir()
        browsers = await asyncio.to_thread(find_installed_browsers)
        ping = getattr(app.state, "last_extension_ping", {}) or {}
        last_ts = float(ping.get("ts") or 0.0)
        elapsed = (time.time() - last_ts) if last_ts > 0 else None
        connected = bool(elapsed is not None and elapsed <= 180.0)
        return {
            "ok": True,
            "path": str(ext_path),
            "connected": connected,
            "last_seen_ago_sec": round(elapsed, 1) if elapsed is not None else None,
            "extension_version": ping.get("version") or "",
            "browser": ping.get("browser") or "",
            "browsers": browsers,
        }

    @app.post("/api/extension/heartbeat")
    async def extension_heartbeat(req: Request):
        ping = getattr(app.state, "last_extension_ping", None)
        if ping is None:
            ping = {"ts": 0.0, "version": "", "browser": "", "origin": ""}
            app.state.last_extension_ping = ping
        ping["ts"] = time.time()
        try:
            body = await req.json()
            if isinstance(body, dict):
                if body.get("version"):
                    ping["version"] = str(body["version"])[:32]
                if body.get("browser"):
                    ping["browser"] = str(body["browser"])[:64]
        except Exception:
            pass
        return {"ok": True}

    @app.post("/api/extension/copy-path")
    async def copy_extension_path_endpoint(req: Request):
        from core.extension_setup import (
            copy_extension_path_to_clipboard,
            save_extension_copy_to_desktop,
        )

        to_desktop = False
        try:
            body = await req.json()
            if isinstance(body, dict):
                to_desktop = bool(body.get("to_desktop", False))
        except Exception:
            pass

        if to_desktop:
            return await asyncio.to_thread(save_extension_copy_to_desktop)
        copied, ext_path = await asyncio.to_thread(copy_extension_path_to_clipboard)
        return {
            "ok": bool(copied),
            "copied": bool(copied),
            "path": ext_path,
            "message": "Extension folder path copied to clipboard." if copied else "Could not access clipboard; copy path from the box.",
        }

    @app.post("/api/extension/open-browser")
    async def open_browser_extensions_endpoint(req: Request):
        from core.extension_setup import open_browser_extensions_page

        browser_id = "chrome"
        copy_path = True
        reveal_folder = False
        try:
            body = await req.json()
            if isinstance(body, dict):
                browser_id = str(body.get("browser") or "chrome")
                copy_path = bool(body.get("copy_path", True))
                reveal_folder = bool(body.get("reveal_folder", False))
        except Exception:
            pass
        return await asyncio.to_thread(
            open_browser_extensions_page,
            browser_id,
            copy_path,
            reveal_folder,
        )

    @app.post("/api/playlist/download")
    async def start_playlist_download(req: PlaylistDownloadRequest):
        if any(is_restricted_adult_url(item.video_url) for item in req.items):
            return JSONResponse(
                status_code=400,
                content={
                    "ok": False,
                    "code": "RESTRICTED_CONTENT",
                    "message": "Content Restricted: Adult content downloads are disabled in Savitar.",
                }
            )
        settings = app.state.settings
        dm: DownloadManager = app.state.download_manager
        try:
            items_dict = [item.dict() for item in req.items]
            task_ids = await dm.start_batch_download(
                items=items_dict,
                format_id=req.format_id,
                output_dir=settings.download_folder,
                cookies_browser=settings.cookies_browser or '',
                cookies_file=settings.cookies_file or '',
                format_label=req.format_label,
                playlist_id=req.playlist_id,
                playlist_title=req.playlist_title,
                subfolder=req.subfolder,
                numbered=req.numbered,
                sequential=req.sequential,
            )
            return {"ok": True, "download_ids": task_ids, "count": len(task_ids)}
        except Exception as e:
            logging.error(f"Playlist download exception: {e}", exc_info=True)
            return {"ok": False, "code": "TEMPORARY_FAILURE", "message": "Failed to start playlist download."}

    @app.post("/api/cookies/sync")
    async def sync_cookies_endpoint(req: CookieSyncRequest):
        settings = app.state.settings
        from core.binaries import data_dir
        target_file = os.path.join(str(data_dir()), "cookies.txt")

        existing_cookies = {}
        if os.path.isfile(target_file):
            try:
                with open(target_file, "r", encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        line = line.strip()
                        if not line or line.startswith("#"):
                            continue
                        parts = line.split("\t")
                        if len(parts) >= 7:
                            key = (parts[0], parts[2], parts[5])
                            existing_cookies[key] = parts
            except Exception:
                pass

        def _clean_field(raw: Any) -> str:
            return re.sub(r"[\r\n\t\x00]+", "", str(raw or ""))

        updated_count = 0
        for c in req.cookies:
            dom = _clean_field(c.domain).strip()
            name = _clean_field(c.name)
            if not name or not dom or dom.startswith("#"):
                continue
            flag = "TRUE" if dom.startswith(".") else "FALSE"
            path = _clean_field(c.path or "/") or "/"
            val = _clean_field(c.value or "")
            sec = "TRUE" if c.secure else "FALSE"
            exp = str(int(c.expirationDate)) if (c.expirationDate and c.expirationDate > 0) else "0"
            key = (dom, path, name)
            existing_cookies[key] = [dom, flag, path, sec, exp, name, val]
            updated_count += 1

        try:
            os.makedirs(os.path.dirname(target_file), exist_ok=True)
            with open(target_file, "w", encoding="utf-8") as f:
                f.write("# Netscape HTTP Cookie File\n")
                f.write("# Synced automatically by Savitar Extension\n")
                f.write("# https://curl.se/rfc/cookie_spec.html\n\n")
                for parts in existing_cookies.values():
                    f.write("\t".join(parts) + "\n")

            if not settings.cookies_file or not os.path.isfile(settings.cookies_file):
                settings.cookies_file = target_file
                settings.save()

            return {
                "ok": True,
                "count": updated_count,
                "synced_count": updated_count,
                "total_cookies": len(existing_cookies),
                "cookies_file": target_file
            }
        except Exception as exc:
            logging.error(f"Failed to save cookies.txt: {exc}", exc_info=True)
            return {"ok": False, "error": str(exc)}

    @app.post("/api/download")
    async def start_download(req: DownloadRequest):
        if is_restricted_adult_url(req.video_url) or is_restricted_adult_url(req.direct_url) or is_restricted_adult_url(req.page_url):
            return JSONResponse(
                status_code=400,
                content={
                    "ok": False,
                    "code": "RESTRICTED_CONTENT",
                    "message": "Content Restricted: Adult content downloads are disabled in Savitar.",
                }
            )
        settings = app.state.settings
        dm: DownloadManager = app.state.download_manager
        try:
            download_id = await dm.start_download(
                req.video_url,
                req.format_id,
                req.title,
                settings.download_folder,
                cookies_browser=settings.cookies_browser or '',
                cookies_file=settings.cookies_file or '',
                format_label=req.format_label,
                thumbnail=req.thumbnail,
                platform=req.platform,
                quality=req.quality,
                duration=int(req.duration) if (req.duration and req.duration > 0 and req.duration != float("inf")) else 0,
                direct_url=req.direct_url,
                needs_merge=req.needs_merge,
                has_audio=req.has_audio,
                total_bytes=int(req.total_bytes) if (req.total_bytes and req.total_bytes > 0 and req.total_bytes != float("inf")) else 0,
                media_kind=req.media_kind,
                format_ext=req.format_ext,
                cdn_referer=req.cdn_referer or req.page_url or '',
                page_url=req.page_url or '',
                subtitles=req.subtitles or [],
                request_headers=req.request_headers or {},
                stream_type=req.stream_type or '',
                manifest_body=req.manifest_body or '',
                variant_url=req.variant_url or '',
            )
            return {"ok": True, "download_id": download_id}
        except Exception as e:
            logging.error(f"Download exception: {e}", exc_info=True)
            return {"ok": False, "code": "TEMPORARY_FAILURE", "message": "Something went wrong."}

    @app.get("/api/downloads")
    async def list_downloads():
        dm: DownloadManager = app.state.download_manager
        tasks = dm.list_tasks()
        result = []
        for task in tasks:
            if hasattr(task, 'to_dict'):
                result.append(task.to_dict())
            else:
                result.append(task.__dict__.copy())
        return {"downloads": result}

    @app.get("/api/downloads/stream")
    async def stream_downloads(request: Request):
        dm: DownloadManager = app.state.download_manager

        async def event_generator():
            last_sent, idle_since = "", 0.0
            try:
                while True:
                    if await request.is_disconnected():
                        break
                    tasks = dm.list_tasks()
                    payload = [t.to_dict() if hasattr(t, "to_dict") else t.__dict__.copy() for t in tasks]
                    data_str = json.dumps({"downloads": payload}, ensure_ascii=False)
                    now = time.monotonic()
                    if data_str != last_sent:
                        last_sent, idle_since = data_str, now
                        yield f"data: {data_str}\n\n"
                    elif now - idle_since > 15:
                        idle_since = now
                        yield ": still here\n\n"

                    has_active = any(
                        getattr(t, "status", "") in ("pending", "downloading", "merging", "preparing", "retrying")
                        for t in tasks
                    )
                    await asyncio.sleep(0.15 if has_active else 1.2)
            except asyncio.CancelledError:
                pass

        return StreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/api/download/cancel/{download_id}")
    async def cancel_download(download_id: str):
        dm: DownloadManager = app.state.download_manager
        success = await dm.cancel_download(download_id)
        return {"ok": success}

    @app.post("/api/download/pause/{download_id}")
    async def pause_download(download_id: str):
        dm: DownloadManager = app.state.download_manager
        success = await dm.pause_download(download_id)
        return {"ok": success}

    @app.post("/api/download/resume/{download_id}")
    async def resume_download(download_id: str):
        dm: DownloadManager = app.state.download_manager
        success = await dm.resume_download(download_id)
        return {"ok": success}

    @app.post("/api/download/retry/{download_id}")
    async def retry_download_endpoint(download_id: str):
        dm: DownloadManager = app.state.download_manager
        success = await dm.retry_download(download_id)
        return {"ok": success}

    @app.post("/api/download/remove/{download_id}")
    async def remove_download(download_id: str):
        dm: DownloadManager = app.state.download_manager
        success = dm.remove_task(download_id)
        return {"ok": success}

    @app.post("/api/play/{download_id}")
    async def play_download(download_id: str):
        dm: DownloadManager = app.state.download_manager
        task = dm.get_task(download_id)
        if not task or not task.file_path or not os.path.isfile(task.file_path):
            return {"ok": False, "message": "Media file not found on disk."}
        try:
            if sys.platform == "win32":
                os.startfile(task.file_path)
            elif sys.platform == "darwin":
                import subprocess
                subprocess.Popen(["open", task.file_path])
            else:
                import subprocess
                subprocess.Popen(["xdg-open", task.file_path])
            return {"ok": True}
        except Exception as exc:
            return {"ok": False, "message": str(exc)}

    @app.post("/api/downloads/clear")
    async def clear_downloads(request: Request):
        dm: DownloadManager = app.state.download_manager
        only_completed = True
        try:
            params = request.query_params
            if "only_completed" in params:
                only_completed = params.get("only_completed", "true").lower() in ("true", "1")
        except Exception:
            pass
        dm.clear_completed(only_completed=only_completed)
        return {"ok": True}

    @app.post("/api/downloads/clear-incomplete")
    async def clear_incomplete_downloads(request: Request):
        dm: DownloadManager = app.state.download_manager
        include_pending = False
        try:
            params = request.query_params
            if "include_pending" in params:
                include_pending = params.get("include_pending", "false").lower() in ("true", "1")
        except Exception:
            pass
        count = dm.clear_incomplete(include_pending=include_pending)
        return {"ok": True, "count": count}

    @app.post("/api/downloads/pause-all")
    async def pause_all_downloads():
        dm: DownloadManager = app.state.download_manager
        count = await dm.pause_all()
        return {"ok": True, "count": count}

    @app.post("/api/downloads/resume-all")
    async def resume_all_downloads():
        dm: DownloadManager = app.state.download_manager
        count = await dm.resume_all()
        return {"ok": True, "count": count}

    @app.post("/api/queue/move")
    async def move_queue_task(req: QueueMoveRequest):
        dm: DownloadManager = app.state.download_manager
        success = dm.move_queued_task(req.download_id, req.direction)
        if not success:
            return JSONResponse(status_code=400, content={"ok": False, "message": "Task not in queue or invalid direction"})
        return {"ok": True}

    @app.post("/api/queue/reorder")
    async def reorder_queue_tasks(req: QueueReorderRequest):
        dm: DownloadManager = app.state.download_manager
        dm.reorder_queue(req.task_ids)
        return {"ok": True}

    @app.post("/api/reveal/path")
    async def reveal_file_path(req: Request):
        data = await req.json()
        file_path = (data.get("file_path") or "").strip()
        if not file_path:
            return {"ok": False, "message": "file_path is required"}
        download_dir = app.state.settings.download_folder

        if os.path.isdir(file_path):
            ok, message = await asyncio.to_thread(
                reveal_in_file_manager,
                "",
                file_path,
            )
            return {"ok": ok, "message": message}

        fallback_dir = download_dir
        if file_path:
            parent = os.path.dirname(file_path)
            if parent and os.path.isdir(parent) and not in_temp_store(parent):
                fallback_dir = parent
                if not os.path.isfile(file_path):
                    found = _guess_output(parent, file_path)
                    if found:
                        file_path = found

        ok, message = await asyncio.to_thread(
            reveal_in_file_manager,
            file_path,
            fallback_dir,
        )
        return {"ok": ok, "message": message}

    @app.post("/api/reveal/{download_id}")
    async def reveal_download(download_id: str, req: Request):
        """Open the folder a finished download landed in, file selected.

        The path is looked up from the task or request body, falling back to
        the platform folder or the general download directory.
        """
        dm: DownloadManager = app.state.download_manager
        task = dm.get_task(download_id) if download_id != "current" else None

        file_path = ""
        try:
            body = await req.json()
            file_path = (body.get("file_path") or "").strip()
        except Exception:
            pass

        target_dir = ""
        if task is not None:
            if task.file_path and (not file_path or not os.path.exists(file_path)):
                file_path = task.file_path
            target_dir = getattr(task, "output_dir", "") or os.path.join(
                app.state.settings.download_folder, "Savitar", platform_folder_name(task.platform or task.video_url)
            )

        if not target_dir:
            if file_path:
                if os.path.isdir(file_path):
                    target_dir = file_path
                else:
                    parent = os.path.dirname(file_path)
                    if parent and os.path.isdir(parent) and not in_temp_store(parent):
                        target_dir = parent
            if not target_dir:
                target_dir = app.state.settings.download_folder

        if file_path and in_temp_store(file_path):
            file_path = ""

        if not os.path.isdir(target_dir):
            try:
                os.makedirs(target_dir, exist_ok=True)
            except Exception:
                target_dir = app.state.settings.download_folder

        if file_path and not os.path.isfile(file_path):
            if os.path.isdir(file_path):
                target_dir = file_path
                file_path = ""
            else:
                found = _guess_output(target_dir, file_path or (task.title if task else ""))
                if found:
                    file_path = found

        ok, message = await asyncio.to_thread(
            reveal_in_file_manager,
            file_path,
            target_dir,
        )
        return {"ok": ok, "message": message}

    @app.get("/api/dialog/file")
    async def dialog_pick_file(kind: str = "media"):
        def _pick():
            title = "Select Netscape cookies.txt File" if kind == "cookies" else "Select Media File to Convert"
            # Primary: Native Windows Win32 file dialog (zero external dependencies, reliable on all PCs)
            if sys.platform == "win32":
                try:
                    import ctypes
                    from ctypes import wintypes

                    class OPENFILENAMEW(ctypes.Structure):
                        _fields_ = [
                            ("lStructSize", wintypes.DWORD),
                            ("hwndOwner", wintypes.HWND),
                            ("hInstance", wintypes.HINSTANCE),
                            ("lpstrFilter", wintypes.LPCWSTR),
                            ("lpstrCustomFilter", wintypes.LPWSTR),
                            ("nMaxCustFilter", wintypes.DWORD),
                            ("nFilterIndex", wintypes.DWORD),
                            ("lpstrFile", wintypes.LPWSTR),
                            ("nMaxFile", wintypes.DWORD),
                            ("lpstrFileTitle", wintypes.LPWSTR),
                            ("nMaxFileTitle", wintypes.DWORD),
                            ("lpstrInitialDir", wintypes.LPCWSTR),
                            ("lpstrTitle", wintypes.LPCWSTR),
                            ("Flags", wintypes.DWORD),
                            ("nFileOffset", wintypes.WORD),
                            ("nFileExtension", wintypes.WORD),
                            ("lpstrDefExt", wintypes.LPCWSTR),
                            ("lCustData", wintypes.LPARAM),
                            ("lpfnHook", ctypes.c_void_p),
                            ("lpTemplateName", wintypes.LPCWSTR),
                            ("pvReserved", ctypes.c_void_p),
                            ("dwReserved", wintypes.DWORD),
                            ("FlagsEx", wintypes.DWORD),
                        ]

                    ofn = OPENFILENAMEW()
                    ofn.lStructSize = ctypes.sizeof(OPENFILENAMEW)
                    buf = ctypes.create_unicode_buffer(4096)
                    ofn.lpstrFile = ctypes.cast(buf, wintypes.LPWSTR)
                    ofn.nMaxFile = 4096
                    ofn.lpstrTitle = title
                    if kind == "cookies":
                        ofn.lpstrFilter = "Cookie Files (*.txt)\0*.txt\0All Files (*.*)\0*.*\0\0"
                    else:
                        ofn.lpstrFilter = (
                            "Media Files\0*.mp4;*.mkv;*.webm;*.avi;*.mov;*.flv;*.ts;*.m4a;*.mp3;*.wav;*.aac;*.ogg;*.opus;*.flac\0"
                            "Video Files\0*.mp4;*.mkv;*.webm;*.avi;*.mov;*.flv;*.ts\0"
                            "Audio Files\0*.mp3;*.m4a;*.wav;*.aac;*.ogg;*.opus;*.flac\0"
                            "All Files (*.*)\0*.*\0\0"
                        )
                    ofn.Flags = 0x00080000 | 0x00001000 | 0x00000800

                    if ctypes.windll.comdlg32.GetOpenFileNameW(ctypes.byref(ofn)):
                        return buf.value
                    return ""
                except Exception as w_err:
                    logging.debug(f"Win32 file dialog error ({w_err}), falling back to Tkinter")

            # Secondary fallback: Tkinter
            try:
                import tkinter as tk
                from tkinter import filedialog
                root = tk.Tk()
                root.withdraw()
                root.attributes("-topmost", True)
                if kind == "cookies":
                    filetypes = [("Cookie Files", "*.txt"), ("All Files", "*.*")]
                else:
                    filetypes = [
                        ("Media Files", "*.mp4;*.mkv;*.webm;*.avi;*.mov;*.flv;*.ts;*.m4a;*.mp3;*.wav;*.aac;*.ogg;*.opus;*.flac"),
                        ("Video Files", "*.mp4;*.mkv;*.webm;*.avi;*.mov;*.flv;*.ts"),
                        ("Audio Files", "*.mp3;*.m4a;*.wav;*.aac;*.ogg;*.opus;*.flac"),
                        ("All Files", "*.*"),
                    ]
                path = filedialog.askopenfilename(title=title, filetypes=filetypes)
                root.destroy()
                return path or ""
            except Exception:
                return ""

        path = await asyncio.to_thread(_pick)
        return {"ok": bool(path), "path": path}

    @app.get("/api/dialog/folder")
    async def dialog_pick_folder():
        def _pick():
            title = "Select Download Folder"
            # Primary: Native Windows Win32 browse folder dialog
            if sys.platform == "win32":
                try:
                    import ctypes
                    from ctypes import wintypes

                    class BROWSEINFOW(ctypes.Structure):
                        _fields_ = [
                            ("hwndOwner", wintypes.HWND),
                            ("pidlRoot", ctypes.c_void_p),
                            ("pszDisplayName", wintypes.LPWSTR),
                            ("lpszTitle", wintypes.LPCWSTR),
                            ("ulFlags", wintypes.UINT),
                            ("lpfn", ctypes.c_void_p),
                            ("lParam", wintypes.LPARAM),
                            ("iImage", ctypes.c_int),
                        ]

                    bi = BROWSEINFOW()
                    display_name = ctypes.create_unicode_buffer(260)
                    bi.pszDisplayName = ctypes.cast(display_name, wintypes.LPWSTR)
                    bi.lpszTitle = title
                    bi.ulFlags = 0x00000001 | 0x00000040  # BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE

                    pidl = ctypes.windll.shell32.SHBrowseForFolderW(ctypes.byref(bi))
                    if pidl:
                        path_buf = ctypes.create_unicode_buffer(260)
                        ctypes.windll.shell32.SHGetPathFromIDListW(pidl, path_buf)
                        ctypes.windll.ole32.CoTaskMemFree(pidl)
                        return path_buf.value
                    return ""
                except Exception as w_err:
                    logging.debug(f"Win32 folder dialog error ({w_err}), falling back to Tkinter")

            # Secondary fallback: Tkinter
            try:
                import tkinter as tk
                from tkinter import filedialog
                root = tk.Tk()
                root.withdraw()
                root.attributes("-topmost", True)
                path = filedialog.askdirectory(title=title)
                root.destroy()
                return path or ""
            except Exception:
                return ""

        path = await asyncio.to_thread(_pick)
        return {"ok": bool(path), "path": path}

    @app.post("/api/convert")
    async def convert_endpoint(req: ConvertRequest):
        from core.converter import convert_file, AUDIO_FORMATS, VIDEO_FORMATS
        clean_fmt = (req.target_format or "").lower().lstrip(".").strip()
        if clean_fmt not in (AUDIO_FORMATS | VIDEO_FORMATS):
            return {"ok": False, "message": "Unsupported target format."}
        res = await convert_file(
            source_path=req.source_path,
            target_format=clean_fmt,
            output_dir=req.output_dir or os.path.join(app.state.settings.download_folder, "Savitar", "Converted"),
        )
        return res

    @app.get("/api/settings")
    async def get_settings():
        d = app.state.settings.to_dict()
        try:
            from core.autostart import get_autostart_info
            info = get_autostart_info()
            d["start_with_windows"] = info["enabled"]
            d["autostart_registered"] = info["registered"]
            d["autostart_task_manager_disabled"] = info["task_manager_disabled"]
        except Exception:
            pass
        return d

    @app.post("/api/settings")
    async def update_settings(req: Request):
        data = await req.json()
        settings: AppSettings = app.state.settings
        if "download_folder" in data:
            # A blank or relative folder would send downloads into the app's own data folder
            folder = str(data["download_folder"] or "").strip()
            try:
                if not os.path.isabs(folder):
                    raise OSError("choose a full folder path, for example D:\\Videos")
                os.makedirs(folder, exist_ok=True)
            except OSError as exc:
                return {"ok": False, "message": f"This download folder cannot be used: {exc}"}
            data["download_folder"] = folder
        _STR_FIELDS = {"download_folder", "cookies_browser", "cookies_file", "last_ytdlp_version", "preferred_quality"}
        _INT_FIELDS = {"window_width", "window_height"}
        _BOOL_FIELDS = {"quick_download_shortcut", "start_with_windows"}
        for k, v in data.items():
            if k in _STR_FIELDS:
                if isinstance(v, str):
                    setattr(settings, k, v)
            elif k in _INT_FIELDS:
                if isinstance(v, (int, float)) and v > 0:
                    setattr(settings, k, int(v))
            elif k in _BOOL_FIELDS:
                setattr(settings, k, bool(v))
        if "start_with_windows" in data:
            try:
                from core.autostart import is_autostart_enabled, set_autostart
                val = bool(data["start_with_windows"])
                settings.start_with_windows = val
                # The page sends every setting on each save; touch Windows only on a real change
                if val != is_autostart_enabled():
                    set_autostart(val)
            except Exception as exc:
                logging.warning(f"Error updating autostart: {exc}")
        if "speed_limit_kbps" in data:
            try:
                sl = int(data["speed_limit_kbps"])
                if sl >= 0:
                    settings.speed_limit_kbps = sl
                    dm = getattr(app.state, "download_manager", None)
                    if dm and hasattr(dm, "rate_limiter"):
                        dm.rate_limiter.set_speed_limit(sl)
            except (ValueError, TypeError):
                pass
        if "max_concurrent_downloads" in data:
            try:
                mcd = int(data["max_concurrent_downloads"])
                if 1 <= mcd <= 10:
                    settings.max_concurrent_downloads = mcd
                    dm = getattr(app.state, "download_manager", None)
                    if dm and hasattr(dm, "set_max_concurrent_downloads"):
                        dm.set_max_concurrent_downloads(mcd)
            except (ValueError, TypeError):
                pass
        settings.save()
        tray_icon = getattr(app.state, "tray_icon", None)
        if tray_icon and hasattr(tray_icon, "set_quick_download_enabled"):
            tray_icon.set_quick_download_enabled(settings.quick_download_shortcut)
        return {"ok": True}

    @app.get("/api/system/disk-space")
    async def get_disk_space():
        import shutil
        download_folder = app.state.settings.download_folder

        def _check():
            target = download_folder
            if not os.path.exists(target):
                parent = os.path.dirname(target)
                target = parent if parent and os.path.exists(parent) else os.path.expanduser("~")
            try:
                usage = shutil.disk_usage(target)
                return {
                    "ok": True,
                    "path": download_folder,
                    "free_bytes": usage.free,
                    "total_bytes": usage.total,
                    "used_bytes": usage.used,
                    "free_gb": round(usage.free / (1024**3), 2),
                    "total_gb": round(usage.total / (1024**3), 2),
                }
            except Exception as e:
                return {"ok": False, "error": str(e), "free_bytes": 0}

        return await asyncio.to_thread(_check)

    @app.get("/api/browsers")
    async def get_browsers():
        return {"browsers": detect_installed_browsers()}

    # ── Engine (yt-dlp / aria2c / ffmpeg) ─────────────────────────
    # ``/api/engines`` is the current endpoint; the two below it are kept
    # because older UI builds still call them.

    @app.get("/api/engines")
    async def get_engines():
        return {"ok": True, **await engine_status()}

    @app.post("/api/engines/update")
    async def update_engines(tool: str = ""):
        """Update one tool (``?tool=aria2c``) or all three when omitted."""
        single = {
            "ytdlp": update_ytdlp,
            "yt-dlp": update_ytdlp,
            "aria2c": update_aria2c,
            "ffmpeg": update_ffmpeg,
        }.get(tool.lower().strip())

        if single:
            res = await single()
            return {"ok": res.get("ok", False), "message": res.get("message", ""),
                    "updated_tool": tool, "status": await engine_status()}

        return await update_all()

    # ── Multi-Gateway Health & Updates ───────────────────────────

    @app.get("/api/gateways/health")
    async def get_gateways_health():
        from core.gateways.health import health_tracker
        return health_tracker.get_health_status()

    @app.post("/api/gateways/tiktok/update")
    async def update_tiktok_gateway(force: bool = False):
        from core.gateways.tiktok_updater import tiktok_updater
        return await tiktok_updater.stage_and_promote_update(force=force)

    @app.post("/api/gateways/tiktok/rollback")
    async def rollback_tiktok_gateway():
        from core.gateways.tiktok_updater import tiktok_updater
        return await tiktok_updater.rollback()

    @app.get("/api/clipboard")
    async def get_clipboard_text_endpoint():
        from core.clipboard import get_clipboard_text
        text = await asyncio.to_thread(get_clipboard_text)
        return {"ok": True, "text": text}


    # ── Application Auto-Update (GitHub Releases) ────────────────
    @app.get("/api/app/version")
    async def get_app_version():
        return {
            "ok": True,
            "version": APP_VERSION,
            "repo": getattr(app.state.settings, "github_repo", "kamstackbuild/Savitar"),
        }

    @app.get("/api/app/check-update")
    async def check_for_app_updates(repo: str = ""):
        target_repo = repo or getattr(app.state.settings, "github_repo", "kamstackbuild/Savitar")
        return await check_app_update(repo=target_repo, current_ver=APP_VERSION)

    @app.post("/api/app/open-url")
    async def open_external_url(req: Request):
        try:
            body = await req.json()
            url = (body.get("url") or "").strip()
            if url and (url.startswith("http://") or url.startswith("https://")):
                import webbrowser
                await asyncio.to_thread(webbrowser.open, url)
                return {"ok": True, "opened": url}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}
        return {"ok": False, "error": "Invalid URL"}

    @app.post("/api/app/focus")
    @app.get("/api/app/focus")
    async def focus_app_window():
        tray_icon = getattr(app.state, "tray_icon", None)
        if tray_icon and hasattr(tray_icon, "on_open") and callable(tray_icon.on_open):
            try:
                tray_icon.on_open()
                return {"ok": True, "focused": True}
            except Exception as e:
                return {"ok": False, "error": str(e)}
        return {"ok": True, "focused": False}

    return app
