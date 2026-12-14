const $ = (s, el = document) => el.querySelector(s);
const send = (m) => chrome.runtime.sendMessage(m);

const ICON = {
  pencil: '<svg viewBox="0 0 24 24"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  download: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v9M8 12l4 4 4-4"/></svg>',
  chevron: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  film: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/></svg>',
  music: '<svg viewBox="0 0 24 24"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
};

const HLS_CACHE_PREFIX = "hls_meta_";
const HLS_CACHE_TTL_MS = 5 * 60 * 1000;

// The helper installer and the deno install command differ per OS. chrome.runtime.getPlatformInfo()
// returns os = "win" | "mac" | "linux" | "android" | "cros" | "openbsd" (Chrome and Firefox both support it).
// Run these from the folder where you cloned the repo.
const PLATFORM_HELP = {
  win: {
    shell: "PowerShell",
    install: "powershell -ExecutionPolicy Bypass -File video-grabber\\host\\install.ps1",
    installScript: "install.ps1",
    deno: "winget install DenoLand.Deno",
  },
  mac: {
    shell: "Terminal",
    install: "bash video-grabber/host/install.sh",
    installScript: "install.sh",
    deno: "brew install deno",
  },
  // Linux and anything else Unix-like (the install.sh script handles all of them).
  linux: {
    shell: "a terminal",
    install: "bash video-grabber/host/install.sh",
    installScript: "install.sh",
    deno: "curl -fsSL https://deno.land/install.sh | sh",
  },
};
let platformHelp = PLATFORM_HELP.linux;
let isWindows = false;
// "Show downloads history" opens chrome://downloads, which Firefox does not let extensions open.
const IS_FIREFOX = navigator.userAgent.includes("Firefox");

let tab = null;
let helperState = { checked: false, ok: false, version: "", warning: null, deno: false, error: "" };
let allJobs = {};
// Maps jobId -> { el, onEnd } for jobs currently rendered inline on a visible card or bar.
const inlineRenderers = new Map();
// Track created preview objectURLs so we revoke them when the popup unloads.
const previewBlobUrls = [];
let toastTimer = null;

// --- Formatting & URL helpers --------------------------------------------------------
const fmtSize = (b) => {
  if (!b || !Number.isFinite(b) || b <= 0) return "";
  if (b >= 1e9) return `${(b / 1e9).toFixed(2)} GB`;
  if (b >= 1e6) return `${(b / 1e6).toFixed(1)} MB`;
  return `${Math.round(b / 1e3)} KB`;
};

const fmtSpeed = (bps) => {
  if (!bps || !Number.isFinite(bps) || bps <= 0) return "";
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} MB/s`;
  return `${Math.round(bps / 1e3)} KB/s`;
};

const fmtTime = (s) => {
  if (!s || !Number.isFinite(s) || s <= 0) return "";
  s = Math.round(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${String(m).padStart(2, "0")}:${sec}`;
};

const norm = (u) => {
  try {
    const x = new URL(u);
    return x.origin + x.pathname;
  } catch {
    return u;
  }
};

const cleanTitle = (s) =>
  (s || "video")
    .replace(/^\(\d+\)\s*/, "")
    .replace(/\s*-\s*YouTube(\s*Music)?$/i, "")
    .replace(/[^\p{L}\p{N}\s\-_.()[\]]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100) || "video";

function getYouTubeId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "");
    if (host === "youtu.be") return u.pathname.slice(1).split("/")[0] || null;
    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      if (u.pathname === "/watch") return u.searchParams.get("v");
      const m = u.pathname.match(/^\/(shorts|live|embed)\/([^/?#]+)/);
      if (m) return m[2];
    }
  } catch {}
  return null;
}

function destLabel(folder) {
  const clean = (folder || "").trim().replace(/^[\\/]+|[\\/]+$/g, "");
  return clean ? `Downloads/${clean}` : "Downloads";
}

function showToast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2000);
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
  ]);
}

window.addEventListener("unload", () => {
  previewBlobUrls.forEach((u) => URL.revokeObjectURL(u));
});

// --- Initialization ------------------------------------------------------------------
(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  const { os } = await chrome.runtime.getPlatformInfo();
  isWindows = os === "win";
  platformHelp = PLATFORM_HELP[os] || PLATFORM_HELP.linux;

  const { saveFolder, ytMode } = await chrome.storage.local.get({
    saveFolder: "ReactionVids/Downloads",
    ytMode: "best",
  });

  $("#folder").value = saveFolder;
  const syncFolderDisplay = () => {
    const val = $("#folder").value.trim();
    const label = destLabel(val);
    $("#dest-text").textContent = label;
    $("#folder-preview").textContent = isWindows
      ? `Files save to: C:\\Users\\...\\${label.replace(/\//g, "\\")}`
      : `Files save to: ~/${label}`;
  };
  syncFolderDisplay();
  $("#folder").oninput = () => {
    chrome.storage.local.set({ saveFolder: $("#folder").value.trim() });
    syncFolderDisplay();
  };

  $("#yt-mode").value = ytMode;
  $("#yt-mode").onchange = () => chrome.storage.local.set({ ytMode: $("#yt-mode").value });
  $("#version").textContent = "v" + chrome.runtime.getManifest().version;

  $("#btn-settings").onclick = () => {
    const open = $("#settings").hidden;
    $("#settings").hidden = !open;
    $("#btn-settings").classList.toggle("active", open);
  };
  if (IS_FIREFOX) $("#btn-history").hidden = true;
  else $("#btn-history").onclick = () => chrome.tabs.create({ url: "chrome://downloads" });
  $("#btn-dest").onclick = () => chrome.downloads.showDefaultFolder();
  $("#btn-clear").onclick = async () => {
    await send({ cmd: "clear", tabId: tab.id });
    showEmpty();
  };
  $("#btn-rescan").onclick = async () => {
    await send({ cmd: "rescan", tabId: tab.id });
    showToast("Rescanned page");
    await loadMediaList();
  };
  $("#btn-clear-jobs").onclick = async () => {
    await send({ cmd: "clearFinishedJobs" });
    for (const [id, j] of Object.entries(allJobs)) {
      if (isTerminal(j.state)) delete allJobs[id];
    }
    renderTray();
  };
  $("#helper-pill").onclick = () => {
    $("#settings").hidden = false;
    $("#btn-settings").classList.add("active");
  };

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".split")) {
      document.querySelectorAll(".menu.open").forEach((m) => m.classList.remove("open"));
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      document.querySelectorAll(".menu.open").forEach((m) => m.classList.remove("open"));
      if (!$("#settings").hidden) {
        $("#settings").hidden = true;
        $("#btn-settings").classList.remove("active");
      }
    }
  });

  // Subscribe to live push updates from background.js before hydrating initial jobs.
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.cmd === "jobUpdate" && msg.job) {
      onJobUpdate(msg.job);
    }
  });

  // Hydrate existing jobs (e.g. downloads started before closing the popup).
  allJobs = (await send({ cmd: "jobs" })) || {};

  // Check native helper and render YouTube hero / media list concurrently.
  setupHelper();

  const ytId = tab?.url ? getYouTubeId(tab.url) : null;
  if (ytId) {
    renderYouTubeHero(ytId, ytMode);
  } else if (tab?.url && /^https?:/.test(tab.url)) {
    $("#ytdlp").hidden = false;
  }

  await loadMediaList(Boolean(ytId));
  reattachActiveJobs();
  renderTray();
})();

function isTerminal(state) {
  return state === "saved" || state === "error" || state === "cancelled";
}

// --- Native Helper (yt-dlp) Setup & Diagnostics --------------------------------------
async function setupHelper() {
  const dot = $("#helper-dot");
  const label = $("#helper-label");
  const diag = $("#helper-diag");
  const hint = $("#yt-hint");
  const go = $("#yt-go");

  if (!tab?.url || !/^https?:/.test(tab.url)) {
    dot.className = "dot";
    label.textContent = "Ready";
    diag.innerHTML = `<span class="diag-warn">Open an http(s) page to download with yt-dlp.</span>`;
    return;
  }

  const r = await send({ cmd: "ytdlpPing" });
  helperState = { checked: true, ...r };

  if (!r?.ok) {
    dot.className = "dot err";
    label.textContent = "Helper offline";
    hint.className = "hint error";
    hint.textContent = `Helper not connected (${r?.error || "not installed"})`;
    diag.innerHTML = `
      <div class="diag-err">yt-dlp native helper is not connected (${escapeHtml(r?.error || "missing")}).</div>
      <div>Open ${platformHelp.shell} in the VidGrabber folder (the one you cloned), run this, then reload the extension. Run it again whenever you move or rename that folder.</div>
      <div class="diag-cmd"><code>${platformHelp.install}</code><button class="mini-btn" id="copy-install">Copy</button></div>`;
    $("#copy-install").onclick = () => {
      navigator.clipboard.writeText(platformHelp.install);
      showToast("Install command copied");
    };
    syncYouTubeButtons();
    return;
  }

  dot.className = r.warning || !r.deno ? "dot warn" : "dot ok";
  label.textContent = `yt-dlp ${r.version}`;
  hint.className = "hint";
  hint.textContent = `yt-dlp ${r.version}${r.deno ? "" : " (deno missing)"}`;
  const activeBarJob = tab?.url && !getYouTubeId(tab.url) ? findLatestJobForUrl(tab.url, "ytdlp") : null;
  go.disabled = Boolean(activeBarJob && !isTerminal(activeBarJob.state));

  const lines = [`<div class="diag-ok">yt-dlp ${escapeHtml(r.version)} connected</div>`];
  lines.push(
    r.deno
      ? `<div>JS challenge solver: <strong style="color:var(--ok)">deno ready</strong></div>`
      : `<div class="diag-warn">deno not found: some YouTube formats may fail. Install with <code>${escapeHtml(platformHelp.deno)}</code> and re-run ${platformHelp.installScript}.</div>`
  );
  if (r.warning) {
    lines.push(`<div class="diag-warn">Auto-update warning: ${escapeHtml(r.warning)}</div>`);
  }
  diag.innerHTML = lines.join("");

  go.onclick = async () => {
    go.disabled = true;
    const res = await send({
      cmd: "ytdlp",
      url: tab.url,
      mode: $("#yt-mode").value,
      folder: $("#folder").value.trim(),
      tabId: tab.id,
      title: "",
    });
    if (!res?.ok) {
      go.disabled = false;
      $("#yt-bar-status").hidden = false;
      renderInlineStatus($("#yt-bar-status"), { state: "error", error: res?.error || "Failed to start yt-dlp" });
      return;
    }
    $("#yt-bar-status").hidden = false;
    attachInlineJob(res.jobId, $("#yt-bar-status"), () => (go.disabled = false));
  };

  syncYouTubeButtons();
}

function syncYouTubeButtons() {
  const hero = $("#yt-hero");
  const main = $(".main", hero);
  const more = $(".more", hero);
  if (!main || !more) return;

  if (!helperState.checked) {
    main.disabled = true;
    more.disabled = false;
    return;
  }
  if (!helperState.ok) {
    main.disabled = true;
    more.disabled = false;
    renderInlineStatus($(".status", hero), {
      state: "error",
      error: `Helper offline (${helperState.error}). Open Settings above to copy the install command.`,
    });
  } else {
    const activeHeroJob = findLatestJobForUrl(tab.url, "ytdlp");
    const isRunning = Boolean(activeHeroJob && !isTerminal(activeHeroJob.state));
    main.disabled = isRunning;
    more.disabled = false;
    if (!activeHeroJob) {
      const st = $(".status", hero);
      if (st) st.hidden = true;
    }
  }
}

// --- YouTube Hero Card ---------------------------------------------------------------
function renderYouTubeHero(ytId, savedMode) {
  const hero = $("#yt-hero");
  hero.hidden = false;

  let customTitle = "";
  let displayTitle = cleanTitle(tab.title);
  const thumbUrl = `https://i.ytimg.com/vi/${encodeURIComponent(ytId)}/hqdefault.jpg`;

  const el = document.createElement("div");
  el.className = "card hero";
  el.innerHTML = `
    <div class="thumb">
      <img class="poster" src="${thumbUrl}" alt="">
      <div class="info"><span class="dur">YouTube</span></div>
    </div>
    <div class="body">
      <div class="head"><span class="badge yt">YOUTUBE</span><div class="title" title="Click pencil to customize filename"></div></div>
      <div class="controls">
        <button class="icon-btn rename" title="Custom filename">${ICON.pencil}</button>
        <div class="chip">
          <span class="fmt">MP4</span>
          <select title="Quality">
            <option value="best">Best (up to 4K)</option>
            <option value="1080">1080p HD</option>
            <option value="720">720p</option>
            <option value="480">480p</option>
            <option value="audio">Audio (M4A)</option>
          </select>
        </div>
        <span class="spacer"></span>
        <div class="split">
          <button class="main" disabled>${ICON.download}<span>Download</span></button>
          <button class="more" title="More options">${ICON.chevron}</button>
          <div class="menu"></div>
        </div>
      </div>
      <div class="status" hidden></div>
    </div>`;

  const img = $(".poster", el);
  img.onerror = () => {
    img.remove();
    $(".thumb", el).insertAdjacentHTML("afterbegin", ICON.film);
  };

  const sel = $("select", el);
  sel.value = savedMode || "best";
  const fmtEl = $(".fmt", el);
  const syncFmt = () => { fmtEl.textContent = sel.value === "audio" ? "M4A" : "MP4"; };
  syncFmt();
  sel.onchange = () => {
    syncFmt();
    chrome.storage.local.set({ ytMode: sel.value });
  };

  const titleEl = $(".title", el);
  const showTitle = () => { titleEl.textContent = displayTitle; };
  showTitle();

  $(".rename", el).onclick = () => {
    const input = document.createElement("input");
    input.className = "title-input";
    input.value = customTitle || displayTitle;
    titleEl.replaceWith(input);
    input.focus();
    input.select();
    const done = () => {
      const cleaned = cleanTitle(input.value);
      if (cleaned && cleaned !== cleanTitle(tab.title)) {
        customTitle = cleaned;
        displayTitle = cleaned;
      } else {
        customTitle = "";
        displayTitle = cleanTitle(tab.title);
      }
      input.replaceWith(titleEl);
      showTitle();
    };
    input.onblur = done;
    input.onkeydown = (e) => {
      if (e.key === "Enter") input.blur();
      if (e.key === "Escape") { input.value = customTitle || displayTitle; input.blur(); }
    };
  };

  const main = $(".main", el);
  const more = $(".more", el);
  const menu = $(".menu", el);
  const statusEl = $(".status", el);

  const startYt = async (modeOverride = null) => {
    if (!helperState.ok) {
      $("#settings").hidden = false;
      $("#btn-settings").classList.add("active");
      return;
    }
    const mode = modeOverride || sel.value;
    main.disabled = true;
    const res = await send({
      cmd: "ytdlp",
      url: tab.url,
      mode,
      folder: $("#folder").value.trim(),
      tabId: tab.id,
      title: customTitle,
    });
    if (!res?.ok) {
      main.disabled = false;
      statusEl.hidden = false;
      renderInlineStatus(statusEl, { state: "error", error: res?.error || "Could not start download" });
      return;
    }
    statusEl.hidden = false;
    attachInlineJob(res.jobId, statusEl, () => { main.disabled = false; });
  };

  const actions = [
    ["Download selected", () => startYt(null)],
    ["Best quality (MP4)", () => startYt("best")],
    ["Audio only (M4A)", () => startYt("audio")],
    ["Copy video link", () => { navigator.clipboard.writeText(tab.url); showToast("Link copied"); }],
  ];
  for (const [label, fn] of actions) {
    const b = document.createElement("button");
    b.textContent = label;
    b.onclick = () => { menu.classList.remove("open"); fn(); };
    menu.append(b);
  }
  more.onclick = () => toggleMenu(menu, more);
  main.onclick = () => startYt(null);

  hero.replaceChildren(el);
  updateContextPill();
  syncYouTubeButtons();
}

// --- Detected Media List (Direct + HLS) ----------------------------------------------
async function loadMediaList(isYouTube = false) {
  const listEl = $("#list");
  const items = ((await send({ cmd: "list", tabId: tab.id })) || []).filter((i) => !i.hidden);

  if (!items.length) {
    if (isYouTube) {
      listEl.innerHTML = "";
    } else {
      showEmpty();
    }
    updateContextPill();
    return;
  }

  // Render cards immediately (sorted newest first) so the popup never stalls waiting on HLS.
  const sorted = [...items].sort((a, b) => (b.time || 0) - (a.time || 0));
  const cardsById = new Map();
  listEl.innerHTML = "";

  const initialInfos = sorted.map((item) => {
    const base = baseInfo(item);
    const cardEl = buildCard(base);
    cardsById.set(item.id, { item, info: base, el: cardEl });
    listEl.append(cardEl);
    return base;
  });
  updateContextPill();

  // Analyze HLS manifests concurrently and upgrade each card in place as it resolves.
  const hlsEntries = sorted.filter((i) => i.kind === "hls");
  if (!hlsEntries.length) return;

  const discoveredChildren = new Set();
  await Promise.all(
    hlsEntries.map(async (item) => {
      const entry = cardsById.get(item.id);
      if (!entry) return;
      const enriched = await analyzeHls(item);
      if (enriched.children?.length) {
        enriched.children.forEach((c) => discoveredChildren.add(c));
      }
      entry.info = enriched;
      const freshCard = buildCard(enriched);
      entry.el.replaceWith(freshCard);
      entry.el = freshCard;
      reattachActiveJobs();
    })
  );

  // Hide child variant/audio playlists that belong to a master playlist so each video shows once.
  if (discoveredChildren.size) {
    const dupes = [];
    for (const [id, entry] of cardsById.entries()) {
      if (discoveredChildren.has(norm(entry.item.url))) {
        dupes.push(id);
        entry.el.remove();
      }
    }
    if (dupes.length) {
      send({ cmd: "hide", tabId: tab.id, ids: dupes }).catch(() => {});
    }
    if (!document.querySelector("#list .card") && !isYouTube) showEmpty();
    updateContextPill();
  }
}

function baseInfo(item) {
  const isAudio = item.kind === "audio";
  return {
    ...item,
    title: cleanTitle(tab.title),
    format: item.kind === "hls" ? "HLS" : (item.type || "mp4").toUpperCase(),
    isAudio,
    duration: item.duration || 0,
    options: item.kind === "hls"
      ? [{ label: "Loading qualities…", videoUrl: item.url, audioUrl: null, size: 0 }]
      : [{ label: isAudio ? "Audio" : "Original", size: item.size || 0 }],
    preview: !isAudio && item.kind !== "hls" ? item.url + "#t=1" : null,
    analyzing: item.kind === "hls",
  };
}

// Inspect an HLS playlist with a 5-minute session cache and 10-second timeout so reopening
// the popup doesn't re-fetch manifests or stall on slow CDNs.
async function analyzeHls(item) {
  const info = baseInfo(item);
  const cacheKey = HLS_CACHE_PREFIX + norm(item.url);

  try {
    const cachedWrap = await chrome.storage.session.get(cacheKey);
    const cached = cachedWrap[cacheKey];
    if (cached && Date.now() - cached.savedAt < HLS_CACHE_TTL_MS) {
      return { ...info, ...cached.data, analyzing: false };
    }
  } catch {}

  try {
    const p = await withTimeout(HLS.parse(item.url), 10000, "Manifest check");
    let sample;
    if (p.master && p.variants.length) {
      info.children = [...p.variants.map((v) => norm(v.url)), ...p.audioUrls.map(norm)];
      sample = await withTimeout(
        HLS.parse(p.variants[p.variants.length - 1].url),
        10000,
        "Variant check"
      );
      info.duration = sample.duration;
      info.options = p.variants.map((v) => ({
        label: v.label,
        videoUrl: v.url,
        audioUrl: v.audioUrl,
        size: sample.duration > 0 ? (v.bandwidth * sample.duration) / 8 : 0,
      }));
    } else {
      sample = p;
      info.duration = p.duration;
      info.options = [{ label: "Original", videoUrl: item.url, audioUrl: null, size: 0 }];
    }

    info.encrypted = sample.encrypted;
    info.format = sample.init ? "MP4" : "TS";

    if (sample.init && sample.segments.length && !sample.encrypted) {
      const [init, seg] = await withTimeout(
        Promise.all([
          HLS.get(sample.init.url, "bytes", { byteRange: sample.init.range }),
          HLS.get(sample.segments[0].url, "bytes", { byteRange: sample.segments[0].range }),
        ]),
        10000,
        "Preview segment"
      );
      if (MP4.handler(init) === "soun" && !p.master) {
        info.isAudio = true;
        info.format = "M4A";
        info.options = [{ label: "Audio", videoUrl: null, audioUrl: item.url, size: 0 }];
      } else {
        const blobUrl = URL.createObjectURL(new Blob([init, seg], { type: "video/mp4" }));
        previewBlobUrls.push(blobUrl);
        info.preview = blobUrl;
      }
    }

    // Cache metadata (excluding ephemeral blob URL) for instant popup reopens.
    const cacheData = {
      children: info.children || [],
      duration: info.duration,
      options: info.options,
      encrypted: info.encrypted,
      format: info.format,
      isAudio: info.isAudio,
    };
    chrome.storage.session.set({ [cacheKey]: { savedAt: Date.now(), data: cacheData } }).catch(() => {});
  } catch (e) {
    info.error = String(e.message || e);
    info.options = [{ label: "Default", videoUrl: item.url, audioUrl: null, size: 0 }];
  }
  info.analyzing = false;
  return info;
}

function buildCard(info) {
  const el = document.createElement("div");
  el.className = "card";
  el.dataset.mediaUrl = info.url;
  el.innerHTML = `
    <div class="thumb">${info.isAudio ? ICON.music : ICON.film}<div class="info"></div></div>
    <div class="body">
      <div class="head"><span class="badge"></span><div class="title"></div></div>
      <div class="controls">
        <button class="icon-btn rename" title="Rename">${ICON.pencil}</button>
        <div class="chip${info.analyzing ? " loading" : ""}"><span class="fmt"></span><select></select></div>
        <span class="spacer"></span>
        <div class="split">
          <button class="main">${ICON.download}<span>Download</span></button>
          <button class="more" title="More options">${ICON.chevron}</button>
          <div class="menu"></div>
        </div>
      </div>
      <div class="status" hidden></div>
    </div>
    <button class="close" title="Remove from list">${ICON.close}</button>`;

  const thumb = $(".thumb", el);
  if (info.poster) {
    const img = document.createElement("img");
    img.className = "poster";
    img.src = info.poster;
    img.alt = "";
    img.onload = () => thumb.querySelector("svg")?.remove();
    img.onerror = () => img.remove();
    thumb.prepend(img);
  }

  if (info.preview) {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "metadata";
    v.src = info.preview;
    v.onloadeddata = () => {
      thumb.querySelector("svg")?.remove();
      thumb.querySelector("img.poster")?.remove();
      if (!info.duration && Number.isFinite(v.duration)) setThumbInfo(v.duration);
    };
    v.onerror = () => v.remove();
    thumb.prepend(v);
    el.onmouseenter = () => v.play().catch(() => {});
    el.onmouseleave = () => v.pause();
  }

  const setThumbInfo = (dur) => {
    const fav = tab?.favIconUrl ? `<img class="fav" src="${escapeHtml(tab.favIconUrl)}" alt="">` : "";
    const durHtml = fmtTime(dur) ? `<span class="dur">${fmtTime(dur)}</span>` : "";
    $(".info", el).innerHTML = `${fav}${durHtml}`;
  };
  setThumbInfo(info.duration);

  const badge = $(".badge", el);
  badge.textContent = info.isAudio ? "AUDIO" : info.kind === "hls" ? "HLS" : info.format;
  if (info.isAudio) badge.classList.add("audio");

  const titleEl = $(".title", el);
  const showTitle = () => (titleEl.textContent = `${info.title}.${info.format.toLowerCase()}`);
  showTitle();

  $(".rename", el).onclick = () => {
    const input = document.createElement("input");
    input.className = "title-input";
    input.value = info.title;
    titleEl.replaceWith(input);
    input.focus();
    input.select();
    const done = () => {
      info.title = cleanTitle(input.value) || info.title;
      input.replaceWith(titleEl);
      showTitle();
    };
    input.onblur = done;
    input.onkeydown = (e) => {
      if (e.key === "Enter") input.blur();
      if (e.key === "Escape") { input.value = info.title; input.blur(); }
    };
  };

  $(".fmt", el).textContent = info.format;
  const sel = $("select", el);
  info.options.forEach((o, i) => {
    const s = fmtSize(o.size);
    sel.add(new Option(s ? `${o.label} · ${s}` : o.label, i));
  });
  if (info.options.length < 2) sel.disabled = true;

  $(".close", el).onclick = () => {
    send({ cmd: "hide", tabId: tab.id, ids: [info.id] });
    el.remove();
    updateContextPill();
    if (!document.querySelector("#list .card") && !getYouTubeId(tab?.url || "")) showEmpty();
  };

  const main = $(".main", el);
  const more = $(".more", el);
  const menu = $(".menu", el);
  const statusEl = $(".status", el);

  const hasSeparateAudio = info.kind === "hls" && info.options.some((o) => o.audioUrl && o.videoUrl);
  const actions = [
    ["Video + audio", () => start("both"), !info.isAudio],
    ["Video only", () => start("video"), hasSeparateAudio],
    ["Audio only", () => start("audio"), hasSeparateAudio || info.isAudio],
    ["Copy link", () => { navigator.clipboard.writeText(info.url); showToast("Link copied"); }, true],
  ];
  for (const [label, fn, enabled] of actions) {
    const b = document.createElement("button");
    b.textContent = label;
    b.disabled = !enabled;
    b.onclick = () => { menu.classList.remove("open"); fn(); };
    menu.append(b);
  }

  more.onclick = () => toggleMenu(menu, more);
  main.onclick = () => start(info.isAudio ? "audio" : "both");

  if (info.encrypted) {
    main.disabled = more.disabled = true;
    statusEl.hidden = false;
    renderInlineStatus(statusEl, { state: "error", error: "Protected stream (DRM/encrypted) can't be saved." });
  }

  async function start(mode) {
    const folder = $("#folder").value.trim();
    main.disabled = true;
    statusEl.hidden = false;

    if (info.kind !== "hls") {
      const r = await send({
        cmd: "download",
        url: info.url,
        title: info.title,
        ext: info.type,
        folder,
        tabId: tab.id,
      });
      if (!r?.ok) {
        main.disabled = false;
        renderInlineStatus(statusEl, { state: "error", error: r?.error || "Download failed to start" });
        return;
      }
      attachInlineJob(r.jobId, statusEl, () => { main.disabled = false; });
      return;
    }

    const o = info.options[sel.selectedIndex] || info.options[0];
    let videoUrl = o.videoUrl;
    let audioUrl = o.audioUrl;
    if (mode === "video") audioUrl = null;
    if (mode === "audio") videoUrl = null;
    if (!videoUrl && !audioUrl) {
      main.disabled = false;
      renderInlineStatus(statusEl, { state: "error", error: "Nothing to download for this choice." });
      return;
    }

    const r = await send({
      cmd: "downloadHls",
      videoUrl,
      audioUrl,
      title: info.title,
      folder,
      tabId: tab.id,
    });
    if (!r?.ok) {
      main.disabled = false;
      renderInlineStatus(statusEl, { state: "error", error: r?.error || "HLS download failed to start" });
      return;
    }
    attachInlineJob(r.jobId, statusEl, () => { main.disabled = false; });
  }

  return el;
}

// Auto-flip split-button dropdown upward if there isn't room below it in the scroll area.
function toggleMenu(menu, anchorBtn) {
  const wasOpen = menu.classList.contains("open");
  document.querySelectorAll(".menu.open").forEach((m) => m.classList.remove("open"));
  if (wasOpen) return;

  const rect = anchorBtn.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom;
  menu.classList.toggle("up", spaceBelow < 155);
  menu.classList.add("open");
}

function showEmpty() {
  $("#list").innerHTML = `
    <div class="empty">
      ${ICON.film}
      <strong>No direct video streams detected yet</strong>
      <span>Start playing the video, or use the YT-DLP bar below for supported sites.</span>
    </div>`;
}

function updateContextPill() {
  const count = document.querySelectorAll("#list .card").length;
  const pill = $("#header-pill");
  const isYt = Boolean(getYouTubeId(tab?.url || ""));
  if (isYt && !count) {
    pill.textContent = "YouTube";
    pill.hidden = false;
  } else if (count > 0) {
    pill.textContent = `${count} stream${count === 1 ? "" : "s"}`;
    pill.hidden = false;
  } else {
    pill.hidden = true;
  }
}

// --- Live Job Progress, Inline Status & Persistent Downloads Tray --------------------
function attachInlineJob(jobId, container, onEnd) {
  inlineRenderers.set(jobId, { el: container, onEnd });
  const job = allJobs[jobId] || { id: jobId, state: "starting", done: 0, total: 0 };
  allJobs[jobId] = job;
  renderInlineStatus(container, job);
  renderTray();
}

function findLatestJobForUrl(url, kind = null) {
  if (!url) return null;
  const matches = Object.values(allJobs)
    .filter((j) => j.url === url && (!kind || j.kind === kind))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return matches[0] || null;
}

function reattachActiveJobs() {
  // Attach active/most-recent job to YouTube hero card if matching current URL.
  if (tab?.url && getYouTubeId(tab.url)) {
    const ytJob = findLatestJobForUrl(tab.url, "ytdlp");
    const hero = $("#yt-hero");
    const statusEl = $(".status", hero);
    if (ytJob && statusEl && (!isTerminal(ytJob.state) || Date.now() - (ytJob.updatedAt || 0) < 300000)) {
      statusEl.hidden = false;
      const main = $(".main", hero);
      if (!isTerminal(ytJob.state) && main) main.disabled = true;
      attachInlineJob(ytJob.id, statusEl, () => { if (main) main.disabled = false; });
    }
  } else if (tab?.url && !$("#ytdlp").hidden) {
    const barJob = findLatestJobForUrl(tab.url, "ytdlp");
    if (barJob && !isTerminal(barJob.state)) {
      $("#yt-bar-status").hidden = false;
      $("#yt-go").disabled = true;
      attachInlineJob(barJob.id, $("#yt-bar-status"), () => { $("#yt-go").disabled = false; });
    }
  }

  // Attach to matching media cards.
  document.querySelectorAll("#list .card").forEach((cardEl) => {
    const url = cardEl.dataset.mediaUrl;
    const job = findLatestJobForUrl(url);
    if (job && !isTerminal(job.state)) {
      const statusEl = $(".status", cardEl);
      const main = $(".main", cardEl);
      statusEl.hidden = false;
      if (main) main.disabled = true;
      attachInlineJob(job.id, statusEl, () => { if (main) main.disabled = false; });
    }
  });
}

function onJobUpdate(job) {
  allJobs[job.id] = job;
  const renderer = inlineRenderers.get(job.id);
  if (renderer) {
    renderer.el.hidden = false;
    renderInlineStatus(renderer.el, job);
    if (isTerminal(job.state)) {
      renderer.onEnd?.();
    }
  }
  renderTray();
}

function describeJob(job) {
  const pct = job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : null;

  if (job.state === "error") {
    return { text: `Error: ${job.error || "Unknown error"}`, cls: "error", pct: null, indeterminate: false };
  }
  if (job.state === "cancelled") {
    return { text: "Download cancelled", cls: "", pct: null, indeterminate: false };
  }
  if (job.state === "saved") {
    const where = destLabel(job.folder);
    const name = job.filename ? ` · ${job.filename}` : "";
    return { text: `Saved to ${where}${name}`, cls: "ok", pct: 100, indeterminate: false };
  }
  if (job.state === "updating") {
    return { text: "Updating yt-dlp…", cls: "", pct: null, indeterminate: true };
  }
  if (job.state === "saving") {
    const label = job.kind === "hls" ? "Muxing MP4…" : "Merging video & audio…";
    return { text: label, cls: "", pct: 100, indeterminate: true };
  }
  if (job.state === "starting") {
    return { text: "Starting…", cls: "", pct: null, indeterminate: true };
  }

  // Downloading
  const parts = [];
  const phase = job.phase === "audio" ? "Downloading audio" : "Downloading";
  parts.push(pct !== null ? `${phase} ${pct}%` : `${phase}…`);

  if (job.kind === "hls" && job.total > 0) {
    parts.push(`${job.done}/${job.total} segs`);
  } else if (job.done > 0 && job.total > 0) {
    parts.push(`${fmtSize(job.done)} / ${fmtSize(job.total)}`);
  } else if (job.done > 0) {
    parts.push(fmtSize(job.done));
  }

  const spd = fmtSpeed(job.speed);
  if (spd) parts.push(spd);
  if (job.eta != null && job.eta > 0) parts.push(`${fmtTime(job.eta)} left`);

  return { text: parts.join(" · "), cls: "", pct: pct ?? 0, indeterminate: pct === null };
}

function renderInlineStatus(container, job) {
  const info = describeJob(job);
  const showBar = info.pct !== null || info.indeterminate;
  const active = !isTerminal(job.state);

  container.innerHTML = `
    <div class="bar${info.indeterminate ? " indeterminate" : ""}"${showBar ? "" : " hidden"}>
      <i style="${info.indeterminate ? "" : `transform:scaleX(${(info.pct || 0) / 100})`}"></i>
    </div>
    <div class="status-row">
      <span class="status-text ${info.cls}">${escapeHtml(info.text)}</span>
      <div class="status-actions">
        ${active ? `<button class="mini-btn danger act-cancel">Cancel</button>` : ""}
        ${job.state === "saved" ? `<button class="mini-btn act-reveal">Show</button>` : ""}
      </div>
    </div>`;

  const cancelBtn = $(".act-cancel", container);
  if (cancelBtn) {
    cancelBtn.onclick = async () => {
      cancelBtn.disabled = true;
      await send({ cmd: "cancelJob", jobId: job.id });
      showToast("Download cancelled");
    };
  }
  const revealBtn = $(".act-reveal", container);
  if (revealBtn) {
    revealBtn.onclick = async () => {
      const r = await send({ cmd: "revealFile", jobId: job.id });
      if (r && r.ok === false) showToast(r.error || "Could not reveal file");
    };
  }
}

// Render any active/recent jobs not already represented inline in this popup view.
function renderTray() {
  const tray = $("#downloads-tray");
  const itemsEl = $("#tray-items");
  const clearBtn = $("#btn-clear-jobs");

  const others = Object.values(allJobs)
    .filter((j) => !inlineRenderers.has(j.id))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 6);

  if (!others.length) {
    tray.hidden = true;
    return;
  }

  tray.hidden = false;
  clearBtn.hidden = !others.some((j) => isTerminal(j.state));
  itemsEl.innerHTML = "";

  for (const job of others) {
    const row = document.createElement("div");
    row.className = "tray-item";
    const title = job.filename || job.title || job.url;
    row.innerHTML = `
      <div class="tray-item-top">
        <span class="tray-item-name">${escapeHtml(title)}</span>
        ${isTerminal(job.state) ? `<button class="mini-btn act-dismiss">Dismiss</button>` : ""}
      </div>
      <div class="inline-status"></div>`;

    renderInlineStatus($(".inline-status", row), job);
    const dismissBtn = $(".act-dismiss", row);
    if (dismissBtn) {
      dismissBtn.onclick = async () => {
        await send({ cmd: "dismissJob", jobId: job.id });
        delete allJobs[job.id];
        renderTray();
      };
    }
    itemsEl.append(row);
  }
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
