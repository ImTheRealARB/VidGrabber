<p align="center">
  <img src="video-grabber/icons/icon128.png" alt="VidGrabber logo" width="88">
</p>

<h1 align="center">VidGrabber</h1>

<p align="center">
  A browser extension that finds the videos and audio on a page and saves them: direct files, HLS streams, and YouTube through yt-dlp.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Chrome%20%7C%20Edge%20%7C%20Brave-supported-4285F4?logo=googlechrome&logoColor=white" alt="Chrome, Edge, Brave">
  <img src="https://img.shields.io/badge/Firefox-128%2B-FF7139?logo=firefoxbrowser&logoColor=white" alt="Firefox 128+">
  <img src="https://img.shields.io/badge/helper-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey" alt="Helper: Windows, macOS, Linux">
</p>

<p align="center">
  <img src="docs/screenshots/vidgrabber-popup.png" alt="VidGrabber popup listing a detected MP4 file, an HLS stream with a 1080p quality picker, and the yt-dlp page download" width="440">
</p>
<p align="center"><sub>Sample page: Big Buck Bunny, CC BY 3.0, Blender Foundation.</sub></p>

VidGrabber watches network responses and `<video>`/`<audio>` elements (iframes included) and lists what it finds. Direct files (MP4, WebM, MP3, ...) go through the browser's download manager. HLS streams (`.m3u8`) are downloaded segment by segment and joined into one MP4 in the browser, with a quality picker. An optional local helper runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) for YouTube and the thousands of other sites it supports. No analytics, no bundled downloader.

## Installation

Get the code with `git clone https://github.com/ImTheRealARB/VidGrabber.git` or **Code > Download ZIP**, then load the extension. It handles direct files and HLS on its own.

**Chrome, Edge, Brave, Opera, Vivaldi:** open `chrome://extensions` (or `edge://`, `brave://`, ...), turn on **Developer mode**, click **Load unpacked** and pick the `video-grabber` folder.

**Firefox 128+:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on** and pick `video-grabber/manifest.json`. Firefox drops temporary add-ons on restart until VidGrabber is signed on addons.mozilla.org.

### yt-dlp helper (optional, for YouTube and other sites)

Install Python 3.9+, yt-dlp and ffmpeg ([deno](https://deno.com) is recommended for YouTube), then register the helper from the repo root and restart the browser:

**Windows**

```powershell
winget install Python.Python.3.12 yt-dlp.yt-dlp yt-dlp.FFmpeg DenoLand.Deno
powershell -ExecutionPolicy Bypass -File video-grabber\host\install.ps1
```

**macOS**

```sh
brew install python yt-dlp ffmpeg deno
bash video-grabber/host/install.sh
```

**Linux**

```sh
sudo apt install python3 ffmpeg pipx && pipx install yt-dlp   # Fedora: dnf install python3 ffmpeg-free pipx
curl -fsSL https://deno.land/install.sh | sh                  # optional
bash video-grabber/host/install.sh
```

The installer registers the helper with every supported browser it finds (Chrome, Chromium, Brave, Edge, Vivaldi, Firefox). The popup's gear icon shows whether the helper is online. Snap and Flatpak browsers (such as Ubuntu's default Firefox) cannot talk to local helpers; use the `.deb` or tarball build.

## Usage

Open a page and click the toolbar icon; the badge shows how many items were found. Pick a quality for HLS, or use the yt-dlp bar at the bottom of the popup on YouTube and other sites (Best, 1080p, 720p, 480p or audio only). Every job shows speed, ETA, cancel and "Show in folder", and a downloads tray keeps recent jobs after you close the popup. Choose the Downloads subfolder in settings.

<details>
<summary><b>Known limitations</b></summary>

- Encrypted and DRM-protected streams are refused. VidGrabber has no code to defeat DRM, paywalls or logins.
- `blob:` URLs and DASH (`.mpd`) manifests on non-YouTube sites are not detected; try the yt-dlp bar.
- HLS downloads are held in memory, so very long streams use a lot of RAM. Live streams save only the segments listed at that moment.
- Legacy HLS (MPEG-TS) with a separate audio track is saved as two files, since joining them would need re-encoding.
- Direct files under 300 KB are treated as ads or beacons and skipped.
- The helper's macOS and Linux code paths have not been tested on real machines yet. Reports welcome.

</details>

> [!IMPORTANT]
> For personal use with content you own or have permission to download. You are responsible for following each site's terms and the copyright law where you live.

## Contributing

Issues and pull requests are welcome. There is no build step: edit `video-grabber/`, reload the extension, and run `node --check` on changed `.js` files, `python -m py_compile video-grabber/host/host.py`, and `npx web-ext lint --source-dir video-grabber` for Firefox.

## License

[MIT](LICENSE)
