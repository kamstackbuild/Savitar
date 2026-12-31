"""Windows URL Protocol Handler (savitar://) for Savitar.

Enables browser extensions, web pages, and command-line callers to launch
or focus Savitar and dispatch download tasks via standard URI scheme:
    savitar://download?url=<encoded_url>
    savitar://open

Registers under HKEY_CURRENT_USER\\Software\\Classes\\savitar so no administrator
privileges or UAC elevation is ever required.
"""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

logger = logging.getLogger(__name__)

PROTOCOL_NAME = "savitar"
REG_SUBKEY = rf"Software\Classes\{PROTOCOL_NAME}"


def get_protocol_command() -> str:
    """Construct the exact shell command to launch Savitar with protocol argument."""
    if getattr(sys, "frozen", False):
        exe_path = str(Path(sys.executable).resolve()).strip('"')
        return f'"{exe_path}" "%1"'

    # Running from Python source / development
    py_exe = sys.executable
    pyw_candidate = Path(py_exe).parent / "pythonw.exe"
    if pyw_candidate.is_file():
        py_exe = str(pyw_candidate)

    py_exe = str(Path(py_exe).resolve()).strip('"')
    main_py = str((Path(__file__).resolve().parent.parent / "main.py").resolve()).strip('"')
    return f'"{py_exe}" "{main_py}" "%1"'


def register_savitar_protocol() -> bool:
    """Register or update the savitar:// protocol in HKCU Windows Registry."""
    if sys.platform != "win32":
        return False

    try:
        import winreg

        cmd = get_protocol_command()
        icon_path = str((Path(__file__).resolve().parent.parent / "static" / "icon.ico").resolve())
        if not Path(icon_path).is_file():
            icon_path = sys.executable

        # 1. Root protocol key: HKCU\Software\Classes\savitar
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, REG_SUBKEY) as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, "URL:Savitar Protocol")
            winreg.SetValueEx(key, "URL Protocol", 0, winreg.REG_SZ, "")

        # 2. DefaultIcon key
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, rf"{REG_SUBKEY}\DefaultIcon") as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, f'"{icon_path}",0')

        # 3. shell\open\command key
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, rf"{REG_SUBKEY}\shell\open\command") as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, cmd)

        logger.info(f"Registered savitar:// protocol: {cmd}")
        return True
    except Exception as exc:
        logger.error(f"Failed to register savitar:// protocol: {exc}", exc_info=True)
        return False


def is_savitar_protocol_registered() -> bool:
    """Check if savitar:// is registered in HKCU."""
    if sys.platform != "win32":
        return False

    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf"{REG_SUBKEY}\shell\open\command", 0, winreg.KEY_READ) as key:
            val, _ = winreg.QueryValueEx(key, "")
            return bool(val and str(val).strip())
    except OSError:
        return False
    except Exception:
        return False


def parse_protocol_argument(raw_arg: str) -> dict | None:
    """Parse a savitar:// protocol argument or direct URL from command line.

    Returns dict with keys:
        action: "download" | "open"
        url: target media URL (if action == "download")
    or None if raw_arg is not a recognized Savitar protocol argument.
    """
    if not raw_arg or not isinstance(raw_arg, str):
        return None

    arg = raw_arg.strip().strip('"').strip("'")
    if not arg.lower().startswith("savitar://"):
        return None

    try:
        parsed = urlparse(arg)
        action_candidate = (parsed.netloc or parsed.path or "").strip("/").lower()

        # Format: savitar://open
        if action_candidate == "open" or arg.lower() in ("savitar://open", "savitar://open/"):
            return {"action": "open", "url": None}

        # Format: savitar://download?url=https%3A%2F%2Fwww.youtube.com...
        qs = parse_qs(parsed.query)
        if "url" in qs and qs["url"]:
            # parse_qs has already decoded the value once; decoding again would turn
            # %2B / %2F inside signed CDN links into different characters.
            target_url = qs["url"][0].strip()
            return {"action": "download", "url": target_url}

        # Format: savitar://download/https://... or savitar://https://...
        remainder = arg[len("savitar://"):]
        if remainder.lower().startswith("download/"):
            remainder = remainder[len("download/"):]
        elif remainder.lower().startswith("download?"):
            remainder = remainder[len("download?"):]

        remainder = unquote(remainder).strip()
        if remainder.startswith("http://") or remainder.startswith("https://"):
            return {"action": "download", "url": remainder}

        if any(d in remainder.lower() for d in ("youtube.com", "youtu.be")):
            if not (remainder.startswith("http://") or remainder.startswith("https://")):
                remainder = "https://" + remainder
            return {"action": "download", "url": remainder}

        return {"action": "open", "url": None}
    except Exception as exc:
        logger.debug(f"parse_protocol_argument error: {exc}")
        return None
