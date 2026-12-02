import asyncio
import os
import sys

from .binaries import popen_kwargs, ytdlp_argv

BROWSERS = [
    {'id': 'chrome', 'name': 'Google Chrome'},
    {'id': 'firefox', 'name': 'Mozilla Firefox'},
    {'id': 'edge', 'name': 'Microsoft Edge'},
    {'id': 'brave', 'name': 'Brave'},
    {'id': 'opera', 'name': 'Opera'},
    {'id': 'vivaldi', 'name': 'Vivaldi'},
]

def detect_installed_browsers() -> list[dict]:
    browsers = []

    if sys.platform != 'win32':
        for b in BROWSERS:
            browsers.append({'id': b['id'], 'name': b['name'], 'available': True})
        return browsers

    localappdata = os.environ.get('LOCALAPPDATA', '')
    appdata = os.environ.get('APPDATA', '')

    paths = {
        'chrome': os.path.join(localappdata, 'Google', 'Chrome', 'User Data'),
        'firefox': os.path.join(appdata, 'Mozilla', 'Firefox', 'Profiles'),
        'edge': os.path.join(localappdata, 'Microsoft', 'Edge', 'User Data'),
        'brave': os.path.join(localappdata, 'BraveSoftware', 'Brave-Browser', 'User Data'),
        'opera': os.path.join(appdata, 'Opera Software', 'Opera Stable'),
        'vivaldi': os.path.join(localappdata, 'Vivaldi', 'User Data'),
    }

    for b in BROWSERS:
        path = paths.get(b['id'])
        available = path is not None and os.path.exists(path)
        item = {'id': b['id'], 'name': b['name'], 'available': available}
        if sys.platform == 'win32' and b['id'] == 'chrome':
            item['note'] = 'App-Bound Encryption protected on Windows (use cookies.txt or Firefox)'
            item['app_bound_encrypted'] = True
        browsers.append(item)

    return browsers

async def test_browser_cookies(browser_id: str) -> dict:
    test_url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"

    argv = [
        *ytdlp_argv(),
        "--dump-single-json", "--no-warnings",
        "--cookies-from-browser", browser_id,
        "--", test_url,
    ]

    try:
        proc = await asyncio.create_subprocess_exec(
            *argv,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            **popen_kwargs(),
        )
        stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=30.0)

        if proc.returncode == 0:
            return {"ok": True, "message": "Cookies accessed successfully"}
        stderr = (stderr_b or b"").decode("utf-8", "replace")
        low = stderr.lower()
        if "failed to decrypt with dpapi" in low or "app-bound encryption" in low:
            return {
                "ok": False,
                "message": "Google Chrome on Windows blocks direct cookie access via App-Bound Encryption (Chrome 127+). Please export your cookies using a cookies.txt file or select Mozilla Firefox.",
            }
        if "could not copy chrome cookie database" in low:
            return {
                "ok": False,
                "message": f"{browser_id.capitalize()} database is locked while the browser is running. Close the browser or use an exported cookies.txt file.",
            }
        return {"ok": False, "message": f"Failed to access cookies: {stderr.strip()}"}
    except Exception as e:
        return {"ok": False, "message": str(e)}
