// Background script: detects media requests per tab, manages persistent download jobs,
// coordinates the HLS muxer, and bridges native messaging to yt-dlp.
//
// It runs in two shapes from the same file (see "background" in manifest.json):
//   - Chrome / Edge / Brave: a service worker (only this file is loaded).
//   - Firefox: an event page with mp4.js and hls.js loaded first, so the HLS muxer can run here.

const MEDIA_EXT = /\.(mp4|m4v|webm|mkv|mov|flv|mp3|m4a|aac|ogg|opus|wav|m3u8)(\?|#|$)/i;
const IGNORE_SEG = /\.(ts|m4s|cmfv|cmfa)(\?|#|$)/i;
// YouTube fetches raw DASH chunks from *.googlevideo.com/videoplayback; downloading those
// individual chunks produces broken 2-second/silent slices. YouTube pages use yt-dlp instead.
const YT_CHUNK_URL = /(^|\.)googlevideo\.com\/videoplayback/i;
const MIN_SIZE = 300 * 1024; // ignore tiny ads/beacons under 300 KB (direct files only)
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const JOBS_STORAGE_KEY = "vidgrabber_jobs";
const MAX_STORED_JOBS = 20;
// Native messaging host name. Must match "name" in host/install.ps1 and host/install.sh;
// one constant here so a rename cannot leave a stale copy behind (the Downex to VidGrabber rename
// had to touch every connectNative call by hand).
const NATIVE_HOST = "com.vidgrabber.ytdlp";

const tabKey = (tabId) => `tab_${tabId}`;
const urlKey = (tabId) => `url_${tabId}`;

// Serialize all list edits per tab through a promise chain so concurrent webRequest events
// and SPA clears never overwrite each other.
const queues = {};
function withList(tabId, change) {
  const run = (queues[tabId] || Promise.resolve()).then(async () => {
    const list = await getMedia(tabId);
    if (change(list) !== false) await saveList(tabId, list);
  });
  queues[tabId] = run.catch(() => {});
  return run;
}

async function getMedia(tabId) {
  const r = await chrome.storage.session.get(tabKey(tabId));
  return r[tabKey(tabId)] || [];
}

// Strip streaming byte-range query parameters without leaving dangling '?' or '&'.
function normalizeMediaUrl(rawUrl) {
  let u = rawUrl.replace(/([?&])(range|bytes|rn|rbuf|bytestart|byteend)=[^&#]*/gi, "$1");
  u = u.replace(/[?&]+$/g, "").replace(/\?&+/g, "?").replace(/&&+/g, "&");
  return u;
}

function addMedia(tabId, item) {
  if (tabId < 0 || !item?.url) return;
  if (YT_CHUNK_URL.test(item.url) || IGNORE_SEG.test(item.url)) return;
  const norm = normalizeMediaUrl(item.url);

  return withList(tabId, (list) => {
    const existing = list.find((m) => m.norm === norm);
    if (existing) {
      let updated = false;
      if (item.size > 0 && !existing.size) { existing.size = item.size; updated = true; }
      if (item.poster && !existing.poster) { existing.poster = item.poster; updated = true; }
      if (item.duration > 0 && !existing.duration) { existing.duration = item.duration; updated = true; }
      return updated;
    }
    list.push({ ...item, norm, id: crypto.randomUUID(), time: Date.now() });
  });
}

// Hidden items stay in storage (marked hidden) so duplicate network requests don't re-add them.
async function saveList(tabId, list) {
  await chrome.storage.session.set({ [tabKey(tabId)]: list });
  const n = list.filter((m) => !m.hidden).length;
  const tabGone = (e) => { if (!/No tab with id/i.test(e.message)) throw e; };
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : "" }).catch(tabGone);
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#1d9bf0" }).catch(tabGone);
}

function header(headers, name) {
  const h = headers?.find((x) => x.name.toLowerCase() === name);
  return h ? h.value : "";
}

// Map HTTP Content-Type subtypes cleanly to file extensions (e.g. "quicktime" -> "mov").
function extFromMime(mime, kind) {
  const sub = (mime.split("/")[1] || "").replace(/^x-/, "");
  const map = {
    quicktime: "mov",
    matroska: "mkv",
    "mp2t": "ts",
    mpeg: kind === "audio" ? "mp3" : "mpg",
    mp4: kind === "audio" ? "m4a" : "mp4",
  };
  return map[sub] || sub || (kind === "audio" ? "mp3" : "mp4");
}

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.tabId < 0) return;
    if (d.statusCode < 200 || d.statusCode >= 300) return;
    if (/^(blob:|data:|chrome-extension:|moz-extension:)/i.test(d.url)) return;
    if (YT_CHUNK_URL.test(d.url) || IGNORE_SEG.test(d.url)) return;

    const rawType = header(d.responseHeaders, "content-type");
    const mime = rawType.split(";")[0].trim().toLowerCase();
    if (mime === "video/mp2t") return;

    const lenParsed = parseInt(header(d.responseHeaders, "content-length") || "0", 10);
    const len = Number.isFinite(lenParsed) && lenParsed > 0 ? lenParsed : 0;

    // Content-Range can look like "bytes 0-1023/5242880" or "bytes 0-1023/*".
    // Never let "*" turn into NaN and drop valid streams.
    const range = header(d.responseHeaders, "content-range");
    const rangeTotalRaw = range ? parseInt((range.split("/")[1] || "").trim(), 10) : 0;
    const total = Number.isFinite(rangeTotalRaw) && rangeTotalRaw > 0 ? rangeTotalRaw : len;

    const isHls = /mpegurl/.test(mime) || /\.m3u8(\?|#|$)/i.test(d.url);
    const isMedia =
      /^(video|audio)\//.test(mime) ||
      (mime === "application/octet-stream" && MEDIA_EXT.test(d.url));

    if (isHls) {
      addMedia(d.tabId, { url: d.url, kind: "hls", type: "m3u8", size: 0 });
    } else if (isMedia && (total === 0 || total >= MIN_SIZE)) {
      const kind = mime.startsWith("audio/") ? "audio" : "video";
      const ext = (d.url.match(MEDIA_EXT)?.[1] || extFromMime(mime, kind)).toLowerCase();
      addMedia(d.tabId, { url: d.url, kind, type: ext, size: total });
    }
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other", "object"] },
  ["responseHeaders"]
);

function basePageUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.origin + u.pathname + u.search;
  } catch {
    return rawUrl || "";
  }
}

const tabBaseUrls = new Map();

// Clear a tab's detected media list on full navigations AND SPA route changes (e.g. YouTube, X),
// using withList() so a reset never races with an incoming media request.
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  const newUrl = info.url || (info.status === "loading" ? tab?.url : null);
  if (!newUrl) return;

  const nextBase = basePageUrl(newUrl);
  let prevBase = tabBaseUrls.get(tabId);
  if (prevBase === undefined) {
    const saved = await chrome.storage.session.get(urlKey(tabId));
    prevBase = saved[urlKey(tabId)] || "";
  }

  if (info.status === "loading" || (prevBase && prevBase !== nextBase)) {
    tabBaseUrls.set(tabId, nextBase);
    await chrome.storage.session.set({ [urlKey(tabId)]: nextBase });
    await withList(tabId, (list) => {
      if (!list.length) return false;
      list.length = 0;
    });
    chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  } else if (!prevBase) {
    tabBaseUrls.set(tabId, nextBase);
    chrome.storage.session.set({ [urlKey(tabId)]: nextBase }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabBaseUrls.delete(tabId);
  delete queues[tabId];
  chrome.storage.session.remove([tabKey(tabId), urlKey(tabId)]).catch(() => {});
});

// Sanitize a filename or folder component for Windows NTFS.
function safeName(s, fallback = "video") {
  let clean = (s || fallback)
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, 120);
  if (!clean || clean === "." || clean === "..") clean = fallback;
  if (WINDOWS_RESERVED.test(clean)) clean = "_" + clean;
  return clean;
}

// "ReactionVids/Downloads" -> safe relative path inside Downloads.
function safeFolder(f) {
  return (f || "")
    .split(/[\\/]+/)
    .map((p) => p.trim())
    .filter((p) => p && p !== "." && p !== "..")
    .map((p) => safeName(p, "folder"))
    .join("/");
}

// --- HLS worker hosting --------------------------------------------------------------
// The HLS muxer needs a page with a DOM (Blob + URL.createObjectURL), which a Chrome service
// worker lacks. Chrome gives us chrome.offscreen for a hidden helper page. Firefox has no
// chrome.offscreen, but its background page already has a DOM, so there we run the very same
// worker (startHlsWorker in hls.js) inside this page and talk to it with direct function calls.
const hasOffscreen = typeof chrome.offscreen !== "undefined";
let inPageWorkerCommand = null; // Firefox only: the worker's command handler, once started

async function ensureOffscreen() {
  if (!hasOffscreen) {
    if (inPageWorkerCommand) return;
    startHlsWorker({
      // Worker -> background: run the normal message handler and resolve with its reply.
      send: (msg) => new Promise((resolve) => handleMessage(msg, {}, resolve)),
      // Background -> worker: remember the handler so sendToWorker() can call it directly.
      onCommand: (fn) => { inPageWorkerCommand = fn; },
    });
    return;
  }
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS"],
    justification: "Join HLS stream segments into one file for download",
  });
}

// Send hlsStart / hlsCancel / hlsRevoke to wherever the HLS worker lives.
function sendToWorker(msg) {
  if (inPageWorkerCommand) {
    inPageWorkerCommand(msg);
    return Promise.resolve();
  }
  return chrome.runtime.sendMessage(msg);
}

// Firefox reports a native-messaging disconnect on port.error; Chrome uses runtime.lastError.
function portError(port) {
  return port.error?.message || chrome.runtime.lastError?.message;
}

// --- Persistent job manager ---------------------------------------------------------
let jobs = {};
let jobsLoaded = false;
let persistTimer = null;
const activePorts = new Map();     // jobId -> native messaging Port
const downloadJobMap = new Map();  // chrome downloadId -> { jobId, blobUrl }
const lastPushAt = new Map();      // jobId -> timestamp

async function ensureJobsLoaded() {
  if (jobsLoaded) return;
  const r = await chrome.storage.session.get(JOBS_STORAGE_KEY);
  jobs = r[JOBS_STORAGE_KEY] || {};
  jobsLoaded = true;
}

function schedulePersistJobs() {
  if (persistTimer) return;
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    // Prune oldest finished jobs if over MAX_STORED_JOBS.
    const entries = Object.values(jobs).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const kept = {};
    for (const j of entries) {
      if (Object.keys(kept).length < MAX_STORED_JOBS || !isTerminal(j.state)) {
        kept[j.id] = j;
      }
    }
    jobs = kept;
    await chrome.storage.session.set({ [JOBS_STORAGE_KEY]: jobs }).catch(() => {});
  }, 150);
}

function isTerminal(state) {
  return state === "saved" || state === "error" || state === "cancelled";
}

function broadcastJob(job, force = false) {
  const now = Date.now();
  if (!force && now - (lastPushAt.get(job.id) || 0) < 120) return;
  lastPushAt.set(job.id, now);
  chrome.runtime.sendMessage({ cmd: "jobUpdate", job: { ...job } }).catch(() => {});
}

function updateJob(jobId, patch, forcePush = false) {
  const j = jobs[jobId];
  if (!j) return null;
  Object.assign(j, patch, { updatedAt: Date.now() });
  schedulePersistJobs();
  broadcastJob(j, forcePush || isTerminal(j.state));
  return j;
}

// Poll active direct chrome.downloads so progress bars animate smoothly while downloading.
let directPollTimer = null;
function ensureDirectDownloadPolling() {
  if (directPollTimer) return;
  directPollTimer = setInterval(async () => {
    const activeDirect = Object.values(jobs).filter(
      (j) => j.kind === "direct" && j.downloadId && !isTerminal(j.state)
    );
    if (!activeDirect.length) {
      clearInterval(directPollTimer);
      directPollTimer = null;
      return;
    }
    for (const j of activeDirect) {
      const [dl] = await chrome.downloads.search({ id: j.downloadId }).catch(() => []);
      if (!dl) continue;
      if (dl.state === "in_progress") {
        updateJob(j.id, {
          state: "downloading",
          done: dl.bytesReceived || 0,
          total: dl.totalBytes > 0 ? dl.totalBytes : j.total || 0,
        });
      }
    }
  }, 400);
}

// Track browser download completion/failure for both direct downloads and HLS Blob saves.
chrome.downloads.onChanged.addListener(async (delta) => {
  await ensureJobsLoaded();
  const entry = downloadJobMap.get(delta.id);
  if (!entry) return;

  const { jobId, blobUrl } = entry;
  const stateVal = delta.state?.current;
  const errVal = delta.error?.current;

  if (stateVal === "complete" || stateVal === "interrupted") {
    if (blobUrl) {
      sendToWorker({ cmd: "hlsRevoke", blobUrl }).catch(() => {});
    }
    downloadJobMap.delete(delta.id);

    const [dl] = await chrome.downloads.search({ id: delta.id }).catch(() => []);
    const filename = dl?.filename ? dl.filename.split(/[\\/]/).pop() : undefined;

    if (stateVal === "complete") {
      const job = jobs[jobId];
      if (job && job.kind === "direct") {
        updateJob(jobId, {
          state: "saved",
          done: dl?.totalBytes || dl?.bytesReceived || job.done,
          total: dl?.totalBytes || job.total,
          filename: filename || job.filename,
        }, true);
      } else if (job && filename && !job.filename) {
        updateJob(jobId, { filename }, true);
      }
    } else {
      const cancelled = errVal === "USER_CANCELED";
      updateJob(jobId, {
        state: cancelled ? "cancelled" : "error",
        error: cancelled ? "Cancelled" : (errVal || "Download interrupted"),
      }, true);
    }
  }
});

// --- Message handler ----------------------------------------------------------------
// handleMessage is a named function (not just an onMessage callback) so that the in-page
// HLS worker on Firefox can call it directly instead of going through chrome.runtime.
function handleMessage(msg, sender, reply) {
  (async () => {
    await ensureJobsLoaded();

    switch (msg.cmd) {
      case "list":
        reply(await getMedia(msg.tabId));
        break;

      case "found":
        if (sender.tab) await addMedia(sender.tab.id, msg.item);
        reply(true);
        break;

      case "download": {
        const { url, title, ext, folder, tabId } = msg;
        const cleanFolder = safeFolder(folder);
        const cleanExt = safeName(ext || "mp4", "mp4").toLowerCase();
        const baseTitle = safeName(title);
        const filename = `${cleanFolder ? cleanFolder + "/" : ""}${baseTitle}.${cleanExt}`;
        const jobId = crypto.randomUUID();

        jobs[jobId] = {
          id: jobId,
          kind: "direct",
          tabId: tabId || null,
          title: baseTitle,
          folder: cleanFolder,
          url,
          done: 0,
          total: 0,
          speed: null,
          eta: null,
          state: "starting",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };

        const downloadId = await chrome.downloads.download({
          url,
          filename,
          conflictAction: "uniquify",
        });
        downloadJobMap.set(downloadId, { jobId, blobUrl: null });
        updateJob(jobId, { state: "downloading", downloadId, filename: `${baseTitle}.${cleanExt}` }, true);
        ensureDirectDownloadPolling();
        reply({ ok: true, jobId, downloadId });
        break;
      }

      case "downloadHls": {
        await ensureOffscreen();
        const jobId = crypto.randomUUID();
        const cleanFolder = safeFolder(msg.folder);
        const baseTitle = safeName(msg.title);

        jobs[jobId] = {
          id: jobId,
          kind: "hls",
          tabId: msg.tabId || null,
          title: baseTitle,
          folder: cleanFolder,
          url: msg.videoUrl || msg.audioUrl || "",
          done: 0,
          total: 0,
          speed: null,
          eta: null,
          phase: msg.videoUrl ? "video" : "audio",
          state: "starting",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        schedulePersistJobs();
        broadcastJob(jobs[jobId], true);

        await sendToWorker({
          cmd: "hlsStart",
          jobId,
          videoUrl: msg.videoUrl,
          audioUrl: msg.audioUrl,
          title: baseTitle,
          folder: cleanFolder,
        });
        reply({ ok: true, jobId });
        break;
      }

      case "hlsProgress": {
        if (!jobs[msg.jobId]) {
          reply(true);
          break;
        }
        // Do not let late progress messages resurrect a cancelled job.
        if (jobs[msg.jobId].state === "cancelled" && msg.state !== "cancelled") {
          reply(true);
          break;
        }
        const patch = {
          done: msg.done ?? jobs[msg.jobId].done,
          total: msg.total ?? jobs[msg.jobId].total,
          state: msg.state,
          error: msg.error || null,
          speed: msg.speed ?? jobs[msg.jobId].speed,
          phase: msg.phase || jobs[msg.jobId].phase,
        };
        if (msg.downloadId) patch.downloadId = msg.downloadId;
        if (msg.filename) patch.filename = msg.filename;
        updateJob(msg.jobId, patch);
        reply(true);
        break;
      }

      case "hlsSave": {
        const filename = `${msg.folder ? msg.folder + "/" : ""}${msg.title}.${msg.ext}`;
        const downloadId = await chrome.downloads.download({
          url: msg.blobUrl,
          filename,
          conflictAction: "uniquify",
        });
        downloadJobMap.set(downloadId, { jobId: msg.jobId, blobUrl: msg.blobUrl });
        if (jobs[msg.jobId]) {
          updateJob(msg.jobId, { downloadId, filename: `${msg.title}.${msg.ext}` }, true);
        }
        reply({ ok: true, downloadId, filename: `${msg.title}.${msg.ext}` });
        break;
      }

      case "ytdlp": {
        const jobId = crypto.randomUUID();
        const cleanFolder = safeFolder(msg.folder);
        jobs[jobId] = {
          id: jobId,
          kind: "ytdlp",
          tabId: msg.tabId || null,
          title: msg.title || "YouTube / Page Video",
          folder: cleanFolder,
          url: msg.url,
          mode: msg.mode,
          done: 0,
          total: 0,
          speed: null,
          eta: null,
          phase: msg.mode === "audio" ? "audio" : "video",
          state: "starting",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        schedulePersistJobs();
        broadcastJob(jobs[jobId], true);

        const port = chrome.runtime.connectNative(NATIVE_HOST);
        activePorts.set(jobId, port);

        port.onMessage.addListener((m) => {
          const j = jobs[jobId];
          if (!j || j.state === "cancelled") return;
          if (m.type === "progress") {
            updateJob(jobId, {
              state: "downloading",
              done: m.done,
              total: m.total,
              speed: m.speed ?? null,
              eta: m.eta ?? null,
              phase: m.phase || j.phase,
            });
          } else if (m.type === "state") {
            updateJob(jobId, { state: m.state }, true);
          } else if (m.type === "done") {
            activePorts.delete(jobId);
            updateJob(jobId, {
              state: "saved",
              filepath: m.filepath || "",
              filename: m.filename || j.filename || "",
              speed: null,
              eta: 0,
            }, true);
          } else if (m.type === "error") {
            activePorts.delete(jobId);
            updateJob(jobId, { state: "error", error: m.error }, true);
            port.disconnect();
          }
        });

        port.onDisconnect.addListener(() => {
          activePorts.delete(jobId);
          const j = jobs[jobId];
          if (j && !isTerminal(j.state)) {
            updateJob(jobId, {
              state: "error",
              error: portError(port) || "The yt-dlp helper stopped unexpectedly",
            }, true);
          }
        });

        port.postMessage({
          cmd: "download",
          url: msg.url,
          mode: msg.mode,
          folder: cleanFolder,
          title: msg.title || "",
        });
        reply({ ok: true, jobId });
        break;
      }

      case "ytdlpPing": {
        const port = chrome.runtime.connectNative(NATIVE_HOST);
        let settled = false;
        const finish = (payload) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { port.disconnect(); } catch {}
          reply(payload);
        };
        // 15 s: a ping starts Python and runs "yt-dlp --version" (about 2 s warm). The first run
        // after a reboot can be much slower while antivirus scans yt-dlp.exe, and a shorter limit
        // then shows "Helper offline" for a helper that is working.
        const timer = setTimeout(() => finish({ ok: false, error: "Helper ping timed out" }), 15000);
        port.onMessage.addListener((m) => {
          finish(
            m.type === "pong"
              ? { ok: true, version: m.version, warning: m.warning, deno: m.deno }
              : { ok: false, error: m.error || "Unexpected helper reply" }
          );
        });
        port.onDisconnect.addListener(() => {
          finish({ ok: false, error: portError(port) || "Helper not installed" });
        });
        port.postMessage({ cmd: "ping" });
        break;
      }

      case "cancelJob": {
        const j = jobs[msg.jobId];
        if (!j) {
          reply({ ok: false, error: "Job not found" });
          break;
        }
        updateJob(msg.jobId, { state: "cancelled", error: "Cancelled" }, true);
        if (j.kind === "ytdlp") {
          const port = activePorts.get(msg.jobId);
          if (port) {
            activePorts.delete(msg.jobId);
            try { port.postMessage({ cmd: "cancel" }); } catch {}
            setTimeout(() => { try { port.disconnect(); } catch {} }, 250);
          }
        } else if (j.kind === "hls") {
          sendToWorker({ cmd: "hlsCancel", jobId: msg.jobId }).catch(() => {});
        } else if (j.kind === "direct" && j.downloadId) {
          await chrome.downloads.cancel(j.downloadId).catch(() => {});
        }
        reply({ ok: true });
        break;
      }

      case "dismissJob":
        delete jobs[msg.jobId];
        schedulePersistJobs();
        reply({ ok: true });
        break;

      case "clearFinishedJobs":
        for (const [id, j] of Object.entries(jobs)) {
          if (isTerminal(j.state)) delete jobs[id];
        }
        schedulePersistJobs();
        reply({ ok: true });
        break;

      case "revealFile": {
        const j = jobs[msg.jobId];
        if (j?.downloadId) {
          chrome.downloads.show(j.downloadId);
          reply({ ok: true });
          break;
        }
        if (j?.filepath) {
          const port = chrome.runtime.connectNative(NATIVE_HOST);
          let settled = false;
          const finish = (res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { port.disconnect(); } catch {}
            reply(res);
          };
          const timer = setTimeout(() => finish({ ok: false, error: "Timed out opening folder" }), 4000);
          port.onMessage.addListener((m) => {
            finish(m.type === "revealed" ? { ok: true } : { ok: false, error: m.error || "Could not open file" });
          });
          port.onDisconnect.addListener(() => {
            finish({ ok: false, error: portError(port) || "Helper disconnected" });
          });
          port.postMessage({ cmd: "reveal", filepath: j.filepath });
          break;
        }
        chrome.downloads.showDefaultFolder();
        reply({ ok: true });
        break;
      }

      case "rescan": {
        await chrome.tabs.sendMessage(msg.tabId, { cmd: "rescan" }).catch(() => {});
        reply({ ok: true });
        break;
      }

      case "hide":
        await withList(msg.tabId, (list) => {
          list.forEach((m) => { if (msg.ids.includes(m.id)) m.hidden = true; });
        });
        reply(true);
        break;

      case "clear":
        await withList(msg.tabId, (list) => {
          list.forEach((m) => { m.hidden = true; });
        });
        reply(true);
        break;

      case "jobs":
        reply(jobs);
        break;

      default:
        reply({ ok: false, error: `Unknown command: ${msg.cmd}` });
    }
  })().catch((e) => {
    reply({ ok: false, error: e?.message || String(e) });
  });
  return true; // keep the reply channel open for the async reply
}

chrome.runtime.onMessage.addListener(handleMessage);
