<div align="center">

<img src="video-grabber/icons/icon128.png" alt="VidGrabber logo" width="96">

# VidGrabber

**A Chrome and Brave extension that finds the videos on a page and saves them to your Downloads folder.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows-0078D6)
![Built with](https://img.shields.io/badge/built%20with-JavaScript%20%C2%B7%20Python-F7DF1E)
![Manifest](https://img.shields.io/badge/Manifest-V3-4285F4)

[Features](#features) · [Install](#install) · [Usage](#usage) · [How it works](#how-it-works) · [FAQ](#faq)

</div>



<p align="center">
  <img src="docs/screenshots/vidgrabber-popup.png" alt="VidGrabber popup listing a detected MP4 file, an HLS stream with a 1080p quality picker, and the yt-dlp page download" width="440">
</p>
<p align="center"><sub>Detecting a direct MP4 and an HLS stream on a sample page (Big Buck Bunny, CC BY 3.0, Blender Foundation).</sub></p>

## Why

Video on the web comes in different shapes: a plain MP4 file, an HLS playlist split into hundreds of segments, or a YouTube page that hides the real file. Browser download buttons handle none of these well. VidGrabber watches the page for you, lists what it finds, and uses the right method for each type.

## Responsible use

VidGrabber is for personal use with content you own or have permission to download. It does not bypass DRM and it will not. Encrypted or DRM-protected streams are refused. VidGrabber has no code to defeat paywalls, logins or copy protection. You are responsible for following the terms of the sites you use and the copyright law where you live.

## Features

- **Finds media on its own.** It watches network responses and scans `<video>` and `<audio>` elements, including those in iframes, and shows a badge with the count.
- **Direct files.** MP4, M4V, WebM, MKV, MOV, FLV, MP3, M4A, AAC, OGG, Opus and WAV are saved with the browser's own download manager.
- **HLS streams (.m3u8).** Pick a quality, and VidGrabber downloads the segments in parallel and joins them in the browser. Separate audio tracks are merged into one MP4 when the stream uses fragmented MP4.
- **YouTube and other sites through yt-dlp.** An optional local helper runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) for YouTube and any other site yt-dlp supports. Quality options: Best, 1080p, 720p, 480p, or audio only (M4A).
- **Live progress.** Speed, ETA, cancel, and "Show in folder" for every job. A downloads tray keeps recent jobs when you close the popup.
- **Your own subfolder.** Files go to a subfolder of Downloads that you choose in settings. File and folder names are cleaned for Windows.
- **No bundled downloader and no analytics.** yt-dlp is installed separately so it can update itself. The extension contains no tracking code and contacts only the sites that host the media (plus YouTube for thumbnails).

## Install

VidGrabber has two parts. The extension works on its own for direct files and HLS. The yt-dlp helper is optional and adds YouTube and other sites.

### 1. Load the extension

Prerequisite: Chrome or Brave (any recent Chromium browser with Manifest V3 support).

1. Clone or download this repository.
2. Open `chrome://extensions` (or `brave://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the `video-grabber` folder.

```powershell
git clone https://github.com/ImTheRealARB/VidGrabber.git
```

### 2. Install the yt-dlp helper (optional, Windows only)

Prerequisites, all on your `PATH`:

| Tool | Needed for | Install |
| --- | --- | --- |
| Python 3.9 or newer (developed on 3.12) | runs the helper | `winget install Python.Python.3.12` |
| yt-dlp | the downloader | `winget install yt-dlp.yt-dlp` |
| ffmpeg | merging video and audio | `winget install yt-dlp.FFmpeg` |
| deno | solving YouTube's JavaScript challenge | `winget install DenoLand.Deno` |

Open a new PowerShell window so `PATH` is fresh, then run this from the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File video-grabber\host\install.ps1
```

The script stops with a clear message if Python, yt-dlp or ffmpeg is missing. deno is only a warning, but YouTube downloads may fail without it. It registers the helper for the current user (no admin rights) in Brave, Chrome, Chromium and Edge. Then reload the extension on the extensions page. Re-run the script if you move or reinstall any of the tools.

## Usage

**Direct files and HLS.** Open a page and start the video. The toolbar badge shows how many items were found. Click the icon, choose an item, and press download. For HLS, pick a quality first.

**YouTube.** Open a video page. The popup shows a YouTube card with the thumbnail, a quality picker, and an optional custom file name.

**Other sites.** On any http(s) page, use the yt-dlp bar at the bottom of the popup. yt-dlp decides whether the site is supported.

Settings (gear icon):

| Name | Default | What it does |
| --- | --- | --- |
| Save subfolder | `ReactionVids/Downloads` | Subfolder inside your Downloads folder. Leave empty to save in Downloads itself. |
| yt-dlp quality | Best | Best, 1080p, 720p, 480p or Audio. Remembered between sessions. |
| Helper status | n/a | Shows the yt-dlp version, whether deno was found, and the install command if the helper is missing. |

yt-dlp downloads are written as MP4 (or M4A for audio). The 1080p, 720p and 480p modes prefer H.264 so files play everywhere without re-encoding. VidGrabber asks the helper to update yt-dlp after a download when the last update is more than 12 hours old, and once more if a download fails with an error that could be temporary.

## How it works

```mermaid
flowchart LR
  P[Web page] --> C[content.js: scans video and audio tags]
  P --> W[webRequest: reads response headers]
  C --> B[background.js service worker]
  W --> B
  B --> U[popup: list, quality, progress]
  U -->|direct file| D[chrome.downloads]
  U -->|HLS| O[offscreen page: hls.js and mp4.js]
  O --> D
  U -->|YouTube or any site| N[native messaging host.py]
  N --> Y[yt-dlp and ffmpeg]
```

- `background.js` records media per tab, keeps download jobs in session storage, and talks to the helper.
- For HLS, an offscreen page downloads up to 8 segments at a time, retries temporary errors, fails fast on permanent 4xx errors, and builds one file in memory. `mp4.js` joins separate video and audio tracks without re-encoding.
- The helper speaks Chrome's native messaging protocol over stdin and stdout. It runs one yt-dlp process per download and kills the whole process tree on cancel.
- Files are never written outside your Downloads folder. Both the extension and the helper clean names, drop `..` segments, and the "Show in folder" command refuses paths outside Downloads.

## Project structure

```text
video-grabber/
  manifest.json      Manifest V3 definition (name "VidGrabber", v1.5.0, fixed extension ID)
  background.js      Service worker: detection, jobs, native messaging
  content.js         Scans video and audio elements in every frame
  popup.html/.css/.js  The popup UI
  offscreen.html     Hidden page that runs the HLS downloader
  hls.js             HLS playlist parser and segment downloader
  mp4.js             Fragmented MP4 muxer
  icons/             Logo (icon.svg is the source)
  host/
    host.py          Native messaging host that runs yt-dlp
    install.ps1      One-time setup, writes machine-specific files and registers the host
```

`install.ps1` also generates `config.json`, `host.bat` and `com.vidgrabber.ytdlp.json` in `host/`. They hold paths on your machine and are not committed.

## Limitations

- **No DRM.** Encrypted HLS (any `#EXT-X-KEY` other than `METHOD=NONE`) is refused in the popup. DRM video from services like Netflix is out of scope.
- **Blob and DASH on non-YouTube sites.** A `blob:` video URL cannot be downloaded directly. VidGrabber only sees the real requests behind it, and it does not detect DASH (`.mpd`) manifests. Try the yt-dlp bar for those pages.
- **HLS is held in memory.** Very long or very high-bitrate streams can use a lot of RAM. Live streams are not handled specially: only the segments listed at that moment are saved.
- **Legacy HLS (MPEG-TS) with separate audio** is saved as two files, `.ts` video and audio, because joining them would need re-encoding.
- **Small files are skipped.** Direct files under 300 KB are treated as ads or beacons and not listed.
- **The yt-dlp helper is Windows only.** It uses `taskkill`, Explorer and a PowerShell installer. The extension itself has no OS-specific code.
- **No automated tests yet.** Syntax is checked by hand (see Contributing).

## FAQ

**Why is it called VidGrabber in my browser?**
That is the `name` field in `manifest.json`. VidGrabber is the project name, and the internal ID of the helper is `com.vidgrabber.ytdlp`.

**The popup says the helper is not connected.**
Run `install.ps1` again from a fresh PowerShell window, then reload the extension. The popup shows the exact command and the reason it failed.

**YouTube fails with a 403 or an extraction error.**
Make sure deno is installed and re-run `install.ps1`. The helper already retries once and updates yt-dlp on its own. Private, removed and members-only videos cannot be downloaded.

**Can I use it on Firefox or macOS?**
Not today. It is a Chromium Manifest V3 extension, and the helper is written for Windows.

**Why a fixed extension ID?**
The `key` field in `manifest.json` pins the ID so the helper's `allowed_origins` entry always matches. Do not remove it, or the helper will refuse the connection.

## Contributing

Issues and pull requests are welcome. There is no build step. Reload the extension after editing, and check syntax before opening a PR:

```powershell
Get-ChildItem video-grabber\*.js | ForEach-Object { node --check $_.FullName }
python -m py_compile video-grabber\host\host.py
```

## License

MIT. See [LICENSE](LICENSE). VidGrabber calls [yt-dlp](https://github.com/yt-dlp/yt-dlp) (Unlicense) and ffmpeg as separate programs that you install yourself. It does not include or redistribute either one.
