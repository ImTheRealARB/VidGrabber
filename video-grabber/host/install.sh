#!/usr/bin/env bash
# One-time setup for macOS and Linux: registers the VidGrabber yt-dlp native messaging host
# with Chrome, Chromium, Brave, Edge, Vivaldi and Firefox (only the ones installed for your user).
# Windows users: use install.ps1 instead.
#
# Run from anywhere:   bash video-grabber/host/install.sh
# Needs: python3 (3.9+), yt-dlp, ffmpeg.  Optional: deno (YouTube JS challenges).
#
# What "native messaging" is: a browser extension cannot run programs by itself. Instead the
# browser reads a small JSON file (the "host manifest") from a fixed per-browser folder, which
# says "the program called com.vidgrabber.ytdlp is this file, and only these extensions may
# talk to it". This script writes those JSON files.
#
# This is a bash script and uses bash only; it avoids GNU-only flags so it also runs with the
# older bash 3.2 and BSD tools that macOS ships.
set -eu

NAME="com.vidgrabber.ytdlp"
HERE="$(cd "$(dirname "$0")" && pwd)"       # absolute path of this host/ folder
MANIFEST="$HERE/../manifest.json"           # the extension manifest: source of the IDs below
OS="$(uname -s)"                            # Darwin = macOS, Linux = Linux

case "$OS" in
  Darwin) PLATFORM=mac ;;
  Linux)  PLATFORM=linux ;;
  *) echo "Unsupported OS: $OS. This script supports macOS and Linux (use install.ps1 on Windows)." >&2; exit 1 ;;
esac

# ---------------------------------------------------------------------------------------
# 1. Check the tools. Every missing required tool is reported with an install hint, and the
#    script stops at the end of the checks, instead of installing half of a setup.
# ---------------------------------------------------------------------------------------
MISSING=0

hint_python() {
  if [ "$PLATFORM" = mac ]; then echo "brew install python"; else echo "sudo apt install python3   (Fedora: sudo dnf install python3)"; fi
}
hint_ytdlp() {
  if [ "$PLATFORM" = mac ]; then
    echo "brew install yt-dlp"
  else
    # The standalone binary can update itself ("yt-dlp -U", which the helper runs automatically).
    # apt's yt-dlp is usually outdated and cannot self-update, so it is not recommended.
    echo "mkdir -p ~/.local/bin && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o ~/.local/bin/yt-dlp && chmod a+rx ~/.local/bin/yt-dlp"
    echo "                 (or: pipx install yt-dlp)"
  fi
}
hint_ffmpeg() {
  if [ "$PLATFORM" = mac ]; then echo "brew install ffmpeg"; else echo "sudo apt install ffmpeg   (Fedora: sudo dnf install ffmpeg-free)"; fi
}
hint_deno() {
  if [ "$PLATFORM" = mac ]; then echo "brew install deno"; else echo "curl -fsSL https://deno.land/install.sh | sh"; fi
}

PYTHON="$(command -v python3 || true)"
if [ -z "$PYTHON" ]; then
  echo "ERROR: python3 not found. Install it with: $(hint_python)" >&2
  MISSING=1
elif ! "$PYTHON" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)'; then
  echo "ERROR: python3 is older than 3.9 ($PYTHON). Install a newer one with: $(hint_python)" >&2
  MISSING=1
fi

YTDLP="$(command -v yt-dlp || true)"
if [ -z "$YTDLP" ]; then
  echo "ERROR: yt-dlp not found. Install it with:" >&2
  echo "         $(hint_ytdlp)" >&2
  MISSING=1
fi

FFMPEG="$(command -v ffmpeg || true)"
if [ -z "$FFMPEG" ]; then
  echo "ERROR: ffmpeg not found. Install it with: $(hint_ffmpeg)" >&2
  MISSING=1
fi

# deno is optional for most sites but needed for reliable YouTube extraction. Its official
# installer puts it in ~/.deno/bin, which is often not on PATH, so look there too.
DENO="$(command -v deno || true)"
if [ -z "$DENO" ] && [ -x "$HOME/.deno/bin/deno" ]; then DENO="$HOME/.deno/bin/deno"; fi
if [ -z "$DENO" ]; then
  echo "WARNING: deno not found. YouTube downloads may fail or miss formats without it." >&2
  echo "         Install it with: $(hint_deno)   (then re-run this script)" >&2
fi

if [ "$MISSING" -ne 0 ]; then
  echo "" >&2
  echo "Install the missing tools above, then run this script again. Nothing was installed." >&2
  exit 1
fi

# ---------------------------------------------------------------------------------------
# 2. Read the extension IDs from manifest.json (one source of truth, nothing hard-coded).
#    - Chromium browsers: the ID is derived from the "key" field: SHA-256 of the key's bytes,
#      first 16 bytes, each hex digit mapped 0-f -> a-p. (Same value install.ps1 hard-codes.)
#    - Firefox: the ID is browser_specific_settings.gecko.id.
# ---------------------------------------------------------------------------------------
# (Kept in a function so the here-document is not nested inside $( ), which old bash 3.2 parses badly.)
read_ids() {
  "$PYTHON" - "$MANIFEST" <<'PY'
import base64, hashlib, json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
key = m.get("key")
gecko = m.get("browser_specific_settings", {}).get("gecko", {}).get("id")
if not key or not gecko:
    sys.exit("manifest.json needs both 'key' and 'browser_specific_settings.gecko.id'")
digest = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
chrome_id = "".join(chr(ord("a") + int(c, 16)) for c in digest)
print(chrome_id)
print(gecko)
PY
}
IDS="$(read_ids)"
CHROME_ID="$(printf '%s\n' "$IDS" | sed -n 1p)"
GECKO_ID="$(printf '%s\n' "$IDS" | sed -n 2p)"

# ---------------------------------------------------------------------------------------
# 3. Write config.json (tool paths, read by host.py) and a launcher script.
#    The browser starts the launcher; the launcher starts python3 with host.py. Using a launcher
#    with absolute paths means the host works even when the browser was opened from a desktop
#    icon and has a tiny PATH (common on macOS). install.ps1 does the same with host.bat.
# ---------------------------------------------------------------------------------------
"$PYTHON" - "$HERE/config.json" "$YTDLP" "$FFMPEG" "$DENO" <<'PY'
import json, sys
path, yt_dlp, ffmpeg, deno = sys.argv[1:5]
with open(path, "w", encoding="utf-8") as f:
    json.dump({"yt_dlp": yt_dlp, "ffmpeg": ffmpeg, "deno": deno}, f, indent=4)
PY

# Wrap a string in single quotes for a shell script (an embedded ' becomes '\'').
shquote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

LAUNCHER="$HERE/host-launcher.sh"
{
  echo '#!/bin/sh'
  # -u = unbuffered stdio, which native messaging needs. "$@" passes through the arguments
  # the browser adds (the calling extension's ID or origin); host.py ignores them.
  echo "exec $(shquote "$PYTHON") -u $(shquote "$HERE/host.py") \"\$@\""
} > "$LAUNCHER"
chmod +x "$LAUNCHER"

# ---------------------------------------------------------------------------------------
# 4. Write one host manifest per installed browser.
# ---------------------------------------------------------------------------------------
write_manifest() {  # $1 = target file, $2 = "chromium" or "firefox"
  "$PYTHON" - "$1" "$2" "$NAME" "$LAUNCHER" "$CHROME_ID" "$GECKO_ID" <<'PY'
import json, sys
target, kind, name, launcher, chrome_id, gecko_id = sys.argv[1:7]
m = {"name": name, "description": "Runs yt-dlp for VidGrabber", "path": launcher, "type": "stdio"}
if kind == "firefox":
    m["allowed_extensions"] = [gecko_id]                        # Firefox: extension ID
else:
    m["allowed_origins"] = ["chrome-extension://%s/" % chrome_id]  # Chromium: extension origin
with open(target, "w", encoding="utf-8") as f:
    json.dump(m, f, indent=2)
PY
}

INSTALLED=""
# install_for LABEL KIND CONFIG_DIR TARGET_DIR
#   CONFIG_DIR : a folder that exists only if the browser has been used by this user
#   TARGET_DIR : where that browser looks for native messaging host manifests
install_for() {
  [ -d "$3" ] || return 0
  mkdir -p "$4"
  write_manifest "$4/$NAME.json" "$2"
  INSTALLED="$INSTALLED $1"
  echo "  registered for $1  ($4/$NAME.json)"
}

echo "Registering the helper..."
if [ "$PLATFORM" = mac ]; then
  S="$HOME/Library/Application Support"
  install_for "Chrome"   chromium "$S/Google/Chrome"                "$S/Google/Chrome/NativeMessagingHosts"
  install_for "Chromium" chromium "$S/Chromium"                      "$S/Chromium/NativeMessagingHosts"
  install_for "Brave"    chromium "$S/BraveSoftware/Brave-Browser"   "$S/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  install_for "Edge"     chromium "$S/Microsoft Edge"                "$S/Microsoft Edge/NativeMessagingHosts"
  install_for "Vivaldi"  chromium "$S/Vivaldi"                       "$S/Vivaldi/NativeMessagingHosts"
  # Firefox keeps its profiles in .../Firefox but reads host manifests from .../Mozilla.
  install_for "Firefox"  firefox  "$S/Firefox"                       "$S/Mozilla/NativeMessagingHosts"
else
  C="${XDG_CONFIG_HOME:-$HOME/.config}"
  install_for "Chrome"   chromium "$C/google-chrome"                 "$C/google-chrome/NativeMessagingHosts"
  install_for "Chromium" chromium "$C/chromium"                      "$C/chromium/NativeMessagingHosts"
  install_for "Brave"    chromium "$C/BraveSoftware/Brave-Browser"   "$C/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  install_for "Edge"     chromium "$C/microsoft-edge"                "$C/microsoft-edge/NativeMessagingHosts"
  install_for "Vivaldi"  chromium "$C/vivaldi"                       "$C/vivaldi/NativeMessagingHosts"
  install_for "Firefox"  firefox  "$HOME/.mozilla"                   "$HOME/.mozilla/native-messaging-hosts"
fi

if [ -z "$INSTALLED" ]; then
  echo "" >&2
  echo "ERROR: no supported browser profile folder was found, so nothing was registered." >&2
  echo "Open Chrome, Chromium, Brave, Edge, Vivaldi or Firefox once, then run this script again." >&2
  exit 1
fi

# Snap and Flatpak browsers run in a sandbox that cannot start programs outside it, so the
# helper cannot work with them even though a folder exists. Warn instead of failing quietly.
if [ "$PLATFORM" = linux ]; then
  if [ -d "$HOME/snap/firefox" ] || [ -d "$HOME/snap/chromium" ] || [ -d "$HOME/.var/app" ]; then
    echo "NOTE: Snap/Flatpak browsers (for example the default Firefox or Chromium on Ubuntu) run in a" >&2
    echo "      sandbox and cannot reach this helper. Use the .deb/.rpm or tarball build of the browser." >&2
  fi
fi

if [ -n "$DENO" ]; then DENO_STATUS="deno found"; else DENO_STATUS="deno MISSING"; fi
echo "Installed for:$INSTALLED. yt-dlp $("$YTDLP" --version), $DENO_STATUS."
echo "Now reload the extension (chrome://extensions, brave://extensions or about:debugging) and restart the browser if it was open."
