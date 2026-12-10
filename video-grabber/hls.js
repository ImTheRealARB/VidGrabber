// HLS (HTTP Live Streaming) helpers: shared by popup.js (quality inspection, preview)
// and offscreen.html (concurrent segment download, muxing, cancellation).
const HLS = {
  // Fetch a playlist or binary segment with timeout, abort support, and optional byte range.
  // Video CDNs often reject credentialed CORS requests, so we try credentials:"omit" first
  // and retry with credentials:"include" on 401/403 or network/CORS failure.
  async get(url, as = "text", opts = {}) {
    const { signal, timeoutMs = 25000, byteRange } = opts;
    if (signal?.aborted) throw new DOMException("Download cancelled", "AbortError");

    // Combine caller cancellation signal with a per-request timeout so stalled CDNs never hang.
    const timeoutSignal = typeof AbortSignal !== "undefined" && AbortSignal.timeout
      ? AbortSignal.timeout(timeoutMs)
      : null;
    const reqSignal = signal && timeoutSignal && AbortSignal.any
      ? AbortSignal.any([signal, timeoutSignal])
      : (signal || timeoutSignal || undefined);

    const headers = byteRange
      ? { Range: `bytes=${byteRange.start}-${byteRange.end}` }
      : undefined;

    const doFetch = (credentials) =>
      fetch(url, { credentials, cache: "no-store", signal: reqSignal, headers });

    let r;
    try {
      r = await doFetch("omit");
      if (r.status === 401 || r.status === 403) r = await doFetch("include");
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") throw e;
      if (e?.name === "TimeoutError") {
        throw new Error(`Timed out reaching ${new URL(url).hostname}`);
      }
      try {
        r = await doFetch("include");
      } catch (e2) {
        if (signal?.aborted || e2?.name === "AbortError") throw e2;
        throw new Error(
          `Couldn't reach ${new URL(url).hostname} (the link may have expired, reload the page and try again)`
        );
      }
    }

    if (!r.ok) {
      const err = new Error(`HTTP ${r.status} from ${new URL(url).hostname}`);
      err.status = r.status;
      throw err;
    }
    return as === "text" ? r.text() : new Uint8Array(await r.arrayBuffer());
  },

  attr(line, name) {
    const m = line.match(new RegExp(`(?:^|[,:])${name}=("([^"]*)"|[^,]*)`));
    return m ? (m[2] ?? m[1]) : null;
  },

  // Parse a BYTERANGE string ("length@offset" or "length" continuing from prevEnd + 1).
  parseByteRange(spec, prevEnd = -1) {
    if (!spec) return null;
    const [lenStr, offStr] = spec.split("@");
    const length = parseInt(lenStr, 10);
    if (!Number.isFinite(length) || length <= 0) return null;
    const start = offStr !== undefined ? parseInt(offStr, 10) : prevEnd + 1;
    if (!Number.isFinite(start) || start < 0) return null;
    return { start, end: start + length - 1 };
  },

  // Master playlist -> { master: true, variants: [{url, audioUrl, height, bandwidth, label}], audioUrls }
  // Media playlist  -> { segments: [{url, range}], init: {url, range}|null, encrypted, duration, isLive }
  async parse(url, opts = {}) {
    const text = await this.get(url, "text", opts);
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    const abs = (u) => new URL(u, url).href;

    if (lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"))) {
      // Separate audio tracks: GROUP-ID -> playlist (prefer DEFAULT=YES).
      const audio = {};
      for (const l of lines) {
        if (!l.startsWith("#EXT-X-MEDIA") || this.attr(l, "TYPE") !== "AUDIO") continue;
        const uri = this.attr(l, "URI");
        const group = this.attr(l, "GROUP-ID");
        if (uri && group && (!audio[group] || this.attr(l, "DEFAULT") === "YES")) {
          audio[group] = abs(uri);
        }
      }
      const variants = [];
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
        let j = i + 1;
        while (j < lines.length && (!lines[j] || lines[j].startsWith("#"))) j++;
        if (j >= lines.length) continue; // Guard against truncated playlists ending in a tag
        const height = parseInt(lines[i].match(/RESOLUTION=\d+x(\d+)/)?.[1] || "0", 10);
        const bandwidth = parseInt(this.attr(lines[i], "BANDWIDTH") || "0", 10);
        variants.push({
          url: abs(lines[j]),
          audioUrl: audio[this.attr(lines[i], "AUDIO")] || null,
          height,
          bandwidth,
          label: height ? `${height}p` : `${Math.round(bandwidth / 1000)} kbps`,
        });
      }
      variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
      return { master: true, variants, audioUrls: Object.values(audio) };
    }

    const segments = [];
    const lastRangeEnd = {}; // Track running byte offset per URI for #EXT-X-BYTERANGE without @offset
    let init = null;
    let encrypted = false;
    let duration = 0;
    let pendingRangeSpec = null;
    let isLive = true;

    for (const l of lines) {
      if (l === "#EXT-X-ENDLIST") {
        isLive = false;
      } else if (l.startsWith("#EXT-X-KEY") && !/METHOD=NONE/.test(l)) {
        encrypted = true;
      } else if (l.startsWith("#EXT-X-MAP")) {
        const uri = this.attr(l, "URI");
        if (uri) {
          const mapRange = this.parseByteRange(this.attr(l, "BYTERANGE"));
          init = { url: abs(uri), range: mapRange };
        }
      } else if (l.startsWith("#EXT-X-BYTERANGE:")) {
        pendingRangeSpec = l.slice("#EXT-X-BYTERANGE:".length).trim();
      } else if (l.startsWith("#EXTINF:")) {
        duration += parseFloat(l.slice(8)) || 0;
      } else if (l && !l.startsWith("#")) {
        const segUrl = abs(l);
        let range = null;
        if (pendingRangeSpec) {
          range = this.parseByteRange(pendingRangeSpec, lastRangeEnd[segUrl] ?? -1);
          if (range) lastRangeEnd[segUrl] = range.end;
          pendingRangeSpec = null;
        }
        segments.push({ url: segUrl, range });
      }
    }
    return { segments, init, encrypted, duration, isLive };
  },
};

// The HLS download worker: download segments concurrently, mux tracks, hand a Blob URL to
// background.js. It needs a page with a DOM (Blob, URL.createObjectURL), so it runs in one of two places:
//   - Chrome/Edge/Brave: inside the hidden offscreen.html document (see the bottom of this file).
//   - Firefox: inside the background page itself, because Firefox has no chrome.offscreen API.
// The worker never touches chrome.runtime directly. The host page passes in a "bridge":
//   send(msg)        -> Promise: deliver a message to background.js and resolve with its reply
//   onCommand(fn)    -> register fn(msg) to receive hlsStart / hlsCancel / hlsRevoke from background.js
// That keeps one copy of the logic for both browsers; only the plumbing differs.
function startHlsWorker({ send, onCommand }) {
  const activeJobs = new Map(); // jobId -> AbortController
  const blobUrls = new Map();   // blobUrl -> fallback cleanup timer

  onCommand((msg) => {
    if (msg.cmd === "hlsStart") {
      run(msg);
    } else if (msg.cmd === "hlsCancel") {
      const ctrl = activeJobs.get(msg.jobId);
      if (ctrl) ctrl.abort();
    } else if (msg.cmd === "hlsRevoke" && msg.blobUrl) {
      const timer = blobUrls.get(msg.blobUrl);
      if (timer) clearTimeout(timer);
      blobUrls.delete(msg.blobUrl);
      URL.revokeObjectURL(msg.blobUrl);
    }
  });

  async function fetchAll(items, signal, onChunk) {
    const parts = new Array(items.length);
    const localCtrl = new AbortController();
    const combinedSignal = AbortSignal.any ? AbortSignal.any([signal, localCtrl.signal]) : signal;
    let next = 0;

    const worker = async () => {
      while (next < items.length) {
        if (combinedSignal.aborted) return;
        const i = next++;
        const item = typeof items[i] === "string" ? { url: items[i], range: null } : items[i];
        for (let attempt = 0; ; attempt++) {
          try {
            const bytes = await HLS.get(item.url, "bytes", {
              signal: combinedSignal,
              byteRange: item.range,
            });
            parts[i] = bytes;
            onChunk(bytes.byteLength);
            break;
          } catch (e) {
            if (combinedSignal.aborted || e?.name === "AbortError") throw e;
            // Fail fast on permanent 4xx errors (except 429 rate-limit) instead of retrying 3 times.
            if (e?.status && e.status >= 400 && e.status < 500 && e.status !== 429) {
              localCtrl.abort();
              throw e;
            }
            if (attempt >= 3) {
              localCtrl.abort();
              throw e;
            }
            await new Promise((res) => setTimeout(res, 750 * (attempt + 1)));
          }
        }
      }
    };

    const workers = Math.min(8, Math.max(1, items.length));
    await Promise.all(Array.from({ length: workers }, worker));
    return parts;
  }

  async function save(jobId, parts, mime, title, folder, ext) {
    const blobUrl = URL.createObjectURL(new Blob(parts, { type: mime }));
    // Keep a 5-minute safety timer in case the download stalls before downloads.onChanged fires.
    const timer = setTimeout(() => {
      blobUrls.delete(blobUrl);
      URL.revokeObjectURL(blobUrl);
    }, 300000);
    blobUrls.set(blobUrl, timer);

    const res = await send({
      cmd: "hlsSave",
      jobId,
      blobUrl,
      title,
      folder,
      ext,
    });
    if (!res || res.ok === false) {
      clearTimeout(timer);
      blobUrls.delete(blobUrl);
      URL.revokeObjectURL(blobUrl);
      throw new Error(res?.error || "Failed to start browser download");
    }
    return res;
  }

  async function run({ jobId, videoUrl, audioUrl, title, folder }) {
    const ctrl = new AbortController();
    activeJobs.set(jobId, ctrl);
    const report = (o) => send({ cmd: "hlsProgress", jobId, ...o }).catch(() => {});

    try {
      const [v, a] = await Promise.all([
        videoUrl ? HLS.parse(videoUrl, { signal: ctrl.signal }) : null,
        audioUrl ? HLS.parse(audioUrl, { signal: ctrl.signal }) : null,
      ]);
      if (v?.encrypted || a?.encrypted) {
        throw new Error("This stream is encrypted (DRM/AES) and can't be saved.");
      }

      const list = (p) => (p ? (p.init ? [p.init, ...p.segments] : p.segments) : []);
      const vItems = list(v);
      const aItems = list(a);
      const total = vItems.length + aItems.length;
      if (total === 0) throw new Error("No downloadable segments found in this stream.");

      let done = 0;
      let bytesDone = 0;
      let lastReport = 0;
      const startedAt = performance.now();

      report({ done: 0, total, state: "downloading", speed: 0, phase: v ? "video" : "audio" });

      const onChunk = (byteLength) => {
        done++;
        bytesDone += byteLength;
        const now = performance.now();
        if (done === total || now - lastReport >= 150) {
          lastReport = now;
          const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
          report({
            done,
            total,
            state: "downloading",
            speed: Math.round(bytesDone / elapsedSec),
            phase: v ? "video" : "audio",
          });
        }
      };

      const all = await fetchAll([...vItems, ...aItems], ctrl.signal, onChunk);
      if (ctrl.signal.aborted) return;

      const vParts = all.slice(0, vItems.length);
      const aParts = all.slice(vItems.length);
      report({ done, total, state: "saving" });

      let saveRes = null;
      if (v && a) {
        if (v.init && a.init) {
          saveRes = await save(jobId, MP4.mux(vParts, aParts), "video/mp4", title, folder, "mp4");
        } else {
          // Legacy MPEG-TS streams cannot be muxed cleanly into MP4 without re-encoding; save both tracks.
          saveRes = await save(jobId, vParts, "video/mp2t", title + " (video)", folder, "ts");
          await save(jobId, aParts, "audio/aac", title + " (audio)", folder, extOf(a.segments[0]?.url, "aac"));
        }
      } else if (v) {
        saveRes = await save(jobId, vParts, v.init ? "video/mp4" : "video/mp2t", title, folder, v.init ? "mp4" : "ts");
      } else {
        saveRes = await save(
          jobId,
          aParts,
          "audio/mp4",
          title,
          folder,
          a.init ? "m4a" : extOf(a.segments[0]?.url, "aac")
        );
      }

      report({
        done,
        total,
        state: "saved",
        downloadId: saveRes?.downloadId || null,
        filename: saveRes?.filename || "",
      });
    } catch (e) {
      if (ctrl.signal.aborted || e?.name === "AbortError") {
        report({ done: 0, total: 0, state: "cancelled" });
      } else {
        report({ done: 0, total: 0, state: "error", error: String(e.message || e) });
      }
    } finally {
      activeJobs.delete(jobId);
    }
  }

  function extOf(url, fallback) {
    return url?.match(/\.(\w{2,4})(\?|#|$)/)?.[1] || fallback;
  }
}

// Chrome: offscreen.html loads this file, so wire the worker to chrome.runtime messaging here.
// (In Firefox, background.js calls startHlsWorker itself with an in-page bridge.)
if (location.pathname.endsWith("offscreen.html")) {
  startHlsWorker({
    send: (msg) => chrome.runtime.sendMessage(msg),
    onCommand: (fn) => chrome.runtime.onMessage.addListener(fn),
  });
}
