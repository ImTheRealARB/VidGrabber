#!/usr/bin/env python3
"""Native messaging host: lets the VidGrabber extension run yt-dlp.

Works on Windows, macOS and Linux. Browsers (Chrome, Chromium, Brave, Edge, Vivaldi, Firefox)
launch one copy of this script per native-messaging connection and talk over stdin/stdout using
a 4-byte little-endian length prefix followed by UTF-8 JSON. Nothing else may ever be written
to stdout, or the framing breaks.

Requests (from the extension):
  {"cmd": "ping"}
  {"cmd": "download", "url": "...", "folder": "Sub/Folder", "mode": "best|1080|720|480|audio", "title": "optional"}
  {"cmd": "cancel"}   # sent on the active download connection to kill yt-dlp + children
  {"cmd": "reveal", "filepath": "..."}  # opens the file manager on the downloaded file (Explorer / Finder / xdg-open)

Replies (to the extension):
  {"type": "pong", "version": "...", "warning": ... | null, "deno": true|false}
  {"type": "state", "state": "updating" | "downloading" | "saving"}
  {"type": "progress", "done": bytes, "total": bytes, "speed": float|null, "eta": int|null, "phase": "video"|"audio"}
  {"type": "done", "filepath": "...", "filename": "..."}
  {"type": "revealed", "ok": true}
  {"type": "error", "error": "..."}
"""
import collections
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent

# Which OS we are on. Everything OS-specific below branches on these two flags.
IS_WINDOWS = sys.platform == "win32"
IS_MAC = sys.platform == "darwin"


def load_config():
    """Read config.json, which install.ps1 / install.sh wrote with absolute paths to yt-dlp,
    ffmpeg and (optionally) deno. Absolute paths matter because a browser started from a
    desktop icon often has a much shorter PATH than your terminal (especially on macOS).
    Raises a clear error instead of guessing when something required is missing."""
    cfg_path = HERE / "config.json"
    if not cfg_path.exists():
        raise RuntimeError(
            "config.json is missing next to host.py. Run the installer again "
            "(install.ps1 on Windows, install.sh on macOS/Linux)."
        )
    # install.ps1 writes the file with a UTF-8 BOM (PowerShell 5.1); utf-8-sig strips it
    # and also reads BOM-less files written by install.sh.
    cfg = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
    changed = False
    # (config key, command name, required?). deno is optional: YouTube works worse without it.
    for key, label, required in (("yt_dlp", "yt-dlp", True), ("ffmpeg", "ffmpeg", True), ("deno", "deno", False)):
        path = cfg.get(key)
        if path and Path(path).exists():
            continue
        # The recorded path went stale. The usual cause: a package manager upgrade moved the tool
        # (winget puts ffmpeg in a folder named after its version, e.g. ...\ffmpeg-N-126374-...\bin).
        # Look the same tool up on PATH and save the new location, so the helper keeps working
        # after upgrades without re-running the installer. Only the same tool is accepted.
        found = shutil.which(label)
        if found:
            cfg[key] = found
            changed = True
        elif required:
            raise RuntimeError(
                f"{label} not found at {path!r} (from config.json) or on PATH. "
                f"Install {label} and re-run the installer."
            )
    if changed:
        # Plain UTF-8 without a BOM; the utf-8-sig read above accepts both.
        cfg_path.write_text(json.dumps(cfg, indent=4), encoding="utf-8")
    return cfg


def default_downloads_dir():
    """Where yt-dlp saves files: the user's Downloads folder.
    On Linux the folder can be renamed or translated, so honour XDG's user-dirs setting."""
    if not (IS_WINDOWS or IS_MAC):
        user_dirs = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "user-dirs.dirs"
        if user_dirs.exists():
            m = re.search(r'^XDG_DOWNLOAD_DIR="?([^"\n]+)"?', user_dirs.read_text(encoding="utf-8"), re.M)
            if m:
                return Path(m.group(1).replace("$HOME", str(Path.home())))
    return Path.home() / "Downloads"


# Filled in by main() after load_config() succeeds; kept as module globals so the helper
# functions below can read them without passing them everywhere.
YTDLP = ""
FFMPEG_DIR = ""
DENO = ""
DOWNLOADS = default_downloads_dir()
STAMP = HERE / "last_update.txt"
WARNING = HERE / "update_error.txt"
UPDATE_EVERY = 12 * 3600  # seconds; sites change often, so check twice a day

# Format selectors.
# - "best" grabs the highest available quality (up to 4K/8K, preferring MP4/M4A when tied).
# - <=1080p modes prefer H.264 (avc1) in MP4 + M4A first so files play everywhere on Windows
#   and in video editors without re-encoding, then fall back to any codec.
FORMATS = {
    "best": "bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b",
    "1080": "bv*[height<=1080][vcodec^=avc1][ext=mp4]+ba[ext=m4a]/bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]",
    "720": "bv*[height<=720][vcodec^=avc1][ext=mp4]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]",
    "480": "bv*[height<=480][vcodec^=avc1][ext=mp4]+ba[ext=m4a]/bv*[height<=480][ext=mp4]+ba[ext=m4a]/bv*[height<=480]+ba/b[height<=480]",
}

# Errors that retrying or updating yt-dlp will never fix (private, geo/login-gated, 404, etc.).
PERMANENT_ERROR_RE = re.compile(
    r"Private video|Video unavailable|This video is unavailable|Incomplete YouTube ID|"
    r"Sign in to confirm|Unsupported URL|HTTP Error 404|HTTP Error 410|"
    r"removed by the uploader|members-only|copyright claim",
    re.IGNORECASE,
)

# Windows reserved filenames (even with an extension) cannot be created safely in Explorer.
WINDOWS_RESERVED_RE = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])$", re.IGNORECASE)

# Windows only: CREATE_NO_WINDOW prevents a black cmd console window flashing for each subprocess.
# On macOS/Linux the flag does not exist, and 0 means "no special flags".
NO_WINDOW = subprocess.CREATE_NO_WINDOW if IS_WINDOWS else 0
# macOS/Linux only: start yt-dlp in its own process group, so cancelling can kill yt-dlp AND the
# ffmpeg children it spawns (the equivalent of "taskkill /T" on Windows).
NEW_SESSION = not IS_WINDOWS

# Lock around stdout writes because cancellation listener or main loop may exist alongside.
SEND_LOCK = threading.Lock()


def read_msg():
    """Read one length-prefixed JSON message from stdin, or return None on EOF."""
    head = sys.stdin.buffer.read(4)
    if len(head) < 4:
        return None  # Browser closed the port
    size = struct.unpack("<I", head)[0]
    payload = sys.stdin.buffer.read(size)
    if len(payload) < size:
        return None
    return json.loads(payload)


def send(obj):
    """Write one length-prefixed JSON message to stdout safely."""
    data = json.dumps(obj).encode("utf-8")
    frame = struct.pack("<I", len(data)) + data
    with SEND_LOCK:
        sys.stdout.buffer.write(frame)
        sys.stdout.buffer.flush()


def clean_env():
    """Build subprocess environment with UTF-8 output and explicit ffmpeg + deno PATH entries."""
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    extra = [FFMPEG_DIR]
    if DENO and Path(DENO).exists():
        extra.append(str(Path(DENO).parent))
    env["PATH"] = os.pathsep.join(extra) + os.pathsep + env.get("PATH", "")
    return env


def version():
    out = subprocess.run(
        [YTDLP, "--version"],
        stdin=subprocess.DEVNULL, capture_output=True, text=True,
        encoding="utf-8", errors="replace", env=clean_env(), creationflags=NO_WINDOW,
    )
    if out.returncode:
        raise RuntimeError(out.stderr.strip() or "yt-dlp --version failed")
    return out.stdout.strip()


def update():
    """Update yt-dlp in place. Raises if the update fails so breakage is never hidden."""
    out = subprocess.run(
        [YTDLP, "-U"],
        stdin=subprocess.DEVNULL, capture_output=True, text=True,
        encoding="utf-8", errors="replace", env=clean_env(), creationflags=NO_WINDOW,
    )
    if out.returncode:
        raise RuntimeError("yt-dlp update failed: " + (out.stderr or out.stdout).strip()[-300:])
    STAMP.write_text(str(time.time()), encoding="utf-8")


def update_if_stale():
    """Runs after a finished download so the user never waits for it. Failures are saved to
    update_error.txt and surfaced on the next popup ping."""
    try:
        last = float(STAMP.read_text(encoding="utf-8").strip()) if STAMP.exists() else 0.0
    except ValueError:
        last = 0.0
    if time.time() - last <= UPDATE_EVERY:
        return
    try:
        update()
        WARNING.unlink(missing_ok=True)
    except Exception as e:
        WARNING.write_text(str(e), encoding="utf-8")


def sanitize_component(part, fallback="item"):
    """Sanitize one filename or folder segment for Windows NTFS rules."""
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', " ", part or "")
    cleaned = re.sub(r"\s+", " ", cleaned).strip().rstrip(". ")
    if not cleaned or cleaned in (".", ".."):
        return fallback
    if WINDOWS_RESERVED_RE.match(cleaned):
        cleaned = "_" + cleaned
    return cleaned


def safe_folder(folder):
    """Turn 'a/b' into a safe relative path under Downloads. '..' and drive prefixes are dropped."""
    parts = [p for p in re.split(r"[\\/]+", folder or "") if p.strip() and p.strip() not in (".", "..")]
    safe_parts = [sanitize_component(p, fallback="") for p in parts]
    safe_parts = [p for p in safe_parts if p]
    return DOWNLOADS.joinpath(*safe_parts)


def safe_title(title):
    """Clean an optional user-supplied title for -o output templates."""
    if not title or not title.strip():
        return ""
    return sanitize_component(title, fallback="video")[:120]


def parse_num(token):
    """Parse yt-dlp progress template field ('NA', 'None', float, int) -> float or None."""
    if not token or token in ("NA", "None", "null", "N/A"):
        return None
    try:
        val = float(token)
        return val if val >= 0 else None
    except ValueError:
        return None


def kill_proc_tree(proc):
    """Kill a running subprocess and any ffmpeg/yt-dlp child processes it started."""
    if proc is None or proc.poll() is not None:
        return
    try:
        if IS_WINDOWS:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=NO_WINDOW,
            )
        else:
            # The process was started with start_new_session=True, so its pid is also its
            # process-group id: killpg takes down yt-dlp and every child in one go.
            os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def run_ytdlp(url, out_dir, mode, title=None, cancel_event=None, proc_holder=None):
    """Run one yt-dlp download, streaming progress.
    Returns (exit_code, error_text, final_filepath).
    """
    custom_title = safe_title(title)
    out_template = f"{custom_title}.%(ext)s" if custom_title else "%(title).150B [%(id)s].%(ext)s"

    cmd = [
        YTDLP,
        "--newline", "--no-playlist", "--no-mtime", "--no-colors",
        "-N", "16",  # 16 parallel fragment connections for DASH/HLS
        "--throttled-rate", "100K",  # re-extract fresh URL if YouTube throttles below 100 KB/s
        "--ffmpeg-location", FFMPEG_DIR,
    ]
    # Explicitly pass deno so YouTube JS challenge solving works even if browser inherited an old PATH.
    if DENO and Path(DENO).exists():
        cmd += ["--js-runtimes", f"deno:{DENO}"]

    # --no-simulate is mandatory whenever --print is used, otherwise yt-dlp skips downloading;
    # --no-quiet keeps progress/destination/merger lines flowing alongside --print.
    cmd += [
        "--no-simulate",
        "--no-quiet",
        "--print", "after_move:FINALPATH %(filepath)s",
        "-P", str(out_dir),
        "-o", out_template,
        "--progress-template",
        "download:PROG %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s",
    ]
    if mode == "audio":
        cmd += ["-f", "ba[ext=m4a]/ba", "-x", "--audio-format", "m4a"]
    else:
        cmd += ["-f", FORMATS[mode], "--merge-output-format", "mp4"]
    cmd += ["--", url]  # "--" ensures URLs starting with '-' can never be parsed as flags

    proc = subprocess.Popen(
        cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        encoding="utf-8", errors="replace", env=clean_env(), creationflags=NO_WINDOW,
        start_new_session=NEW_SESSION,
    )
    if proc_holder is not None:
        proc_holder["proc"] = proc

    err = ""
    recent_lines = collections.deque(maxlen=6)
    final_path = ""
    state = None
    stream_idx = 0
    last_progress_sent = 0.0

    try:
        for raw_line in proc.stdout:
            if cancel_event and cancel_event.is_set():
                break
            line = raw_line.strip()
            if not line:
                continue

            if line.startswith("PROG "):
                parts = line.split()
                if len(parts) < 4:
                    continue
                done = parse_num(parts[1])
                total = parse_num(parts[2])
                if total is None:
                    total = parse_num(parts[3])
                speed = parse_num(parts[4]) if len(parts) > 4 else None
                eta_val = parse_num(parts[5]) if len(parts) > 5 else None

                if state != "downloading":
                    state = "downloading"
                    send({"type": "state", "state": "downloading"})

                if done is not None and total is not None:
                    now = time.monotonic()
                    is_stream_end = total > 0 and done >= total
                    if is_stream_end or (now - last_progress_sent) >= 0.12:
                        last_progress_sent = now
                        phase = "audio" if (mode == "audio" or stream_idx >= 2) else "video"
                        send({
                            "type": "progress",
                            "done": int(done),
                            "total": int(total),
                            "speed": round(speed, 1) if speed is not None else None,
                            "eta": int(eta_val) if eta_val is not None else None,
                            "phase": phase,
                        })
                continue

            if line.startswith("FINALPATH "):
                final_path = line[len("FINALPATH "):].strip()
                continue

            recent_lines.append(line)

            if line.startswith("[download] Destination:"):
                stream_idx += 1
            elif line.startswith(("[Merger]", "[ExtractAudio]", "[VideoRemuxer]")):
                if state != "saving":
                    state = "saving"
                    send({"type": "state", "state": "saving"})
            elif line.startswith("ERROR"):
                err = line
    finally:
        if cancel_event and cancel_event.is_set():
            kill_proc_tree(proc)
        code = proc.wait()
        if proc_holder is not None:
            proc_holder["proc"] = None

    if not err and code != 0 and recent_lines:
        err = recent_lines[-1]
    return code, err, final_path


def download(msg):
    url = msg.get("url", "")
    mode = msg.get("mode", "best")
    title = msg.get("title")
    if not re.match(r"https?://", url):
        raise ValueError("Only http(s) links can be downloaded")
    if mode != "audio" and mode not in FORMATS:
        raise ValueError(f"Unknown mode: {mode}")

    out_dir = safe_folder(msg.get("folder"))
    out_dir.mkdir(parents=True, exist_ok=True)

    cancel_event = threading.Event()
    finished_event = threading.Event()
    proc_holder = {"proc": None}

    # Listen in the background for {"cmd": "cancel"} or port disconnect while yt-dlp runs.
    def watch_cancel():
        while not finished_event.is_set():
            incoming = read_msg()
            if incoming is None or incoming.get("cmd") == "cancel":
                if not finished_event.is_set():
                    cancel_event.set()
                    kill_proc_tree(proc_holder["proc"])
                return

    watcher = threading.Thread(target=watch_cancel, daemon=True)
    watcher.start()

    try:
        code, err, final_path = run_ytdlp(url, out_dir, mode, title, cancel_event, proc_holder)

        # Retry once straight away for transient errors (YouTube randomly returns 403 ~1 in 4 runs).
        if code and not cancel_event.is_set() and not PERMANENT_ERROR_RE.search(err or ""):
            code, err, final_path = run_ytdlp(url, out_dir, mode, title, cancel_event, proc_holder)

        # Still failing on a non-permanent error: update yt-dlp once and retry.
        if code and not cancel_event.is_set() and not PERMANENT_ERROR_RE.search(err or ""):
            send({"type": "state", "state": "updating"})
            try:
                update()
                WARNING.unlink(missing_ok=True)
            except Exception as upd_err:
                # Never overwrite the real download failure with a failed update message.
                WARNING.write_text(str(upd_err), encoding="utf-8")
            else:
                code, err, final_path = run_ytdlp(url, out_dir, mode, title, cancel_event, proc_holder)

        if cancel_event.is_set():
            finished_event.set()
            return

        if code:
            raise RuntimeError(err or f"yt-dlp exited with code {code}")

        finished_event.set()
        filename = Path(final_path).name if final_path else ""
        send({"type": "done", "filepath": final_path, "filename": filename})
        update_if_stale()  # runs after "done" so periodic updates never delay a download
    finally:
        finished_event.set()


def reveal_file(filepath):
    """Show the downloaded file in the OS file manager (strictly confined to ~/Downloads)."""
    if not filepath:
        raise ValueError("Missing filepath")
    target = Path(filepath).resolve()
    downloads_root = DOWNLOADS.resolve()
    if not target.is_relative_to(downloads_root):
        raise ValueError("Refusing to reveal a path outside Downloads")
    if not target.exists():
        raise FileNotFoundError(f"File no longer exists: {target.name}")
    if IS_WINDOWS:
        cmd = ["explorer", "/select," + str(target)]  # Explorer opens with the file highlighted
    elif IS_MAC:
        cmd = ["open", "-R", str(target)]             # Finder opens with the file highlighted
    else:
        # Linux has no standard "select this file" call across file managers, so open its folder.
        cmd = ["xdg-open", str(target.parent)]
    try:
        # stdout/stderr must not inherit our pipe: stdout is the native-messaging channel.
        subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=NO_WINDOW)
    except FileNotFoundError:
        raise RuntimeError(f"Could not open the folder: '{cmd[0]}' is not installed")
    send({"type": "revealed", "ok": True})


def main():
    global YTDLP, FFMPEG_DIR, DENO
    while (msg := read_msg()) is not None:
        try:
            # Load config on every request (cheap) and report problems to the extension as a
            # normal {"type": "error"} reply, so the popup shows the real reason instead of
            # a bare "helper disconnected".
            cfg = load_config()
            YTDLP = cfg["yt_dlp"]
            FFMPEG_DIR = str(Path(cfg["ffmpeg"]).parent)
            DENO = cfg.get("deno") or ""
            cmd = msg.get("cmd")
            if cmd == "ping":
                warning = WARNING.read_text(encoding="utf-8").strip() if WARNING.exists() else None
                send({
                    "type": "pong",
                    "version": version(),
                    "warning": warning or None,
                    "deno": bool(DENO and Path(DENO).exists()),
                })
            elif cmd == "download":
                download(msg)
                return  # one download per helper process
            elif cmd == "reveal":
                reveal_file(msg.get("filepath"))
                return
            else:
                raise ValueError("Unknown command: " + str(cmd))
        except Exception as e:
            send({"type": "error", "error": str(e)})


if __name__ == "__main__":
    main()
