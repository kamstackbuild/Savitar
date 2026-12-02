# Savitar v1.1.0 — Fast Video Downloader (Official Windows Release)

⚡ **Savitar v1.1.0** is the official production release of the fastest multi-threaded 4K video & UHD photo downloader for Windows, featuring the **Savitar Video Grabber** browser extension, UHD social photo extraction, universal HLS/MSE stream sniffing, and zero-overhead in-process YouTube extraction.

---

### 🌟 What's New in v1.1.0

- **🧩 Savitar Video Grabber Extension (MV3)**: IDM-style draggable floating download pill, 0ms in-page YouTube stream sniffing (`inpage_yt.js`), passive `.m3u8`/`.mp4` stream detection across embedded web players, right-click context menu (`⚡ Download with Savitar`), and automatic cookie sync.
- **📷 UHD Camera RAW Social Photo Engine**: Fast-path (<2s) uncompressed photo & multi-slide carousel extraction for X/Twitter (`name=orig`), Pinterest (`/originals/`), Instagram carousels, TikTok photo slideshows, Reddit, and 4K wallpapers.
- **⚡ Blazing-Fast YouTube Extraction & Downloads**: Unauthenticated-first in-process `yt-dlp` extraction with persistent JS challenge caching, JIT runtime prioritization (`node`/`deno`/`qjs`), automatic radio-mix URL sanitization, and graceful DPAPI cookie fallback.
- **🚀 16-Thread Turbo Acceleration**: Multi-connection `aria2c` pool (`16` connections) + `SegmentedDownloader` HTTP Range engine + `yt-dlp` concurrent fragment streaming (`16` fragments).
- **🧹 Smart Disk Hygiene & Queue Controls**: Instant extraction cancellation (`taskkill /F /T`), automatic 48h stale temp cleanup, and one-click **Clear Incomplete** partial purge.
- **📦 100% Offline Standalone Setup**: Full Windows x64 installer bundling Microsoft Edge WebView2 Evergreen Runtime, VC++ 2015–2022 Redistributable, `yt-dlp`, `aria2c`, `ffmpeg`, `ffprobe`, and `QuickJS`.

---

### 📦 Release Asset & Checksum

| Asset Name | Architecture | Type | File Size | SHA256 Checksum |
| :--- | :--- | :--- | :--- | :--- |
| **`Savitar-Setup-v1.1.0.exe`** | Windows x64 | Standalone Installer | 394.9 MB (414,132,061 bytes) | `B3A85625B6881047281FF7B79B3E6FA60FB4F5EF80AEF77F247B5A9FB91B346E` |

---

### 🛡️ Verify Download Authenticity

Verify your download in Windows PowerShell:
```powershell
Get-FileHash -Path "Savitar-Setup-v1.1.0.exe" -Algorithm SHA256
```
Expected output:
```text
B3A85625B6881047281FF7B79B3E6FA60FB4F5EF80AEF77F247B5A9FB91B346E
```

---

### 💻 Compatibility
- **Windows 10 / Windows 11 (64-bit)**
- Single-instance lock + `savitar://` custom protocol handler enabled.
