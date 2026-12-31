# Savitar v1.1.1

This release makes downloads safer and rebuilds the browser extension so it works on far more sites.

## What's new

**Browser extension 1.5.0**
- Finds videos on ordinary websites, including embedded players, not only on YouTube and social media.
- The menu shows the qualities a video actually has, plus MP3 audio.
- The toolbar popup lists every video on the page, each with its own quality choice, and accepts a pasted link.
- If Savitar is closed, the extension opens it and sends the download once the app is ready.

**Downloads**
- A download never overwrites a file you already have. A repeat download gets its own name, such as `Video (1).mp4`.
- Pause and resume are safe, and streaming (HLS) downloads can now be resumed and follow your speed limit.
- Unfinished files stay out of sight on your save drive, and Cancel removes them.
- If a video's separate sound track cannot be downloaded, you get an error instead of a silent video.
- The app no longer freezes during streaming downloads.

**Installer and app**
- Upgrading removes the previous version's libraries first, so old and new files are never mixed.
- Uninstalling removes only Savitar's own folders, even if you installed it into a folder with other files.
- Fixes to the updater, the media converter and the app's local server.

## Updating from 1.1.0

1. Close Savitar from the tray icon with **Quit Savitar**.
2. Run `Savitar-Setup-v1.1.1.exe`. You do not need to uninstall first; your settings and history are kept.
3. If you use the browser extension, open your browser's extensions page and press **Reload** on Savitar Video Grabber. It should show version 1.5.0. The new version may ask you to accept additional permissions.

## Not supported

DRM-protected videos, adult sites, and live streams that are still running. A broadcast can be downloaded after it ends.

## Download

| File | System | Size | SHA-256 |
| :--- | :--- | :--- | :--- |
| `Savitar-Setup-v1.1.1.exe` | Windows 10 / 11, 64-bit | 397.6 MB (416,964,060 bytes) | `5582EF92F69AE83C8EB85FDCB4ACBB2986750CEBDA238D5972CB150FFD916D9D` |

The installer is not code-signed yet, so Windows SmartScreen may show a warning. To check that your file is the original, run this in PowerShell and compare the result with the SHA-256 above:

```powershell
Get-FileHash -Path "Savitar-Setup-v1.1.1.exe" -Algorithm SHA256
```
