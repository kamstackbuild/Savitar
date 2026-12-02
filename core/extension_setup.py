"""Helpers for friction-free local browser extension installation on Windows.

Resolves the cleanest user-facing extension directory (preferring
``{app}/Savitar-Extension`` over PyInstaller's ``_internal`` directory), copies
its path to the Windows clipboard, highlights the folder in Explorer for direct
drag-and-drop, and launches Chrome/Edge/Brave straight to their extensions page.
"""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import sys
from pathlib import Path

from core.binaries import app_dir, resource_path
from core.clipboard import set_clipboard_text
from core.reveal import reveal

logger = logging.getLogger(__name__)

_BROWSER_SPECS: tuple[dict, ...] = (
    {
        "id": "chrome",
        "name": "Google Chrome",
        "exe": "chrome.exe",
        "extensions_url": "chrome://extensions",
        "candidates": (
            r"%PROGRAMFILES%\Google\Chrome\Application\chrome.exe",
            r"%PROGRAMFILES(X86)%\Google\Chrome\Application\chrome.exe",
            r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe",
        ),
    },
    {
        "id": "edge",
        "name": "Microsoft Edge",
        "exe": "msedge.exe",
        "extensions_url": "edge://extensions",
        "candidates": (
            r"%PROGRAMFILES(X86)%\Microsoft\Edge\Application\msedge.exe",
            r"%PROGRAMFILES%\Microsoft\Edge\Application\msedge.exe",
            r"%LOCALAPPDATA%\Microsoft\Edge\Application\msedge.exe",
        ),
    },
    {
        "id": "brave",
        "name": "Brave",
        "exe": "brave.exe",
        "extensions_url": "brave://extensions",
        "candidates": (
            r"%PROGRAMFILES%\BraveSoftware\Brave-Browser\Application\brave.exe",
            r"%PROGRAMFILES(X86)%\BraveSoftware\Brave-Browser\Application\brave.exe",
            r"%LOCALAPPDATA%\BraveSoftware\Brave-Browser\Application\brave.exe",
        ),
    },
)


def resolve_extension_dir() -> Path:
    """Return the cleanest valid directory containing Savitar's manifest.json."""
    base_app = app_dir()
    candidates = [
        base_app / "Savitar-Extension",
        base_app / "extension",
        resource_path("Savitar-Extension"),
        resource_path("extension"),
    ]
    for cand in candidates:
        if cand.is_dir() and (cand / "manifest.json").is_file():
            return cand.resolve()
    for cand in candidates:
        if cand.is_dir():
            return cand.resolve()
    return (base_app / "extension").resolve()


def _find_browser_exe(exe_name: str, fallback_candidates: tuple[str, ...]) -> str:
    """Locate an installed browser executable via Windows App Paths or standard folders."""
    if sys.platform == "win32":
        try:
            import winreg
            subkey = rf"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe_name}"
            for root in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
                try:
                    with winreg.OpenKey(root, subkey) as key:
                        val, _ = winreg.QueryValueEx(key, "")
                        cleaned = os.path.expandvars(str(val or "").strip().strip('"'))
                        if cleaned and os.path.isfile(cleaned):
                            return cleaned
                except OSError:
                    pass
        except Exception:
            pass

    for raw in fallback_candidates:
        expanded = os.path.expandvars(raw)
        if "%" not in expanded and os.path.isfile(expanded):
            return expanded
    return ""


def find_installed_browsers() -> list[dict]:
    """Return supported Chromium browsers and whether each is installed."""
    results: list[dict] = []
    for spec in _BROWSER_SPECS:
        exe_path = _find_browser_exe(spec["exe"], spec["candidates"])
        results.append(
            {
                "id": spec["id"],
                "name": spec["name"],
                "installed": bool(exe_path),
                "exe_path": exe_path,
                "extensions_url": spec["extensions_url"],
            }
        )
    return results


def reveal_extension_folder_selected(ext_path: Path | None = None) -> tuple[bool, str]:
    """Open Explorer with the extension folder itself highlighted for drag-and-drop."""
    target = (ext_path or resolve_extension_dir()).resolve()
    target.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        norm = os.path.normpath(str(target))
        try:
            subprocess.Popen(["explorer.exe", "/select,", norm])
            return True, norm
        except Exception as exc:
            logger.debug(f"explorer /select fallback for extension dir: {exc}")
    ok, _msg = reveal(str(target))
    return bool(ok), str(target)


def copy_extension_path_to_clipboard() -> tuple[bool, str]:
    """Copy the resolved extension directory path to the OS clipboard."""
    ext_dir = resolve_extension_dir()
    copied = set_clipboard_text(str(ext_dir))
    return bool(copied), str(ext_dir)


def open_browser_extensions_page(
    browser_id: str,
    copy_path: bool = True,
    reveal_folder: bool = False,
) -> dict:
    """Copy extension path to clipboard and open a browser's extensions page."""
    ext_dir = resolve_extension_dir()
    copied = set_clipboard_text(str(ext_dir)) if copy_path else False
    if reveal_folder:
        reveal_extension_folder_selected(ext_dir)

    target_id = (browser_id or "").strip().lower()
    browsers = {b["id"]: b for b in find_installed_browsers()}
    browser = browsers.get(target_id)
    if not browser:
        return {
            "ok": False,
            "copied": copied,
            "path": str(ext_dir),
            "message": f"Unsupported browser: {browser_id}",
        }

    if not browser["installed"] or not browser["exe_path"]:
        return {
            "ok": False,
            "browser": browser["id"],
            "browser_name": browser["name"],
            "extensions_url": browser["extensions_url"],
            "copied": copied,
            "path": str(ext_dir),
            "message": f"{browser['name']} was not found on this PC. Open {browser['extensions_url']} manually and press Ctrl+V.",
        }

    try:
        subprocess.Popen([browser["exe_path"], browser["extensions_url"]])
        return {
            "ok": True,
            "browser": browser["id"],
            "browser_name": browser["name"],
            "extensions_url": browser["extensions_url"],
            "copied": copied,
            "path": str(ext_dir),
            "message": f"Opened {browser['name']} Extensions page" + (" and copied path." if copied else "."),
        }
    except Exception as exc:
        logger.warning(f"Could not launch {browser['name']} extensions page: {exc}")
        return {
            "ok": False,
            "browser": browser["id"],
            "browser_name": browser["name"],
            "extensions_url": browser["extensions_url"],
            "copied": copied,
            "path": str(ext_dir),
            "message": f"Could not launch {browser['name']}: {exc}",
        }


def resolve_desktop_dir() -> Path:
    """Resolve the user's real Desktop directory (including OneDrive-redirected Desktops on Windows)."""
    if sys.platform == "win32":
        # 1. Win32 SHGetKnownFolderPath(FOLDERID_Desktop) — authoritative even with OneDrive Known Folder Move
        try:
            import ctypes
            from ctypes import wintypes

            class _GUID(ctypes.Structure):
                _fields_ = [
                    ("Data1", wintypes.DWORD),
                    ("Data2", wintypes.WORD),
                    ("Data3", wintypes.WORD),
                    ("Data4", ctypes.c_ubyte * 8),
                ]

            folder_desktop = _GUID(
                0xB4BFCC3A,
                0xDB2C,
                0x424C,
                (ctypes.c_ubyte * 8)(0xB0, 0x29, 0x7F, 0xE9, 0x9A, 0x87, 0xC6, 0x41),
            )
            path_ptr = ctypes.c_wchar_p()
            shell32 = ctypes.windll.shell32
            ole32 = ctypes.windll.ole32
            hr = shell32.SHGetKnownFolderPath(ctypes.byref(folder_desktop), 0, None, ctypes.byref(path_ptr))
            try:
                if hr == 0 and path_ptr.value:
                    p = Path(path_ptr.value)
                    if p.is_dir():
                        return p
            finally:
                if path_ptr.value:
                    ole32.CoTaskMemFree(path_ptr)
        except Exception:
            pass

        # 2. Registry User Shell Folders fallback
        try:
            import winreg
            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders",
            ) as key:
                val, _ = winreg.QueryValueEx(key, "Desktop")
                expanded = os.path.expandvars(str(val or "").strip())
                if expanded and "%" not in expanded and Path(expanded).is_dir():
                    return Path(expanded)
        except Exception:
            pass

    return Path.home() / "Desktop"


def save_extension_copy_to_desktop(
    desktop_dir: Path | None = None,
    reveal_after: bool = True,
) -> dict:
    """Copy Savitar's extension bundle to Desktop/Savitar-Extension for easy access."""
    src = resolve_extension_dir()
    if not (src / "manifest.json").is_file():
        return {"ok": False, "path": str(src), "copied": False, "message": "Extension source folder is missing."}

    base_desktop = Path(desktop_dir) if desktop_dir is not None else resolve_desktop_dir()
    dst = (base_desktop / "Savitar-Extension").resolve()
    try:
        dst.mkdir(parents=True, exist_ok=True)
        shutil.copytree(
            src,
            dst,
            dirs_exist_ok=True,
            ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store"),
        )
    except OSError as exc:
        logger.warning(f"Failed to copy extension to Desktop ({dst}): {exc}")
        return {
            "ok": False,
            "path": str(dst),
            "copied": False,
            "message": f"Could not save Savitar-Extension to Desktop: {exc}",
        }
    copied = set_clipboard_text(str(dst))
    if reveal_after:
        reveal_extension_folder_selected(dst)
    return {
        "ok": True,
        "path": str(dst),
        "copied": copied,
        "message": "Saved Savitar-Extension to your Desktop" + (" and copied its path." if copied else "."),
    }
