import io
import multiprocessing
import os
import pathlib
import socket
import subprocess
import sys
import threading
import time

# ── 1. Freeze support for multiprocessing in PyInstaller bundles ──────────────
multiprocessing.freeze_support()

# ── 2. Intercept yt-dlp CLI delegation when running as frozen binary ─────────
# When downloader/extractor invokes [sys.executable, "-m", "yt_dlp", ...], handle
# it directly as a CLI tool without starting the GUI or background web server!
if len(sys.argv) > 2 and sys.argv[1] == "-m" and sys.argv[2] == "yt_dlp":
    import yt_dlp
    sys.exit(yt_dlp.main(sys.argv[3:]))

# ── 2. Safe Stream Wrappers for Windowed (console=False) Mode ─────────────────
class _SafeNullStream:
    def write(self, s):
        pass
    def flush(self):
        pass
    def isatty(self):
        return False
    def fileno(self):
        return -1

if sys.stdout is None or not hasattr(sys.stdout, 'isatty'):
    sys.stdout = _SafeNullStream()
if sys.stderr is None or not hasattr(sys.stderr, 'isatty'):
    sys.stderr = _SafeNullStream()
if sys.stdin is None:
    sys.stdin = io.StringIO()

_startup_error = []


def log_startup(message: str, exc: Exception | None = None):
    """Write timestamped startup diagnostics to %APPDATA%\\Savitar\\startup.log."""
    try:
        try:
            home_str = str(pathlib.Path.home())
        except Exception:
            import tempfile
            home_str = tempfile.gettempdir()
        appdata = os.environ.get('APPDATA') or os.environ.get('LOCALAPPDATA') or home_str
        log_dir = pathlib.Path(appdata) / 'Savitar'
        log_dir.mkdir(parents=True, exist_ok=True)
        log_file = log_dir / 'startup.log'
        ts = time.strftime('%Y-%m-%d %H:%M:%S')
        with open(log_file, 'a', encoding='utf-8') as f:
            f.write(f"[{ts}] {message}\n")
            if exc:
                import traceback
                f.write(traceback.format_exc() + "\n")
    except Exception:
        pass

def _has_webview2_binary_in_dir(folder: str) -> bool:
    """Return True if folder or an immediate version subfolder contains msedgewebview2.exe."""
    if not folder or not os.path.isdir(folder):
        return False
    if os.path.isfile(os.path.join(folder, "msedgewebview2.exe")):
        return True
    try:
        for entry in os.listdir(folder):
            if entry and os.path.isfile(os.path.join(folder, entry, "msedgewebview2.exe")):
                return True
    except Exception:
        pass
    return False


def check_webview2_installed() -> bool:
    """Verify that Microsoft Edge WebView2 Evergreen Runtime is installed with a real msedgewebview2.exe."""
    if sys.platform != "win32":
        return True

    # 1. Direct filesystem check — require actual msedgewebview2.exe inside version dir
    for folder in (
        r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application",
        r"C:\Program Files\Microsoft\EdgeWebView\Application",
        os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\EdgeWebView\Application"),
    ):
        if _has_webview2_binary_in_dir(folder):
            return True

    # 2. Registry InstallLocation / Location fallback — still require a real msedgewebview2.exe on disk
    # (Never trust stale pv / Uninstall keys alone when binaries are missing on a fresh/broken PC.)
    try:
        import winreg
        for root in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
            for sub in (
                r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
                r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft Edge WebView2 Runtime",
                r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft Edge WebView2 Runtime",
            ):
                try:
                    with winreg.OpenKey(root, sub) as key:
                        for val_name in ("InstallLocation", "Location"):
                            try:
                                val, _ = winreg.QueryValueEx(key, val_name)
                                candidate = os.path.expandvars(str(val or "").strip().strip('"'))
                                if _has_webview2_binary_in_dir(candidate):
                                    return True
                            except OSError:
                                pass
                except OSError:
                    pass
    except Exception:
        pass
    return False


def get_display_adapters() -> list[dict]:
    """Enumerate active Windows display adapters using Win32 EnumDisplayDevicesW."""
    if sys.platform != "win32":
        return []
    fake_adapter = os.environ.get("SAVITAR_FAKE_ADAPTER_NAME", "").strip()
    if fake_adapter:
        return [{"name": fake_adapter, "device_id": "SIMULATED", "attached": True}]
    adapters = []
    try:
        import ctypes
        import ctypes.wintypes as wintypes

        class DISPLAY_DEVICEW(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD),
                ("DeviceName", ctypes.c_wchar * 32),
                ("DeviceString", ctypes.c_wchar * 128),
                ("StateFlags", wintypes.DWORD),
                ("DeviceID", ctypes.c_wchar * 128),
                ("DeviceKey", ctypes.c_wchar * 128),
            ]

        user32 = ctypes.windll.user32
        DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 0x00000001
        DISPLAY_DEVICE_MIRRORING_DRIVER = 0x00000008
        seen = set()
        for idx in range(16):
            dd = DISPLAY_DEVICEW()
            dd.cb = ctypes.sizeof(DISPLAY_DEVICEW)
            if not user32.EnumDisplayDevicesW(None, idx, ctypes.byref(dd), 0):
                break
            if dd.StateFlags & DISPLAY_DEVICE_MIRRORING_DRIVER:
                continue
            name = (dd.DeviceString or "").strip()
            attached = bool(dd.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP)
            key = (name, dd.DeviceID, attached)
            if name and key not in seen:
                seen.add(key)
                adapters.append({"name": name, "device_id": dd.DeviceID, "attached": attached})
    except Exception:
        pass
    return adapters


_SOFTWARE_ADAPTER_TOKENS = (
    "microsoft basic display",
    "basic render",
    "standard vga",
    "vga compatible",
    "microsoft remote display",
    "citrix",
    "vmware svga",
    "virtualbox",
    "vbox",
    "hyper-v",
    "qxl",
    "bochs",
    "red hat",
    "parallels",
    "mirror",
    "indirect display",
)


def has_hardware_gpu_adapter(adapters: list[dict] | None) -> bool:
    """Return True only when an attached display adapter uses a real hardware GPU driver."""
    if not adapters:
        return False

    attached = [a for a in adapters if isinstance(a, dict) and a.get("attached", True)]
    candidates = attached if attached else [a for a in adapters if isinstance(a, dict)]
    for adapter in candidates:
        name = str(adapter.get("name") or "").strip().lower()
        if not name:
            continue
        if not any(tok in name for tok in _SOFTWARE_ADAPTER_TOKENS):
            return True
    return False


def _sample_blank_surface_from_bgra(buf: bytes, width: int, height: int) -> bool:
    """Return True if interior sampled pixels of a top-down 32bpp BGRA capture are solid white or black."""
    if not buf or width < 300 or height < 300:
        return False
    expected_len = width * height * 4
    if len(buf) < expected_len:
        return False

    x_start = max(16, int(width * 0.15))
    x_end = min(width - 16, int(width * 0.85))
    y_start = max(60, int(height * 0.20))
    y_end = min(height - 16, int(height * 0.90))
    if x_end <= x_start or y_end <= y_start:
        return False

    cols = 14
    rows = 15
    xs = [x_start + (i * (x_end - x_start)) // (cols - 1) for i in range(cols)]
    ys = [y_start + (j * (y_end - y_start)) // (rows - 1) for j in range(rows)]

    colors = set()
    all_white = True
    all_black = True
    for y in ys:
        row_off = y * width * 4
        for x in xs:
            idx = row_off + x * 4
            b = buf[idx]
            g = buf[idx + 1]
            r = buf[idx + 2]
            colors.add((r >> 2, g >> 2, b >> 2))
            if r < 250 or g < 250 or b < 250:
                all_white = False
            if r > 5 or g > 5 or b > 5:
                all_black = False
            if len(colors) > 2 or (not all_white and not all_black):
                return False

    return len(colors) <= 2 and (all_white or all_black)


def _is_window_surface_blank(hwnd: int) -> bool:
    """Capture a visible Win32 window non-blockingly and detect a solid white/black blank canvas."""
    if sys.platform != "win32" or not hwnd or int(hwnd) <= 0:
        return False
    try:
        import ctypes
        import ctypes.wintypes as wintypes

        user32 = ctypes.windll.user32
        gdi32 = ctypes.windll.gdi32
        hwnd_int = int(hwnd)
        if not user32.IsWindow(hwnd_int) or not user32.IsWindowVisible(hwnd_int) or user32.IsIconic(hwnd_int):
            return False

        rect = wintypes.RECT()
        if not user32.GetWindowRect(hwnd_int, ctypes.byref(rect)):
            return False
        w = int(rect.right - rect.left)
        h = int(rect.bottom - rect.top)
        if w < 300 or h < 300:
            return False

        class BITMAPINFOHEADER(ctypes.Structure):
            _fields_ = [
                ("biSize", wintypes.DWORD),
                ("biWidth", wintypes.LONG),
                ("biHeight", wintypes.LONG),
                ("biPlanes", wintypes.WORD),
                ("biBitCount", wintypes.WORD),
                ("biCompression", wintypes.DWORD),
                ("biSizeImage", wintypes.DWORD),
                ("biXPelsPerMeter", wintypes.LONG),
                ("biYPelsPerMeter", wintypes.LONG),
                ("biClrUsed", wintypes.DWORD),
                ("biClrImportant", wintypes.DWORD),
            ]

        class BITMAPINFO(ctypes.Structure):
            _fields_ = [
                ("bmiHeader", BITMAPINFOHEADER),
                ("bmiColors", wintypes.DWORD * 3),
            ]

        wnd_dc = user32.GetWindowDC(hwnd_int)
        if not wnd_dc:
            return False
        mem_dc = None
        bmp = None
        old_obj = None
        try:
            mem_dc = gdi32.CreateCompatibleDC(wnd_dc)
            bmp = gdi32.CreateCompatibleBitmap(wnd_dc, w, h)
            if not mem_dc or not bmp:
                return False
            old_obj = gdi32.SelectObject(mem_dc, bmp)
            # PW_RENDERFULLCONTENT = 2 captures WebView2 DirectComposition output on Win8.1/10/11
            ok = user32.PrintWindow(hwnd_int, mem_dc, 2)
            if not ok:
                ok = user32.PrintWindow(hwnd_int, mem_dc, 0)
            if not ok:
                return False

            bmi = BITMAPINFO()
            bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
            bmi.bmiHeader.biWidth = w
            bmi.bmiHeader.biHeight = -h  # top-down DIB
            bmi.bmiHeader.biPlanes = 1
            bmi.bmiHeader.biBitCount = 32
            bmi.bmiHeader.biCompression = 0  # BI_RGB

            buf = ctypes.create_string_buffer(w * h * 4)
            rows = gdi32.GetDIBits(mem_dc, bmp, 0, h, buf, ctypes.byref(bmi), 0)
            if rows <= 0:
                return False
            return _sample_blank_surface_from_bgra(buf.raw, w, h)
        finally:
            if old_obj and mem_dc:
                try:
                    gdi32.SelectObject(mem_dc, old_obj)
                except Exception:
                    pass
            if bmp:
                try:
                    gdi32.DeleteObject(bmp)
                except Exception:
                    pass
            if mem_dc:
                try:
                    gdi32.DeleteDC(mem_dc)
                except Exception:
                    pass
            try:
                user32.ReleaseDC(hwnd_int, wnd_dc)
            except Exception:
                pass
    except Exception:
        return False


def _gpu_fallback_marker_path() -> pathlib.Path:
    """Return path to sentinel file written when WebView2 hardware GPU fails."""
    localappdata = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA") or str(pathlib.Path.home())
    return pathlib.Path(localappdata) / "Savitar" / "webview_software_mode.flag"


def _strip_browser_flag(args_str: str, flag_to_strip: str) -> str:
    """Remove a specific Chromium CLI flag cleanly from an argument string."""
    parts = [p for p in (args_str or "").split() if p and p.lower() != flag_to_strip.lower()]
    return " ".join(parts).strip()


def configure_webview2_browser_args(
    software_mode: bool = False,
    argv: list[str] | None = None,
    environ: dict | None = None,
    marker_path: pathlib.Path | None = None,
    adapters: list[dict] | None = None,
) -> tuple[bool, str | None]:
    """Configure WebView2 Chromium arguments for reliable rendering with or without a GPU.

    Automatically switches WebView2 to safe software compositing
    (--disable-gpu --disable-gpu-compositing) when no hardware GPU driver is
    detected (e.g. Microsoft Basic Display Adapter / fresh Windows without
    GPU drivers), when --software-render / SAVITAR_SOFTWARE_RENDER is set, or
    when the software-mode sentinel exists.

    CRITICAL: Never pass --disable-software-rasterizer alongside --disable-gpu;
    doing so disables SwiftShader/software fallback and renders a solid white
    screen on fresh WebView2 profiles and no-GPU systems.
    """
    env = os.environ if environ is None else environ
    args = sys.argv if argv is None else argv
    marker = _gpu_fallback_marker_path() if marker_path is None else marker_path

    no_hw_gpu = adapters is not None and not has_hardware_gpu_adapter(adapters)
    force_sw = bool(
        software_mode
        or no_hw_gpu
        or "--software-render" in args
        or env.get("SAVITAR_SOFTWARE_RENDER", "").strip().lower() in ("1", "true", "yes")
        or (marker is not None and marker.is_file())
    )

    existing = _strip_browser_flag(
        env.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", ""),
        "--disable-software-rasterizer",
    )
    if force_sw:
        tokens = existing.split() if existing else []
        for req in ("--disable-gpu", "--disable-gpu-compositing"):
            if req not in tokens:
                tokens.append(req)
        final_args = " ".join(tokens)
        env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = final_args
        return True, final_args

    if existing:
        env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = existing
        return False, existing

    env.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)
    return False, None


def get_work_area_logical_size() -> tuple[int, int] | None:
    """Query primary monitor logical work area (width, height) using Win32 DPI-aware APIs."""
    if sys.platform != "win32":
        return None
    try:
        import ctypes
        import ctypes.wintypes as wintypes

        user32 = ctypes.windll.user32
        rect = wintypes.RECT()
        SPI_GETWORKAREA = 0x0030
        if not user32.SystemParametersInfoW(SPI_GETWORKAREA, 0, ctypes.byref(rect), 0):
            return None
        phys_w = rect.right - rect.left
        phys_h = rect.bottom - rect.top
        awareness = 0
        try:
            ctx = user32.GetThreadDpiAwarenessContext()
            awareness = int(user32.GetAwarenessFromDpiAwarenessContext(ctx))
        except Exception:
            awareness = 0
        scale = 1.0
        if awareness != 0:
            try:
                dpi = user32.GetDpiForSystem() or 96
                scale = max(1.0, dpi / 96.0)
            except Exception:
                scale = 1.0
        return (int(phys_w / scale), int(phys_h / scale))
    except Exception:
        return None


def compute_initial_window_bounds(
    requested_width: int,
    requested_height: int,
    work_area: tuple[int, int] | None = None,
) -> tuple[int, int, tuple[int, int]]:
    """Clamp initial window size and min_size so low-res displays (800x600 / 1024x768) never overflow."""
    wa = work_area if work_area is not None else get_work_area_logical_size()
    w = max(640, int(requested_width or 1280))
    h = max(480, int(requested_height or 800))
    min_w, min_h = 800, 600
    if wa and wa[0] > 0 and wa[1] > 0:
        wa_w, wa_h = wa
        w = min(w, max(640, wa_w - 24))
        h = min(h, max(440, wa_h - 24))
        min_w = min(min_w, max(480, wa_w - 40), w)
        min_h = min(min_h, max(360, wa_h - 40), h)
    return w, h, (min_w, min_h)

def is_webview2_usable() -> bool:
    """Verify that pywebview will actually use EdgeChromium rather than dead MSHTML."""
    if sys.platform != "win32":
        return True
    try:
        import webview.platforms.winforms as wf
        ic = bool(getattr(wf, "is_chromium", False))
        rend = str(getattr(wf, "renderer", "") or "")
        log_startup(f"WebView2 backend check: is_chromium={ic}, renderer={rend!r}")
        return bool(ic and rend != "mshtml")
    except Exception as exc:
        log_startup(f"is_webview2_usable check failed: {exc}")
        return False

def ensure_webview2_ready(retries: int = 3, delay: float = 1.0) -> bool:
    """Check WebView2; if missing, attempt silent background install of bundled bootstrapper."""
    for attempt in range(retries):
        if check_webview2_installed():
            return True
        if attempt < retries - 1:
            time.sleep(delay)

    from core.binaries import app_dir, resource_path
    candidates = [
        str(resource_path("installer/redist/MicrosoftEdgeWebView2RuntimeInstallerX64.exe")),
        str(app_dir() / "installer" / "redist" / "MicrosoftEdgeWebView2RuntimeInstallerX64.exe"),
        str(app_dir() / "redist" / "MicrosoftEdgeWebView2RuntimeInstallerX64.exe"),
        str(resource_path("MicrosoftEdgeWebview2Setup.exe")),
        str(app_dir() / "MicrosoftEdgeWebview2Setup.exe"),
        str(app_dir() / "bin" / "MicrosoftEdgeWebview2Setup.exe"),
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "MicrosoftEdgeWebview2Setup.exe"),
    ]

    for installer in candidates:
        if os.path.isfile(installer):
            try:
                proc = subprocess.run([installer, "/silent", "/install"], capture_output=True, timeout=120)
                if proc.returncode == 0 and check_webview2_installed():
                    return True
            except Exception as exc:
                log_startup(f"WebView2 silent installer error: {exc}", exc=exc)
    return check_webview2_installed()

def show_webview2_missing_dialog():
    """Prompt user to download official Microsoft Edge WebView2 runtime if missing."""
    try:
        import ctypes
        import webbrowser
        MB_YESNO = 0x04
        MB_ICONWARNING = 0x30
        IDYES = 6
        msg = (
            "Microsoft Edge WebView2 Runtime is required to run Savitar, "
            "but it was not found on this computer.\n\n"
            "Would you like to open Microsoft's official download page to install it now?"
        )
        res = ctypes.windll.user32.MessageBoxW(0, msg, "Savitar - Component Required", MB_YESNO | MB_ICONWARNING)
        if res == IDYES:
            webbrowser.open("https://go.microsoft.com/fwlink/p/?LinkId=2124703")
    except Exception:
        pass

def find_free_port(max_retries: int = 5, backoff_base: float = 0.5) -> int:
    """Find an available loopback port with retries and backoff for early Windows logon."""
    for attempt in range(max_retries):
        for test_port in (48921, 48922, 48923, 48924, 48925):
            try:
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                    s.bind(('127.0.0.1', test_port))
                    return test_port
            except OSError:
                continue
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind(('127.0.0.1', 0))
                return s.getsockname()[1]
        except OSError as bind_err:
            log_startup(f"find_free_port attempt {attempt + 1}/{max_retries} failed: {bind_err}")
            if attempt < max_retries - 1:
                time.sleep(backoff_base * (1.5 ** attempt))
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]

_app_instance = None

from core.clipboard import get_clipboard_text as get_native_clipboard_text



def start_server(port: int):
    global _app_instance
    try:
        import uvicorn
        from server import create_app
        _app_instance = create_app()
        config = uvicorn.Config(
            app=_app_instance,
            host='127.0.0.1',
            port=port,
            log_config=None,
            log_level='critical',
            access_log=False,
            use_colors=False,
        )
        server = uvicorn.Server(config)
        server.run()
    except Exception as exc:
        import traceback
        err_msg = traceback.format_exc()
        _startup_error.append(err_msg)
        log_startup(f"start_server exception on port {port}: {exc}", exc=exc)
        try:
            log_path = pathlib.Path(os.environ.get('LOCALAPPDATA', '')) / 'Savitar' / 'startup_error.log'
            log_path.parent.mkdir(parents=True, exist_ok=True)
            log_path.write_text(err_msg, encoding='utf-8')
        except Exception:
            pass

def wait_for_server(port: int, timeout: float = 25.0):
    start = time.time()
    while time.time() - start < timeout:
        if _startup_error:
            log_startup(f"wait_for_server detected startup error on port {port}: {_startup_error[0]}")
            return False
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=0.5):
                return True
        except (ConnectionRefusedError, OSError):
            time.sleep(0.1)
    log_startup(f"wait_for_server timed out waiting for port {port} after {timeout}s")
    return False

def _run_main():
    from core.binaries import data_dir, resource_root
    base_dir = resource_root()
    sys.path.insert(0, str(base_dir))

    # In frozen mode, change working directory to user data_dir to prevent writing beside the exe
    if getattr(sys, 'frozen', False):
        try:
            d = data_dir()
            d.mkdir(parents=True, exist_ok=True)
            os.chdir(str(d))
        except Exception:
            pass
    else:
        os.chdir(str(base_dir))

    from core.protocol import register_savitar_protocol, parse_protocol_argument
    try:
        register_savitar_protocol()
    except Exception as proto_err:
        log_startup(f"Protocol registration non-fatal error: {proto_err}")

    target_download_url = None
    launch_ipc_cmd = "SHOW"

    for arg in sys.argv[1:]:
        parsed_proto = parse_protocol_argument(arg)
        if parsed_proto:
            if parsed_proto["action"] == "download" and parsed_proto["url"]:
                target_download_url = parsed_proto["url"]
                launch_ipc_cmd = f"DOWNLOAD:{target_download_url}"
            elif parsed_proto["action"] == "open":
                launch_ipc_cmd = "SHOW"
            break

    wait_pid = _parse_wait_pid(sys.argv[1:])
    if wait_pid:
        log_startup(f"Waiting briefly for previous instance PID={wait_pid} to exit before relaunch...")
        _wait_for_pid_exit(wait_pid, timeout=5.0)

    from core.single_instance import SingleInstance
    single_instance = SingleInstance()
    if not single_instance.acquire(launch_cmd=launch_ipc_cmd):
        # Another instance is already running; it was signaled to restore its window and download.
        log_startup(f"Existing Savitar instance detected; primary signaled ({launch_ipc_cmd}), exiting this launch.")
        sys.exit(0)

    ensure_webview2_ready()

    from core.settings import AppSettings
    from core.tray import WindowsTrayIcon

    try:
        settings = AppSettings.load()
    except Exception as st_err:
        log_startup(f"Failed to load AppSettings: {st_err}")
        class DummySettings:
            window_width = 1280
            window_height = 800
        settings = DummySettings()

    port = find_free_port()
    log_startup(f"Allocated server port: {port}")

    server_thread = threading.Thread(target=start_server, args=(port,), daemon=True)
    server_thread.start()

    if not wait_for_server(port, timeout=25.0):
        err_detail = _startup_error[0] if _startup_error else "Could not bind to 127.0.0.1 or port in use."
        log_startup(f"Savitar backend server failed to initialize: {err_detail}")
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(
                0,
                f"Savitar backend server failed to initialize:\n\n{err_detail[:250]}",
                "Savitar Startup Error",
                0x10,
            )
        except Exception:
            pass
        sys.exit(1)

    if not is_webview2_usable():
        log_startup("Fatal: Microsoft Edge WebView2 runtime is missing or unusable.")
        try:
            import ctypes
            msg = (
                "Microsoft Edge WebView2 Runtime is required to run Savitar.\n\n"
                "Please run the Savitar Setup installer or download the WebView2 Runtime from Microsoft."
            )
            ctypes.windll.user32.MessageBoxW(0, msg, "Savitar - Component Required", 0x10)
        except Exception:
            pass
        sys.exit(1)

    is_background = ("--background" in sys.argv or "--minimized" in sys.argv) and not bool(target_download_url)
    window = None

    icon_path = str((base_dir / 'static' / 'icon.ico').resolve()) if (base_dir / 'static' / 'icon.ico').exists() else None

    adapters = get_display_adapters()
    has_hw_gpu = has_hardware_gpu_adapter(adapters)
    is_software_mode, active_browser_args = configure_webview2_browser_args(adapters=adapters)
    init_w, init_h, init_min_size = compute_initial_window_bounds(
        getattr(settings, 'window_width', 1280),
        getattr(settings, 'window_height', 800),
    )
    log_startup(
        f"Display init: adapters={[a.get('name') for a in adapters]}, "
        f"has_hardware_gpu={has_hw_gpu}, "
        f"software_mode={is_software_mode}, browser_args={active_browser_args!r}, "
        f"bounds=({init_w}x{init_h}, min={init_min_size})"
    )

    try:
        import webview
        window = webview.create_window(
            'Savitar',
            url=f'http://127.0.0.1:{port}',
            width=init_w,
            height=init_h,
            min_size=init_min_size,
            resizable=True,
            text_select=True,
            hidden=is_background,
            maximized=False,
        )
        if icon_path:
            import ctypes
            try:
                # webview doesn't easily expose setting icon on Windows edgechromium without pywin32, but we can try
                pass
            except Exception:
                pass
    except Exception as cw_err:
        log_startup(f"webview.create_window error: {cw_err}")
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(
                0,
                f"Failed to create Savitar application window:\n\n{cw_err}",
                "Savitar Startup Error",
                0x10,
            )
        except Exception:
            pass
        sys.exit(1)

    is_quitting = False
    tray_icon = None

    def on_restore():
        if window:
            try:
                window.show()
                window.restore()
            except Exception:
                pass
            # Ensure WinForms Form becomes visible & shown in taskbar even if launched with --background (hidden=True)
            try:
                form = getattr(window, "native", None)
                if form is not None and not getattr(form, "IsDisposed", False):
                    from System import Action
                    from System.Windows.Forms import FormWindowState

                    def _winforms_show():
                        try:
                            form.ShowInTaskbar = True
                            form.Visible = True
                            form.Show()
                            if form.WindowState == FormWindowState.Minimized:
                                form.WindowState = FormWindowState.Normal
                            form.TopMost = True
                            form.Activate()
                            form.TopMost = False
                        except Exception:
                            pass

                    if getattr(form, "InvokeRequired", False):
                        form.Invoke(Action(_winforms_show))
                    else:
                        _winforms_show()
            except Exception:
                pass
            try:
                import ctypes
                import ctypes.wintypes
                user32 = ctypes.windll.user32
                my_pid = os.getpid()
                target_hwnd = None

                def _find_my_win(h, _):
                    nonlocal target_hwnd
                    pid = ctypes.wintypes.DWORD()
                    user32.GetWindowThreadProcessId(h, ctypes.byref(pid))
                    if pid.value == my_pid:
                        cls_buf = ctypes.create_unicode_buffer(256)
                        title_buf = ctypes.create_unicode_buffer(256)
                        user32.GetClassNameW(h, cls_buf, 256)
                        user32.GetWindowTextW(h, title_buf, 256)
                        if (
                            not cls_buf.value.startswith("SavitarTray_")
                            and "Savitar" in title_buf.value
                        ):
                            target_hwnd = h
                            return False
                    return True

                PROC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
                user32.EnumWindows(PROC(_find_my_win), 0)

                if target_hwnd:
                    user32.ShowWindow(target_hwnd, 9)
                    user32.SetForegroundWindow(target_hwnd)
                    if tray_icon and getattr(tray_icon, "h_icon", 0):
                        user32.SendMessageW(target_hwnd, 0x0080, 1, tray_icon.h_icon)
                        user32.SendMessageW(target_hwnd, 0x0080, 0, tray_icon.h_icon)
            except Exception:
                pass

    def on_remote_download(url: str):
        log_startup(f"Remote download IPC received: {url}")
        on_restore()
        def _bg_dl():
            time.sleep(0.3)
            try:
                _execute_quick_download(url, port)
            except Exception as dl_err:
                log_startup(f"Remote download error: {dl_err}")
        threading.Thread(target=_bg_dl, daemon=True).start()

    single_instance.set_on_show(on_restore)
    single_instance.set_on_download(on_remote_download)

    if target_download_url:
        log_startup(f"Initial launch download queued: {target_download_url}")
        def _initial_dl():
            time.sleep(1.0)
            try:
                _execute_quick_download(target_download_url, port)
            except Exception as init_err:
                log_startup(f"Initial launch download error: {init_err}")
        threading.Thread(target=_initial_dl, daemon=True).start()

    def on_exit():
        nonlocal is_quitting
        is_quitting = True
        try:
            if _app_instance:
                _app_instance.state.download_manager.stop_all_processes()
        except Exception:
            pass
        try:
            single_instance.release()
        except Exception:
            pass
        if tray_icon:
            tray_icon.stop()
        if window:
            try:
                window.destroy()
            except Exception:
                pass
        os._exit(0)

    def handle_quick_download():
        # post_hotkey_delay=True: waits for Ctrl/Shift keys to release before
        # accessing clipboard — fixes "empty clipboard" false positive on hotkey trigger
        text = (get_native_clipboard_text(post_hotkey_delay=True) or "").strip()
        if not text:
            if tray_icon:
                tray_icon.show_notification("Savitar Quick Download", "Clipboard is empty. Copy a video link first.")
            return

        url = text
        if not (url.startswith("http://") or url.startswith("https://") or "://" in url):
            if any(d in url.lower() for d in ("youtube.com", "youtu.be", "tiktok.com", "instagram.com", "twitter.com", "x.com", "facebook.com", "fb.watch", "reddit.com", "pin.it", "pinterest.com")):
                url = "https://" + url
            else:
                if tray_icon:
                    tray_icon.show_notification("Savitar Quick Download", "Copied text is not a recognized video link.")
                return

        if tray_icon:
            tray_icon.show_notification("Savitar Quick Download", f"Processing video link...\n{url[:45]}...")

        def _bg_quick_download():
            try:
                _execute_quick_download(url, port)
            except Exception as bg_err:
                if tray_icon:
                    tray_icon.show_notification("Savitar Quick Download", f"Error: {bg_err}")

        threading.Thread(target=_bg_quick_download, daemon=True).start()

    def _execute_quick_download(media_url: str, server_port: int):
        import urllib.request
        import json
        from core.settings import AppSettings

        st = AppSettings.load()
        extract_url = f"http://127.0.0.1:{server_port}/api/extract"
        req_data = json.dumps({"url": media_url}).encode("utf-8")
        req = urllib.request.Request(
            extract_url,
            data=req_data,
            headers={"Content-Type": "application/json"},
        )
        try:
            # The first extraction after a start can take well over 40 seconds
            with urllib.request.urlopen(req, timeout=150) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            if tray_icon:
                tray_icon.show_notification("Savitar Quick Download", f"Could not extract video: {exc}")
            return

        if not data.get("ok") or not data.get("formats"):
            msg = data.get("message") or "No downloadable streams found."
            if tray_icon:
                tray_icon.show_notification("Savitar Quick Download", msg)
            return

        formats = data.get("formats", [])
        chosen = None
        pq = (getattr(st, "preferred_quality", "best") or "best").lower().strip()

        presets = [f for f in formats if f.get("kind") == "preset"]
        candidates = presets if presets else formats

        if pq == "audio":
            for f in candidates:
                if f.get("audio_only") or f.get("tier") == "audio":
                    chosen = f
                    break
        elif pq in ("best", "max"):
            for f in candidates:
                lbl = (f.get("label") or "").lower()
                if "max quality" in lbl or f.get("recommended"):
                    chosen = f
                    break
            if not chosen and candidates:
                chosen = max(candidates, key=lambda f: (f.get("height", 0) or 0))
        else:
            target_h = int(pq.replace("p", "")) if pq.endswith("p") and pq[:-1].isdigit() else 0
            if target_h:
                best_match = None
                best_diff = 99999
                for f in candidates:
                    h = f.get("height", 0) or 0
                    sublabel = (f.get("sublabel") or "").lower()
                    if sublabel == pq or h == target_h:
                        chosen = f
                        break
                    if 0 < h <= target_h:
                        diff = target_h - h
                        if diff < best_diff:
                            best_diff = diff
                            best_match = f
                if not chosen and best_match:
                    chosen = best_match

        if not chosen:
            chosen = next((f for f in candidates if f.get("recommended")), None)
        if not chosen:
            for f in formats:
                if f.get("quality") in ("1080p", "720p", "best") and f.get("has_audio", True):
                    chosen = f
                    break
        if not chosen:
            chosen = formats[0]

        format_id = chosen.get("format_id", "")
        if not format_id or format_id in ("best", "max"):
            format_id = "bestvideo+bestaudio/best"
        needs_merge = bool(chosen.get("needs_merge")) or ("+" in format_id)
        direct_url = chosen.get("url", "") if (chosen.get("url") and not needs_merge and chosen.get("has_audio") is not False and "+" not in format_id) else ""

        dl_payload = {
            "video_url": media_url,
            "format_id": format_id,
            "direct_url": direct_url or "",
            "needs_merge": bool(chosen.get("needs_merge")),
            "has_audio": chosen.get("has_audio") is not False,
            "title": data.get("title") or "Video",
            "format_label": chosen.get("label") or chosen.get("sublabel") or "Video",
            "thumbnail": data.get("thumbnail") or "",
            "platform": data.get("source_platform") or "video",
            "quality": chosen.get("sublabel") or (chosen.get("label", "").split()[0] if chosen.get("label") else ""),
            "duration": int(data.get("duration_seconds") or 0),
            "total_bytes": int(chosen.get("filesize_bytes") or chosen.get("filesize") or 0),
            "media_kind": chosen.get("media_kind") or data.get("media_kind") or "video",
            "format_ext": chosen.get("ext") or "",
        }

        dl_url = f"http://127.0.0.1:{server_port}/api/download"
        dl_data = json.dumps(dl_payload).encode("utf-8")
        dl_req = urllib.request.Request(
            dl_url,
            data=dl_data,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(dl_req, timeout=15) as dl_resp:
                res_dl = json.loads(dl_resp.read().decode("utf-8"))
        except Exception as dl_err:
            if tray_icon:
                tray_icon.show_notification("Savitar Quick Download", f"Download start error: {dl_err}")
            return

        if tray_icon:
            title = data.get("title", "Video")
            tray_icon.show_notification("Download Started", f"{title[:50]}")

    if _app_instance and hasattr(_app_instance.state, "download_manager"):
        def _on_task_done(t):
            if tray_icon:
                tray_icon.show_notification("Download Complete", f"{t.title[:50]} finished!")
        _app_instance.state.download_manager.on_task_completed = _on_task_done

    tray_icon = WindowsTrayIcon(
        title="Savitar - Video Downloader",
        on_open=on_restore,
        on_exit=on_exit,
        on_quick_download=handle_quick_download,
        quick_download_enabled=getattr(settings, "quick_download_shortcut", True),
    )
    if _app_instance:
        _app_instance.state.tray_icon = tray_icon
    tray_icon.start()

    def on_closing():
        nonlocal is_quitting
        if is_quitting:
            return True
        try:
            window.hide()
            tray_icon.show_notification(
                "Savitar",
                "Savitar is running in the background. Downloads will continue.",
            )
        except Exception:
            pass
        return False

    window.events.closing += on_closing

    should_maximize = not is_background
    window_shown_at = [None]
    def on_shown():
        window_shown_at[0] = time.monotonic()
        if should_maximize:
            def _safe_maximize():
                try:
                    if window:
                        window.maximize()
                except Exception:
                    pass
            try:
                threading.Timer(0.15, _safe_maximize).start()
            except Exception:
                pass

    window.events.shown += on_shown

    localappdata = os.environ.get('LOCALAPPDATA') or os.environ.get('APPDATA') or str(pathlib.Path.home())
    use_fresh_cache = "--fresh-webview-cache" in sys.argv
    webview_data_dir = prepare_webview_data_dir(
        localappdata=localappdata,
        fresh=use_fresh_cache,
    )
    log_startup(
        f"WebView2 storage prepared: path={webview_data_dir}, "
        f"elevated={is_process_elevated()}, fresh={use_fresh_cache}"
    )

    recovery_triggered = [False]
    fatal_recovery_error = [None]

    def _trigger_software_recovery(reason: str):
        """Persist software-render fallback marker and relaunch cleanly once inside Savitar's window."""
        log_startup(f"WebView2 failure detected ({reason}); evaluating recovery...")
        if recovery_triggered[0] or "--recovery-attempted" in sys.argv:
            log_startup(
                "WebView2 recovery attempt already exhausted; closing hidden window for native error dialog."
            )
            fatal_recovery_error[0] = reason
            try:
                if window:
                    window.destroy()
            except Exception:
                os._exit(1)
            return

        recovery_triggered[0] = True
        try:
            marker = _gpu_fallback_marker_path()
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.write_text(f"{reason}\n", encoding="utf-8")
        except Exception:
            pass

        try:
            if tray_icon:
                tray_icon.stop()
        except Exception:
            pass

        try:
            single_instance.release()
        except Exception:
            pass

        try:
            cmd = _build_recovery_cmd(os.getpid())
            subprocess.Popen(cmd, cwd=os.getcwd())
        except Exception as rex:
            log_startup(f"Software recovery relaunch failed: {rex}", exc=rex)

        # Ensure a deadlocked UI thread cannot leave a ghost frozen window behind after relaunch.
        try:
            force_exit = threading.Timer(2.5, lambda: os._exit(0))
            force_exit.daemon = True
            force_exit.start()
        except Exception:
            pass

        try:
            if window:
                window.destroy()
        except Exception:
            os._exit(0)

    def _on_webview_started(win):
        """Attach WebView2 CoreWebView2 init, navigation, crash, and blank-surface watchdogs."""
        if sys.platform != "win32" or win is None:
            return
        try:
            form = None
            wv = None
            for _ in range(160):
                form = getattr(win, "native", None)
                browser = getattr(form, "browser", None) if form is not None else None
                wv = getattr(browser, "webview", None) if browser is not None else None
                if form is not None and wv is not None:
                    break
                time.sleep(0.05)

            if form is None or wv is None:
                log_startup("WebView2 diagnostic hooks skipped: native browser control did not initialize within timeout.")
                if not is_background:
                    _trigger_software_recovery("NativeWebViewNotCreated")
                return

            from System import Action

            core_state = {
                "ready": False,
                "hooks_attached": False,
                "ready_at": None,
                "nav_ok": False,
                "nav_retried": False,
                "hwnd": None,
            }

            def _attach_core_hooks(core_wv):
                if core_wv is None or core_state["hooks_attached"]:
                    return
                core_state["hooks_attached"] = True
                core_state["ready"] = True
                core_state["ready_at"] = time.monotonic()

                def _on_process_failed(sender, args):
                    try:
                        kind = str(getattr(args, "ProcessFailedKind", "Unknown"))
                    except Exception:
                        kind = "Unknown"
                    log_startup(f"CoreWebView2 ProcessFailed: kind={kind}")
                    if any(k in kind for k in ("BrowserProcessExited", "RenderProcessExited", "GpuProcessExited")):
                        _trigger_software_recovery(f"ProcessFailed:{kind}")

                def _on_nav_completed(sender, args):
                    try:
                        is_ok = bool(getattr(args, "IsSuccess", True))
                    except Exception:
                        is_ok = True
                    if is_ok:
                        core_state["nav_ok"] = True
                        log_startup("CoreWebView2 NavigationCompleted: success")
                        return
                    try:
                        status = str(getattr(args, "WebErrorStatus", "Unknown"))
                    except Exception:
                        status = "Unknown"
                    log_startup(f"CoreWebView2 NavigationCompleted failed: status={status}")
                    if not core_state["nav_retried"] and "OperationCanceled" not in status:
                        core_state["nav_retried"] = True
                        def _retry_load():
                            time.sleep(0.5)
                            try:
                                if not getattr(form, "IsDisposed", False):
                                    win.load_url(f'http://127.0.0.1:{port}')
                            except Exception as nav_retry_err:
                                log_startup(f"NavigationCompleted retry failed: {nav_retry_err}")
                        threading.Thread(target=_retry_load, daemon=True).start()

                try:
                    core_wv.ProcessFailed += _on_process_failed
                except Exception as pf_err:
                    log_startup(f"ProcessFailed hook warning: {pf_err}")
                try:
                    core_wv.NavigationCompleted += _on_nav_completed
                except Exception as nav_err:
                    log_startup(f"NavigationCompleted hook warning: {nav_err}")

            def _wire_handlers():
                try:
                    try:
                        if getattr(form, "IsHandleCreated", False):
                            core_state["hwnd"] = int(form.Handle.ToInt64())
                    except Exception:
                        pass

                    def _on_init_completed(sender, args):
                        try:
                            ok = bool(getattr(args, "IsSuccess", True))
                        except Exception:
                            ok = True
                        if not ok:
                            err_obj = getattr(args, "InitializationException", None)
                            log_startup(f"CoreWebView2InitializationCompleted failed: {err_obj}")
                            _trigger_software_recovery(f"InitFailed:{err_obj}")
                            return
                        _attach_core_hooks(getattr(wv, "CoreWebView2", None))

                    wv.CoreWebView2InitializationCompleted += _on_init_completed
                    existing_core = getattr(wv, "CoreWebView2", None)
                    if existing_core is not None:
                        _attach_core_hooks(existing_core)
                    log_startup(
                        f"WebView2 diagnostic hooks attached "
                        f"(core_ready={core_state['ready']}, hooks_attached={core_state['hooks_attached']})"
                    )
                except Exception as hook_err:
                    log_startup(f"WebView2 diagnostic hook warning: {hook_err}")

            if not getattr(form, "IsHandleCreated", False) and not getattr(form, "IsDisposed", False):
                for _ in range(80):
                    if getattr(form, "IsHandleCreated", False) or getattr(form, "IsDisposed", False):
                        break
                    time.sleep(0.05)

            if getattr(form, "IsHandleCreated", False) and not getattr(form, "IsDisposed", False):
                form.Invoke(Action(_wire_handlers))
            else:
                log_startup("WebView2 diagnostic hooks skipped: form handle not created yet (background mode).")
                if not is_background and not getattr(form, "IsDisposed", False):
                    _trigger_software_recovery("FormHandleNotCreated")
                return

            if not is_background:
                def _ui_watchdog():
                    # Phase 1: Ensure CoreWebView2 finishes initialization within 12s
                    deadline = time.monotonic() + 12.0
                    while time.monotonic() < deadline:
                        if core_state["ready"] or recovery_triggered[0] or getattr(form, "IsDisposed", False):
                            break
                        time.sleep(0.4)

                    if recovery_triggered[0] or getattr(form, "IsDisposed", False):
                        return

                    if not core_state["ready"]:
                        log_startup("CoreWebView2 initialization did not complete within 12s; triggering software recovery.")
                        _trigger_software_recovery("CoreWebView2InitTimeout")
                        return

                    # Phase 2: When GPU compositing is active on first attempt, verify rendered pixels aren't blank
                    if is_software_mode or "--recovery-attempted" in sys.argv:
                        return

                    shown_wait_deadline = time.monotonic() + 15.0
                    while time.monotonic() < shown_wait_deadline:
                        if recovery_triggered[0] or getattr(form, "IsDisposed", False):
                            return
                        if window_shown_at[0] is not None:
                            ref_t = max(window_shown_at[0], core_state["ready_at"] or window_shown_at[0])
                            if (time.monotonic() - ref_t) >= 4.5:
                                break
                        time.sleep(0.4)

                    if recovery_triggered[0] or getattr(form, "IsDisposed", False) or window_shown_at[0] is None:
                        return

                    hwnd = core_state.get("hwnd")
                    if not hwnd:
                        return

                    if _is_window_surface_blank(hwnd):
                        log_startup("BlankSurfaceWatchdog sample 1/2 detected solid blank canvas; rechecking in 1.5s...")
                        time.sleep(1.5)
                        if recovery_triggered[0] or getattr(form, "IsDisposed", False):
                            return
                        if _is_window_surface_blank(hwnd):
                            log_startup("BlankSurfaceWatchdog sample 2/2 confirmed solid blank canvas; triggering software recovery.")
                            _trigger_software_recovery("BlankSurfaceWatchdog")

                threading.Thread(target=_ui_watchdog, daemon=True).start()
        except Exception as outer_hook_err:
            log_startup(f"_on_webview_started warning: {outer_hook_err}")

    try:
        import webview
        webview.start(
            _on_webview_started,
            window,
            debug=not getattr(sys, "frozen", False),
            private_mode=False,
            storage_path=str(webview_data_dir),
            gui='edgechromium',
        )
    except Exception as w_exc:
        import traceback
        err = traceback.format_exc()
        log_startup(f"webview.start fatal error: {err}")
        try:
            log_path = pathlib.Path(os.environ.get('LOCALAPPDATA', '')) / 'Savitar' / 'webview_error.log'
            log_path.parent.mkdir(parents=True, exist_ok=True)
            log_path.write_text(err, encoding='utf-8')
        except Exception:
            pass
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(
                0,
                f"Savitar encountered a fatal display error:\n\n{w_exc}",
                "Savitar Fatal Error",
                0x10,
            )
        except Exception:
            pass
    finally:
        try:
            single_instance.release()
        except Exception:
            pass
        if tray_icon:
            tray_icon.stop()

    if fatal_recovery_error[0]:
        err_text = f"WebView2 recovery failed: {fatal_recovery_error[0]}"
        try:
            log_path = pathlib.Path(os.environ.get('LOCALAPPDATA', '')) / 'Savitar' / 'webview_error.log'
            log_path.parent.mkdir(parents=True, exist_ok=True)
            log_path.write_text(err_text, encoding='utf-8')
        except Exception:
            pass
        if show_webview_recovery_failed_dialog(fatal_recovery_error[0]):
            try:
                subprocess.Popen(_build_recovery_cmd(os.getpid()), cwd=os.getcwd())
            except Exception as retry_exc:
                log_startup(f"Manual retry relaunch failed: {retry_exc}", exc=retry_exc)


def is_process_elevated() -> bool:
    """Return True if the current process runs with an elevated Windows token."""
    if sys.platform != "win32":
        return False
    try:
        import ctypes
        import ctypes.wintypes

        advapi32 = ctypes.windll.advapi32
        kernel32 = ctypes.windll.kernel32
        TOKEN_QUERY = 0x0008
        TokenElevation = 20

        token = ctypes.wintypes.HANDLE()
        if advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), TOKEN_QUERY, ctypes.byref(token)):
            try:
                elevation = ctypes.wintypes.DWORD(0)
                ret_len = ctypes.wintypes.DWORD(0)
                if advapi32.GetTokenInformation(
                    token,
                    TokenElevation,
                    ctypes.byref(elevation),
                    ctypes.sizeof(elevation),
                    ctypes.byref(ret_len),
                ):
                    return bool(elevation.value)
            finally:
                kernel32.CloseHandle(token)
    except Exception:
        pass
    try:
        import ctypes
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def get_webview_data_dir(
    localappdata: str | None = None,
    elevated: bool | None = None,
    fresh: bool = False,
    pid: int | None = None,
) -> pathlib.Path:
    """Return an integrity-isolated WebView2 UserDataFolder to avoid elevated/standard collisions."""
    base_local = (
        localappdata
        or os.environ.get("LOCALAPPDATA")
        or os.environ.get("APPDATA")
        or str(pathlib.Path.home())
    )
    is_elev = is_process_elevated() if elevated is None else bool(elevated)
    base_name = "webview_data_elevated" if is_elev else "webview_data"
    savitar_dir = pathlib.Path(base_local) / "Savitar"
    if fresh:
        proc_id = os.getpid() if pid is None else int(pid)
        return savitar_dir / f"{base_name}_recovery_{proc_id}"
    return savitar_dir / base_name


def _cleanup_stale_recovery_dirs(savitar_dir: pathlib.Path, current_dir: pathlib.Path) -> None:
    """Best-effort cleanup of unlocked old recovery cache folders."""
    try:
        import shutil
        for entry in savitar_dir.glob("webview_data*_recovery_*"):
            if entry == current_dir or not entry.is_dir():
                continue
            lock_path = entry / "EBWebView" / "lockfile"
            if lock_path.exists():
                try:
                    lock_path.unlink()
                except OSError:
                    continue
            try:
                shutil.rmtree(entry, ignore_errors=False)
            except OSError:
                pass
    except Exception:
        pass


def prepare_webview_data_dir(
    localappdata: str | None = None,
    elevated: bool | None = None,
    fresh: bool = False,
    pid: int | None = None,
) -> pathlib.Path:
    """Prepare a writable, lock-free WebView2 UserDataFolder for the current privilege level."""
    import tempfile

    target_dir = get_webview_data_dir(
        localappdata=localappdata,
        elevated=elevated,
        fresh=fresh,
        pid=pid,
    )
    try:
        target_dir.mkdir(parents=True, exist_ok=True)
        if not fresh:
            lock_file = target_dir / "EBWebView" / "lockfile"
            if lock_file.exists():
                try:
                    # Only succeeds on orphaned lockfiles; live WebView2 processes hold a sharing lock.
                    lock_file.unlink()
                except OSError as lock_err:
                    log_startup(
                        f"Primary WebView2 folder is locked ({lock_err}); switching to isolated cache folder."
                    )
                    target_dir = get_webview_data_dir(
                        localappdata=localappdata,
                        elevated=elevated,
                        fresh=True,
                        pid=pid,
                    )
                    target_dir.mkdir(parents=True, exist_ok=True)
        _cleanup_stale_recovery_dirs(target_dir.parent, target_dir)
        return target_dir
    except Exception as prep_err:
        log_startup(f"Failed to prepare primary WebView2 folder ({prep_err}); falling back to temp.")
        proc_id = os.getpid() if pid is None else int(pid)
        fallback = pathlib.Path(tempfile.gettempdir()) / f"Savitar_webview_{proc_id}"
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback


def _parse_wait_pid(argv: list[str] | None = None) -> int | None:
    """Extract parent PID passed via --wait-pid=<pid> during recovery relaunches."""
    args = sys.argv[1:] if argv is None else argv
    for arg in args:
        if isinstance(arg, str) and arg.startswith("--wait-pid="):
            try:
                pid = int(arg.split("=", 1)[1].strip())
                return pid if pid > 0 else None
            except ValueError:
                return None
    return None


def _wait_for_pid_exit(pid: int, timeout: float = 5.0) -> None:
    """Wait briefly for a dying parent Savitar process to release mutexes and WebView2 locks."""
    if pid <= 0 or pid == os.getpid():
        return
    if sys.platform == "win32":
        try:
            import ctypes
            SYNCHRONIZE = 0x00100000
            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(SYNCHRONIZE, False, int(pid))
            if handle:
                try:
                    kernel32.WaitForSingleObject(handle, int(max(0.1, timeout) * 1000))
                finally:
                    kernel32.CloseHandle(handle)
                return
        except Exception:
            pass
    deadline = time.monotonic() + max(0.1, timeout)
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except OSError:
            return
        time.sleep(0.1)


def _build_recovery_cmd(wait_pid: int | None = None) -> list[str]:
    """Build Savitar relaunch command for software rendering and clean isolated cache."""
    skip_flags = {"--software-render", "--recovery-attempted", "--fresh-webview-cache"}
    relaunch_args = [
        a for a in sys.argv[1:]
        if a not in skip_flags and not str(a).startswith("--wait-pid=")
    ]
    proc_id = os.getpid() if wait_pid is None else int(wait_pid)
    recovery_flags = [
        "--software-render",
        "--recovery-attempted",
        "--fresh-webview-cache",
        f"--wait-pid={proc_id}",
    ]
    if getattr(sys, "frozen", False):
        return [sys.executable] + relaunch_args + recovery_flags
    return [sys.executable, os.path.abspath(__file__)] + relaunch_args + recovery_flags


def show_webview_recovery_failed_dialog(reason: str, elevated: bool | None = None) -> bool:
    """Show native desktop error prompt with Retry/Cancel (never launching an external browser)."""
    is_elev = is_process_elevated() if elevated is None else bool(elevated)
    elev_hint = (
        "\n\nTip: Savitar is currently running as Administrator. Close any open Edge/WebView2 windows "
        "and launch Savitar normally (without Run as Administrator)."
        if is_elev
        else "\n\nTip: Ensure Microsoft Edge WebView2 Runtime is installed cleanly and no hung "
        "msedgewebview2.exe processes are locking permissions."
    )
    msg = (
        "Savitar could not start its built-in display window (Microsoft Edge WebView2).\n\n"
        f"Details: {reason[:240]}"
        f"{elev_hint}\n\n"
        "Click Retry to relaunch Savitar with a clean software-rendered cache, or Cancel to exit."
    )
    if sys.platform != "win32":
        return False
    try:
        import ctypes
        MB_RETRYCANCEL = 0x00000005
        MB_ICONERROR = 0x00000010
        MB_SETFOREGROUND = 0x00010000
        IDRETRY = 4
        res = ctypes.windll.user32.MessageBoxW(
            0,
            msg,
            "Savitar Display Initialization Failed",
            MB_RETRYCANCEL | MB_ICONERROR | MB_SETFOREGROUND,
        )
        return res == IDRETRY
    except Exception:
        return False


def main():
    try:
        log_startup(f"Savitar process started (PID={os.getpid()}, argv={sys.argv})")
        _run_main()
    except SystemExit:
        raise
    except Exception as exc:
        log_startup(f"Unhandled fatal startup error: {exc}", exc=exc)
        raise


if __name__ == '__main__':
    main()
