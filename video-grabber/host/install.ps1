# One-time setup: registers the yt-dlp native messaging host for Brave, Chrome, Chromium, Edge, and Firefox.
# (macOS/Linux: use install.sh instead.)
# Run in PowerShell:  powershell -ExecutionPolicy Bypass -File .\video-grabber\host\install.ps1
# Requires Python, yt-dlp, and ffmpeg already installed (and deno for YouTube JS challenge solving).
$ErrorActionPreference = "Stop"

$name = "com.vidgrabber.ytdlp"
$extId = "lfcmdgogmlijkjnbkmnjckcjjkbjclfj"   # fixed by the "key" field in manifest.json
$here = $PSScriptRoot

# Firefox identifies an extension by the id in manifest.json (browser_specific_settings.gecko.id),
# not by a key-derived hash like Chromium browsers. Read it from there so there is one source of truth.
$manifest = Get-Content -Raw -Encoding utf8 "$here\..\manifest.json" | ConvertFrom-Json
$geckoId = $manifest.browser_specific_settings.gecko.id
if (-not $geckoId) { throw "manifest.json has no browser_specific_settings.gecko.id" }

# Find each required tool. Fail loudly if one is missing instead of guessing.
function Find-Tool($cmd, $hint) {
    $c = Get-Command $cmd -ErrorAction SilentlyContinue
    if (-not $c) { throw "$cmd not found. Install it with: $hint" }
    return $c.Source
}

$python = Find-Tool "python" "winget install Python.Python.3.12"
$ytdlp  = Find-Tool "yt-dlp" "winget install yt-dlp.yt-dlp"
$ffmpeg = Find-Tool "ffmpeg" "winget install yt-dlp.FFmpeg"

# Deno is optional for non-YouTube sites, but required for reliable YouTube extraction in yt-dlp.
$denoCmd = Get-Command "deno" -ErrorAction SilentlyContinue
$deno = if ($denoCmd) { $denoCmd.Source } else { "" }
if (-not $deno) {
    Write-Warning "deno not found. YouTube downloads may fail or miss formats without it. Install with: winget install DenoLand.Deno"
}

# host.py reads its tool paths from here (PowerShell 5.1 writes a UTF-8 BOM; host.py uses utf-8-sig).
@{
    yt_dlp = $ytdlp
    ffmpeg = $ffmpeg
    deno   = $deno
} | ConvertTo-Json | Set-Content -Encoding utf8 "$here\config.json"

# Browsers launch a binary/batch file, not a .py script directly. -u = unbuffered binary stdio.
Set-Content -Encoding ascii "$here\host.bat" "@echo off`r`n`"$python`" -u `"%~dp0host.py`""

# Native messaging manifest (ASCII / BOM-less so Chromium-based browsers never choke on a UTF-8 BOM).
@{
    name            = $name
    description     = "Runs yt-dlp for VidGrabber"
    path            = "$here\host.bat"
    type            = "stdio"
    allowed_origins = @("chrome-extension://$extId/")
} | ConvertTo-Json | Set-Content -Encoding ascii "$here\$name.json"

# Firefox needs its own manifest: it uses "allowed_extensions" (extension ids) where Chromium
# browsers use "allowed_origins" (chrome-extension:// URLs).
@{
    name               = $name
    description        = "Runs yt-dlp for VidGrabber"
    path               = "$here\host.bat"
    type               = "stdio"
    allowed_extensions = @($geckoId)
} | ConvertTo-Json | Set-Content -Encoding ascii "$here\$name.firefox.json"

# Register per-user (HKCU, no admin rights needed) for Brave, Chrome, Chromium, and Edge.
$regPaths = @(
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$name",
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$name",
    "HKCU:\Software\Chromium\NativeMessagingHosts\$name",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$name"
)

foreach ($reg in $regPaths) {
    New-Item -Path $reg -Force | Out-Null
    Set-ItemProperty -Path $reg -Name "(default)" -Value "$here\$name.json"
}

# Firefox reads its own registry location (HKCU\Software\Mozilla), pointing at the Firefox manifest.
$firefoxReg = "HKCU:\Software\Mozilla\NativeMessagingHosts\$name"
New-Item -Path $firefoxReg -Force | Out-Null
Set-ItemProperty -Path $firefoxReg -Name "(default)" -Value "$here\$name.firefox.json"

$denoStatus = if ($deno) { "deno found" } else { "deno MISSING" }
Write-Host "Installed for Brave, Chrome, Chromium, Edge, and Firefox. yt-dlp $(& $ytdlp --version), $denoStatus. Reload the extension in brave://extensions, chrome://extensions, or about:debugging (Firefox)."
