# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller build spec for Savitar Desktop.

Build with:  pyinstaller Savitar.spec
Output:      dist/Savitar/

The static/ folder (UI) is bundled as data so server.py can find it at
sys._MEIPASS/static at runtime.

A checked-in aria2c.exe is shipped next to the app so the first download is
already fast; core.binaries.find_tool looks in the app directory, and the
auto-updater's copy in %APPDATA%/Savitar/bin takes precedence once it runs.
"""

import os

block_cipher = None

from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs

_extra_datas = [('static', 'static')]
if os.path.isdir('extension'):
    _extra_datas.append(('extension', 'extension'))
_icon_ico = 'static/icon.ico' if os.path.isfile('static/icon.ico') else None
_icon_png = 'static/icon.png' if os.path.isfile('static/icon.png') else None
if os.path.isfile('logo.png'):
    _extra_datas.append(('logo.png', '.'))
if os.path.isfile('MicrosoftEdgeWebview2Setup.exe'):
    _extra_datas.append(('MicrosoftEdgeWebview2Setup.exe', '.'))

try:
    _extra_datas += collect_data_files('webview')
except Exception:
    pass
try:
    _extra_datas += collect_data_files('yt_dlp_ejs')
except Exception:
    pass

_extra_binaries = []
try:
    _extra_binaries += collect_dynamic_libs('webview')
except Exception:
    pass


a = Analysis(
    ['main.py'],
    pathex=[],
    binaries=_extra_binaries,
    datas=_extra_datas,
    hiddenimports=[
        'uvicorn',
        'uvicorn.logging',
        'uvicorn.loops',
        'uvicorn.loops.auto',
        'uvicorn.loops.asyncio',
        'uvicorn.protocols',
        'uvicorn.protocols.http',
        'uvicorn.protocols.http.auto',
        'uvicorn.protocols.http.h11_impl',
        'uvicorn.protocols.http.httptools_impl',
        'uvicorn.protocols.websockets',
        'uvicorn.protocols.websockets.auto',
        'uvicorn.protocols.websockets.wsproto_impl',
        'uvicorn.protocols.websockets.websockets_impl',
        'uvicorn.lifespan',
        'uvicorn.lifespan.on',
        'uvicorn.lifespan.off',
        'h11',
        'yt_dlp',
        'yt_dlp_ejs',
        'yt_dlp.extractor',
        'yt_dlp.postprocessor',
        'webview',
        'webview.platforms',
        'webview.platforms.winforms',
        'webview.platforms.edgechromium',
        'clr',
        'pythonnet',
        'fastapi',
        'fastapi.responses',
        'fastapi.staticfiles',
        'starlette',
        'starlette.routing',
        'starlette.middleware',
        'starlette.responses',
        'pydantic',
        'httpx',
        'httpx._transports',
        'certifi',
        'anyio',
        'anyio.from_thread',
        'asyncio',
        'multiprocessing',
        'logging.handlers',
        'email',
        'email.mime',
        'email.mime.text',
        'html',
        'html.parser',
        'xml.etree.ElementTree',
        'urllib.parse',
        'urllib.request',
        'json',
        'zipfile',
        'tarfile',
        'ctypes',
        'ctypes.wintypes',
        'winreg',
        'core.single_instance',
        'core.clipboard',
        'core.downloader',
        'core.extractor',
        'core.updater',
        'core.app_updater',
        'core.binaries',
        'core.cookies',
        'core.errors',
        'core.platforms',
        'core.reveal',
        'core.settings',
        'core.tray',
        'core.converter',
        'core.autostart',
        'core.segmented',
        'core.gateways',
        'core.gateways.health',
        'core.gateways.tiktok_adapter',
        'core.gateways.tiktok_updater',
        'core.photo_extractor',
        'core.protocol',
        'core.extension_setup',
        'core.stream_engine',
        'core.adult_filter',
        'curl_cffi',
        'curl_cffi.requests',
        'Cryptodome.Cipher.AES',
        'server',
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        # ── Heavy data science & ML packages not used ───────────────────────
        'numpy', 'pandas', 'scipy', 'matplotlib',
        'sklearn', 'skimage', 'cv2', 'tensorflow', 'torch', 'keras',
        'IPython', 'jupyter',

        # ── Heavy unused graphics and GUI libraries ─────────────────────────
        'PIL', 'Pillow',
        'tkinter', 'Tkinter', '_tkinter', 'tcl',

        # ── Unused databases ────────────────────────────────────────────────
        'sqlite3', '_sqlite3',

        # ── Unused web frameworks & databases ───────────────────────────────
        'flask', 'Flask', 'django', 'redis', 'pymongo', 'sqlalchemy',

        # ── GUI toolkits not used ────────────────────────────────────────────
        'PyQt5', 'PyQt6', 'PySide2', 'PySide6', 'wx',

        # ── Dev & test tooling ───────────────────────────────────────────────
        'pytest', 'watchfiles', 'unittest', 'pydoc', 'doctest',
    ],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

# ── Clean datas: explicitly exclude developer history, settings, or media/test files ──
_DISALLOWED_EXTS = ('.mp4', '.m4a', '.webm', '.part', '.tmp', '.log', '.db')
_DISALLOWED_SUBSTRINGS = ('downloads_history', 'settings.json', 'matrix_test', 'test_downloads')

def _is_clean_file(path_str):
    low = str(path_str).lower()
    if any(low.endswith(ext) for ext in _DISALLOWED_EXTS):
        return False
    if any(sub in low for sub in _DISALLOWED_SUBSTRINGS):
        return False
    return True

a.datas = [d for d in a.datas if _is_clean_file(d[0])]

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='Savitar',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    version='installer/version_info.txt' if os.path.isfile('installer/version_info.txt') else ('version_info.txt' if os.path.isfile('version_info.txt') else None),
    icon=_icon_ico,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=False,
    name='Savitar',
)

# ── Ship external tools in bin\ folder next to Savitar.exe ──────────────────
import shutil
_spec_dir = os.path.dirname(os.path.abspath(SPEC)) if 'SPEC' in globals() else os.path.abspath('.')
_dist_bin = os.path.join(_spec_dir, 'dist', 'Savitar', 'bin')
os.makedirs(_dist_bin, exist_ok=True)
for _tool in ('ffmpeg.exe', 'ffprobe.exe', 'yt-dlp.exe', 'aria2c.exe', 'qjs.exe', 'MicrosoftEdgeWebview2Setup.exe'):
    _src = os.path.join(_spec_dir, 'bin', _tool)
    if os.path.isfile(_src):
        shutil.copy2(_src, os.path.join(_dist_bin, _tool))
