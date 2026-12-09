// Content script: detects direct <video>/<audio> elements in the DOM (including iframes)
// and deduplicates sends so we don't wake the service worker on unrelated DOM mutations.
const seen = new Set();
let lastHref = location.href;
let scanTimer = null;

// Skip YouTube raw chunk URLs and HLS/DASH media segments — those are handled properly elsewhere.
const IGNORE_URL = /(^|\.)googlevideo\.com\/videoplayback|\.(ts|m4s|cmfv|cmfa)(\?|#|$)/i;

function safeSend(msg) {
  try {
    chrome.runtime.sendMessage(msg)?.catch?.(() => {});
  } catch (e) {
    // If the extension was reloaded while this tab stayed open, stop observing cleanly.
    if (/Extension context invalidated/i.test(String(e?.message || e))) {
      observer.disconnect();
    }
  }
}

function scan() {
  if (location.href !== lastHref) {
    lastHref = location.href;
    seen.clear();
  }
  document.querySelectorAll("video, audio, video source, audio source").forEach((el) => {
    const url = el.currentSrc || el.src;
    if (!url || !/^https?:/.test(url) || IGNORE_URL.test(url)) return; // blob: streams are caught via webRequest
    if (seen.has(url)) return;
    seen.add(url);

    const videoEl = el.closest("video");
    const kind = el.closest("audio") && !videoEl ? "audio" : "video";
    const type = (url.match(/\.(\w{2,5})(\?|#|$)/)?.[1] || (kind === "audio" ? "mp3" : "mp4")).toLowerCase();
    const poster = videoEl?.poster && /^https?:/.test(videoEl.poster) ? videoEl.poster : "";
    const mediaEl = el.tagName === "SOURCE" ? el.parentElement : el;
    const duration = mediaEl && Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : 0;

    safeSend({
      cmd: "found",
      item: {
        url,
        kind: type === "m3u8" ? "hls" : kind,
        type: type === "m3u8" ? "m3u8" : type,
        size: 0,
        poster,
        duration,
      },
    });
  });
}

const observer = new MutationObserver(() => {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(scan, 800);
});

scan();
if (document.documentElement) {
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"],
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.cmd === "rescan") {
    seen.clear();
    scan();
    reply({ ok: true });
  }
});
