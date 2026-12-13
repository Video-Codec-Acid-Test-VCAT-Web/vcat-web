// Same origin as the page — the server may be started on any --host/--port
// (a hardcoded localhost:5050 broke every request under a custom port).
const API_BASE = window.location.origin;
let session_token = null;
let selectedDevice = null;
let currentDeviceInfo = null;

const chartsByTabId = {};



const COLORS = [
  '#e6194b', '#3cb44b', '#ffe119', '#4363d8',
  '#f58231', '#911eb4', '#46f0f0', '#f032e6',
  '#bcf60c', '#fabebe', '#008080', '#e6beff',
  '#9a6324', '#fffac8', '#800000', '#aaffc3',
  '#808000', '#ffd8b1', '#000075', '#808080'
];



function fetchDeviceInfo(deviceId, refresh = false) {
    const r = refresh ? "&refresh=1" : "";
    return fetch(`${API_BASE}/api/device/info?session=${session_token}&device=${deviceId}${r}`)
      .then(res => res.json())
      .catch(err => {
        console.error("❌ Failed to fetch device info:", err);
        return null;
      });
  }


// Live polling ramps rather than running at one fixed interval: the first few
// refreshes land about a second apart so a freshly connected session fills in
// immediately, then the gap grows to the app's steady rate. Before this, the
// first update was a whole interval away, so vcat-d sat empty for 30s after
// Connect while its charts had nothing to draw.
const POLL_START_MS = 1000;
const POLL_GROWTH = 1.8;   // 1.0s, 1.8s, 3.2s, 5.8s, 10.5s, 18.9s, then the cap

// Self-rescheduling poll loop. `handle` reads and writes the caller's liveness
// handle (window.telemetryInterval / aiLivePoll), so the existing
// `clearInterval(...)` teardowns keep working untouched — setTimeout and
// setInterval share one timer list, so clearInterval cancels either kind.
//
// Each tick is awaited before the next is scheduled, so a slow refresh can no
// longer have a second request issued on top of it the way setInterval allowed.
function startBackoffPoll(handle, tick, maxMs) {
  let delay = Math.min(POLL_START_MS, maxMs);

  const step = () => {
    // Torn down between scheduling and firing — don't resurrect the loop.
    if (!handle.get()) return;
    Promise.resolve()
      .then(tick)
      .catch(err => console.error("telemetry poll failed:", err))
      .finally(() => {
        if (!handle.get()) return;
        delay = Math.min(delay * POLL_GROWTH, maxMs);
        handle.set(setTimeout(step, delay));
      });
  };

  handle.set(setTimeout(step, delay));
}

// Steady-state rates, unchanged from the fixed intervals these loops used.
const VCATD_POLL_MAX_MS = 30000;
const VCATAI_POLL_MAX_MS = 5000;

function waitForChartAndStartPolling() {
  const canvas = document.getElementById("telemetry-cpuChart");
  const canvasReady = canvas && canvas.getContext;

  if (typeof Chart !== 'undefined' && canvasReady) {
    console.log("✅ Chart.js and canvas ready — starting polling");
    fetchAndUpdateTelemetry(); // Initial draw
    startBackoffPoll(
      {
        get: () => window.telemetryInterval,
        set: v => { window.telemetryInterval = v; },
      },
      fetchAndUpdateTelemetry,
      VCATD_POLL_MAX_MS,
    );
    updateSnapshotButtons();
  } else {
    console.log("⏳ Waiting for Chart.js and canvas...");
    setTimeout(waitForChartAndStartPolling, 100); // Retry every 100ms
  }
}



function setBtnEnabled(btn, enabled) {
  if (!btn) return;
  btn.style.pointerEvents = enabled ? "auto" : "none";
  btn.style.opacity = enabled ? "1.0" : "0.4";
  btn.style.cursor = enabled ? "pointer" : "not-allowed";
}

// Save Snapshot is enabled only while a live session (vcat-d or vcat-ai) is active.
function updateSnapshotButtons() {
  const live = !!(aiLivePoll || window.telemetryInterval);
  setBtnEnabled(document.getElementById("save-snapshot-btn"), live);
  refreshConnectAvailability();
  updateDisconnectButtons();
}

// Disconnect is mirrored onto the live monitor tab, so ending a session no longer
// means navigating back to the device panel for it. The toolbar is shared with the
// file and comparison tabs, which have nothing to disconnect, so the button only
// appears on a tab whose app is actually live.
function updateDisconnectButtons() {
  const liveByTab = {
    telemetry: !!window.telemetryInterval,
    [AI_LIVE_TAB]: !!aiLivePoll,
  };
  document.querySelectorAll(".tele-disconnect-btn").forEach(btn => {
    const tabId = tabIdFromNode(btn);
    const live = !!liveByTab[tabId];
    btn.style.display = live ? "" : "none";
    btn.title = tabId === AI_LIVE_TAB
      ? "Disconnect vcat-ai monitoring on this device"
      : "Disconnect vcat-d monitoring on this device";
  });
}

// Route to whichever app owns the tab the button sits on; both go through the
// same confirm-and-offer-snapshot prompt as the device panel's button.
function disconnectFromBtn(btn) {
  const tabId = tabIdFromNode(btn);
  if (tabId === AI_LIVE_TAB) promptAiDisconnect();
  else handleDisconnectClick();
}

// One app at a time: while one app's session is live, the OTHER app's Connect
// button is disabled so the user must explicitly Disconnect before switching.
// (When an app is live, its own button is the Disconnect toggle and stays on.)
function refreshConnectAvailability() {
  const dLive = !!window.telemetryInterval;
  const aiLive = !!aiLivePoll;
  const dBtn = document.getElementById("connect-btn");
  const aiBtn = document.getElementById("ai-connect-btn");
  if (dBtn) {
    setBtnEnabled(dBtn, !aiLive);
    if (aiLive) dBtn.title = "Disconnect the vcat-ai session first";
  }
  if (aiBtn) {
    setBtnEnabled(aiBtn, !dLive);
    if (dLive) aiBtn.title = "Disconnect the vcat-d session first";
  }
}

async function isVcatRunning(deviceId, app = "vcat_d") {
  try {
    const res = await fetch(
      `/api/device/vcat_running?session=${session_token}&device=${deviceId}&app=${app}`
    );
    if (!res.ok) return false;
    return !!(await res.json()).running;
  } catch (err) {
    console.error("vcat_running check failed:", err);
    return false;
  }
}

// vcat-d toolbar: Launch is enabled only when the app is NOT running; Connect /
// Run Config / Console are enabled only when it IS running.
async function updateVcatdToolbar(deviceId) {
  if (!deviceId) return;
  applyDevicePlatformUI(deviceId);
  if (isIosDevice(deviceId)) return;  // no live controls on iOS
  const running = await isVcatRunning(deviceId);
  setBtnEnabled(document.getElementById("launch-btn"), !running);
  setBtnEnabled(document.getElementById("connect-btn"), running);
  setBtnEnabled(document.getElementById("run-config-btn"), running);
  setBtnEnabled(document.getElementById("console-btn"), running);
}

async function handleLaunchClick() {
  const deviceId = document.getElementById("device")?.value;
  if (!deviceId) return;

  setBtnEnabled(document.getElementById("launch-btn"), false); // guard against double-click
  try {
    await fetch(`/api/device/launch_vcat?session=${session_token}&device=${deviceId}`);
  } catch (err) {
    console.error("Launch failed:", err);
  }

  // The app takes a moment to come up — poll until it reports running.
  for (let i = 0; i < 12; i++) {
    if (await isVcatRunning(deviceId)) break;
    await new Promise(r => setTimeout(r, 800));
  }
  updateVcatdToolbar(deviceId);

  // App is up now — refresh device info so the newly-available IP shows.
  const info = await fetchDeviceInfo(deviceId, true);
  if (info) populateDeviceInfo(info);
  updateConsoleLog();
}

// vcat-ai toolbar: same enable/disable rule as vcat-d, but only Launch is wired.
// Connect / Run Config / Console reflect running state yet do nothing on click.
async function updateAiToolbar(deviceId) {
  if (!deviceId) return;
  const running = await isVcatRunning(deviceId, "vcat_ai");
  setBtnEnabled(document.getElementById("ai-launch-btn"), !running);
  setBtnEnabled(document.getElementById("ai-connect-btn"), running);
  setBtnEnabled(document.getElementById("ai-run-config-btn"), running);
  setBtnEnabled(document.getElementById("ai-console-btn"), running);
}

async function handleAiLaunchClick() {
  const deviceId = document.getElementById("device")?.value;
  if (!deviceId) return;

  setBtnEnabled(document.getElementById("ai-launch-btn"), false);
  try {
    await fetch(`/api/device/launch_vcat?session=${session_token}&device=${deviceId}&app=vcat_ai`);
  } catch (err) {
    console.error("vcat-ai launch failed:", err);
  }

  for (let i = 0; i < 12; i++) {
    if (await isVcatRunning(deviceId, "vcat_ai")) break;
    await new Promise(r => setTimeout(r, 800));
  }
  updateAiToolbar(deviceId);

  // App is up now — refresh vcat-ai device details (IP etc. now available).
  loadAiDeviceInfo(deviceId);
}

// ---- vcat-ai live monitoring ----
// System telemetry (per-core CPU/freq/mem/battery) comes from the ADB worker;
// AI processing time + temperature + test info come from the active log file.
let aiLivePoll = null;
const AI_LIVE_TAB = "ai-live";

// Newest log file (the one being written) in an app's test_results folder.
async function getActiveLog(deviceId, appId) {
  const root = await getAppRoot(deviceId, appId);
  if (!root) return null;
  try {
    const path = `${root}/test_results/*.csv`;
    const res = await fetch(
      `/api/device/test_results_files?session=${session_token}&device=${deviceId}&path=${encodeURIComponent(path)}`
    );
    if (!res.ok) return null;
    const files = await res.json(); // backend sorts newest-first
    return files.length ? files[0].path : null;
  } catch (err) {
    console.error("getActiveLog failed:", err);
    return null;
  }
}

// Snapshot the currently-live session to a host CSV (with per-core CPU columns).
// Non-destructive — the live session keeps running.
// At startup: if a previous run left behind live-session temp files (crash /
// hard shutdown before a snapshot was taken), offer to recover them to Downloads.
async function checkOrphanSessions() {
  let orphans = [];
  try {
    const res = await fetch(`/api/vcat_monitor/orphan_sessions?session=${session_token}`);
    orphans = (await res.json()).orphans || [];
  } catch (e) { return; }
  if (!orphans.length) return;

  const list = orphans.map(o => `  • ${o.device_id} (${fmtFileSize(o.size)})`).join("\n");
  const recover = confirm(
    `Found ${orphans.length} unsaved session${orphans.length > 1 ? "s" : ""} ` +
    `from a previous run (the server may have exited unexpectedly):\n\n${list}\n\n` +
    `Save ${orphans.length > 1 ? "them" : "it"} to your Downloads folder?`
  );
  for (const o of orphans) {
    try {
      const q = recover ? "" : "&discard=1";
      const res = await fetch(
        `/api/vcat_monitor/recover_orphan?session=${session_token}&file=${encodeURIComponent(o.name)}${q}`,
        { method: "POST" }
      );
      const data = await res.json();
      if (recover && data.status === "recovered") console.log("Recovered session:", data.name);
    } catch (e) { console.error("orphan recover failed:", e); }
  }
  if (recover) alert(`Recovered ${orphans.length} session${orphans.length > 1 ? "s" : ""} to Downloads.`);
}

async function saveLiveSession() {
  const deviceId = document.getElementById("device")?.value;
  if (!deviceId) return alert("No device selected.");
  const app = aiLivePoll ? "vcat_ai" : (window.telemetryInterval ? "vcat_d" : null);
  if (!app) return alert("No live session to save — connect (Go Live) first.");

  const activeLog = await getActiveLog(deviceId, app);
  if (!activeLog) return alert("No active log file found to save.");

  try {
    const res = await fetch(
      `/api/vcat_monitor/save_session?session=${session_token}&device=${deviceId}&telemetry_file_path=${encodeURIComponent(activeLog)}`,
      { method: "POST" }
    );
    const data = await res.json();
    if (data.status === "saved") {
      alert(`Saved session: ${data.name}`);
      return true;
    }
    alert(`Save failed: ${data.message || "error"}`);
    return false;
  } catch (err) {
    console.error("Save session failed:", err);
    alert("Save failed.");
    return false;
  }
}

// Browse to session files, upload them to the server, then open them (no device
// needed): one file as its own tab, several as a comparison.
async function handleLoadFile(input) {
  const files = Array.from(input.files || []);
  input.value = ""; // allow re-picking the same file
  if (!files.length) return;
  const staged = await Promise.all(files.map(async file => {
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`/api/vcat_monitor/upload_session?session=${session_token}`, {
        method: "POST",
        body: fd,
      });
      return { file: file.name, data: await res.json() };
    } catch (err) {
      console.error("Load failed:", file.name, err);
      return { file: file.name, data: { status: "error", message: "upload failed" } };
    }
  }));
  openStagedFiles(staged);
}

// Open what the server staged (upload_session or local/open), one entry per
// picked file: [{file, data}]. A single CSV opens as a session tab; anything that
// adds up to more than one log opens as a comparison.
function openStagedFiles(staged) {
  const failed = staged.filter(s => s.data?.status !== "ok");
  if (failed.length) {
    alert(`${failed.length === staged.length ? "Load failed" : "Some files could not be opened"}:\n\n` +
          failed.map(f => `${f.file}: ${f.data?.message || "error"}`).join("\n"));
  }
  const ok = staged.filter(s => s.data?.status === "ok").map(s => s.data);
  if (!ok.length) return;

  // A single workbook keeps its own handling (one log, or the comparison it was
  // exported from). Picked together with other files, its logs join the set.
  if (ok.length === 1) {
    const data = ok[0];
    if (data.kind === "project") return openProject(data);
    if (data.kind === "workbook") return openUnpackedWorkbook(data.logs || []);
    return loadSavedSession(data.name, data.app);
  }

  // A project picked along with other files contributes its logs (and their
  // labels); its title and view only apply when it is opened on its own.
  ok.filter(d => d.kind === "project").forEach(d => applyProjectLabels(d.logs || []));
  const logs = ok.flatMap(data => data.kind === "workbook" || data.kind === "project"
    ? (data.logs || [])
    : [{ name: data.name, label: data.name, app: data.app }]);
  openLogsAsComparison(logs);
}

// Stage a host file picked in the local browser. Returns the server's response.
async function stageLocalFile(path) {
  const res = await fetch(
    `/api/local/open?session=${session_token}&path=${encodeURIComponent(path)}`,
    { method: "POST" });
  return res.json();
}

// Open Local File: our own folder browser (it can show what each log is), with
// the browser's native dialog as the fallback when the page isn't on the host.
// Picking more than one file opens them as a comparison.
async function openLocalFile() {
  const picked = await browseLocalFiles("Open local file", [".csv", ".xlsx", ".xlsm", ".vcatproj"],
                                        { multi: true });
  if (picked === LOCAL_BROWSE_NATIVE) return document.getElementById("load-file").click();
  if (!picked || !picked.length) return;
  const staged = await Promise.all(picked.map(async path => {
    const file = path.replace(/^.*[\\/]/, "");
    try {
      return { file, data: await stageLocalFile(path) };
    } catch (err) {
      console.error("Load failed:", path, err);
      return { file, data: { status: "error", message: "load failed" } };
    }
  }));
  openStagedFiles(staged);
}

// ---- Local folder browser --------------------------------------------------------
// Lists one host folder at a time through the server. A folder holding
// test_summary.json (a copied test_results folder) shows each log as the run it
// recorded, the same line the device Test Results view uses; any other folder
// shows plain file names.
const LOCAL_BROWSE_NATIVE = "__native__";
let _localBrowseFinish = null;
// Kept across opens so the browser comes back sorted the way it was left.
let localBrowseSort = { key: "date", desc: true };

function closeLocalBrowser() {
  if (_localBrowseFinish) _localBrowseFinish(null);
}

// Resolves to the picked file's host path, null on cancel, or LOCAL_BROWSE_NATIVE
// when the native dialog should be used instead. With {multi: true} it resolves
// to an array of paths: click selects a file, Cmd/Ctrl-click toggles it,
// Shift-click extends the selection, and Open (or a double-click) picks them.
function browseLocalFiles(title, exts, { multi = false } = {}) {
  const modal = document.getElementById("local-browser-modal");
  const body = document.getElementById("local-browser-body");
  const head = document.getElementById("local-browser-head");
  const pathField = document.getElementById("local-browser-path");
  const upBtn = document.getElementById("local-browser-up");
  const dlBtn = document.getElementById("local-browser-downloads");
  const nativeBtn = document.getElementById("local-browser-native");
  const openBtn = document.getElementById("local-browser-open");
  const hint = document.getElementById("local-browser-hint");
  if (!modal) return Promise.resolve(LOCAL_BROWSE_NATIVE);
  document.getElementById("local-browser-title").textContent = title;

  return new Promise(resolve => {
    let generation = 0;
    let current = null;
    // Multi mode: selected file paths (in the current folder) and the anchor row
    // for Shift-click ranges. Moving to another folder clears both.
    let selected = new Set();
    let anchor = null;
    let shownFiles = [];  // file entries in display order, for Shift ranges

    const syncSelection = () => {
      body.querySelectorAll("tr[data-path]").forEach(tr =>
        tr.classList.toggle("selected", selected.has(tr.dataset.path)));
      if (!openBtn) return;
      openBtn.disabled = selected.size === 0;
      openBtn.textContent = selected.size > 1 ? `Compare ${selected.size}` : "Open";
    };
    const pickSelected = () => {
      if (!selected.size) return;
      // Keep the listing's order, so the comparison's columns match what was shown.
      finish(shownFiles.map(f => f.path).filter(p => selected.has(p)));
    };
    const clickFile = (item, e) => {
      if (!multi) return finish(item.path);
      const paths = shownFiles.map(f => f.path);
      if (e.shiftKey && anchor && paths.includes(anchor)) {
        const [a, b] = [paths.indexOf(anchor), paths.indexOf(item.path)].sort((x, y) => x - y);
        if (!(e.metaKey || e.ctrlKey)) selected.clear();
        paths.slice(a, b + 1).forEach(p => selected.add(p));
      } else if (e.metaKey || e.ctrlKey) {
        if (selected.has(item.path)) selected.delete(item.path);
        else selected.add(item.path);
        anchor = item.path;
      } else {
        selected = new Set([item.path]);
        anchor = item.path;
      }
      syncSelection();
    };

    const finish = (val) => {
      _localBrowseFinish = null;
      generation++;  // drop any listing still in flight
      modal.style.display = "none";
      resolve(val);
    };
    if (_localBrowseFinish) _localBrowseFinish(null);
    _localBrowseFinish = finish;

    const message = (text, color = "#aaa") => {
      body.innerHTML = "";
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 3;
      td.style.color = color;
      td.textContent = text;
      tr.appendChild(td);
      body.appendChild(tr);
    };

    async function show(path) {
      const mine = ++generation;
      message("Loading…");
      let data;
      try {
        const res = await fetch(`/api/local/browse?session=${session_token}` +
          (path ? `&path=${encodeURIComponent(path)}` : ""));
        data = await res.json();
        if (mine !== generation) return;
        // Not on the host: the server won't list its folders, so use the native dialog.
        if (data.code === "not_local") return finish(LOCAL_BROWSE_NATIVE);
      } catch (err) {
        if (mine !== generation) return;
        console.error("Local browse failed:", err);
        return message("Could not list that folder.", "red");
      }
      if (data.status !== "ok") {
        if (current) pathField.value = current.path;
        return message(data.message || "Could not list that folder.", "red");
      }
      if (data.path !== current?.path) {
        selected.clear();
        anchor = null;
      }
      render(data);
    }

    function render(data) {
      current = data;
      pathField.value = data.path;
      upBtn.disabled = !data.parent;

      const byFile = {};
      (data.summary || []).forEach(e => {
        const name = String(e.file || "").replace(/^.*[\\/]/, "");
        if (name) byFile[name] = e;
      });
      const haveSummary = Object.keys(byFile).length > 0;

      // One list, folders and files together, so a folder downloaded today sits
      // with today's files rather than alphabetically above everything.
      // In a summary folder "date" is when the run started (file times in a
      // copied folder are just copy times).
      const entries = [
        ...data.dirs.map(d => ({ ...d, dir: true, when: d.mtime_ms })),
        ...data.files
          .filter(f => exts.some(x => f.filename.toLowerCase().endsWith(x)))
          .map(f => ({
            ...f, dir: false, entry: byFile[f.filename],
            when: Number(byFile[f.filename]?.start_time_ms) || f.mtime_ms,
          })),
      ];

      const { key, desc } = localBrowseSort;
      const cmp = {
        name: (a, b) => a.filename.localeCompare(b.filename, undefined,
                                                 { numeric: true, sensitivity: "base" }),
        date: (a, b) => a.when - b.when,
        size: (a, b) => (a.size ?? -1) - (b.size ?? -1),
      }[key] || ((a, b) => a.when - b.when);
      entries.sort((a, b) => (desc ? -cmp(a, b) : cmp(a, b)) || a.filename.localeCompare(b.filename));

      // Clickable headers; clicking the active one flips the direction. Date
      // and size start newest/largest first, name starts A→Z.
      const columns = haveSummary
        ? [["date", "Run"], ["size", "Size"]]
        : [["name", "Name"], ["date", "Date"], ["size", "Size"]];
      head.innerHTML = "";
      columns.forEach(([k, label]) => {
        const th = document.createElement("th");
        if (k === "size") th.className = "size-col";
        th.style.cursor = "pointer";
        th.style.userSelect = "none";
        th.textContent = label + (k === key ? (desc ? " ▼" : " ▲") : "");
        th.onclick = () => {
          localBrowseSort = k === key ? { key, desc: !desc } : { key: k, desc: k !== "name" };
          render(current);
        };
        head.appendChild(th);
      });

      body.innerHTML = "";
      shownFiles = entries.filter(e => !e.dir);
      entries.forEach(item => {
        const tr = document.createElement("tr");
        const size = document.createElement("td");
        size.className = "size-col";
        size.textContent = item.dir ? "" : fmtFileSize(item.size);
        if (haveSummary) {
          const run = document.createElement("td");
          // A log (or folder) the summary doesn't cover is shown by name.
          run.textContent = item.dir ? `📁 ${item.filename}`
            : item.entry ? summaryLine(item.entry) : item.filename;
          run.title = item.filename;
          tr.append(run, size);
        } else {
          const name = document.createElement("td");
          name.textContent = item.dir ? `📁 ${item.filename}` : item.filename;
          const date = document.createElement("td");
          date.textContent = item.date || "";
          tr.append(name, date, size);
        }
        if (item.dir) {
          tr.onclick = () => show(item.path);
        } else {
          tr.dataset.path = item.path;
          tr.onclick = (e) => clickFile(item, e);
          // Double-click opens just that file (its first click already selected it alone).
          if (multi) tr.ondblclick = () => finish([item.path]);
        }
        body.appendChild(tr);
      });

      if (!entries.length) message("No folders or log files here.");
      syncSelection();
      body.parentElement.parentElement.scrollTop = 0;
    }

    upBtn.onclick = () => current?.parent && show(current.parent);
    dlBtn.onclick = () => show(current?.downloads || "~/Downloads");
    nativeBtn.onclick = () => finish(LOCAL_BROWSE_NATIVE);
    if (openBtn) {
      openBtn.style.display = multi ? "" : "none";
      openBtn.onclick = pickSelected;
    }
    if (hint) {
      hint.textContent = multi
        ? "⌘/Ctrl- or Shift-click to select several files and compare them" : "";
    }
    pathField.onkeydown = (e) => {
      if (e.key === "Enter") show(pathField.value.trim());
      else if (e.key === "Escape") finish(null);
    };

    modal.style.display = "block";
    show(null);
  });
}

// ---- Projects -------------------------------------------------------------------
// A .vcatproj holds every log of a report plus its settings (see the server's
// "Projects" notes for the format). Saving sends the server the sources and
// settings; it reads the logs itself and returns the one file.

function projectSource(log) {
  return { app: log.app, kind: "saved", path: log.name, label: log.source_name || log.name };
}

// Labels are stored against each log's staged copy, the same way an edit is.
function applyProjectLabels(logs) {
  logs.forEach(l => { if (l.label) setCustomRunName(projectSource(l), l.label); });
}

function openProject(data) {
  const logs = data.logs || [];
  const project = data.project || {};
  if (!logs.length) return alert("That project has no logs in it.");
  applyProjectLabels(logs);

  if (logs.length === 1) return loadSavedSession(logs[0].name, logs[0].app);

  const sources = logs.map(projectSource);
  setReportTitle(sources, String(project.title || "").trim());
  const view = project.view || {};
  if (view.mode === "combined" || view.mode === "side") compareViewPref.mode = view.mode;
  if (COMBINED_SMOOTHING.some(([v]) => v === view.smoothing_s)) {
    compareViewPref.smooth = view.smoothing_s;
  }
  saveCompareViewPref();

  const app = sources[0].app;
  if (sources.some(src => src.app !== app)) {
    return alert("That project mixes vcat-d and vcat-ai logs, which can't be compared.");
  }
  ensureAppTab(app);
  showAppTab(app);
  showNoDeviceUI(false);
  return openCompareTab(sources, [], { newTab: true });
}

async function saveProject(tabId) {
  const ctx = exportContextFor(tabId);
  if (!ctx || ctx.data.some(d => !d)) return;
  const { sources, data } = ctx;
  const st = compareStateByTabId[tabId];

  const opts = await promptExportOptions(
    reportFilenameStem(ctx.app, data), "vcatproj", reportTitleFor(tabId));
  if (!opts) return;
  const { filename, title } = opts;
  const names = compareRunNames(sources, data);
  const deviceNow = document.getElementById("device")?.value || "";

  try {
    const res = await fetch(`/api/vcat_monitor/save_project?session=${session_token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: filename.replace(/\.vcatproj$/i, ""),
        app: ctx.app,
        title,
        view: { mode: st?.view || compareViewPref.mode, smoothing_s: compareViewPref.smooth },
        runs: sources.map((src, i) => ({
          kind: src.kind, path: src.path, label: src.label, app: src.app,
          device: src.device || deviceNow, name: names[i],
        })),
      }),
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json()).message || msg; } catch (e) { /* not json */ }
      return alert(`Could not save the project:\n\n${msg}`);
    }
    downloadBlob(await res.blob(), filename);
  } catch (err) {
    console.error("Project save failed:", err);
    alert("Project save failed.");
  }
}

// Open the logs the server pulled out of a workbook: a single log as a normal
// session tab, several as the comparison they were exported from. Mixing apps in
// one workbook isn't something the comparison view supports, so that falls back
// to opening the first log rather than failing.
function openUnpackedWorkbook(logs) {
  if (!logs.length) return alert("That spreadsheet had no log sheets to open.");

  if (logs.length === 1) return loadSavedSession(logs[0].name, logs[0].app);
  return openLogsAsComparison(logs, "That workbook mixes");
}

// Open several staged logs ([{name, label, app}]) as one comparison. vcat-d and
// vcat-ai logs record different metrics, so a mixed set opens the first log on
// its own rather than failing.
function openLogsAsComparison(logs, mixedLead = "Those files mix") {
  if (logs.length === 1) return loadSavedSession(logs[0].name, logs[0].app);
  const app = logs[0].app;
  if (logs.some(l => l.app !== app)) {
    alert(`${mixedLead} vcat-d and vcat-ai logs, which can't be compared ` +
          `side by side. Opening "${logs[0].label}" on its own.`);
    return loadSavedSession(logs[0].name, logs[0].app);
  }

  ensureAppTab(app);
  showAppTab(app);
  showNoDeviceUI(false);
  return openCompareTab(logs.map(l => ({
    app, kind: "saved", path: l.name, label: l.label || l.name,
  })), [], { newTab: true });
}

// Add an app-rail tab if it's missing (so Load works with no device connected).
function ensureAppTab(appId) {
  const rail = document.getElementById("app-rail");
  if (!rail || document.getElementById(`app-rail-btn-${appId}`)) return;
  const btn = document.createElement("button");
  btn.className = "app-rail-btn";
  btn.id = `app-rail-btn-${appId}`;
  const icon = APP_RAIL_ICONS[appId];
  if (icon) {
    btn.title = icon.hover;
    const img = document.createElement("img");
    img.src = icon.logo; img.alt = appId;
    btn.appendChild(img);
  } else {
    btn.textContent = appId;
  }
  btn.onclick = () => showAppTab(appId);
  rail.appendChild(btn);
}

// Tabs opened from a file — a local/saved session or a log pulled off a device.
// Non-empty means the UI has content worth showing even with no device attached,
// so the "no device" overlay stays off and the tabs survive a disconnect.
const openedFileTabs = new Set();

// A file that can't be parsed (wrong CSV, truncated log) used to fail silently and
// leave an empty tab behind. Tell the user and clean the tab up.
function reportFileLoadFailure(tabId, message, fileName) {
  console.error("Failed to load telemetry from file:", fileName, message);
  document.getElementById(`${tabId}-tab-btn`)?.remove();
  document.getElementById(`${tabId}-tab`)?.remove();
  delete chartsByTabId[tabId];
  delete fileTabPayloads[tabId];
  openedFileTabs.delete(tabId);
  if (!document.getElementById("device")?.options.length) showNoDeviceUI(true);
  alert(`Could not open ${fileName || "this file"}:\n\n${message}`);
}

// Load a saved session (host CSV) — no connected device required. The app is
// detected server-side from the file's contents (the filename is only a
// fallback), so a log can be named anything and still open in the right viewer.
function loadSavedSession(name, app) {
  if (!name) return;
  app = app || (name.includes("vcatai") ? "vcat_ai" : "vcat_d");

  ensureAppTab(app);
  showAppTab(app);
  showNoDeviceUI(false);

  if (app === "vcat_ai") openAiLogFile(name, true);
  else handleConnectClick(name, true);
}

// Tear down the vcat-ai live UI (poll loop + tab + connect button).
function stopAiLive() {
  if (aiLivePoll) { clearInterval(aiLivePoll); aiLivePoll = null; }
  document.getElementById(`${AI_LIVE_TAB}-tab-btn`)?.remove();
  document.getElementById(`${AI_LIVE_TAB}-tab`)?.remove();
  if (chartsByTabId[AI_LIVE_TAB]) delete chartsByTabId[AI_LIVE_TAB];
  setAiConnectState(false);
}

// Tear down the vcat-d live UI (poll loop + live tab + connect button).
function stopVcatdLive() {
  if (window.telemetryInterval) { clearInterval(window.telemetryInterval); window.telemetryInterval = null; }

  // Removing the pane the user is currently on leaves the vcat-d panel with no
  // visible tab at all, which only looks fixable by reloading the page. Fall back
  // to the device tab, the way the vcat-ai teardown already does with
  // showAiTab("ai-device"). Only when the live tab was the active one, so an
  // unplug while reading a file tab doesn't yank the view out from under it.
  const liveWasActive = !!document
    .getElementById("telemetry-tab-btn")?.classList.contains("active-tab");

  document.getElementById("telemetry-tab-btn")?.remove();
  document.getElementById("telemetry-tab")?.remove();
  if (chartsByTabId["telemetry"]) delete chartsByTabId["telemetry"];
  if (liveWasActive) showTab("device");
  const btn = document.getElementById("connect-btn");
  if (btn) {
    btn.src = "/static/btn_connect_device.png";
    btn.title = "Connect (Go Live)";
    btn.onclick = () => handleConnectClick("Live");
  }
  updateSnapshotButtons();
}

// The device dropped mid-session (e.g. thermal shutdown / unplug). Stop the
// live poll, offer to save a snapshot (server copies the temp file — no device
// needed), then tear down the session UI.
let _disconnectHandled = false;
async function onDeviceDisconnected(app, deviceId) {
  if (_disconnectHandled) return;
  _disconnectHandled = true;
  // Halt both poll loops immediately so nothing re-fires during the dialog.
  if (aiLivePoll) { clearInterval(aiLivePoll); aiLivePoll = null; }
  if (window.telemetryInterval) { clearInterval(window.telemetryInterval); window.telemetryInterval = null; }
  try {
    const save = confirm(
      "The device disconnected (it may have shut down or been unplugged).\n\n" +
      "Save a snapshot of this session before closing it?"
    );
    if (save && deviceId) {
      try {
        const res = await fetch(
          `/api/vcat_monitor/save_session?session=${session_token}&device=${deviceId}`,
          { method: "POST" }
        );
        const data = await res.json();
        alert(data.status === "saved"
          ? `Snapshot saved: ${data.name}`
          : `Save failed: ${data.message || "unknown error"}`);
      } catch (e) {
        console.error("disconnect snapshot save failed:", e);
        alert("Snapshot save failed.");
      }
    }
    // Tell the server to drop the session (removes temp file, clears state).
    if (deviceId) {
      fetch(`/api/vcat_monitor/stop?session=${session_token}&device=${deviceId}`,
            { method: "POST" }).catch(() => {});
    }
    if (app === "vcat_ai") stopAiLive(); else stopVcatdLive();
  } finally {
    _disconnectHandled = false;
  }
}

function setAiConnectState(connected) {
  const btn = document.getElementById("ai-connect-btn");
  if (!btn) return;
  if (connected) {
    btn.src = "/static/btn_disconnect_device.png";
    btn.title = "Disconnect";
    btn.onclick = promptAiDisconnect;
  } else {
    btn.src = "/static/btn_connect_device.png";
    btn.title = "Connect (Go Live)";
    btn.onclick = handleAiConnectClick;
  }
  updateSnapshotButtons();
}

async function handleAiConnectClick() {
  const deviceId = document.getElementById("device")?.value;
  if (!deviceId) return;

  // One app at a time: this button is disabled while vcat-d is live, but guard anyway.
  if (window.telemetryInterval) {
    alert("Disconnect the active vcat-d session before connecting vcat-ai.");
    return;
  }

  try {
    await fetch(
      `/api/vcat_monitor/start?session=${session_token}&device=${deviceId}&app=vcat_ai`,
      { method: "POST" }
    );
  } catch (err) {
    console.error("vcat-ai connect failed:", err);
    return;
  }

  // Live tab in the vcat-ai panel (charts minus frame drops, plus AI/temp).
  const tabId = AI_LIVE_TAB;
  if (!document.getElementById(`${tabId}-tab-btn`)) {
    const header = document.getElementById("ai-tab-header");
    const btn = document.createElement("button");
    btn.id = `${tabId}-tab-btn`;
    btn.className = "ai-tab-btn";
    btn.textContent = "Live Session";
    btn.onclick = () => showAiTab(tabId);
    header.appendChild(btn);

    const pane = document.createElement("div");
    pane.id = `${tabId}-tab`;
    pane.className = "ai-tab-pane";
    pane.style.display = "none";
    document.getElementById("ai-tab-content").appendChild(pane);
    setupAiTelemetryCanvas(tabId);
  }
  showAiTab(tabId);

  const poll = async () => {
    // Worker telemetry: per-core CPU (ADB) — the app can't self-report it.
    let workerTel = null;
    try {
      const sys = await (await fetch(`${API_TELEMETRY}?session=${session_token}&device=${deviceId}`)).json();
      if (sys.disconnected) { onDeviceDisconnected("vcat_ai", deviceId); return; }
      workerTel = sys.telemetry_data || null;
    } catch (err) { /* keep polling */ }

    // Log file: total CPU + CPU freq, memory, battery, temperature, AI proc
    // time, and test info (full history, so timelines match).
    const activeLog = await getActiveLog(deviceId, "vcat_ai");
    if (activeLog) {
      try {
        const lg = await (await fetch(
          `/api/vcat_monitor/telemetry_from_file?session=${session_token}&device=${deviceId}&app=vcat_ai&telemetry_file_path=${encodeURIComponent(activeLog)}`
        )).json();
        const lt = lg.telemetry_data;
        if (lt) {
          updateMixedCpuChart(lt, workerTel, tabId);   // total + per-core (ADB worker)
          updateProcessorChart(lt, workerTel, tabId);  // total CPU + GPU (ADB worker)
          updateFreqChart(lt, tabId);
          updateMemoryChart(lt, tabId);
          updateBatteryChart(lt, tabId);
          updateTempChart(lt, tabId);
          updateAiProcChart(lt, tabId);
        }
        renderAiTestDetails(document.getElementById(`${tabId}-ai-test-details`), lg.ai_test);
      } catch (err) { /* keep polling */ }
    }
  };

  poll();
  if (aiLivePoll) clearInterval(aiLivePoll);
  startBackoffPoll(
    { get: () => aiLivePoll, set: v => { aiLivePoll = v; } },
    poll,
    VCATAI_POLL_MAX_MS,
  );

  setAiConnectState(true);
  updateAiToolbar(deviceId);
}

// The vcat-ai Disconnect button: confirm + offer snapshot, then tear down.
function promptAiDisconnect() {
  confirmTerminateSession("Disconnect vcat-ai monitoring on this device?");
}

async function handleAiDisconnectClick() {
  const deviceId = document.getElementById("device")?.value;
  if (aiLivePoll) { clearInterval(aiLivePoll); aiLivePoll = null; }

  try {
    await fetch(`/api/vcat_monitor/stop?session=${session_token}&device=${deviceId}`, { method: "POST" });
  } catch (err) { /* ignore */ }

  document.getElementById(`${AI_LIVE_TAB}-tab-btn`)?.remove();
  document.getElementById(`${AI_LIVE_TAB}-tab`)?.remove();
  if (chartsByTabId[AI_LIVE_TAB]) delete chartsByTabId[AI_LIVE_TAB];
  showAiTab("ai-device");

  setAiConnectState(false);
  updateAiToolbar(deviceId);
}

async function setDeviceConnectionState() {
  const deviceId = selectedDevice;
  const sessionId = session_token;
  const btn = document.getElementById("connect-btn");

  if (!deviceId || !sessionId) {
    console.warn("Missing session or device ID");
    btn.disabled = true;
    btn.style.opacity = "0.5";
    btn.style.cursor = "not-allowed";
    return;
  }

  try {
    const res = await fetch(`/api/vcat_monitor/connected?session=${sessionId}&device=${deviceId}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();

    if (data.monitored) {
      // Device is connected
      btn.src = "/static/btn_disconnect_device.png";
      btn.title = "Disconnect";
      btn.alt = "Disconnect";
      btn.onclick = handleDisconnectClick;
    } else {
      // Device is disconnected
      btn.src = "/static/btn_connect_device.png";
      btn.title = "Connect";
      btn.alt = "Connect";
      btn.onclick = handleConnectClick;
    }

    // Re-enable button in all valid cases
    btn.disabled = false;
    btn.style.opacity = "1.0";
    btn.style.cursor = "pointer";

    // ...but keep it disabled if the other app owns the live session.
    refreshConnectAvailability();

  } catch (err) {
    console.error("Failed to check connection state:", err);
    btn.disabled = true;
    btn.style.opacity = "0.5";
    btn.style.cursor = "not-allowed";
    btn.title = "Unavailable";
  }
}



function handleConnectClick(source, saved = false) {
  const isLive = source === "Live";
  const filePath = isLive ? null : source;

  const deviceId = document.getElementById("device").value;
  if (!deviceId && !saved) return alert("Select a device first.");
  selectedDevice = deviceId;

  // One app at a time: this button is disabled while vcat-ai is live, but guard anyway.
  if (isLive && aiLivePoll) {
    alert("Disconnect the active vcat-ai session before connecting vcat-d.");
    return;
  }

  // Safe tab ID generation
  let tabId, tabLabel;
  if (isLive) {
    tabId = "telemetry";
    tabLabel = "Live Session";
  } else {
    const fileName = filePath.split("/").pop();
    tabLabel = fileName;
    tabId = "telemetry-" + fileName.replace(/[^a-zA-Z0-9_-]/g, "-");
    openedFileTabs.add(tabId);
  }

  // Create tab button if needed
  if (!document.getElementById(`${tabId}-tab-btn`)) {
    const tabHeader = document.getElementById("tab-header");

    const tabButton = document.createElement("button");
    tabButton.id = `${tabId}-tab-btn`;
    tabButton.className = "tab-button";
    tabButton.onclick = () => showTab(tabId);

    // Label wrapper
    const labelSpan = document.createElement("span");
    labelSpan.textContent = tabLabel;
    tabButton.appendChild(labelSpan);

  // Add close button for non-live tabs
    if (!isLive) {
      const closeBtn = document.createElement("span");
      closeBtn.textContent = " ✖";
      closeBtn.style.marginLeft = "8px";
      closeBtn.style.color = "#ccc";
      closeBtn.style.cursor = "pointer";

      closeBtn.onclick = (e) => {
        e.stopPropagation(); // prevent tab switching
        closeTabFromButton(tabButton, () => closeTelemetryTab(tabId));
      };

      tabButton.appendChild(closeBtn);
    }

    tabHeader.appendChild(tabButton);

    // Create tab pane if needed
    if (!document.getElementById(`${tabId}-tab`)) {
      const tabContent = document.getElementById("tab-content");

      const tabPane = document.createElement("div");
      tabPane.id = `${tabId}-tab`;
      tabPane.className = "tab-pane";
      tabPane.style.display = "none";

      tabContent.appendChild(tabPane);

      // ✅ Inject cloned template layout
      setupTelemetryCanvas(tabId);
    }
  }

  function closeTelemetryTab(tabId) {
    console.log("🗑 Closing tab:", tabId);

    // Remove tab button
    const tabButton = document.getElementById(`${tabId}-tab-btn`);
    if (tabButton) tabButton.remove();

    // Remove tab content pane
    const tabPane = document.getElementById(`${tabId}-tab`);
    if (tabPane) tabPane.remove();

    // Remove associated charts
    if (chartsByTabId[tabId]) {
      delete chartsByTabId[tabId];
    }

    // Last opened file closed with no device attached? Restore the overlay.
    delete fileTabPayloads[tabId];
    openedFileTabs.delete(tabId);
    if (!document.getElementById("device")?.options.length) showNoDeviceUI(true);

    // Fallback to device tab if live is closed or none selected
    showTab("device");
  }


  function setupTelemetryCanvas(tabId) {
    const template = document.getElementById("telemetry-tab-template");
    const clone = document.importNode(template.content, true);

    // Assign tab-specific canvas IDs
    const canvases = clone.querySelectorAll("canvas[data-id]");
    canvases.forEach(canvas => {
      const type = canvas.getAttribute("data-id");
      canvas.id = `${tabId}-${type}`;
    });

    const tabPane = document.getElementById(`${tabId}-tab`);
    tabPane.appendChild(clone);
  }


  // Create tab content pane if needed
  if (!document.getElementById(`${tabId}-tab`)) {
    const tabContent = document.getElementById("tab-content");
    const tabPane = document.createElement("div");
    tabPane.id = `${tabId}-tab`;
    tabPane.className = "tab-pane";
    tabPane.style.display = "none";
    tabContent.appendChild(tabPane);
  }

  showTab(tabId);

  if (isLive) {
    // ✅ Live telemetry setup
    if (!window.telemetryInterval) {
      setTimeout(() => {
        waitForChartAndStartPolling();  // ← now canvas is in DOM
      }, 100);
    }

    fetchDeviceInfo(deviceId);

    fetch(`${API_BASE}/api/vcat_monitor/start?session=${session_token}&device=${deviceId}`, {
      method: "POST"
    })
        .then(res => {
          if (!res.ok) throw new Error("Failed to start telemetry");
          console.log("🚀 Telemetry started");
          setTimeout(updateConsoleLog, 500);
          setDeviceConnectionState();
        })
        .catch(err => {
          console.error("❌ Telemetry start failed:", err);
          const button = document.getElementById("connect-btn");
          button.disabled = true;
          button.style.opacity = "0.5";
          button.style.cursor = "not-allowed";
        });
  } else {
    // ✅ Static file-based telemetry (device log, or a saved host-side session — no device needed)
    const url = saved
      ? `/api/vcat_monitor/load_saved?session=${session_token}&name=${encodeURIComponent(filePath)}`
      : `/api/vcat_monitor/telemetry_from_file?session=${session_token}&device=${deviceId}&app=vcat_d&telemetry_file_path=${encodeURIComponent(filePath)}`;

    fetch(url)
        .then(res => res.json())
        .then(data => {
          if (data.status === "error" || !data.telemetry_data) {
            return reportFileLoadFailure(tabId, data.message || "no telemetry data in file", tabLabel);
          }
          fileTabSources[tabId] = {
            app: "vcat_d", kind: saved ? "saved" : "device", path: filePath, label: tabLabel,
            device: saved ? "" : deviceId,
          };
          fileTabPayloads[tabId] = data;
          enableComparePicker(tabId);
          renderFileTelemetry(tabId, "vcat_d", data);
          updateExportButtons(tabId);
        })
        .catch(err => {
          reportFileLoadFailure(tabId, err.message || String(err), tabLabel);
        });
  }
}

// Draw a whole file-backed telemetry pane (test details + every chart) for one
// app. Shared by the single-file views and by each side of a comparison, so a
// compared pane is built from exactly the same code as a standalone one.
// `comparison`: this is one column of a multi-log comparison, which leaves out
// the MLVC deep dive (its stages are MLVC's own, so columns wouldn't pair).
function renderFileTelemetry(tabId, app, data, { comparison = false } = {}) {
  const telemetry = data.telemetry_data;
  if (app === "vcat_ai") {
    renderAiTestDetails(document.getElementById(`${tabId}-ai-test-details`), data.ai_test);
    updateCpuChart(telemetry, tabId);
    updateProcessorChart(telemetry, null, tabId);  // total CPU + GPU from the file
    updateBatteryChart(telemetry, tabId);
    updateFreqChart(telemetry, tabId);
    updateMemoryChart(telemetry, tabId);
    updateAiProcChart(telemetry, tabId);
    updateTempChart(telemetry, tabId);
  } else {
    if (data.test_details) updateTestDetailsUI(
      { test_details: data.test_details, test_conditions: data.test_conditions }, tabId);
    updateCpuChart(telemetry, tabId);
    updateBatteryChart(telemetry, tabId);
    updateFreqChart(telemetry, tabId);
    updateMemoryChart(telemetry, tabId);
    updateFrameDropChart(telemetry, tabId);
    injectTempChart(tabId);
    updateTempChart(telemetry, tabId);
    updateDecoderProcChart(telemetry, tabId);
    if (!comparison) updateMlvcDeepDiveChart(telemetry, tabId);
  }
}

function renderTelemetryTab(tabId) {
  const template = document.getElementById("telemetry-tab-template");
  const clone = template.content.cloneNode(true);

  // Fix up all canvas and input IDs to be prefixed with tabId
  clone.querySelectorAll("[id]").forEach(el => {
    el.id = `${tabId}-${el.id}`;
  });

  clone.querySelectorAll("[class]").forEach(el => {
    el.classList.forEach(cls => {
      if (cls.startsWith("cpuChart") || cls.endsWith("Chart") || cls.startsWith("test-") || cls.startsWith("btn-")) {
        el.id = `${tabId}-${cls}`;
      }
    });
  });

  const tabPane = document.createElement("div");
  tabPane.id = `${tabId}-tab`;
  tabPane.className = "tab-pane";
  tabPane.appendChild(clone);

  document.getElementById("tab-content").appendChild(tabPane);
}


function handleDisconnectClick() {
  const deviceId = document.getElementById("device").value;
  if (!deviceId) return alert("Select a device first.");
  confirmTerminateSession("Disconnect vcat-d monitoring on this device?");
}


function updateConsoleLog() {
  fetch(`${API_BASE}/api/session_console_log?session=${session_token}`)
    .then(res => res.json())
    .then(data => {
      if (!data || !data.log || data.log.length === 0) return;

      const lastEntry = data.log.at(-1).text.trim();
      const fullLog = data.log.map(entry => entry.text.trim()).join('\n\n');

        // Update floating console
        const modalConsole = document.getElementById("console-full");
        if (modalConsole) modalConsole.textContent = fullLog;

        // ✅ Also update embedded console (in device modal)
        const embeddedConsole = document.getElementById("device-console-body");
        if (embeddedConsole) embeddedConsole.textContent = fullLog;
    })
    .catch(err => {
      console.error("❌ Failed to fetch console log:", err);
    });
}


function extractIpBase(raw) {
  if (!raw || typeof raw !== "string") return "—";
  return raw.replace(/^https?:\/\//, "").split(":")[0] || "—";
}

// Like extractIpBase but keeps the port (important: both apps bind 0.0.0.0,
// so the port is what distinguishes vcat-d from vcat-ai).
function formatIpAddr(raw) {
  if (!raw || typeof raw !== "string") return "—";
  return raw.replace(/^https?:\/\//, "") || "—";
}

function openDeviceModal() {
  if (!currentDeviceInfo) {
    document.getElementById("device-ip").textContent = "Unavailable";
    return;
  }

  const d = currentDeviceInfo;

  document.getElementById("device-ip").textContent = formatIpAddr(d.ip_addr);

  document.getElementById("device-display").textContent = `${d.display_resolution.width}×${d.display_resolution.height}`;
  document.getElementById("device-soc").textContent = `${d.soc_manufacturer} ${d.soc}`;
  document.getElementById("device-storage").textContent = `${d.storage.total} / ${d.storage.available}`;
  document.getElementById("device-memory").textContent = `${d.memory.total} / ${d.memory.available}`;

  const coreCounts = {};
  Object.values(d.cpu.cores).forEach(core => {
    const match = core.match(/Cortex-[A-Z0-9]+/);
    const freqMatch = core.match(/(\d+)\s*MHz/);
    if (match && freqMatch) {
      const label = `${(parseInt(freqMatch[1]) / 1000).toFixed(1)} GHz ${match[0]}`;
      coreCounts[label] = (coreCounts[label] || 0) + 1;
    }
  });

  const coreLines = Object.entries(coreCounts)
    .map(([label, count]) => `${count}×${label}`)
    .join(", ");

  document.getElementById("device-cpu").textContent = `ARMv8: ${coreLines}`;

  loadPlaylistFiles(d.device_id);

  document.getElementById("device-modal").style.display = "block";
}


function closeDeviceModal() {
  document.getElementById("device-modal").style.display = "none";
}

function handleOutsideClick(event) {
  const modal = document.getElementById("device-modal-content");
  if (!modal.contains(event.target)) {
    closeDeviceModal();
  }
}

function closeDeviceModal() {
  document.getElementById("device-modal").style.display = "none";
  document.removeEventListener("click", handleOutsideClick);
}

function openConsoleModal(event) {
  const modal = document.getElementById("console-modal");
  if (!modal) {
    console.error("❌ console-modal not found");
    return;
  }

    // Toggle: if visible, hide it
    if (modal.style.display === "block") {
      closeConsoleModal();
      return;
    }

  const btn = document.getElementById("console-btn");
  const rect = btn?.getBoundingClientRect();

    // Get center of the screen
      const screenCenterX = window.innerWidth / 2;

    // Align left edge to center
    const modalWidth = 600; // Set same as your CSS
    modal.style.top = "200px";
    modal.style.left = `${screenCenterX}px`;

    modal.style.display = "block";

    setTimeout(() => {
        document.addEventListener("click", handleConsoleOutsideClick);
    }, 0);
}


(function makeConsoleDraggable() {
  const modal = document.getElementById("console-modal");
  const header = document.getElementById("console-modal-header");
  let offsetX = 0, offsetY = 0, isDragging = false;

  header.addEventListener("mousedown", (e) => {
    isDragging = true;
    offsetX = e.clientX - modal.offsetLeft;
    offsetY = e.clientY - modal.offsetTop;
    document.body.style.userSelect = "none";
  });

  document.addEventListener("mousemove", (e) => {
    if (isDragging) {
      modal.style.left = `${e.clientX - offsetX}px`;
      modal.style.top = `${e.clientY - offsetY}px`;
    }
  });

  document.addEventListener("mouseup", () => {
    isDragging = false;
    document.body.style.userSelect = "";
  });
})();



function handleConsoleOutsideClick(event) {
  const modal = document.getElementById("console-modal-content");
  if (!modal.contains(event.target)) {
    closeConsoleModal();
  }
}

function closeConsoleModal() {
  document.getElementById("console-modal").style.display = "none";
  document.removeEventListener("click", handleConsoleOutsideClick);
}

// Elapsed seconds as h:mm:ss.mmm. Tooltips show the raw value *and* this, because
// the raw seconds are what the CSV holds while the clock form is what you match
// against a test log or a video timestamp.
function formatElapsedClock(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n)) return "";
  const totalMs = Math.round(Math.abs(n) * 1000);
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const sec = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  const pad = (v, w) => String(v).padStart(w, "0");
  return `${n < 0 ? "-" : ""}${h}:${pad(m, 2)}:${pad(sec, 2)}.${pad(ms, 3)}`;
}

// The x value as logged, without float noise or pointless trailing zeros.
function formatElapsedRaw(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

function computeStepSize(latestTime) {
  if (latestTime > 24 * 3600) return 4 * 3600;
  if (latestTime > 12 * 3600) return 2 * 3600;
  if (latestTime > 6 * 3600) return 3600;
  return 300;
}

let batteryChart, cpuChart, freqChart, memoryChart, frameDropChart;
let coreLabels = {};

const API_TELEMETRY = '/api/vcat_monitor/telemetry';

function updateChart(chartRef, canvasId, datasets, labels, yLabel, latestTime, stepSize) {
  if (!chartRef) {
    const ctx = document.getElementById(canvasId).getContext('2d');
    chartRef = new Chart(ctx, {
      type: 'line',
      data: { labels, datasets },
      options: chartOptions(yLabel, latestTime, stepSize)
    });
  } else {
    chartRef.data.labels = labels;
    chartRef.data.datasets = datasets;
    chartRef.options.scales.x.max = latestTime + 60;
    chartRef.options.scales.x.ticks.stepSize = stepSize;
    chartRef.update();
  }
  return chartRef;
}

function updateBatteryChart(telemetry, tabId) {
  const battery = telemetry.battery || [];
  if (!battery.length) return;

  const labels = battery.map(p => p.elapsed_time);
  const data = battery.map(p => p.level);
  const stepSize = computeStepSize(labels.at(-1) || 0);

  const canvasId = `${tabId}-batteryChart`;
  const chartCanvas = document.getElementById(canvasId);
  if (!chartCanvas) {
    console.warn(`⚠️ Battery chart canvas not found: ${canvasId}`);
    return;
  }

  chartsByTabId[tabId] ||= {};
  chartsByTabId[tabId].batteryChart = updateChart(
      chartsByTabId[tabId].batteryChart,
      canvasId,
      [{ label: 'Battery Level (%)', data, borderWidth: 2 }],
      labels,
      'Battery Level (%)',
      labels.at(-1),
      stepSize
  );
}


// Live CPU chart: Total + per-core, both from the ADB worker (/proc/stat, 0-100%).
// The log's cpu.usage.total is ignored (it's on a different scale). Worker samples
// (which start at connect) are shifted onto the log's timeline so they align with
// the other charts: offset = latest-log-elapsed − latest-worker-elapsed.
function updateMixedCpuChart(logTel, workerTel, tabId) {
  const canvasId = `${tabId}-cpuChart`;
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;

  const wCpu = (workerTel && workerTel.cpu_usage) || [];
  if (!wCpu.length) return;

  const logCpu = (logTel && logTel.cpu_usage) || [];
  const logMax = logCpu.length ? logCpu.at(-1).elapsed_time : wCpu.at(-1).elapsed_time;
  const offset = logMax - wCpu.at(-1).elapsed_time;

  const last = wCpu.at(-1);
  const coreKeys = Object.keys(last).filter(k => k.startsWith("cpu") && k !== "cpu")
    .sort((a, b) => (parseInt(a.slice(3)) || 0) - (parseInt(b.slice(3)) || 0));
  const keys = ["cpu", ...coreKeys].filter(k => k in last);

  const datasets = keys.map((key, i) => ({
    label: key === "cpu" ? "Total CPU (%)" : key,
    data: wCpu.map(p => ({ x: offset + p.elapsed_time, y: p[key] ?? null })),
    borderColor: COLORS[i % COLORS.length],
    backgroundColor: COLORS[i % COLORS.length],
    borderWidth: 2, tension: 0.1, pointRadius: 0,
  }));

  const stepSize = computeStepSize(logMax);

  chartsByTabId[tabId] ||= {};
  let ref = chartsByTabId[tabId].cpuChart;
  if (!ref) {
    ref = new Chart(canvas.getContext("2d"), {
      type: "line",
      data: { datasets },
      options: chartOptions("CPU Usage (%)", logMax, stepSize),
    });
  } else {
    ref.data.datasets = datasets;
    ref.options.scales.x.max = logMax + 60;
    ref.options.scales.x.ticks.stepSize = stepSize;
    ref.update();
  }
  chartsByTabId[tabId].cpuChart = ref;
}

function updateCpuChart(telemetry, tabId) {
  const cpu = telemetry.cpu_usage || [];
  const labels = cpu.map(p => p.elapsed_time);
  const stepSize = computeStepSize(labels.at(-1) || 0);
  const datasets = [];

  const last = cpu.at(-1);
  if (!last) return; // no data

  const keys = Object.keys(last).filter(k => k.startsWith("cpu"));
  keys.forEach((key, i) => {
    datasets.push({
      label: key === "cpu" ? "Total CPU (%)" : key,
      data: cpu.map(p => p[key] ?? null),
      borderColor: COLORS[i % COLORS.length],
      backgroundColor: COLORS[i % COLORS.length],
      borderWidth: 2,
      tension: 0.1,
      pointRadius: 0
    });
  });

  const canvasId = `${tabId}-cpuChart`;
  const chartCanvas = document.getElementById(canvasId);
  if (!chartCanvas) {
    console.warn(`⚠️ CPU chart canvas not found: ${canvasId}`);
    return;
  }

  chartsByTabId[tabId] ||= {};
  chartsByTabId[tabId].cpuChart = updateChart(
      chartsByTabId[tabId].cpuChart,
      canvasId,  // 🔁 pass ID string, not element
      datasets,
      labels,
      "CPU Usage (%)",
      labels.at(-1),
      stepSize
  );
}




// Every core the log ever reported a frequency for. Reading the core list from a
// single sample (the last one) loses the whole series if that row happens to be
// truncated or blank — which drops the chart and the spreadsheet sheet even though
// thousands of good samples sit behind it. Scanning back to the newest populated
// sample, then filling in any core seen earlier, keeps the list stable.
function coreKeysOf(freq) {
  const keys = [];
  const seen = new Set();
  for (let i = freq.length - 1; i >= 0; i--) {
    const f = freq[i] && freq[i].frequencies;
    if (!f) continue;
    for (const k of Object.keys(f)) {
      if (!seen.has(k)) { seen.add(k); keys.push(k); }
    }
    if (keys.length && i < freq.length - 1) break;  // one populated sample is enough
  }
  return keys.sort((a, b) => {
    const na = /(\d+)$/.exec(a), nb = /(\d+)$/.exec(b);
    return na && nb ? Number(na[1]) - Number(nb[1]) : a.localeCompare(b);
  });
}

// Split core keys into {large, small}. The server sends an authoritative map
// built from each core's maximum clock; when it can't (homogeneous CPU, or a log
// header with no per-core block) we infer the split from the highest frequency
// each core actually reached, treating the lowest-peaking group as the small
// cluster. Either way "small" is the slowest cluster only — everything else is
// large, so a three-cluster SoC puts its mid and prime cores in one chart.
function splitCoreKeys(coreKeys, coreClasses, freq) {
  // The class map is always keyed core0..coreN, but the series keys are not: the
  // live worker emits core0.., while a log file's columns are cpu.freq0.. and so
  // arrive as freq0... Match on the trailing index so the authoritative map is
  // used for both, instead of silently falling through to inference on log files.
  const classOf = k => {
    if (!coreClasses) return undefined;
    if (coreClasses[k]) return coreClasses[k];
    const n = /(\d+)$/.exec(String(k));
    return n ? coreClasses["core" + n[1]] : undefined;
  };

  if (coreClasses && Object.keys(coreClasses).length) {
    const large = coreKeys.filter(k => classOf(k) !== "small");
    const small = coreKeys.filter(k => classOf(k) === "small");
    if (small.length) return { large, small };
  }

  const peak = {};
  coreKeys.forEach(k => {
    peak[k] = Math.max(0, ...freq.map(p => p.frequencies[k] || 0));
  });
  const distinct = [...new Set(Object.values(peak))].filter(v => v > 0);
  if (distinct.length < 2) return { large: coreKeys, small: [] };

  const slowest = Math.min(...distinct);
  return {
    large: coreKeys.filter(k => peak[k] !== slowest),
    small: coreKeys.filter(k => peak[k] === slowest),
  };
}

// Legend label for a frequency series. The underlying key is whatever the source
// called the column — a log's cpu.freq0 arrives as "freq0", the live ADB worker
// emits "core0" — and neither is what you want to read on a chart. Labelling by
// core index also matches the CPU usage chart, which already says cpu0..cpuN.
function coreLabelFor(key) {
  const n = /(\d+)$/.exec(String(key));
  return n ? `cpu${n[1]}` : String(key);
}

// Draw one frequency chart for a subset of cores. Colours are indexed by the
// core's position in the full core list, so core3 keeps the same colour whether
// it lands in the large or the small chart.
// Time-weighted RMS of this cluster's clocks, for the caption under the chart.
// Weighted because samples aren't evenly spaced: a reading that stood for two
// minutes should count for more than one that stood for two seconds. Squaring
// before averaging is the point — half an hour at 2500 MHz and half at 500 is not
// a 1500 MHz cluster.
function clusterFrequencyRms(freq, keys) {
  if (!freq.length || !keys.length) return null;

  const times = freq.map(p => p.elapsed_time);
  const n = times.length;
  if (n < 2) return null;

  const weights = times.map((t, i) =>
    i === 0 ? times[1] - times[0]
    : i === n - 1 ? times[n - 1] - times[n - 2]
    : (times[i + 1] - times[i - 1]) / 2);

  const perCore = [];
  let lowest = null;
  for (const key of keys) {
    let num = 0, den = 0;
    freq.forEach((p, i) => {
      const v = p.frequencies[key];
      const w = Math.max(0, weights[i]);
      if (typeof v === "number" && w > 0) {
        num += w * v * v;
        den += w;
        if (lowest === null || v < lowest) lowest = v;
      }
    });
    if (den > 0) perCore.push({ label: coreLabelFor(key), value: Math.sqrt(num / den) });
  }
  if (!perCore.length) return null;

  // Square, average, square-root again — the cluster figure is the RMS of the
  // per-core RMS values, never their arithmetic mean.
  //
  // The minimum rides along because the aggregate hides it: two runs can share an
  // f_rms and a median and still differ materially, and the floor is where that
  // shows. The full percentile spread is in the workbook, which has room for it.
  return {
    perCore,
    min: lowest,
    total: Math.sqrt(
      perCore.reduce((a, c) => a + c.value * c.value, 0) / perCore.length),
  };
}

// The f_rms caption in the strip under a chart. One line, cluster total first and
// the per-core figures in brackets behind it: space is tight in a comparison
// column, and the chart's own legend already says which core is which, so the
// bracketed values need no labels of their own. They are in core order.
function setFreqFootnote(canvas, rms) {
  const wrapper = canvas && canvas.closest(".chart-wrapper");
  if (!wrapper) return;
  let el = wrapper.querySelector(".chart-footnote");
  if (!rms) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement("div");
    el.className = "chart-footnote";
    // Above the zoom buttons, which stay the last row of the card.
    wrapper.insertBefore(el, wrapper.querySelector(".chart-zoom"));
  }
  const cores = rms.perCore.map(c => Math.round(c.value)).join(", ");
  const floor = rms.min === null ? "" : `  min ${Math.round(rms.min)}`;
  el.textContent = `f_rms ${Math.round(rms.total)} (${cores})${floor}`;
}

function drawFreqChart(tabId, chartKey, canvasSuffix, keys, coreKeys, freq, labels, stepSize) {
  const canvasId = `${tabId}-${canvasSuffix}`;
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;

  const wrapper = canvas.closest(".chart-wrapper");
  if (!keys.length) {
    // Nothing in this cluster (homogeneous CPU): hide rather than draw an empty axis.
    if (wrapper) wrapper.style.display = "none";
    return;
  }
  if (wrapper) wrapper.style.display = "";

  const datasets = keys.map(key => {
    const color = COLORS[coreKeys.indexOf(key) % COLORS.length];
    return {
      label: coreLabelFor(key),
      data: freq.map(p => p.frequencies[key]),
      borderColor: color,
      backgroundColor: color,
      borderWidth: 2,
      tension: 0.1,
      pointRadius: 0
    };
  });

  chartsByTabId[tabId] ||= {};
  chartsByTabId[tabId][chartKey] = updateChart(
      chartsByTabId[tabId][chartKey],
      canvasId,
      datasets,
      labels,
      'CPU Frequency (MHz)',
      labels.at(-1),
      stepSize
  );

  setFreqFootnote(canvas, clusterFrequencyRms(freq, keys));
}

function updateFreqChart(telemetry, tabId) {
  const freq = telemetry.cpu_freq || [];
  if (!freq.length) return;

  const labels = freq.map(p => p.elapsed_time);
  const stepSize = computeStepSize(labels.at(-1) || 0);
  const coreKeys = coreKeysOf(freq);

  const { large, small } = splitCoreKeys(coreKeys, telemetry.core_classes, freq);

  // With no small cluster to separate out, the large chart is just "the" CPU
  // frequency chart — retitle it so it doesn't claim a split that isn't there.
  const largeCanvas = document.getElementById(`${tabId}-freqChart`);
  if (!largeCanvas) {
    console.warn(`⚠️ Freq chart canvas not found: ${tabId}-freqChart`);
    return;
  }
  const largeTitle = largeCanvas.closest(".chart-wrapper")?.querySelector("h3");
  if (largeTitle) {
    largeTitle.textContent = small.length
      ? "CPU Frequency - Large Cores (MHz)"
      : "CPU Frequency (MHz)";
  }

  drawFreqChart(tabId, "freqChart", "freqChart", large, coreKeys, freq, labels, stepSize);
  drawFreqChart(tabId, "freqChartSmall", "freqChartSmall", small, coreKeys, freq, labels, stepSize);
}


function updateMemoryChart(telemetry, tabId) {
  const system = telemetry.system_memory || [];
  const app = telemetry.app_memory || [];
  if (!system.length) return;

  const labels = system.map(p => p.elapsed_time);
  const stepSize = computeStepSize(labels.at(-1) || 0);
  const systemData = system.map(p => p.used_kb / 1024);
  const appData = app.map(p => p.used_kb / 1024);

  const datasets = [
    {
      label: 'System Used (MB)',
      data: systemData,
      borderColor: '#0074D9',
      backgroundColor: '#0074D9',
      borderWidth: 2,
      tension: 0.1,
      pointRadius: 0
    },
    {
      label: 'App Used (MB)',
      data: appData,
      borderColor: '#FF4136',
      backgroundColor: '#FF4136',
      borderWidth: 2,
      tension: 0.1,
      pointRadius: 0
    }
  ];

  const canvasId = `${tabId}-memoryChart`;
  const chartCanvas = document.getElementById(canvasId);
  if (!chartCanvas) {
    console.warn(`⚠️ Memory chart canvas not found: ${canvasId}`);
    return;
  }

  chartsByTabId[tabId] ||= {};
  chartsByTabId[tabId].memoryChart = updateChart(
      chartsByTabId[tabId].memoryChart,
      canvasId,
      datasets,
      labels,
      'Memory Usage (MB)',
      labels.at(-1),
      stepSize
  );
}


function updateFrameDropChart(telemetry, tabId) {
  const drops = telemetry.frame_drops || [];
  if (!drops.length) return;

  const labels = drops.map(p => p.elapsed_time);
  const values = drops.map(p => p.delta_framedrops);
  const stepSize = computeStepSize(labels.at(-1) || 0);

  const canvasId = `${tabId}-frameDropChart`;
  const chartCanvas = document.getElementById(canvasId);
  if (!chartCanvas) {
    console.warn(`⚠️ Frame drop chart canvas not found: ${canvasId}`);
    return;
  }

  // Orange for ordinary drops, red for the keyframe resyncs, which are the worse
  // event. Both taken from the shared palette so they match the other charts.
  const DROP_ORANGE = COLORS[4];
  const KEYFRAME_RED = COLORS[0];

  const datasets = [{
    label: 'Frame Drops',
    data: values,
    borderColor: DROP_ORANGE,
    backgroundColor: DROP_ORANGE,
    borderWidth: 2,
  }];

  // Logged from header 3004 on. A log that predates it reports null throughout,
  // and gets one line as before rather than a flat zero implying none occurred.
  if (drops.some(p => typeof p.dropped_to_keyframe === "number")) {
    datasets.push({
      label: 'Dropped to Keyframe',
      data: drops.map(p =>
        typeof p.dropped_to_keyframe === "number" ? p.dropped_to_keyframe : null),
      borderColor: KEYFRAME_RED,
      backgroundColor: KEYFRAME_RED,
      borderWidth: 2,
    });
  }

  chartsByTabId[tabId] ||= {};
  chartsByTabId[tabId].frameDropChart = updateChart(
      chartsByTabId[tabId].frameDropChart,
      canvasId,
      datasets,
      labels,
      'Dropped Frames',
      labels.at(-1),
      stepSize
  );
}

// Optional: Format ISO 8601 string to human-readable (e.g., "04/24/25 16:16:41")
function formatDate(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return date.toLocaleString(undefined, {
    year: "2-digit", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
}


async function fetchAndUpdateTelemetry() {
  const tabId = "telemetry";

  // Worker telemetry: per-core CPU (ADB) + test details.
  let workerTel = null;
  try {
    const result = await (await fetch(
      `${API_TELEMETRY}?session=${session_token}&device=${selectedDevice}`
    )).json();
    if (result.disconnected) { onDeviceDisconnected("vcat_d", selectedDevice); return; }
    workerTel = result.telemetry_data || null;
    if (result.test_details) updateTestDetailsUI(
      { test_details: result.test_details, test_conditions: result.test_conditions }, tabId);
  } catch (err) {
    console.error('❌ Telemetry fetch failed:', err);
  }

  // Temperature straight from the ADB worker (dumpsys battery + thermalservice), so
  // it shows during a live session regardless of what the app is logging. The chart
  // canvas isn't in the template, so it's injected on the first poll.
  if (workerTel) {
    injectTempChart(tabId);
    updateTempChart(workerTel, tabId);
  }

  // Log file: total CPU + CPU freq, memory, battery, frame drops (full history).
  try {
    const activeLog = await getActiveLog(selectedDevice, "vcat_d");
    if (activeLog) {
      const lg = await (await fetch(
        `/api/vcat_monitor/telemetry_from_file?session=${session_token}&device=${selectedDevice}&app=vcat_d&telemetry_file_path=${encodeURIComponent(activeLog)}`
      )).json();
      const lt = lg.telemetry_data;
      if (lt) {
        updateMixedCpuChart(lt, workerTel, tabId); // total (log) + per-core (worker)
        updateFreqChart(lt, tabId);
        updateMemoryChart(lt, tabId);
        updateBatteryChart(lt, tabId);
        updateFrameDropChart(lt, tabId);
        updateDecoderProcChart(lt, tabId);
        updateMlvcDeepDiveChart(lt, tabId);
      }
    }
  } catch (err) {
    console.error('❌ Log read failed:', err);
  }
}

function chartOptions(yLabel, latestTime, stepSize) {
  const isCpuChart = yLabel === "CPU Usage (%)";

  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    scales: {
      x: {
        type: 'linear',
        min: 0,
        max: latestTime + 60,
        title: { display: true, text: 'Elapsed Time (s)' },
        ticks: { stepSize: stepSize }
      },
      y: {
        beginAtZero: true,
        min: 0,
        max: isCpuChart ? 100 : undefined, // ✅ only set max for CPU chart
        title: { display: true, text: yLabel }
      }
    },
    plugins: {
      legend: { display: true }
    }
  };
}


function chartOptions(yLabel, latestTime, stepSize) {
    
  // Axes that are a percentage of a fixed whole get a pinned 0-100 range, so the
  // shape is read against the full scale (and two runs compare directly).
  const isPercentChart = yLabel === "CPU Usage (%)" || yLabel === "Battery Level (%)";
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    elements: { point: { radius: 0 } },
    interaction: { mode: 'index', intersect: false },
    layout: { padding: 0 },
    scales: {
      x: {
        type: 'linear',
        min: 0,
        suggestedMax: latestTime + 60, // ✅ allows x-axis to expand but not scroll
        title: { display: true, text: 'Elapsed Time (hh:mm)' },
        ticks: {
          stepSize,
          // `this` is the scale. Zoomed in to a few minutes, hh:mm would repeat
          // the same label on every tick, so seconds are added.
          callback: function (value) {
            const h = Math.floor(value / 3600);
            const m = Math.floor((value % 3600) / 60);
            const hm = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
            if (this.max - this.min > 900) return hm;
            return `${hm}:${String(Math.floor(value % 60)).padStart(2, '0')}`;
          }
        }
      },
      y: {
        beginAtZero: true,
        title: { display: true, text: yLabel },
        ticks: { precision: 0 },
        max: isPercentChart ? 100 : undefined,  // CPU % and Battery % are 0-100
      }
    },
    plugins: {
      legend: {
        position: 'bottom',
        labels: { boxWidth: 12, padding: 10 }
      },
      tooltip: {
        callbacks: {
          // e.g. "18641.241 (5:10:41.241)" instead of the bare seconds.
          title: (items) => {
            if (!items || !items.length) return "";
            const item = items[0];
            const x = (item.parsed && typeof item.parsed.x === "number")
              ? item.parsed.x
              : Number(item.label);
            if (!Number.isFinite(x)) return item.label ?? "";
            return `${formatElapsedRaw(x)} (${formatElapsedClock(x)})`;
          }
        }
      },
      zoom: false // ✅ completely disable zoom plugin
    }
  };
}

// ---- Time zoom: − / + under every time-axis chart ----
// Each + halves the visible time window around its centre; dragging the chart
// pans it, double-click resets. The window is imposed on the scale after
// Chart.js has worked out the full range, so the chart's options — which the
// pollers, the exports and the comparison toggle all read and rewrite — are
// never touched, and a poll arriving mid-zoom doesn't knock the view out.
const ZOOM_MIN_SPAN = 30; // seconds; closer than this there's nothing to see
const ZOOM_TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];

function zoomTickStep(span) {
  return ZOOM_TICK_STEPS.find(s => span / s <= 8) || 7200 * Math.ceil(span / 8 / 7200);
}

function formatZoomSpan(seconds) {
  const s = Math.round(seconds);
  if (s < 120) return `${s}s`;
  if (s < 7200) return `${Math.round(s / 60)}m`;
  return `${(s / 3600).toFixed(1).replace(/\.0$/, "")}h`;
}

// Move the window to [lo, hi], clamped inside the full range. A window as wide
// as the full range is "zoomed out", which hands the axis back to Chart.js.
function setChartZoom(chart, lo, hi) {
  const z = chart.$zoom;
  if (!z || !z.full) return;
  const [fLo, fHi] = z.full;
  const fullSpan = fHi - fLo;
  let span = hi - lo;
  if (!(fullSpan > 0) || span >= fullSpan - 1e-6) {
    z.lo = z.hi = null;
  } else {
    span = Math.max(span, Math.min(ZOOM_MIN_SPAN, fullSpan));
    lo = Math.min(Math.max(lo, fLo), fHi - span);
    z.lo = lo;
    z.hi = lo + span;
  }
  chart.update("none");
}

// Zoom about the data in view, not the middle of the axis. They differ when
// the axis runs past the data — a short run aligned to a long one in a
// comparison — and zooming on the empty part blanks the chart while the axis
// still spans more time than the run did, which reads as zooming out.
function zoomChart(chart, factor) {
  const z = chart.$zoom;
  if (!z || !z.full) return;
  const lo = z.lo ?? z.full[0];
  const hi = z.hi ?? z.full[1];
  let mid = (lo + hi) / 2;
  if (z.data) {
    const a = Math.max(lo, z.data[0]);
    const b = Math.min(hi, z.data[1]);
    if (a < b) mid = (a + b) / 2;
  }
  const half = ((hi - lo) * factor) / 2;
  setChartZoom(chart, mid - half, mid + half);
}

// Back to the full view without an update; the caller redraws.
function clearChartZoom(chart) {
  if (chart.$zoom) chart.$zoom.lo = chart.$zoom.hi = null;
}

// First and last x actually plotted, across the visible series.
function chartDataExtent(chart) {
  let lo = Infinity, hi = -Infinity;
  chart.getSortedVisibleDatasetMetas().forEach(meta => {
    (meta._parsed || []).forEach(p => {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
      if (p.x < lo) lo = p.x;
      if (p.x > hi) hi = p.x;
    });
  });
  return lo < hi ? [lo, hi] : null;
}

function refreshZoomControls(chart) {
  const z = chart.$zoom;
  if (!z || !z.bar) return;
  const zoomed = z.lo !== null;
  const span = zoomed ? z.hi - z.lo : z.full ? z.full[1] - z.full[0] : 0;
  z.minus.disabled = !zoomed;
  z.plus.disabled = !(span > ZOOM_MIN_SPAN);
  z.label.textContent = zoomed ? formatZoomSpan(span) : "";
  chart.canvas.style.cursor = z.dragging ? "grabbing" : zoomed ? "grab" : "";
}

function addZoomControls(chart) {
  const z = chart.$zoom;
  const canvas = chart.canvas;
  const wrapper = canvas.closest(".chart-wrapper");
  if (!wrapper) return;
  wrapper.querySelector(".chart-zoom")?.remove(); // left by a chart since rebuilt

  const bar = document.createElement("div");
  bar.className = "chart-zoom";
  const mk = (text, title, factor) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    b.title = title;
    b.disabled = true;
    b.addEventListener("click", () => zoomChart(chart, factor));
    return b;
  };
  z.minus = mk("−", "Zoom out", 2);
  z.plus = mk("+", "Zoom in (drag the chart to pan, double-click to reset)", 0.5);
  z.label = document.createElement("span");
  z.label.className = "chart-zoom-span";
  bar.append(z.minus, z.label, z.plus);
  wrapper.appendChild(bar);
  z.bar = bar;

  // Canvases outlive their charts (a rebuild reuses the element), so the
  // listeners are kept to be taken off again in afterDestroy.
  let drag = null;
  const handlers = {
    pointerdown: e => {
      if (z.lo === null || e.button !== 0) return;
      drag = { x: e.clientX, lo: z.lo, hi: z.hi };
      z.dragging = true;
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = "grabbing";
    },
    pointermove: e => {
      if (!drag) return;
      const area = chart.chartArea;
      const width = area ? area.right - area.left : canvas.clientWidth;
      if (!(width > 0)) return;
      const dv = ((e.clientX - drag.x) / width) * (drag.hi - drag.lo);
      setChartZoom(chart, drag.lo - dv, drag.hi - dv);
    },
    pointerup: () => {
      drag = null;
      z.dragging = false;
      refreshZoomControls(chart);
    },
    dblclick: () => {
      if (z.lo !== null && z.full) setChartZoom(chart, z.full[0], z.full[1]);
    },
  };
  handlers.pointercancel = handlers.pointerup;
  Object.entries(handlers).forEach(([ev, fn]) => canvas.addEventListener(ev, fn));
  z.detach = () => {
    Object.entries(handlers).forEach(([ev, fn]) => canvas.removeEventListener(ev, fn));
    bar.remove();
    canvas.style.cursor = "";
  };
}

const chartZoomPlugin = {
  id: "vcatTimeZoom",
  afterInit(chart) {
    if (chart.options.scales?.x?.type !== "linear") return;
    chart.$zoom = { lo: null, hi: null, full: null };
    addZoomControls(chart);
  },
  // The natural (unzoomed) range, as Chart.js resolved it from the data and
  // the options. Recomputed on every update, so it tracks a growing live run.
  afterDataLimits(chart, { scale }) {
    const z = chart.$zoom;
    if (!z || scale.id !== "x") return;
    const prev = z.full;
    z.full = [scale.min, scale.max];
    z.data = chartDataExtent(chart);
    if (z.lo === null || !prev) return;
    const span = z.hi - z.lo;
    if (span >= z.full[1] - z.full[0]) {
      z.lo = z.hi = null; // data shrank (reset / new file) — nothing left to zoom
    } else if (z.hi >= prev[1] - 1e-6) {
      // Window was on the newest data: keep following it as the run grows.
      z.hi = z.full[1];
      z.lo = z.hi - span;
    } else {
      z.lo = Math.min(Math.max(z.lo, z.full[0]), z.full[1] - span);
      z.hi = z.lo + span;
    }
  },
  // Swap in the zoom window and ticks spaced for it (the options' stepSize is
  // sized for the whole run, which would leave a zoomed axis bare).
  afterBuildTicks(chart, { scale }) {
    const z = chart.$zoom;
    if (!z || scale.id !== "x" || z.lo === null) return;
    const step = zoomTickStep(z.hi - z.lo);
    const ticks = [];
    for (let v = Math.ceil(z.lo / step) * step; v <= z.hi + 1e-9; v += step) {
      ticks.push({ value: v });
    }
    scale.ticks = ticks;
    scale.min = z.lo;
    scale.max = z.hi;
  },
  afterUpdate(chart) {
    refreshZoomControls(chart);
  },
  afterDestroy(chart) {
    chart.$zoom?.detach?.();
  },
};

if (typeof Chart !== "undefined") Chart.register(chartZoomPlugin);

const API_RUN_CONFIG = '/api/device/run_config';
// Modal control for Run Config
function openRunConfigModal() {

  const deviceSelect = document.getElementById("device");
  const selectedDeviceId = deviceSelect?.value;
  if (!selectedDeviceId) return;

    fetch(`${API_RUN_CONFIG}?session=${session_token}&device=${selectedDeviceId}`)

    .then(res => res.json())
    .then(config => {
      const modal = document.getElementById("run-config-modal");
      const modalBody = document.getElementById("run-config-body");

      renderRunConfigUI(config);

      // Position the modal below the gear icon (if exists)

      const btn = document.getElementById("run-config-btn");
      const rect = btn?.getBoundingClientRect();
      const modalContent = document.getElementById("run-config-modal-content");

      if (rect && modalContent) {
        modalContent.style.top = `${rect.bottom + window.scrollY + 10}px`;
        modalContent.style.left = `${rect.left + window.scrollX}px`;
      }

      modal.style.display = "block";
      setTimeout(() => {
        document.addEventListener("click", handleRunConfigOutsideClick);
      }, 0);
    })
    .catch(err => {
      console.error("❌ Failed to fetch run config:", err);
    });
}

function renderRunConfigUI(config) {
  const container = document.getElementById("run-config-modal-content");
  if (!container) {
    console.error("❌ Missing modal container");
    return;
  }

  container.innerHTML = '';

  const section = document.createElement("div");
  section.innerHTML = `
    <h2 style="margin-top: 0;">Run Configuration</h2>

    <label>Screen Brightness: <span id="brightness-value">${config.screenBrightness}</span>%</label>
    <input type="range" min="0" max="100" value="${config.screenBrightness}" disabled
           oninput="document.getElementById('brightness-value').innerText = this.value" />

    <label style="margin-top: 12px;">Threads:</label>
    <select id="threads-select" disabled>
      ${[1, 2, 3, 4].map(i => `<option ${i === config.threads ? 'selected' : ''}>${i}</option>`).join('')}
    </select>

    <fieldset style="margin-top: 12px;" disabled>
      <legend>Run Mode:</legend>
      ${["ONCE", "BATTERY", "TIME"].map(mode => `
        <label>
          <input type="radio" name="runMode" value="${mode}" ${config.runMode === mode ? 'checked' : ''} disabled>
          ${mode}
        </label>
      `).join('<br>')}
    </fieldset>

    <label style="margin-top: 12px;">Run Limit:</label>
    <input type="number" min="1" value="${config.runLimit}" style="width: 60px;" disabled />

    <label style="margin-top: 12px;">
      <input type="checkbox" ${config.showVlcControls ? 'checked' : ''} disabled>
      Show VLC Controls
    </label>

    <h3 style="margin-top: 20px;">Decoder Configuration</h3>
    <table style="width: 100%; border-collapse: collapse; margin-top: 8px;">
      <thead><tr><th style="text-align:left;">MIME Type</th><th style="text-align:left;">Decoder</th></tr></thead>
      <tbody>
        ${Object.entries(config.decoderCfg.decoderConfig).map(([mime, decoder]) => `
          <tr><td>${mime}</td><td>${decoder}</td></tr>
        `).join('')}
      </tbody>
    </table>
  `;
  container.appendChild(section);
}



function closeRunConfigModal() {
  document.getElementById("run-config-modal").style.display = "none";
  document.removeEventListener("click", handleRunConfigOutsideClick);
}

function handleRunConfigOutsideClick(event) {
  const modal = document.getElementById("run-config-modal-content");
  if (!modal.contains(event.target)) {
    closeRunConfigModal();
  }
}

/**
 * Strip off everything up to the last slash/backslash
 * @param {string} fullPath
 * @returns {string} just the file name (or empty string)
 */
function getFileName(fullPath) {
  if (fullPath === null || fullPath === undefined) return "";
  // Coerce: a non-string (the device once started sending playlist as an object)
  // used to throw here and abort the entire file load.
  return String(fullPath).replace(/^.*[\\/]/, "");
}

function updateTestDetailsUI(data, tabId) {
  const tabRoot = document.getElementById(`${tabId}-tab`);
  if (!tabRoot || !data.test_details) return;

  const details = data.test_details;
  const curVideo = details.currentTestVideo;

  playlistFileName = getFileName(details.playlist || "")

  // Top-level test info
  tabRoot.querySelector(".test-state").value = details.testState || "";
  tabRoot.querySelector(".test-start-time").value = details.startTime || "";
  tabRoot.querySelector(".test-playlist").value = playlistFileName;

  // audioClock arrived with header 3004. Older logs report null rather than false,
  // so the row is hidden instead of claiming the run had it off.
  const clock = (data.test_conditions || {}).audioClock;
  const clockRow = tabRoot.querySelector(".test-audio-clock-row");
  const clockField = tabRoot.querySelector(".test-audio-clock");
  if (clockRow && clockField) {
    const reported = clock === true || clock === false;
    clockRow.style.display = reported ? "flex" : "none";
    clockField.value = clock === true ? "Yes" : clock === false ? "No" : "";
  }

  if (curVideo) {
    curVideoFileName = getFileName(curVideo.fileName || "");
    tabRoot.querySelector(".current-start-time").value = curVideo.startTime || "";
    tabRoot.querySelector(".test-file").value = curVideoFileName;
    tabRoot.querySelector(".test-codec").value = curVideo.videoCodec || "";
    tabRoot.querySelector(".test-decoder").value = curVideo.videoDecoder || "";
    tabRoot.querySelector(".test-resolution").value = curVideo.resolution || "";
    tabRoot.querySelector(".test-mimetype").value = curVideo.mimeType || "";
    tabRoot.querySelector(".test-bitrate").value = curVideo.bitrate || "";
    tabRoot.querySelector(".test-framerate").value =
        (curVideo.framerate !== undefined) ? curVideo.framerate.toFixed(1) : "";
  }

  updatePlayerControlsState(tabId);
}

function sendControlCommand(cmd) {
  const url = `${API_BASE}/api/device/${cmd}?session=${session_token}&device=${selectedDevice}`;
  fetch(url, { method: 'POST' })
    .then(res => {
      if (!res.ok) throw new Error(`${cmd} failed`);
      console.log(`✅ ${cmd} sent successfully`);
    })
    .catch(err => {
      console.error(`❌ ${cmd} error:`, err);
    });
}

// User-initiated end of a live session (Disconnect, or a device change). Two
// dialogs: confirm the disconnect, then offer a snapshot, then tear down. Ending
// a session stops the server monitor thread and discards its state — the session
// is no longer valid afterward. Returns true if terminated, false if the user
// cancelled (or the requested save failed, so nothing is lost).
async function confirmTerminateSession(promptText) {
  if (!(aiLivePoll || window.telemetryInterval)) return true; // nothing live
  if (!confirm(promptText || "Disconnect the active monitoring session?")) return false;
  const choice = await askSaveChoice();     // Save / Discard / Cancel
  if (choice === "cancel") return false;    // last chance to abort the disconnect
  if (choice === "save" && !(await saveLiveSession())) return false; // save failed → keep
  stopCurrentLiveSession();
  return true;
}

// 3-choice save prompt shown after the user confirms a disconnect. Resolves to
// "save", "discard", or "cancel" (cancel aborts the whole disconnect).
let _saveChoiceResolve = null;
function askSaveChoice() {
  return new Promise((resolve) => {
    _saveChoiceResolve = resolve;
    document.getElementById("save-choice-modal").style.display = "block";
  });
}
function resolveSaveChoice(choice) {
  document.getElementById("save-choice-modal").style.display = "none";
  const r = _saveChoiceResolve;
  _saveChoiceResolve = null;
  if (r) r(choice);
}

// Stop + tear down whichever live session is active (vcat-ai or vcat-d).
function stopCurrentLiveSession() {
  const deviceId = document.getElementById("device")?.value;
  if (aiLivePoll) {
    handleAiDisconnectClick();
  } else if (window.telemetryInterval) {
    if (deviceId) {
      fetch(`${API_BASE}/api/vcat_monitor/stop?session=${session_token}&device=${deviceId}`, { method: "POST" })
        .catch(() => {});
    }
    stopVcatdLive();
  }
}

function resetTestStatus() {
  // Top-level test info
  document.getElementById("test-state").value = "";
  document.getElementById("test-start-time").value = "";
  document.getElementById("test-playlist").value = "";

  // Current Test Video section
  document.getElementById("current-start-time").value = "";
  document.getElementById("test-file").value = "";
  document.getElementById("test-codec").value = "";
  document.getElementById("test-decoder").value = "";
  document.getElementById("test-resolution").value = "";
  document.getElementById("test-mimetype").value = "";
  document.getElementById("test-bitrate").value = "";
  document.getElementById("test-framerate").value = "";

  updatePlayerControlsState();  // 👈 Keep player controls in sync
}


function resetTelemetry() {
    if (!session_token || !selectedDevice) {
    console.error("❌ Session or device not selected!");
    return;
    }
    
    resetTestStatus();
    updatePlayerControlsState();

    // Clear existing chart data immediately
    if (batteryChart) {
      batteryChart.data.labels = [];
      batteryChart.data.datasets.forEach(ds => ds.data = []);
      batteryChart.update();
    }
    if (cpuChart) {
      cpuChart.data.labels = [];
      cpuChart.data.datasets.forEach(ds => ds.data = []);
      cpuChart.update();
    }
    if (freqChart) {
      freqChart.data.labels = [];
      freqChart.data.datasets.forEach(ds => ds.data = []);
      freqChart.update();
    }
    if (memoryChart) {
      memoryChart.data.labels = [];
      memoryChart.data.datasets.forEach(ds => ds.data = []);
      memoryChart.update();
    }
    if (frameDropChart) {
      frameDropChart.data.labels = [];
      frameDropChart.data.datasets.forEach(ds => ds.data = []);
      frameDropChart.update();
    }

    fetch(`/api/vcat_monitor/reset?session=${session_token}&device=${selectedDevice}`, { method: "POST" })
    .then(res => {
      if (res.ok) {
        console.log("✅ Telemetry reset successfully");
        // maybe reload telemetry graphs? Up to you
      } else {
        console.error("❌ Telemetry reset failed");
      }
    })
    .catch(err => {
      console.error("❌ Error resetting telemetry:", err);
    });
}

function openWirelessModal() {
  document.getElementById("wireless-modal").style.display = "block";
}

function closeWirelessModal() {
  document.getElementById("wireless-modal").style.display = "none";
}

function confirmWirelessAdb() {
  closeWirelessModal();

  if (!session_token || !selectedDevice) {
    alert("No device selected.");
    return;
  }

  fetch(`/api/wireless_adb?session=${session_token}&device=${selectedDevice}`)
    .then(res => res.json())
    .then(data => {
      alert(data.message || data.error);
      setTimeout(() => location.reload(), 1000);  // Give 1s for clarity
    })
    .catch(err => {
      console.error("❌ Wireless ADB setup failed:", err);
      alert("Wireless ADB setup failed.");
    });
}

function updatePlayerControlsState(tabId) {
    const tabRoot = document.getElementById(`${tabId}-tab`);
    if (!tabRoot) return;

    const state = tabRoot.querySelector(".test-state").value;
    const enabled = (state === "Running");

    ["btn-play-pause","btn-video-stats","btn-stop-test"].forEach(cls => {
      const btn = tabRoot.querySelector(`.${cls}`);
      if (!btn) return;
      btn.style.pointerEvents = enabled ? "auto" : "none";
      btn.style.opacity       = enabled ? "1.0"  : "0.4";
      btn.style.cursor        = enabled ? "pointer" : "not-allowed";
    });
}


let _lastDeviceValue = null;

// iOS devices seen in the device list, by UDID -> {id, name, model, ...}.
// iOS has no ADB: logs and playlists can be read, but there is no live session.
const iosDevices = {};
function isIosDevice(deviceId) {
  return !!(deviceId && iosDevices[deviceId]);
}

// Hide the controls that need ADB (Launch, Go Live, Run Config, Console, Ping)
// for an iOS device, and bring them back for an Android one.
function applyDevicePlatformUI(deviceId) {
  const ios = isIosDevice(deviceId);
  ["launch-btn", "connect-btn", "run-config-btn", "console-btn", "ping-btn"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = ios ? "none" : "";
  });
}

async function handleDeviceSelection() {
  const deviceSelect = document.getElementById("device");
  const selectedDeviceId = deviceSelect?.value;

  // Changing the device ends any live session (a session is tied to one device).
  // Operate the confirm/save/teardown against the OLD device, then commit or revert.
  if ((aiLivePoll || window.telemetryInterval) && selectedDeviceId !== _lastDeviceValue) {
    deviceSelect.value = _lastDeviceValue;  // teardown targets the still-selected old device
    const ok = await confirmTerminateSession(
      "Changing the device will end the active monitoring session. Continue?"
    );
    if (!ok) return;                        // cancelled / save failed → stay on old device
    deviceSelect.value = selectedDeviceId;  // committed → switch to the new device
  }
  _lastDeviceValue = selectedDeviceId;

  if (selectedDeviceId && deviceSelect.options.length > 0) {
    applyDevicePlatformUI(selectedDeviceId);
    updateDeviceTabLabel(
      isIosDevice(selectedDeviceId) ? iosDevices[selectedDeviceId].name : selectedDeviceId);

    // Detect installed VCAT apps and build the far-left app rail on selection
    // (independent of going live).
    setupAppTabs(selectedDeviceId);

    // Enable/disable the vcat-d toolbar (Launch vs Connect/Run Config/Console)
    // based on whether the app is currently running.
    updateVcatdToolbar(selectedDeviceId);

    fetchDeviceInfo(selectedDeviceId).then(info => {
      if (info) {
        populateDeviceInfo(info);
        showTab("device");
      }
    });
  }
}



function pingDevice() {
    const deviceSelect = document.getElementById("device");
    const selectedDeviceId = deviceSelect.value;
    const url = `${API_BASE}/api/device/ping?session=${session_token}&device=${selectedDeviceId}`;

    fetch(url)
        .then(res => res.json())
        .then(data => {
            // Optionally show a toast or notification
            console.log("Ping completed:", data.message);
            setTimeout(updateConsoleLog, 500);  // Refresh console shortly after ping finishes
        })
        .catch(err => {
            console.error("Ping request failed:", err);
            setTimeout(updateConsoleLog, 500);
        });
}

// Main JS logic for VCAT tabbed interface

// Far-left app rail: on connect, detect which VCAT builds are installed on the
// device and render one tab per installed app. vcat-d hosts the full monitor UI;
// vcat-ai is a placeholder for now. An app that isn't installed gets no tab.
// Logo + hover text for each app-rail tab.
const APP_RAIL_ICONS = {
  vcat_d: { logo: "/static/vcat_d_logo.png", hover: "vcat-d" },
  vcat_ai: { logo: "/static/vcat_ai_logo.png", hover: "vcat-ai" },
};

async function setupAppTabs(deviceId) {
  const rail = document.getElementById("app-rail");
  if (!rail) return;

  let apps = [];
  try {
    const res = await fetch(
      `/api/device/vcat_apps?session=${session_token}&device=${deviceId}`
    );
    if (res.ok) apps = await res.json();
  } catch (err) {
    console.error("Failed to detect VCAT apps:", err);
  }

  rail.innerHTML = "";
  document.querySelectorAll(".app-panel").forEach(p => (p.style.display = "none"));

  if (!apps.length) {
    // No known VCAT app detected — fall back to the vcat-d panel.
    const fallback = document.getElementById("app-panel-vcat_d");
    if (fallback) fallback.style.display = "block";
    return;
  }

  apps.forEach(app => {
    const btn = document.createElement("button");
    btn.className = "app-rail-btn";
    btn.id = `app-rail-btn-${app.id}`;

    const icon = APP_RAIL_ICONS[app.id];
    if (icon) {
      btn.title = icon.hover;
      const img = document.createElement("img");
      img.src = icon.logo;
      img.alt = app.label;
      btn.appendChild(img);
    } else {
      btn.textContent = app.label;
      btn.title = app.label;
    }

    btn.onclick = () => showAppTab(app.id);
    rail.appendChild(btn);
  });

  showAppTab(apps[0].id);
}

function showAppTab(appId) {
  document.querySelectorAll(".app-panel").forEach(p => (p.style.display = "none"));
  const panel = document.getElementById(`app-panel-${appId}`);
  if (panel) panel.style.display = "block";

  document.querySelectorAll(".app-rail-btn").forEach(b => b.classList.remove("active"));
  const activeBtn = document.getElementById(`app-rail-btn-${appId}`);
  if (activeBtn) activeBtn.classList.add("active");

  if (appId === "vcat_ai") {
    const dev = document.getElementById("device")?.value;
    loadAiDeviceInfo(dev);
    loadAiTests(dev);
    loadAiTestResults(dev);
    updateAiToolbar(dev);
    showAiSubTab("tests");
  }

  sizeScrollAreas();
}

// Filesystem-scan folder discovery, keyed by device id. Finds each installed
// app's data folder by its log files — no app needs to be running (non-live).
const scannedFoldersCache = {};
const scanPromiseCache = {};

async function getScannedFolders(deviceId) {
  if (scannedFoldersCache[deviceId]) return scannedFoldersCache[deviceId];

  // Dedupe concurrent scans (device selection kicks off several loaders at once).
  if (!scanPromiseCache[deviceId]) {
    scanPromiseCache[deviceId] = (async () => {
      try {
        const res = await fetch(
          `/api/device/scan_folders?session=${session_token}&device=${deviceId}`
        );
        return res.ok ? await res.json() : {};
      } catch (err) {
        console.error("Folder scan failed:", err);
        return {};
      }
    })();
  }

  const folders = await scanPromiseCache[deviceId];
  if (Object.keys(folders).length) {
    scannedFoldersCache[deviceId] = folders; // cache only a successful scan
  } else {
    delete scanPromiseCache[deviceId]; // allow a retry later (e.g. after a test runs)
  }
  return folders;
}

async function getAppRoot(deviceId, appId) {
  const folders = await getScannedFolders(deviceId);
  return folders && folders[appId] ? folders[appId].root : null;
}

function showAiSubTab(name) {
  ["tests", "test-results"].forEach(key => {
    const pane = document.getElementById(`ai-${key}-subtab`);
    if (pane) pane.style.display = key === name ? "block" : "none";
    const btn = document.getElementById(`ai-${key}-subtab-btn`);
    if (btn) btn.classList.toggle("active", key === name);
  });
  sizeScrollAreas();
}

async function loadAiTests(deviceId) {
  if (!deviceId) return;
  const ul = document.getElementById("ai-tests-list");
  const root = await getAppRoot(deviceId, "vcat_ai");
  if (!root) {
    ul.innerHTML = "<li style='color:#aaa;'>No vcat-ai data found on device</li>";
    return;
  }
  const path = `${root}/tests/*`;
  try {
    const res = await fetch(
      `/api/device/files?session=${session_token}&device=${deviceId}&path=${encodeURIComponent(path)}`
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const files = await res.json();
    ul.innerHTML = "";
    files.forEach(name => {
      const li = document.createElement("li");
      li.textContent = name.split("/").pop();
      ul.appendChild(li);
    });
  } catch (err) {
    console.error("Failed to load vcat-ai tests:", err);
    ul.innerHTML = "<li style='color: red;'>Failed to load tests</li>";
  }
}

async function loadAiTestResults(deviceId) {
  if (!deviceId) return;
  const body = document.getElementById("ai-test-results-body");
  const root = await getAppRoot(deviceId, "vcat_ai");
  if (!root) {
    body.innerHTML =
      "<tr><td colspan='3' style='color:#aaa;'>No vcat-ai data found on device</td></tr>";
    return;
  }
  const path = `${root}/test_results/*.csv`;
  try {
    const res = await fetch(
      `/api/device/test_results_files?session=${session_token}&device=${deviceId}&path=${encodeURIComponent(path)}`
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderTestResultRows(body, await res.json(), openAiLogFile);
  } catch (err) {
    console.error("Failed to load vcat-ai test results:", err);
    body.innerHTML =
      "<tr><td colspan='3' style='color: red;'>Failed to load test results</td></tr>";
  }
}

// --- vcat-ai telemetry tabs (Device + opened log-file chart views) ---

function showAiTab(tabId) {
  document.querySelectorAll("#ai-tab-content .ai-tab-pane")
    .forEach(p => (p.style.display = "none"));
  const pane = document.getElementById(`${tabId}-tab`);
  if (pane) pane.style.display = "block";

  document.querySelectorAll("#ai-tab-header .ai-tab-btn")
    .forEach(b => b.classList.remove("active"));
  const btn = document.getElementById(`${tabId}-tab-btn`);
  if (btn) btn.classList.add("active");

  sizeScrollAreas();
}

// Clone the telemetry chart template minus the frame-drop chart (vcat-ai has none).
function setupAiTelemetryCanvas(tabId) {
  const template = document.getElementById("telemetry-tab-template");
  const clone = document.importNode(template.content, true);

  const fd = clone.querySelector('canvas[data-id="frameDropChart"]');
  if (fd && fd.closest(".chart-wrapper")) fd.closest(".chart-wrapper").remove();

  // Add the vcat-ai-only "AI Processing Time" + "Temperature" charts.
  const grid = clone.querySelector(".dashboard-grid");
  if (grid) {
    // Temperature is in the shared template now (next to Frame Drops), so only
    // the vcat-ai-only charts are added here.
    grid.appendChild(makeChartWrapper("aiProcChart", "AI Processing Time (ms)"));
    grid.appendChild(makeChartWrapper("gpuChart", "Processor Usage (%)"));
  }

  // vcat-ai test details are a rich nested structure, not vcat-d's fixed fields —
  // replace them with a scrollable container, and drop the (live-only) player controls.
  const detailsTop = clone.querySelector(".test-details-top");
  if (detailsTop) {
    detailsTop.innerHTML = "";
    const h3 = document.createElement("h3");
    h3.textContent = "Test Details";
    const box = document.createElement("div");
    box.className = "ai-test-details";
    box.id = `${tabId}-ai-test-details`;
    detailsTop.append(h3, box);
  }
  const pc = clone.querySelector(".player-controls");
  if (pc) pc.remove();

  clone.querySelectorAll("canvas[data-id]").forEach(canvas => {
    canvas.id = `${tabId}-${canvas.getAttribute("data-id")}`;
  });

  document.getElementById(`${tabId}-tab`).appendChild(clone);
}

// Recursively render a nested test-details object into readable rows.
function buildAiTestNode(key, value) {
  const row = document.createElement("div");
  row.className = "ai-test-row";
  const strong = document.createElement("strong");

  if (value !== null && typeof value === "object") {
    strong.textContent = `${key}:`;
    row.appendChild(strong);
    const children = document.createElement("div");
    children.className = "ai-test-children";
    Object.entries(value).forEach(([k, v]) => children.appendChild(buildAiTestNode(k, v)));
    row.appendChild(children);
  } else {
    strong.textContent = `${key}: `;
    row.append(strong, document.createTextNode(String(value)));
  }
  return row;
}

function renderAiTestDetails(container, testObj) {
  if (!container) return;
  container.innerHTML = "";
  if (!testObj || typeof testObj !== "object" || !Object.keys(testObj).length) {
    container.textContent = "No test details.";
    return;
  }
  Object.entries(testObj).forEach(([k, v]) => container.appendChild(buildAiTestNode(k, v)));
}

// Build a chart-wrapper containing a canvas with the given data-id (prefixed
// per-tab later by the caller's data-id loop).
function makeChartWrapper(dataId, title) {
  const wrapper = document.createElement("div");
  wrapper.className = "chart-wrapper";
  const h3 = document.createElement("h3");
  h3.textContent = title;
  const canvas = document.createElement("canvas");
  canvas.setAttribute("data-id", dataId);
  wrapper.append(h3, canvas);
  return wrapper;
}

// Decoder timings (header 4001+), two graphs:
//  - Decoder Processing Time: decoder.proc_time_ns, which every decoder logs, so
//    it is also drawn in comparisons and can compare across decoder types.
//  - MLVC Processing Deep Dive: MLVC's entropy / inference / convert stages beside
//    its processing time. Only for logs where MLVC ran, and not in comparisons.
// The columns are decoder-specific — a playlist mixing formats logs MLVC's stages
// only while an MLVC file plays — so blanks are gaps, never zeros.
const MLVC_STAGE_SERIES = [
  { key: "entropy_ns", label: "Entropy", color: 4 },
  { key: "inference_ns", label: "Inference", color: 5 },
  { key: "convert_ns", label: "Convert", color: 1 },
];
const DECODER_PROC_SERIES = { key: "proc_ns", label: "Decoder Proc Time", color: 3 };

const nsToMs = v => (typeof v === "number" ? v / 1e6 : null);

// A chart this tab only has for some logs: added to the grid (after the template
// charts) when there is something to draw, removed again when a reload has none.
function drawOptionalChart(tabId, key, title, yLabel, times, series) {
  const canvasId = `${tabId}-${key}`;
  if (!series.length) {
    chartsByTabId[tabId]?.[key]?.destroy();
    if (chartsByTabId[tabId]) delete chartsByTabId[tabId][key];
    document.getElementById(canvasId)?.closest(".chart-wrapper")?.remove();
    return;
  }
  if (!document.getElementById(canvasId)) {
    const grid = document.getElementById(`${tabId}-tab`)?.querySelector(".dashboard-grid");
    if (!grid) return;
    const wrapper = makeChartWrapper(key, title);
    wrapper.querySelector("canvas").id = canvasId;
    wrapper.querySelector("canvas").removeAttribute("data-id");
    grid.appendChild(wrapper);
  }

  const labels = times.map(p => p.elapsed_time);
  const datasets = series.map(sr => ({
    label: sr.label,
    data: times.map(p => nsToMs(p[sr.key])),
    borderColor: COLORS[sr.color], backgroundColor: COLORS[sr.color],
    borderWidth: 2, tension: 0.1, pointRadius: 0, spanGaps: false,
  }));

  chartsByTabId[tabId] ||= {};
  chartsByTabId[tabId][key] = updateChart(
    chartsByTabId[tabId][key], canvasId, datasets, labels, yLabel,
    labels.at(-1), computeStepSize(labels.at(-1) || 0));
}

function updateDecoderProcChart(telemetry, tabId) {
  const times = telemetry.decoder_times || [];
  const has = times.some(p => typeof p.proc_ns === "number");
  drawOptionalChart(tabId, "decoderProcChart", "Decoder Processing Time (ms)",
    "Processing Time (ms)", times, has ? [DECODER_PROC_SERIES] : []);
}

function updateMlvcDeepDiveChart(telemetry, tabId) {
  const times = telemetry.decoder_times || [];
  const stages = MLVC_STAGE_SERIES.filter(sr => times.some(p => typeof p[sr.key] === "number"));
  // Processing time rides along for scale, but only an MLVC run gets this graph.
  const series = stages.length ? [DECODER_PROC_SERIES, ...stages] : [];
  drawOptionalChart(tabId, "mlvcDeepDiveChart", "MLVC Processing Deep Dive (ms)",
    "Processing Time (ms)", times, series);
}

// Add a Temperature chart canvas to an already-rendered tab pane (vcat-d file view).
function injectTempChart(tabId) {
  const pane = document.getElementById(`${tabId}-tab`);
  if (!pane || document.getElementById(`${tabId}-tempChart`)) return;
  const grid = pane.querySelector(".dashboard-grid");
  if (!grid) return;
  const wrapper = makeChartWrapper("tempChart", "Temperature");
  wrapper.querySelector("canvas").id = `${tabId}-tempChart`;
  wrapper.querySelector("canvas").removeAttribute("data-id");
  grid.appendChild(wrapper);
}

// Temperature chart: battery temp (°C) + system thermal status (0-5), where the
// system status is normalized so 0 -> 0 and 5 -> top of the graph.
function updateTempChart(telemetry, tabId) {
  const batt = telemetry.battery_temp || [];
  const sys = telemetry.system_thermal || [];
  if (!batt.length && !sys.length) return;

  const labels = (batt.length ? batt : sys).map(p => p.elapsed_time);
  const battData = batt.map(p => p.temp);

  const battMax = battData.length ? Math.max(...battData) : 0;
  const yMax = battMax > 0 ? Math.ceil(battMax) : 5; // system 5 hits the top
  const sysData = sys.map(p => (p.status / 5) * yMax);

  const canvasId = `${tabId}-tempChart`;
  const canvas = document.getElementById(canvasId);
  if (!canvas) {
    console.warn(`⚠️ Temp chart canvas not found: ${canvasId}`);
    return;
  }

  const datasets = [];
  if (battData.length) {
    datasets.push({
      label: "Battery Temp (°C)", data: battData,
      borderColor: COLORS[0], backgroundColor: COLORS[0],
      borderWidth: 2, tension: 0.1, pointRadius: 0,
    });
  }
  if (sysData.length) {
    datasets.push({
      label: "System Thermal (0–5, norm)", data: sysData,
      borderColor: COLORS[1], backgroundColor: COLORS[1],
      borderWidth: 2, tension: 0.1, pointRadius: 0,
      normMax: yMax,  // series is normalized against the y max (see alignment below)
    });
  }

  const latestTime = labels.at(-1) || 0;
  const stepSize = computeStepSize(latestTime);

  chartsByTabId[tabId] ||= {};
  let ref = chartsByTabId[tabId].tempChart;
  if (!ref) {
    const opts = chartOptions("Temperature (°C)", latestTime, stepSize);
    opts.scales.y = { ...opts.scales.y, beginAtZero: true, min: 0, max: yMax };
    ref = new Chart(canvas.getContext("2d"), {
      type: "line", data: { labels, datasets }, options: opts,
    });
  } else {
    ref.data.labels = labels;
    ref.data.datasets = datasets;
    ref.options.scales.x.max = latestTime + 60;
    ref.options.scales.x.ticks.stepSize = stepSize;
    ref.options.scales.y.max = yMax;
    ref.update();
  }
  chartsByTabId[tabId].tempChart = ref;
}

// AI Processing Time chart: frame-proc / inference / inference-cpu, ns -> ms.
// Processor Usage chart: total CPU + GPU, both from the ADB worker (GPU is
// device-dependent — Adreno/Qualcomm). Shifted onto the log's timeline like the
// mixed CPU chart so they align with the other charts.
function updateProcessorChart(logTel, workerTel, tabId) {
  const canvasId = `${tabId}-gpuChart`;
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;

  // Live: total CPU + GPU come from the ADB worker. Loaded snapshot: no worker, so
  // read the same series straight from the file (already on the log/test timeline).
  const wSrc = workerTel || logTel;
  const wCpu = (wSrc && wSrc.cpu_usage) || [];
  const gpu = (wSrc && wSrc.gpu_usage) || [];
  if (!wCpu.length && !gpu.length) return;

  const logCpu = (logTel && logTel.cpu_usage) || [];
  const ref = wCpu.length ? wCpu : gpu;
  const logMax = logCpu.length ? logCpu.at(-1).elapsed_time : ref.at(-1).elapsed_time;

  const datasets = [];
  if (wCpu.length) {
    const offset = logMax - wCpu.at(-1).elapsed_time;
    datasets.push({
      label: "Total CPU (%)",
      data: wCpu.map(p => ({ x: offset + p.elapsed_time, y: p.cpu ?? null })),
      borderColor: COLORS[0], backgroundColor: COLORS[0],
      borderWidth: 2, tension: 0.1, pointRadius: 0,
    });
  }
  if (gpu.length) {
    const offset = logMax - gpu.at(-1).elapsed_time;
    datasets.push({
      label: "GPU (%)",
      data: gpu.map(p => ({ x: offset + p.elapsed_time, y: p.gpu ?? null })),
      borderColor: COLORS[1], backgroundColor: COLORS[1],
      borderWidth: 2, tension: 0.1, pointRadius: 0,
    });
  }

  const stepSize = computeStepSize(logMax);

  chartsByTabId[tabId] ||= {};
  let chart = chartsByTabId[tabId].gpuChart;
  if (!chart) {
    chart = new Chart(canvas.getContext("2d"), {
      type: "line",
      data: { datasets },
      options: chartOptions("Processor Usage (%)", logMax, stepSize),
    });
  } else {
    chart.data.datasets = datasets;
    chart.options.scales.x.max = logMax + 60;
    chart.options.scales.x.ticks.stepSize = stepSize;
    chart.update();
  }
  chartsByTabId[tabId].gpuChart = chart;
}

function updateAiProcChart(telemetry, tabId) {
  const series = [
    { key: "frameProcTime", label: "Frame Proc" },
    { key: "infTimeNs", label: "Inference" },
    { key: "infCpuTimeNs", label: "Inference CPU" },
  ];

  const base = telemetry[series[0].key] || [];
  if (!base.length) return;

  const labels = base.map(p => p.elapsed_time);
  const stepSize = computeStepSize(labels.at(-1) || 0);

  const datasets = series.map((s, i) => ({
    label: s.label,
    data: (telemetry[s.key] || []).map(p => p.value_ns / 1e6),
    borderColor: COLORS[i % COLORS.length],
    backgroundColor: COLORS[i % COLORS.length],
    borderWidth: 2,
    tension: 0.1,
    pointRadius: 0,
  }));

  const canvasId = `${tabId}-aiProcChart`;
  if (!document.getElementById(canvasId)) {
    console.warn(`⚠️ AI proc chart canvas not found: ${canvasId}`);
    return;
  }

  chartsByTabId[tabId] ||= {};
  chartsByTabId[tabId].aiProcChart = updateChart(
    chartsByTabId[tabId].aiProcChart,
    canvasId,
    datasets,
    labels,
    "AI Processing Time (ms)",
    labels.at(-1),
    stepSize
  );
}

// Open a vcat-ai log file into its own chart tab (CPU / Freq / Memory / Battery).
function openAiLogFile(filePath, saved = false) {
  const deviceId = document.getElementById("device")?.value;
  const fileName = filePath.split("/").pop();
  const tabId = "ai-" + fileName.replace(/[^a-zA-Z0-9_-]/g, "-");
  openedFileTabs.add(tabId);

  if (!document.getElementById(`${tabId}-tab-btn`)) {
    const header = document.getElementById("ai-tab-header");
    const btn = document.createElement("button");
    btn.id = `${tabId}-tab-btn`;
    btn.className = "ai-tab-btn";
    btn.onclick = () => showAiTab(tabId);

    const label = document.createElement("span");
    label.textContent = fileName;
    btn.appendChild(label);

    const close = document.createElement("span");
    close.textContent = " ✖";
    close.style.marginLeft = "8px";
    close.style.cursor = "pointer";
    close.style.color = "#ccc";
    close.onclick = (e) => { e.stopPropagation(); closeTabFromButton(btn, () => closeAiTab(tabId)); };
    btn.appendChild(close);
    header.appendChild(btn);

    const pane = document.createElement("div");
    pane.id = `${tabId}-tab`;
    pane.className = "ai-tab-pane";
    pane.style.display = "none";
    document.getElementById("ai-tab-content").appendChild(pane);
    setupAiTelemetryCanvas(tabId);
  }

  showAiTab(tabId);

  const url = saved
    ? `/api/vcat_monitor/load_saved?session=${session_token}&name=${encodeURIComponent(filePath)}`
    : `/api/vcat_monitor/telemetry_from_file?session=${session_token}&device=${deviceId}&app=vcat_ai&telemetry_file_path=${encodeURIComponent(filePath)}`;
  fetch(url)
    .then(res => res.json())
    .then(data => {
      if (data.status === "error" || !data.telemetry_data) {
        return reportFileLoadFailure(tabId, data.message || "no telemetry data in file", fileName);
      }
      fileTabSources[tabId] = {
        app: "vcat_ai", kind: saved ? "saved" : "device", path: filePath, label: fileName,
        device: saved ? "" : deviceId,
      };
      fileTabPayloads[tabId] = data;
      enableComparePicker(tabId);
      renderFileTelemetry(tabId, "vcat_ai", data);
      updateExportButtons(tabId);
    })
    .catch(err => reportFileLoadFailure(tabId, err.message || String(err), fileName));
}

function closeAiTab(tabId) {
  document.getElementById(`${tabId}-tab-btn`)?.remove();
  document.getElementById(`${tabId}-tab`)?.remove();
  if (chartsByTabId[tabId]) delete chartsByTabId[tabId];
  delete fileTabPayloads[tabId];
  openedFileTabs.delete(tabId);
  if (!document.getElementById("device")?.options.length) showNoDeviceUI(true);
  showAiTab("ai-device");
}

// ARM CPU part id (decimal) -> core name; mirrors the server-side CPU_PART_MAP.
const AI_CPU_PART_MAP = {
  0xd03: "Cortex-A53", 0xd04: "Cortex-A35", 0xd05: "Cortex-A55",
  0xd07: "Cortex-A57", 0xd08: "Cortex-A72", 0xd09: "Cortex-A73",
  0xd0a: "Cortex-A75", 0xd0b: "Cortex-A76", 0xd0c: "Neoverse-N1",
  0xd40: "Cortex-A78", 0xd41: "Cortex-A78AE", 0xd44: "Cortex-X1",
  0xd47: "Cortex-A710", 0xd48: "Cortex-X2", 0xd49: "Cortex-A510",
  0xd4a: "Cortex-A715", 0xd4b: "Cortex-X3", 0xd4c: "Cortex-A520",
  0xd4d: "Cortex-A720", 0xd4e: "Cortex-X4",
};

function fmtGB(bytes) {
  return typeof bytes === "number" ? (bytes / 1e9).toFixed(1) + " GB" : "—";
}

// Populate the vcat-ai "Device Details" from the app's /api/device_info
// (resolved via the vcat_ai broadcast + HTTP proxy on the server).
async function loadAiDeviceInfo(deviceId) {
  if (!deviceId) return;
  const set = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };

  try {
    const res = await fetch(
      `/api/device/ai_device_info?session=${session_token}&device=${deviceId}`
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const info = await res.json();

    set("ai-device-ip", formatIpAddr(info.ip_addr));

    const dr = info.displayResolution || {};
    set("ai-device-display", dr.width && dr.height ? `${dr.width}×${dr.height}` : "—");

    set("ai-device-soc", [info.socManufacturer, info.soc].filter(Boolean).join(" ") || "—");

    const cpu = info.cpu || {};
    const groups = {};
    (cpu.cores || []).forEach(c => {
      const name = AI_CPU_PART_MAP[c.cpu_part] || `Unknown(0x${(c.cpu_part || 0).toString(16)})`;
      const label = `${(c.maxMHz / 1000).toFixed(1)} GHz ${name}`;
      groups[label] = (groups[label] || 0) + 1;
    });
    const coreLines = Object.entries(groups).map(([l, n]) => `${n}×${l}`).join(", ");
    set("ai-device-cpu", `${cpu.armArchitecture || "CPU"}: ${coreLines}`);

    const st = info.storageInfo || {};
    set("ai-device-storage", `${fmtGB(st.total)} / ${fmtGB(st.available)}`);

    const mem = info.memoryInfo || {};
    set("ai-device-memory", `${fmtGB(mem.total)} / ${fmtGB(mem.available)}`);

    // AI-specific fields — only vcat-ai reports these.
    const nnapi = info.nnapiInfo || {};
    set("ai-nnapi-level", nnapi.runtimeFeatureLevel ?? info.nnapiFeatureLevel ?? "—");
    const devices = (nnapi.devices || []).map(d => `${d.name} (${d.deviceType})`);
    set("ai-nnapi-devices", devices.length ? devices.join(", ") : "—");

    const qnn = info.qnnInfo;
    if (qnn) {
      set(
        "ai-qnn",
        `API ${qnn.apiVersion}, lib ${qnn.libraryLoaded ? "loaded" : "not loaded"}, ` +
          `HTP fp16 ${qnn.htpFp16Available ? "yes" : "no"}, ` +
          `HTP quant ${qnn.htpQuantizedAvailable ? "yes" : "no"}`
      );
    } else {
      set("ai-qnn", "—");
    }
  } catch (err) {
    console.error("Failed to load vcat-ai device info:", err);
    set("ai-device-ip", "Unavailable");
  }
}

// Size each visible list-scroll area so its bottom sits ~15px above the
// viewport bottom; only the list scrolls internally (the page does not).
function sizeScrollAreas() {
  document.querySelectorAll(".list-scroll").forEach(el => {
    if (el.offsetParent === null) return; // hidden — skip
    const top = el.getBoundingClientRect().top;
    const h = window.innerHeight - top - 15;
    el.style.height = `${Math.max(h, 80)}px`;
  });
  sizeCompareAreas();
}

window.addEventListener("resize", sizeScrollAreas);

// ---- Telemetry view modes: Grid <-> Focus, per telemetry tab ----
// Grid: all charts equal (current). Focus: one large "stage" chart + the rest
// as a scrollable filmstrip on the left. State is kept per tab.
const viewStateByTabId = {};

function paneOf(tabId) {
  return document.getElementById(`${tabId}-tab`);
}

// Close a tab from its ✖ and leave the right tab showing. Closing the tab in view
// moves to its neighbour (the one to its right, else its left) the same way
// clicking that neighbour's button does — the show path that lays out and redraws
// its charts — rather than to Device. Closing a tab in the background leaves the
// one in view alone. `closeFn` removes the tab (and may switch to Device; this
// overrides that).
function closeTabFromButton(btn, closeFn) {
  const header = btn.parentElement;
  const wasActive = btn.classList.contains("active-tab") || btn.classList.contains("active");
  const current = header && [...header.children].find(b =>
    b !== btn && (b.classList.contains("active-tab") || b.classList.contains("active")));
  const neighbor = btn.nextElementSibling || btn.previousElementSibling;
  closeFn();
  const target = wasActive ? neighbor : current;
  if (target && target.isConnected) target.click();
}

function tabIdFromNode(node) {
  const pane = node.closest(".tab-pane, .ai-tab-pane");
  return pane ? pane.id.replace(/-tab$/, "") : null;
}

function wrapperTitle(w) {
  const h = w.querySelector("h3");
  return h ? h.textContent.trim() : "";
}

function resizeTabCharts(tabId) {
  const charts = chartsByTabId[tabId];
  if (!charts) return;
  requestAnimationFrame(() => {
    Object.values(charts).forEach(c => {
      if (c && typeof c.resize === "function") c.resize();
    });
  });
}

function sizeFocusAreas(tabId) {
  const st = viewStateByTabId[tabId];
  if (!st || st.mode !== "focus") return;
  const pane = paneOf(tabId);
  const focus = pane && pane.querySelector(".tele-focus");
  if (!focus || focus.offsetParent === null) return;
  const top = focus.getBoundingClientRect().top;
  focus.style.height = `${Math.max(300, window.innerHeight - top - 15)}px`;
}

function setViewModeFromBtn(btn, mode) {
  const tabId = tabIdFromNode(btn);
  if (tabId) setViewMode(tabId, mode);
}

function setViewMode(tabId, mode) {
  const pane = paneOf(tabId);
  if (!pane) return;
  const grid = pane.querySelector(".dashboard-grid");
  const focus = pane.querySelector(".tele-focus");
  if (!grid || !focus) return;

  const st = (viewStateByTabId[tabId] ||= { mode: "grid", focusedTitle: null, wrappers: null });
  // Capture canonical wrapper order once (all charts exist by first toggle).
  if (!st.wrappers) st.wrappers = [...grid.querySelectorAll(":scope > .chart-wrapper")];

  pane.querySelectorAll(".mode-btn").forEach(b =>
    b.classList.toggle("active", b.dataset.mode === mode));

  if (mode === "focus") {
    st.mode = "focus";
    layoutFocus(tabId);
    grid.style.display = "none";
    focus.style.display = "flex";
    sizeFocusAreas(tabId);
    resizeTabCharts(tabId);
  } else {
    st.mode = "grid";
    st.wrappers.forEach(w => {
      w.classList.remove("thumb");
      w.onclick = null;
      grid.appendChild(w); // back to canonical order
    });
    focus.style.display = "none";
    grid.style.display = "grid";
    resizeTabCharts(tabId);
  }
}

// Place the focused wrapper in the stage; the rest (canonical order) in the filmstrip.
function layoutFocus(tabId) {
  const st = viewStateByTabId[tabId];
  const pane = paneOf(tabId);
  if (!st || !pane) return;
  const filmstrip = pane.querySelector(".tele-filmstrip");
  const stage = pane.querySelector(".tele-stage");

  let focused = st.focusedTitle && st.wrappers.find(w => wrapperTitle(w) === st.focusedTitle);
  if (!focused) focused = st.wrappers.find(w => wrapperTitle(w).startsWith("CPU Usage"));
  if (!focused) focused = st.wrappers[0];
  st.focusedTitle = wrapperTitle(focused);

  filmstrip.innerHTML = "";
  stage.innerHTML = "";
  st.wrappers.forEach(w => {
    if (w === focused) {
      w.classList.remove("thumb");
      w.onclick = null;
      stage.appendChild(w);
    } else {
      w.classList.add("thumb");
      w.onclick = () => {
        st.focusedTitle = wrapperTitle(w);
        layoutFocus(tabId);
        sizeFocusAreas(tabId);
        resizeTabCharts(tabId);
      };
      filmstrip.appendChild(w);
    }
  });
}

function cycleFocus(tabId, dir) {
  const st = viewStateByTabId[tabId];
  if (!st || st.mode !== "focus" || !st.wrappers || !st.wrappers.length) return;
  const titles = st.wrappers.map(wrapperTitle);
  let idx = titles.indexOf(st.focusedTitle);
  if (idx < 0) idx = 0;
  idx = (idx + dir + titles.length) % titles.length;
  st.focusedTitle = titles[idx];
  layoutFocus(tabId);
  sizeFocusAreas(tabId);
  resizeTabCharts(tabId);
}

function currentVisibleFocusTab() {
  for (const [tabId, st] of Object.entries(viewStateByTabId)) {
    if (st.mode === "focus") {
      const pane = paneOf(tabId);
      if (pane && pane.offsetParent !== null) return tabId;
    }
  }
  return null;
}

// Keyboard: Up/Down cycles the focused chart in the visible focus-mode tab.
document.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
  const tabId = currentVisibleFocusTab();
  if (!tabId) return;
  e.preventDefault();
  cycleFocus(tabId, e.key === "ArrowDown" ? 1 : -1);
});

window.addEventListener("resize", () => {
  const tabId = currentVisibleFocusTab();
  if (tabId) { sizeFocusAreas(tabId); resizeTabCharts(tabId); }
});

// ---- Compare two results side by side ----------------------------------------
// A comparison tab lays two files' charts out in a two-column grid, paired by
// metric, so scrolling down walks through CPU vs CPU, Frequency vs Frequency and
// so on. Each side is a normal telemetry pane built under its own tabId prefix
// (`<cmp>-A` / `<cmp>-B`), so every existing update*Chart(telemetry, tabId) and
// chartsByTabId lookup works unchanged; the charts are then re-parented into the
// shared grid the same way Focus mode moves its wrappers.

// What each file-backed tab is showing, so "Compare To" knows what side A is.
const fileTabSources = {};       // tabId -> {app, kind: "saved"|"device", path, label}
const fileTabPayloads = {};      // tabId -> the loaded telemetry payload
const compareStateByTabId = {};  // compare tabId -> {sources[], sides[], data[]}

// Column tag for a run: A, B, C, ...
function sideTag(i) {
  return String.fromCharCode(65 + i);
}

// What the exporters need, for a single-file tab and an N-way comparison alike.
function exportContextFor(tabId) {
  const cmp = compareStateByTabId[tabId];
  if (cmp) {
    return {
      tabId, app: cmp.sources[0].app, sources: cmp.sources,
      sides: cmp.sides, data: cmp.data, comparison: true,
    };
  }
  const src = fileTabSources[tabId];
  const data = fileTabPayloads[tabId];
  if (!src || !data) return null;
  return {
    tabId, app: src.app, sources: [src],
    sides: [tabId], data: [data], comparison: false,
  };
}

// Toolbar buttons in the shared telemetry template resolve their own tab.
// ---- Save As menu -------------------------------------------------------------
// One "Save As ▾" button whose menu holds the exports. Items carry data-export,
// so updateExportButtons enables/disables them as before; the button itself is
// usable whenever at least one item is.
function closeSaveAsMenus(except) {
  document.querySelectorAll(".save-as.open").forEach(el => {
    if (el !== except) el.classList.remove("open");
  });
}

function toggleSaveAs(btn) {
  const wrap = btn.closest(".save-as");
  if (!wrap) return;
  closeSaveAsMenus(wrap);
  wrap.classList.toggle("open");
}

document.addEventListener("click", (e) => {
  if (!e.target.closest?.(".save-as")) closeSaveAsMenus();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSaveAsMenus();
});

// items: [[kind, label, title, onPick], ...]
function buildSaveAsMenu(items) {
  const wrap = document.createElement("span");
  wrap.className = "save-as";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "cmp-pdf-btn save-as-btn";
  btn.textContent = "⤓ Save As ▾";
  btn.title = "Save this comparison as a report or spreadsheet";
  btn.disabled = true;  // enabled once every column has rendered
  btn.onclick = () => toggleSaveAs(btn);
  const menu = document.createElement("div");
  menu.className = "save-as-menu";
  items.forEach(([kind, label, title, onPick]) => {
    const item = document.createElement("button");
    item.type = "button";
    item.dataset.export = kind;
    item.textContent = label;
    item.title = title;
    item.disabled = true;
    item.onclick = () => { closeSaveAsMenus(); onPick(); };
    menu.appendChild(item);
  });
  wrap.append(btn, menu);
  return wrap;
}

function exportFromBtn(btn, kind) {
  closeSaveAsMenus();
  const tabId = tabIdFromNode(btn);
  if (!tabId) return;
  if (kind === "pdf") exportTabPdf(tabId);
  else if (kind === "html") exportTabHtml(tabId);
  else if (kind === "project") saveProject(tabId);
  else if (kind === "pptx") exportTabPptx(tabId);
  else exportTabSpreadsheet(tabId);
}

// Charts sit side by side across the page in the PDF, so past two logs each column
// is too narrow to read anything from. The spreadsheet has no such limit.
const PDF_MAX_COLUMNS = 2;

// Exports need a loaded payload, so they stay off until every column has rendered.
function updateExportButtons(tabId) {
  const pane = paneOf(tabId);
  if (!pane) return;
  const ctx = exportContextFor(tabId);
  const ready = !!ctx && !ctx.data.some(d => !d);
  const columns = ctx ? ctx.sources.length : 0;
  // The combined view puts every log on one chart, so its PDF has no column limit.
  const combined = compareStateByTabId[tabId]?.view === "combined";

  pane.querySelectorAll("[data-export]").forEach(btn => {
    btn.dataset.title ||= btn.title;
    const tooWide = btn.dataset.export === "pdf" && columns > PDF_MAX_COLUMNS && !combined;
    btn.disabled = !ready || tooWide;
    btn.title = tooWide
      ? `PDF holds at most ${PDF_MAX_COLUMNS} logs side by side — with ${columns} the ` +
        `charts are too narrow to read. Switch to Combined, or save a Spreadsheet.`
      : btn.dataset.export === "pdf" && combined
        ? "Save the combined view — run summary plus every combined chart — as a PDF"
        : btn.dataset.title;
  });
  pane.querySelectorAll(".save-as").forEach(wrap => {
    const any = [...wrap.querySelectorAll("[data-export]")].some(b => !b.disabled);
    const btn = wrap.querySelector(".save-as-btn");
    if (btn) btn.disabled = !any;
    if (!any) wrap.classList.remove("open");
  });
}

function appLabel(app) {
  return app === "vcat_ai" ? "vcat-ai" : "vcat-d";
}

// Where an app's telemetry tabs live: vcat-d and vcat-ai have separate headers.
function tabHost(app) {
  return app === "vcat_ai"
    ? { header: "ai-tab-header", content: "ai-tab-content", btnClass: "ai-tab-btn",
        paneClass: "ai-tab-pane", show: showAiTab, home: "ai-device" }
    : { header: "tab-header", content: "tab-content", btnClass: "tab-button",
        paneClass: "tab-pane", show: showTab, home: "device" };
}

// The Compare To combo is inert until a tab actually has a file behind it (the
// live tab has nothing to compare — take a snapshot first).
function enableComparePicker(tabId) {
  const sel = paneOf(tabId)?.querySelector(".compare-select");
  if (!sel) return;
  sel.disabled = false;
  sel.title = "Compare this result with another file";
}

function sourcesForTab(tabId) {
  const cmp = compareStateByTabId[tabId];
  if (cmp) return cmp.sources;
  const src = fileTabSources[tabId];
  return src ? [src] : [];
}

// Toolbar combo: pick where the other result comes from.
async function handleCompareSelect(select) {
  const choice = select.value;
  select.value = "";  // snap back to the "Compare To…" label
  if (!choice) return;

  const tabId = tabIdFromNode(select);
  const base = tabId ? sourcesForTab(tabId) : [];
  if (!base.length) {
    return alert("Open a saved or on-device log first, then choose Compare To.");
  }

  const next = choice === "device"
    ? await pickDeviceFile(base[0].app, (base.find(b => b.kind === "device") || {}).device)
    : await pickLocalCompareFile();
  if (!next) return;  // cancelled

  // From a comparison this appends another column; from a single log it starts one.
  // Payloads already loaded are handed over so nothing is re-read from disk.
  const cmp = compareStateByTabId[tabId];
  const cached = cmp ? cmp.data.slice() : [fileTabPayloads[tabId] || null];
  const built = await openCompareTab([...base, next], cached);
  // Adding a column grows the same comparison, so retire the tab it grew out of
  // (only once the new one is up, in case the added log fails to load).
  if (built && cmp && built !== tabId) removeCompareTab(tabId);
}

// --- side B pickers ---

let _localComparePick = null;

async function pickLocalCompareFile() {
  const picked = await browseLocalFiles("Compare with a local file", [".csv"]);
  if (picked === LOCAL_BROWSE_NATIVE) return pickNativeCompareFile();
  if (!picked) return null;
  try {
    const data = await stageLocalFile(picked);
    if (data.status !== "ok") {
      alert(`Load failed: ${data.message || "error"}`);
      return null;
    }
    return { app: data.app, kind: "saved", path: data.name, label: data.name };
  } catch (err) {
    console.error("Compare load failed:", err);
    alert("Load failed.");
    return null;
  }
}

function pickNativeCompareFile() {
  const input = document.getElementById("compare-file");
  if (!input) return Promise.resolve(null);
  return new Promise(resolve => {
    _localComparePick = resolve;
    input.value = "";  // allow re-picking the same file
    input.click();
  });
}

// Upload the browsed file and hand back a source descriptor (app detected server-side).
async function handleCompareFileInput(input) {
  const resolve = _localComparePick;
  _localComparePick = null;
  const file = input.files && input.files[0];
  input.value = "";
  if (!resolve) return;
  if (!file) return resolve(null);
  try {
    const fd = new FormData();
    fd.append("file", file);
    const res = await fetch(`/api/vcat_monitor/upload_session?session=${session_token}`, {
      method: "POST", body: fd,
    });
    const data = await res.json();
    if (data.status !== "ok") {
      alert(`Load failed: ${data.message || "error"}`);
      return resolve(null);
    }
    resolve({ app: data.app, kind: "saved", path: data.name, label: data.name });
  } catch (err) {
    console.error("Compare load failed:", err);
    alert("Load failed.");
    resolve(null);
  }
}

let _deviceComparePick = null;

// Display name for a device id: the iOS device name, or the ADB serial.
function deviceLabel(deviceId) {
  if (!deviceId) return "";
  return isIosDevice(deviceId) ? iosDevices[deviceId].name : deviceId;
}

// Modal list of a device's test-result CSVs for the given app. A dropdown at the
// top picks which connected device to browse, so a log can be compared against
// one from another device (an Android run against an iOS one, say). Starts on
// the device the tab's own log came from, else the one selected in the header.
async function pickDeviceFile(app, preferredDevice) {
  const devices = [...(document.getElementById("device")?.options || [])]
    .map(o => ({ id: o.value, label: o.textContent }));
  if (!devices.length) {
    alert("No device connected — use “Browse local file…” instead.");
    return null;
  }
  const current = document.getElementById("device")?.value;
  const initial = [preferredDevice, current].find(id => id && devices.some(d => d.id === id))
    || devices[0].id;

  const modal = document.getElementById("compare-picker-modal");
  const body = document.getElementById("compare-picker-body");
  const header = document.querySelector("#compare-picker-modal thead tr");
  const picker = document.getElementById("compare-picker-device");

  return new Promise(resolve => {
    const finish = (val) => {
      _deviceComparePick = null;
      modal.style.display = "none";
      resolve(val);
    };
    _deviceComparePick = finish;

    const message = (text, color = "#aaa") => {
      body.innerHTML = "";
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 3;
      td.style.color = color;
      td.textContent = text;
      tr.appendChild(td);
      body.appendChild(tr);
    };

    // Each device switch bumps this, so a slow listing for a device the user has
    // already moved off can't overwrite the one they're looking at now.
    let generation = 0;

    async function showDevice(deviceId) {
      const mine = ++generation;
      message("Loading…");

      const root = await getAppRoot(deviceId, app);
      if (mine !== generation) return;
      if (!root) return message(`No ${appLabel(app)} data found on ${deviceLabel(deviceId)}.`);

      const resultsDir = `${root}/test_results`;
      let files = [];
      try {
        const path = `${resultsDir}/*.csv`;
        const res = await fetch(
          `/api/device/test_results_files?session=${session_token}&device=${encodeURIComponent(deviceId)}` +
          `&path=${encodeURIComponent(path)}`);
        if (res.ok) files = await res.json();  // backend sorts newest-first
      } catch (err) {
        console.error("Compare: device file list failed:", err);
      }
      // Same summary the Test Results tab uses: picking which run to compare
      // against is exactly where a file name tells you least.
      const summary = await fetchTestSummary(deviceId, resultsDir);
      if (mine !== generation) return;
      if (!Array.isArray(files) || !files.length) {
        return message(`No ${appLabel(app)} test-result files on ${deviceLabel(deviceId)}.`);
      }

      const haveSummary = Object.keys(summary).length > 0;
      if (header) {
        header.innerHTML = haveSummary
          ? "<th>Run</th><th class='size-col'>Size</th>"
          : "<th>Name</th><th>Date</th><th class='size-col'>Size</th>";
      }

      body.innerHTML = "";
      files.forEach(f => {
        const tr = document.createElement("tr");
        const size = document.createElement("td");
        size.className = "size-col";
        size.textContent = fmtFileSize(f.size);

        const entry = haveSummary ? summary[f.filename] : null;
        if (haveSummary) {
          const run = document.createElement("td");
          // A log the summary doesn't cover still has to be pickable.
          run.textContent = entry ? summaryLine(entry) : f.filename;
          run.title = f.filename;
          tr.append(run, size);
        } else {
          const name = document.createElement("td");
          name.textContent = f.filename;
          const date = document.createElement("td");
          date.textContent = f.date || "";
          tr.append(name, date, size);
        }

        // The picked column keeps the file name as its label: that label becomes
        // the comparison tab's id and its column heading, where a 44-character
        // summary line would just be truncated. `device` travels with it so the
        // log is always re-read from the device it was picked on.
        tr.onclick = () => finish({
          app, kind: "device", path: f.path, label: f.filename, device: deviceId,
        });
        body.appendChild(tr);
      });
    }

    if (picker) {
      picker.innerHTML = "";
      devices.forEach(d => {
        const opt = document.createElement("option");
        opt.value = d.id;
        opt.textContent = d.label;
        picker.appendChild(opt);
      });
      picker.value = initial;
      picker.onchange = () => showDevice(picker.value);
    }

    modal.style.display = "block";
    showDevice(initial);
  });
}

function closeComparePicker() {
  const finish = _deviceComparePick;
  if (finish) finish(null);
  else document.getElementById("compare-picker-modal").style.display = "none";
}

// --- the comparison tab ---

// Size every visible comparison scroller to the rest of the viewport, so its
// sticky column headers pin and the pairs scroll under them.
function sizeCompareAreas() {
  document.querySelectorAll(".compare-scroll").forEach(el => {
    if (el.offsetParent === null) return;  // hidden tab — skip
    const top = el.getBoundingClientRect().top;
    el.style.height = `${Math.max(300, window.innerHeight - top - 15)}px`;
  });
}

function showCompareTab(host, tabId) {
  host.show(tabId);
  window.scrollTo(0, 0);  // the pairs scroll inside the pane, not with the page
  sizeCompareAreas();
}

function compareTabIdFor(sources) {
  const slug = src => src.label.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 24);
  return `cmp-${sources.map(slug).join("-vs-")}`;
}

// Two logs read as "a vs b"; more than that would overflow the tab strip.
function compareTabLabel(sources) {
  // A titled report is named by its title, which tells two tabs of the same logs apart.
  const title = reportTitles[reportTitleKey(sources)];
  if (title) return `⇄ ${title}`;
  if (sources.length === 2) return `⇄ ${sources[0].label} vs ${sources[1].label}`;
  return `⇄ ${sources[0].label} +${sources.length - 1} more`;
}

async function loadTelemetryFor(src) {
  // Device logs are read from the device they were picked on, which need not be
  // the one selected in the header (a comparison can span devices).
  const deviceId = src.device || document.getElementById("device")?.value || "";
  const url = src.kind === "saved"
    ? `/api/vcat_monitor/load_saved?session=${session_token}&app=${src.app}` +
      `&name=${encodeURIComponent(src.path)}`
    : `/api/vcat_monitor/telemetry_from_file?session=${session_token}&device=${deviceId}` +
      `&app=${src.app}&telemetry_file_path=${encodeURIComponent(src.path)}`;
  const data = await (await fetch(url)).json();
  if (data.status === "error" || !data.telemetry_data) {
    throw new Error(data.message || "no telemetry data in file");
  }
  return data;
}

function removeCompareTab(tabId) {
  const existed = !!document.getElementById(`${tabId}-tab`);
  const st = compareStateByTabId[tabId];
  (st ? [...st.sides, `${tabId}-combined`] : []).forEach(sideId => {
    Object.values(chartsByTabId[sideId] || {}).forEach(c => c && c.destroy && c.destroy());
    delete chartsByTabId[sideId];
  });
  delete compareStateByTabId[tabId];
  document.getElementById(`${tabId}-tab-btn`)?.remove();
  document.getElementById(`${tabId}-tab`)?.remove();
  openedFileTabs.delete(tabId);
  if (existed && !document.getElementById("device")?.options.length) showNoDeviceUI(true);
}

// Header row above each column, naming the file that column belongs to.
function compareColumnHead(src, side) {
  const head = document.createElement("div");
  head.className = "cmp-col-head";

  // The file name sits on its own line so the device block below it can ellipsise
  // per row rather than sharing one nowrap line with the name.
  const name = document.createElement("div");
  name.className = "cmp-col-name";
  const tag = document.createElement("span");
  tag.className = "cmp-col-tag";
  tag.textContent = side;
  name.append(tag, document.createTextNode(` ${src.label}`));

  // Filled once the payload lands — the header bar is built before the logs are
  // read, so which device a column came from isn't known yet.
  const device = document.createElement("div");
  device.className = "cmp-col-device";

  head.append(name, device);
  head.title = `${src.label} (${src.kind === "device" ? `on ${deviceLabel(src.device) || "device"}` : "local file"})`;
  return head;
}

// OS string for a run. iOS logs already write "iOS 27.0.1"; Android logs write
// "14 (32-bit)" or just "15", so prefix only the bare number.
function runOsLabel(info) {
  const os = String(info.os_version || info.android_version || "").trim();
  if (!os) return "";
  if (info.platform === "ios") return /^i(pad)?os/i.test(os) ? os : `iOS ${os}`;
  return /^android/i.test(os) ? os : `Android ${os}`;
}

// Which device a comparison column came from. Guessing it from the file name was
// the only option before, so this is spelled out in the pinned header instead.
function compareDeviceRows(info) {
  const shown = v => (v && String(v).trim()) || "—";
  const device = [info.manufacturer, info.model].filter(Boolean).join(" ");
  return [
    ["Device", shown(device)],
    ["SoC", shown(info.soc || info.soc_model)],
    ["OS", runOsLabel(info) || "—"],
  ];
}

function fillCompareDeviceHead(head, payload) {
  const box = head && head.querySelector(".cmp-col-device");
  if (!box) return;
  box.textContent = "";
  compareDeviceRows((payload && payload.run_info) || {}).forEach(([label, value]) => {
    const row = document.createElement("div");
    row.className = "cmp-dev-row";
    const l = document.createElement("span");
    l.className = "cmp-dev-label";
    l.textContent = label;
    const v = document.createElement("span");
    v.className = "cmp-dev-value";
    v.textContent = value;
    v.title = value;
    row.append(l, v);
    box.appendChild(row);
  });
}

function compareToolbar(tabId, sources) {
  const bar = document.createElement("div");
  bar.className = "telemetry-toolbar compare-toolbar";
  // The log file names used to head this bar; the tab button and the column
  // heads already name the logs, so the bar is just controls now.
  const right = document.createElement("div");

  right.appendChild(buildSaveAsMenu([
    ["html", "HTML Report", "A standalone interactive HTML file (no server or network needed to open it)",
     () => exportTabHtml(tabId)],
    ["pdf", "PDF Report", "The summary plus every chart, as a PDF", () => exportTabPdf(tabId)],
    ["pptx", "PowerPoint", "A slide deck: device & test details, results, then one slide per graph",
     () => exportTabPptx(tabId)],
    ["xlsx", "Spreadsheet", "Per-hour battery and temperature tables (.xlsx) for every log, ready to chart",
     () => exportTabSpreadsheet(tabId)],
    ["project", "Project", "Every log plus the title, labels and view, in one .vcatproj file " +
     "that Open Local File reopens", () => saveProject(tabId)],
  ]));

  // Side by side (each log's own charts, one column per log) or Combined (one
  // chart per metric, one line per log). The choice sticks across comparisons.
  const view = document.createElement("span");
  view.className = "cmp-view";
  [["side", "Side by side"], ["combined", "Combined"]].forEach(([mode, text]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.view = mode;
    b.textContent = text;
    b.onclick = () => setCompareView(tabId, mode);
    view.appendChild(b);
  });
  right.appendChild(view);

  const smooth = document.createElement("label");
  smooth.className = "cmp-align cmp-smooth";
  smooth.title = "Time window each combined line is averaged over. CPU frequency is " +
    "averaged as an RMS, so its curve is a running f_rms.";
  const smoothSel = document.createElement("select");
  smoothSel.className = "cmp-smooth-sel";
  COMBINED_SMOOTHING.forEach(([secs, text]) => {
    const opt = document.createElement("option");
    opt.value = String(secs);
    opt.textContent = text;
    smoothSel.appendChild(opt);
  });
  smoothSel.value = String(compareViewPref.smooth);
  smoothSel.onchange = () => {
    compareViewPref.smooth = Number(smoothSel.value);
    saveCompareViewPref();
    buildCombinedCharts(tabId);
  };
  smooth.append(document.createTextNode("Smoothing "), smoothSel);
  smooth.style.display = "none";
  right.appendChild(smooth);

  const align = document.createElement("label");
  align.className = "cmp-align";
  align.title = "Plot every column on one shared x/y range so magnitudes compare directly";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.className = "cmp-align-box";
  box.checked = true;
  box.onchange = () => {
    const st = compareStateByTabId[tabId];
    if (st) applyCompareAlignment(st.sides, box.checked);
  };
  align.append(box, document.createTextNode(" Align axes"));
  right.appendChild(align);

  const sel = document.createElement("select");
  sel.className = "compare-select";
  sel.title = "Add another log to this comparison";
  sel.onchange = () => handleCompareSelect(sel);
  [["", "⇄ Compare To…"], ["device", "Open file on device…"], ["local", "Browse local file…"]]
    .forEach(([value, text]) => {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = text;
      sel.appendChild(opt);
    });
  right.appendChild(sel);
  bar.append(right);
  return bar;
}

// A telemetry pane's markup, minus the bits that make no sense per-side inside a
// comparison (its own view-mode toolbar and Focus containers).
function buildCompareSide(staging, sideId, app) {
  const holder = document.createElement("div");
  holder.className = "cmp-side";
  holder.id = `${sideId}-tab`;
  staging.appendChild(holder);

  if (app === "vcat_ai") {
    setupAiTelemetryCanvas(sideId);
  } else {
    const clone = document.importNode(
      document.getElementById("telemetry-tab-template").content, true);
    clone.querySelectorAll("canvas[data-id]").forEach(c => {
      c.id = `${sideId}-${c.getAttribute("data-id")}`;
    });
    holder.appendChild(clone);
  }
  holder.querySelector(".telemetry-toolbar")?.remove();
  holder.querySelector(".tele-focus")?.remove();
  // Play/Stop act on the *live* device; a comparison is always historical.
  holder.querySelector(".player-controls")?.remove();
}

// Group every column's charts by title: one grid row per metric, one cell per log
// in column order. A log missing a metric gets a placeholder so the row stays aligned.
function interleaveCompareGrid(grid, sideIds) {
  const wrappersOf = sideId => {
    const holder = document.getElementById(`${sideId}-tab`);
    return holder
      ? [...holder.querySelectorAll(":scope > .dashboard-grid > .chart-wrapper")]
          .filter(w => w.style.display !== "none")
      : [];
  };
  const perSide = sideIds.map(wrappersOf);

  const titles = [];
  perSide.flat().forEach(w => {
    const t = wrapperTitle(w);
    if (!titles.includes(t)) titles.push(t);
  });

  titles.forEach(title => {
    perSide.forEach((list, i) => {
      const w = list.find(x => wrapperTitle(x) === title);
      if (w) {
        w.dataset.side = sideIds[i];
        grid.appendChild(w);
      } else {
        const empty = document.createElement("div");
        empty.className = "chart-wrapper cmp-empty";
        empty.textContent = `${title} — not recorded in this log`;
        grid.appendChild(empty);
      }
    });
  });
}

// Both the sticky header bar and the grid need the same track layout so the columns
// stay lined up, including while scrolled sideways.
function applyCompareColumns(elements, count) {
  const columns = `repeat(${count}, minmax(${COMPARE_MIN_COL_PX}px, 1fr))`;
  elements.forEach(el => el && (el.style.gridTemplateColumns = columns));
}

// The Temperature chart plots system-thermal status normalized against its own y
// max, so moving that max means rescaling the series with it.
function rescaleNormalized(dataset, newMax) {
  if (dataset.normMax === undefined || dataset.normMax === newMax) return;
  const factor = newMax / dataset.normMax;
  dataset.data = dataset.data.map(v => (typeof v === "number" ? v * factor : v));
  dataset.normMax = newMax;
}

// Align axes: give both sides of each metric pair one shared x and y range, so the
// two charts are read against the same ruler instead of each auto-fitting its own
// data. Off restores each chart's own scaling — worth having, because a shared axis
// squashes a short run into the timeline of a much longer one.
function applyCompareAlignment(sides, on) {
  const keys = [];
  sides.forEach(s => Object.keys(chartsByTabId[s] || {}).forEach(k => {
    if (!keys.includes(k)) keys.push(k);
  }));

  keys.forEach(key => {
    const pair = sides.map(s => (chartsByTabId[s] || {})[key]).filter(Boolean);
    if (pair.length < 2) return;

    // The shared range is read off the drawn axes, so any zoom comes off first
    // (it's reset anyway — the range it was a window into is about to change).
    pair.forEach(c => {
      if (c.$zoom?.lo != null) { clearChartZoom(c); c.update("none"); }
    });

    // Remember each chart's own scaling once, so the toggle is reversible.
    pair.forEach(c => {
      c._cmpOwnScale ||= {
        xMax: c.options.scales.x.max,
        yMax: c.options.scales.y.max,
        step: c.options.scales.x.ticks.stepSize,
        norm: c.data.datasets.map(d => d.normMax),
      };
    });

    if (on) {
      const xMax = Math.max(...pair.map(c => c.scales.x.max));
      const yMax = Math.max(...pair.map(c => c.scales.y.max));
      const step = computeStepSize(xMax);
      pair.forEach(c => {
        c.options.scales.x.min = 0;
        c.options.scales.x.max = xMax;
        c.options.scales.x.ticks.stepSize = step;
        if (Number.isFinite(yMax)) {
          c.data.datasets.forEach(d => rescaleNormalized(d, yMax));
          c.options.scales.y.max = yMax;
        }
      });
    } else {
      pair.forEach(c => {
        const own = c._cmpOwnScale;
        c.options.scales.x.max = own.xMax;
        c.options.scales.x.ticks.stepSize = own.step;
        c.options.scales.y.max = own.yMax;
        c.data.datasets.forEach((d, i) => {
          if (own.norm[i] !== undefined) rescaleNormalized(d, own.norm[i]);
        });
      });
    }
    pair.forEach(c => c.update("none"));
  });
}

// ---- Combined comparison view -------------------------------------------------
// Side by side shows each log's own charts; Combined puts every log on one chart
// per metric, one colour per log, like the spreadsheet does. Raw per-sample lines
// from several runs on one axis are unreadable for the noisy metrics (CPU clocks
// in particular jump between OPPs every sample), so those are smoothed over a
// time window. Level-like metrics (battery, thermal status) and counts (frame
// drops, shown as a running total) are drawn as recorded.
//
// CPU frequency is smoothed as an RMS, not a mean, so the curve is a running
// f_rms: each point is sqrt(time-weighted mean of f²) over the window, where f² is
// the mean square across the cluster's cores at that sample. Taken over the whole
// run that is exactly the f_rms in the caption, so the curve and the figure under
// it are the same measure at two time scales. Each log's f_rms is also drawn as a
// dashed level line in its colour.

const COMBINED_SMOOTHING = [
  [0, "Off"], [60, "1 min"], [300, "5 min"], [900, "15 min"], [1800, "30 min"],
];
// Smoothed curves are resampled to this many points; far more than the plot has
// pixels, and it keeps several 10-hour logs on one chart responsive.
const COMBINED_MAX_POINTS = 2000;
// Run colours, chosen to stay distinct from each other on the dark background.
const RUN_COLORS = ["#4f9dff", "#ff6b4f", "#3cd070", "#f5c518",
                    "#c77dff", "#46f0f0", "#ff8fc8", "#bcf60c"];

const compareViewPref = (() => {
  const def = { mode: "side", smooth: 300 };
  try {
    const saved = JSON.parse(localStorage.getItem("vcatCompareView") || "{}");
    return {
      mode: saved.mode === "combined" ? "combined" : "side",
      smooth: COMBINED_SMOOTHING.some(([v]) => v === saved.smooth) ? saved.smooth : def.smooth,
    };
  } catch (e) {
    return def;
  }
})();

function saveCompareViewPref() {
  try { localStorage.setItem("vcatCompareView", JSON.stringify(compareViewPref)); }
  catch (e) { /* private mode — the choice just won't persist */ }
}

function runColor(i) {
  return RUN_COLORS[i % RUN_COLORS.length];
}

// Time weight of each sample: half the gap to each neighbour, so unevenly spaced
// samples count for the time they actually stood for (same rule as f_rms).
function sampleWeights(xs) {
  const n = xs.length;
  if (n < 2) return xs.map(() => 1);
  return xs.map((t, i) => Math.max(0,
    i === 0 ? xs[1] - xs[0]
    : i === n - 1 ? xs[n - 1] - xs[n - 2]
    : (xs[i + 1] - xs[i - 1]) / 2));
}

// Centred moving average over `windowS` seconds of elapsed time, time-weighted.
// kind "rms" averages squares and roots the result. Returns [{x, y}] resampled to
// at most COMBINED_MAX_POINTS. windowS 0 returns the points untouched.
function smoothSeries(points, windowS, kind) {
  const pts = points.filter(p => typeof p.y === "number" && Number.isFinite(p.y));
  if (!windowS || pts.length < 3) return points;

  const xs = pts.map(p => p.x);
  const w = sampleWeights(xs);
  const v = pts.map(p => (kind === "rms" ? p.y * p.y : p.y));
  const half = windowS / 2;
  const n = pts.length;
  const stride = Math.max(1, Math.ceil(n / COMBINED_MAX_POINTS));

  const out = [];
  let lo = 0, hi = 0, num = 0, den = 0;  // window [lo, hi) as running sums
  for (let i = 0; i < n; i += stride) {
    while (hi < n && xs[hi] <= xs[i] + half) { num += w[hi] * v[hi]; den += w[hi]; hi++; }
    while (xs[lo] < xs[i] - half) { num -= w[lo] * v[lo]; den -= w[lo]; lo++; }
    if (den > 0) {
      const m = Math.max(0, num / den);  // guard float drift below zero
      out.push({ x: xs[i], y: kind === "rms" ? Math.sqrt(m) : m });
    }
    if (i + stride >= n && i !== n - 1) i = n - 1 - stride;  // always end on the last sample
  }
  return out;
}

// Per-sample cluster value for the combined frequency chart: the RMS across the
// cluster's cores, so a windowed RMS of it reproduces the cluster f_rms.
function clusterRmsPoints(freq, keys) {
  return freq.map(p => {
    let sq = 0, k = 0;
    keys.forEach(key => {
      const f = p.frequencies[key];
      if (typeof f === "number") { sq += f * f; k++; }
    });
    return { x: p.elapsed_time, y: k ? Math.sqrt(sq / k) : null };
  });
}

function clusterKeysOf(td, cluster) {
  const freq = (td && td.cpu_freq) || [];
  if (!freq.length) return { freq, keys: [] };
  const split = splitCoreKeys(coreKeysOf(freq), td.core_classes, freq);
  return { freq, keys: cluster === "small" ? split.small : split.large };
}

function pointsOf(series, fn) {
  return (series || []).map(p => ({ x: p.elapsed_time, y: fn(p) }));
}

function runningTotal(series, key) {
  let total = 0, seen = false;
  const out = (series || []).map(p => {
    if (typeof p[key] === "number") { total += p[key]; seen = true; }
    return { x: p.elapsed_time, y: total };
  });
  return seen ? out : [];
}

// One entry per combined chart. `points(td)` gives one log's [{x, y}] (empty if
// the log has no such data); `smooth` is how it is averaged when smoothing is on.
function combinedMetricDefs(data) {
  const anySmall = data.some(d => clusterKeysOf(d.telemetry_data, "small").keys.length);
  const freqDef = (cluster, title) => ({
    key: `freq-${cluster}`, title, yLabel: "CPU Frequency (MHz)", smooth: "rms", frms: cluster,
    points: td => {
      const { freq, keys } = clusterKeysOf(td, cluster);
      return keys.length ? clusterRmsPoints(freq, keys) : [];
    },
  });
  return [
    { key: "battery", title: "Battery Level (%)", yLabel: "Battery Level (%)", yMax: 100,
      points: td => pointsOf(td.battery, p => p.level) },
    { key: "batteryTemp", title: "Battery Temperature (°C)", yLabel: "Battery Temp (°C)",
      smooth: "mean", points: td => pointsOf(td.battery_temp, p => p.temp) },
    { key: "thermal", title: "System Thermal Status (0–5)", yLabel: "Thermal status",
      yMax: 5, stepped: true, points: td => pointsOf(td.system_thermal, p => p.status) },
    { key: "frameDrops", title: "Frame Drops (running total)", yLabel: "Dropped frames",
      points: td => runningTotal(td.frame_drops, "delta_framedrops") },
    { key: "keyframe", title: "Dropped to Keyframe (running total)", yLabel: "Keyframe resyncs",
      points: td => runningTotal(td.frame_drops, "dropped_to_keyframe") },
    freqDef("large", anySmall ? "CPU Frequency - Large Cores (MHz)" : "CPU Frequency (MHz)"),
    ...(anySmall ? [freqDef("small", "CPU Frequency - Small Cores (MHz)")] : []),
    { key: "cpu", title: "CPU Usage - Total (%)", yLabel: "CPU Usage (%)", smooth: "mean",
      points: td => pointsOf(td.cpu_usage, p => p.cpu ?? null) },
    { key: "gpu", title: "GPU Usage (%)", yLabel: "GPU (%)", smooth: "mean",
      points: td => pointsOf(td.gpu_usage, p => p.gpu ?? null) },
    { key: "inference", title: "Inference Time (ms)", yLabel: "Inference (ms)", smooth: "mean",
      points: td => pointsOf(td.infTimeNs, p => p.value_ns / 1e6) },
    { key: "frameProc", title: "Frame Processing Time (ms)", yLabel: "Frame proc (ms)",
      smooth: "mean", points: td => pointsOf(td.frameProcTime, p => p.value_ns / 1e6) },
    // Logged by every decoder (header 4001+), so it compares across decoder types.
    { key: "decoderProc", title: "Decoder Processing Time (ms)", yLabel: "Processing Time (ms)",
      smooth: "mean", points: td => pointsOf(td.decoder_times, p => nsToMs(p.proc_ns)) },
    { key: "appMemory", title: "App Memory (MB)", yLabel: "App Used (MB)", smooth: "mean",
      points: td => pointsOf(td.app_memory, p => p.used_kb / 1024) },
    { key: "sysMemory", title: "System Memory Used (MB)", yLabel: "System Used (MB)",
      smooth: "mean", points: td => pointsOf(td.system_memory, p => p.used_kb / 1024) },
  ];
}

// Tooltip mode for the combined charts: each log's sample nearest the cursor's
// time. Chart.js's "index" mode assumes every dataset shares one x array, which
// separate logs never do; "x" mode returns every point under a pixel column.
if (typeof Chart !== "undefined") {
  Chart.Interaction.modes.vcatPerRun = function (chart, e) {
    const pos = Chart.helpers.getRelativePosition(e, chart);
    const xScale = chart.scales.x;
    if (!xScale || pos.x < chart.chartArea.left || pos.x > chart.chartArea.right) return [];
    const t = xScale.getValueForPixel(pos.x);
    const slack = (xScale.max - xScale.min) / 100;
    const items = [];
    chart.data.datasets.forEach((ds, di) => {
      if (ds.refLine || !chart.isDatasetVisible(di)) return;
      const d = ds.data;
      if (!d.length || t < d[0].x - slack || t > d[d.length - 1].x + slack) return;
      let a = 0, b = d.length - 1;
      while (b - a > 1) {
        const m = (a + b) >> 1;
        if (d[m].x < t) a = m; else b = m;
      }
      const idx = Math.abs(d[a].x - t) <= Math.abs(d[b].x - t) ? a : b;
      if (typeof d[idx].y !== "number") return;
      const element = chart.getDatasetMeta(di).data[idx];
      if (element) items.push({ element, datasetIndex: di, index: idx });
    });
    return items;
  };
}

// ---- Run names --------------------------------------------------------------------
// Each run is named after its decoder by default (comparisonSeriesLabels). The
// name can be edited in the combined summary; an edit is kept per log (keyed by
// where the log came from), so it survives adding a column, reopening the same
// logs, and a page reload, and every legend and export picks it up.
const RUN_NAMES_KEY = "vcatRunNames";
const customRunNames = (() => {
  try { return JSON.parse(localStorage.getItem(RUN_NAMES_KEY) || "{}") || {}; }
  catch (e) { return {}; }
})();

function runNameKey(src) {
  return `${src.kind || ""}|${src.device || ""}|${src.path || src.label || ""}`;
}

function compareRunNames(sources, data) {
  const defaults = comparisonSeriesLabels(data);
  return defaults.map((d, i) => (sources[i] && customRunNames[runNameKey(sources[i])]) || d);
}

// An empty name reverts to the default.
function setCustomRunName(src, name) {
  const key = runNameKey(src);
  if (name) customRunNames[key] = name;
  else delete customRunNames[key];
  try { localStorage.setItem(RUN_NAMES_KEY, JSON.stringify(customRunNames)); }
  catch (e) { /* private mode — the name lasts for this page only */ }
}

// A comparison's report title, kept per set of logs (in any order) like the run
// names. No default: until one is set the view shows none and the charts keep
// their plain metric titles.
const REPORT_TITLES_KEY = "vcatReportTitles";
const reportTitles = (() => {
  try { return JSON.parse(localStorage.getItem(REPORT_TITLES_KEY) || "{}") || {}; }
  catch (e) { return {}; }
})();

function reportTitleKey(sources) {
  return sources.map(runNameKey).sort().join("||");
}

function reportTitleFor(tabId) {
  const st = compareStateByTabId[tabId];
  return st ? reportTitles[reportTitleKey(st.sources)] || "" : "";
}

function setReportTitle(sources, title) {
  const key = reportTitleKey(sources);
  if (title) reportTitles[key] = title;
  else delete reportTitles[key];
  try { localStorage.setItem(REPORT_TITLES_KEY, JSON.stringify(reportTitles)); }
  catch (e) { /* private mode — the title lasts for this page only */ }
}

// Edit report: the report title, then one name box per run. Saving rebuilds the combined
// view outright — summary, every chart and its legend, the f_rms captions — so
// nothing can be left showing an old name. A cleared box goes back to the default.
function editRunLabels(tabId) {
  const st = compareStateByTabId[tabId];
  if (!st || st.data.some(d => !d)) return;
  document.getElementById("run-labels-modal")?.remove();

  const defaults = comparisonSeriesLabels(st.data);
  const current = compareRunNames(st.sources, st.data);

  const overlay = document.createElement("div");
  overlay.id = "run-labels-modal";
  overlay.className = "modal-overlay";
  overlay.style.display = "block";
  const box = document.createElement("div");
  box.className = "modal-content run-labels-box";
  const title = document.createElement("div");
  title.className = "run-labels-title";
  title.textContent = "Edit report";
  box.appendChild(title);

  const section = (text) => {
    const el = document.createElement("div");
    el.className = "run-labels-section";
    el.textContent = text;
    box.appendChild(el);
  };
  section("Title");
  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.className = "run-labels-report-title";
  titleInput.value = reportTitleFor(tabId);
  titleInput.placeholder = "No title";
  titleInput.title = "Shown above the summary and in front of every chart title. Clear it for none.";
  box.appendChild(titleInput);
  section("Labels");

  const inputs = st.sources.map((src, i) => {
    const row = document.createElement("label");
    row.className = "run-labels-row";
    const swatch = document.createElement("span");
    swatch.className = "run-labels-swatch";
    swatch.style.background = runColor(i);
    const input = document.createElement("input");
    input.type = "text";
    input.value = current[i];
    input.placeholder = defaults[i];
    input.title = `${src.label}\nClear to use the default: ${defaults[i]}`;
    row.append(swatch, input);
    box.appendChild(row);
    return input;
  });

  const close = () => overlay.remove();
  const save = () => {
    setReportTitle(st.sources, titleInput.value.trim());
    st.sources.forEach((src, i) => {
      const name = inputs[i].value.trim();
      setCustomRunName(src, name === defaults[i] ? "" : name);
    });
    close();
    const tabLabel = document.querySelector(`#${CSS.escape(tabId)}-tab-btn .cmp-tab-label`);
    if (tabLabel) tabLabel.textContent = compareTabLabel(st.sources);
    buildCombinedCharts(tabId);
  };

  const buttons = document.createElement("div");
  buttons.className = "run-labels-buttons";
  const reset = document.createElement("button");
  reset.type = "button";
  reset.textContent = "Reset to defaults";
  reset.title = "Clear the title and restore the default labels";
  reset.onclick = () => {
    titleInput.value = "";
    inputs.forEach((inp, i) => { inp.value = defaults[i]; });
  };
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  cancel.onclick = close;
  const ok = document.createElement("button");
  ok.type = "button";
  ok.textContent = "Save";
  ok.onclick = save;
  const right = document.createElement("span");
  right.append(cancel, ok);
  buttons.append(reset, right);
  box.appendChild(buttons);

  box.onkeydown = (e) => {
    if (e.key === "Enter") save();
    else if (e.key === "Escape") close();
  };
  overlay.onclick = (e) => { if (e.target === overlay) close(); };
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  titleInput.focus();
  titleInput.select();
}

// f_rms per log, under the chart: one coloured entry per log, cluster total, then
// the floor (min clock), which the total hides.
function setCombinedFootnote(wrapper, entries) {
  let el = wrapper.querySelector(".chart-footnote");
  if (!entries.length) { el?.remove(); return; }
  if (!el) {
    el = document.createElement("div");
    el.className = "chart-footnote cmb-footnote";
    wrapper.insertBefore(el, wrapper.querySelector(".chart-zoom"));
  }
  el.innerHTML = "";
  el.appendChild(document.createTextNode("f_rms "));
  entries.forEach(({ run, name, color, rms }) => {
    const span = document.createElement("span");
    span.className = "cmb-rms";
    span.style.color = color;
    const floor = rms.min === null ? "" : ` (min ${Math.round(rms.min)})`;
    // Value kept apart from the name so a rename can rewrite just the name.
    span.dataset.run = String(run);
    span.dataset.value = `${Math.round(rms.total)}${floor}`;
    span.textContent = `${name} ${span.dataset.value}`;
    el.appendChild(span);
  });
}

function buildCombinedCharts(tabId) {
  const st = compareStateByTabId[tabId];
  const pane = paneOf(tabId);
  const grid = pane?.querySelector(".combined-grid");
  if (!st || !grid || st.data.some(d => !d)) return;

  const chartsId = `${tabId}-combined`;
  st.builtSmooth = compareViewPref.smooth;
  Object.values(chartsByTabId[chartsId] || {}).forEach(c => c && c.destroy && c.destroy());
  chartsByTabId[chartsId] = {};
  grid.innerHTML = "";

  grid.appendChild(buildCombinedSummary(tabId, st));

  const names = compareRunNames(st.sources, st.data);
  const reportTitle = reportTitleFor(tabId);
  const windowS = compareViewPref.smooth;
  const tds = st.data.map(d => d.telemetry_data || {});
  const spans = tds.map(td => Math.max(0, ...Object.values(td)
    .filter(Array.isArray)
    .map(a => (a.length && typeof a[a.length - 1]?.elapsed_time === "number"
      ? a[a.length - 1].elapsed_time : 0))));
  const xMax = Math.max(0, ...spans);

  combinedMetricDefs(st.data).forEach(def => {
    const perRun = tds.map(td => def.points(td));
    if (!perRun.some(pts => pts.some(p => typeof p.y === "number"))) return;

    const datasets = [];
    const rmsEntries = [];
    perRun.forEach((pts, i) => {
      if (!pts.length) return;
      const color = runColor(i);
      datasets.push({
        label: names[i],
        run: i,
        data: def.smooth ? smoothSeries(pts, windowS, def.smooth) : pts,
        borderColor: color, backgroundColor: color,
        borderWidth: 2, tension: 0, pointRadius: 0, stepped: !!def.stepped,
      });
      if (def.frms) {
        const { freq, keys } = clusterKeysOf(tds[i], def.frms);
        const rms = clusterFrequencyRms(freq, keys);
        if (rms) {
          rmsEntries.push({ run: i, name: names[i], color, rms });
          datasets.push({
            label: `${names[i]} f_rms`,
            run: i,
            refLine: true,
            data: [{ x: pts[0].x, y: rms.total }, { x: pts[pts.length - 1].x, y: rms.total }],
            borderColor: color, backgroundColor: color,
            borderWidth: 1.5, borderDash: [6, 4], pointRadius: 0,
          });
        }
      }
    });

    const wrapper = makeChartWrapper("", reportTitle ? `${reportTitle}: ${def.title}` : def.title);
    wrapper.classList.add("cmb-chart");
    const canvas = wrapper.querySelector("canvas");
    canvas.removeAttribute("data-id");
    grid.appendChild(wrapper);

    // Every log on the longest one's timeline; a soft max, as the per-log charts
    // use, so the ticks land on whole steps.
    const opts = chartOptions(def.yLabel, xMax, computeStepSize(xMax));
    if (def.yMax !== undefined) opts.scales.y.max = def.yMax;
    opts.interaction = { mode: "vcatPerRun", intersect: false };
    opts.plugins.legend.labels.filter = (item, chartData) =>
      !chartData.datasets[item.datasetIndex].refLine;
    // A log's legend entry hides its f_rms line along with its curve.
    opts.plugins.legend.onClick = (e, item, legend) => {
      const ch = legend.chart;
      const run = ch.data.datasets[item.datasetIndex].run;
      const show = !ch.isDatasetVisible(item.datasetIndex);
      ch.data.datasets.forEach((d, di) => { if (d.run === run) ch.setDatasetVisibility(di, show); });
      ch.update();
    };
    opts.plugins.tooltip.filter = item => !item.dataset.refLine;
    const title = opts.plugins.tooltip.callbacks.title;
    opts.plugins.tooltip.callbacks.title = items => title(items.slice(0, 1));

    chartsByTabId[chartsId][def.key] = new Chart(canvas.getContext("2d"), {
      type: "line", data: { datasets }, options: opts,
    });
    if (def.frms) setCombinedFootnote(wrapper, rmsEntries);
  });

  if (!grid.querySelector(".cmb-chart")) {
    grid.appendChild(document.createTextNode(
      "None of these logs recorded anything that can be charted together."));
  }
  const note = document.createElement("div");
  note.className = "cmb-note";
  note.textContent = windowS
    ? `Smoothed over a ${COMBINED_SMOOTHING.find(([v]) => v === windowS)[1]} window ` +
      "(battery, thermal status and frame drops are drawn as recorded). CPU frequency " +
      "is the RMS across the cluster's cores, smoothed as a running RMS; dashed lines " +
      "are each log's whole-run f_rms."
    : "Unsmoothed. CPU frequency is the RMS across the cluster's cores at each sample; " +
      "dashed lines are each log's whole-run f_rms.";
  grid.appendChild(note);
}

// ---- Combined view: run summary --------------------------------------------------
// One table above the combined charts: what each run was (device, codec, decoder,
// stream, test settings) and what it measured (battery, drops, heat, f_rms), one
// column per log in run colour. Rows where the runs differ are drawn bright and
// rows they share are dimmed, so the variable under test stands out.

function fmtBitrate(v) {
  const n = Number(v);
  if (!(n > 0)) return "—";  // logs write -1 when the stream didn't declare one
  return n >= 1e6 ? `${(n / 1e6).toFixed(2)} Mbps` : `${Math.round(n / 1e3)} kbps`;
}

function seriesValues(series, key) {
  return (series || []).map(p => p[key]).filter(v => typeof v === "number" && Number.isFinite(v));
}

function combinedSummaryRows(sources, data) {
  const dash = v => (v === undefined || v === null || v === "" || Number.isNaN(v) ? "—" : v);
  const tds = data.map(d => (d && d.telemetry_data) || {});
  const vids = data.map(d => ((d && d.test_details) || {}).currentTestVideo || {});
  const conds = data.map(d => (d && d.test_conditions) || {});
  const infos = data.map(d => (d && d.run_info) || {});
  const row = (field, fn) => [field, ...data.map((_, i) => dash(fn(i)))];

  // Deliberately short, and in this order: the device, the app build, the stream,
  // the decoder, then the test conditions. File names (video, log, playlist) are
  // left out — they are long, already in the tab title, and made the table
  // wider than a page.
  const test = [
    row("Device", i => [infos[i].manufacturer, infos[i].model].filter(Boolean).join(" ")),
    row("SoC", i => [infos[i].soc_manufacturer, infos[i].soc_model].filter(Boolean).join(" ")),
    row("OS", i => runOsLabel(infos[i])),
    row("vcat version", i => infos[i].vcat_version),
    row("Resolution", i => vids[i].resolution),
    row("Frame rate", i => (Number(vids[i].framerate) > 0
      ? `${Number(vids[i].framerate).toFixed(2)} fps` : "")),
    row("Bitrate", i => fmtBitrate(vids[i].bitrate)),
    row("Decoder", i => vids[i].videoDecoder),
    row("Decoder threads", i => (conds[i].threads > 0 ? conds[i].threads : "")),
    row("Screen brightness", i => (conds[i].screenBrightness > 0 ? conds[i].screenBrightness : "")),
  ];

  const span = td => Math.max(0, ...Object.values(td).filter(Array.isArray)
    .map(a => (typeof a.at?.(-1)?.elapsed_time === "number" ? a.at(-1).elapsed_time : 0)));
  const rms = (i, cluster) => {
    const { freq, keys } = clusterKeysOf(tds[i], cluster);
    const r = clusterFrequencyRms(freq, keys);
    return r ? `${Math.round(r.total)} MHz` : "";
  };
  const anySmall = tds.some(td => clusterKeysOf(td, "small").keys.length);

  const results = [
    row("Battery", i => {
      const b = seriesValues(tds[i].battery, "level");
      return b.length ? `${b[0]}% → ${b.at(-1)}%` : "";
    }),
    row("Battery drain", i => {
      const b = seriesValues(tds[i].battery, "level");
      const hours = span(tds[i]) / HOUR_S;
      return b.length > 1 && hours > 0 ? `${((b[0] - b.at(-1)) / hours).toFixed(1)} %/h` : "";
    }),
    row("Frame drops", i => {
      const d = seriesValues(tds[i].frame_drops, "delta_framedrops");
      return d.length ? d.reduce((a, b) => a + b, 0) : "";
    }),
    row("Dropped to keyframe", i => {
      const d = seriesValues(tds[i].frame_drops, "dropped_to_keyframe");
      return d.length ? d.reduce((a, b) => a + b, 0) : "";
    }),
    row("Peak battery temp", i => {
      const t = seriesValues(tds[i].battery_temp, "temp");
      return t.length ? `${Math.max(...t).toFixed(1)} °C` : "";
    }),
    row("Peak thermal status", i => {
      const t = seriesValues(tds[i].system_thermal, "status");
      return t.length ? `${Math.max(...t)} / 5` : "";
    }),
    row(anySmall ? "f_rms large cores" : "f_rms", i => rms(i, "large")),
    ...(anySmall ? [row("f_rms small cores", i => rms(i, "small"))] : []),
  ];
  // Drop result rows no log has anything for (vcat-ai has no frame drops, older
  // logs no keyframe count) rather than showing a row of dashes. The test rows
  // always show, so every summary reads the same.
  const filled = r => r.slice(1).some(v => v !== "—");
  return { test, results: results.filter(filled) };
}

function buildCombinedSummary(tabId, st) {
  const names = compareRunNames(st.sources, st.data);
  const { test, results } = combinedSummaryRows(st.sources, st.data);

  const card = document.createElement("div");
  card.className = "cmb-summary";
  const reportTitle = reportTitleFor(tabId);
  if (reportTitle) {
    const h = document.createElement("div");
    h.className = "cmb-report-title";
    h.textContent = reportTitle;
    card.appendChild(h);
  }
  const table = document.createElement("table");

  // The corner cell, left of the run names, holds the one Edit report button.
  const head = document.createElement("tr");
  const corner = document.createElement("th");
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "cmb-edit";
  edit.textContent = "✎ Edit report";
  edit.title = "Set the report title and rename the runs — used in every chart and export";
  edit.onclick = () => editRunLabels(tabId);
  corner.appendChild(edit);
  head.appendChild(corner);
  names.forEach((name, i) => {
    const th = document.createElement("th");
    th.style.color = runColor(i);
    th.className = "cmb-name";
    th.textContent = name;
    head.appendChild(th);
  });
  table.appendChild(head);

  const section = (title, rows) => {
    if (!rows.length) return;
    const tr = document.createElement("tr");
    tr.className = "cmb-summary-section";
    const td = document.createElement("td");
    td.colSpan = names.length + 1;
    td.textContent = title;
    tr.appendChild(td);
    table.appendChild(tr);
    rows.forEach(([field, ...values]) => {
      const r = document.createElement("tr");
      if (new Set(values.map(String)).size === 1) r.className = "cmb-same";
      const th = document.createElement("th");
      th.textContent = field;
      r.appendChild(th);
      values.forEach(v => {
        const c = document.createElement("td");
        c.textContent = String(v);
        c.title = String(v);
        r.appendChild(c);
      });
      table.appendChild(r);
    });
  };
  section("Test", test);
  section("Results", results);

  card.appendChild(table);
  return card;
}

// Switch a comparison between its side-by-side columns and the combined charts.
function setCompareView(tabId, mode) {
  const pane = paneOf(tabId);
  const st = compareStateByTabId[tabId];
  if (!pane || !st) return;
  st.view = mode;
  compareViewPref.mode = mode;
  saveCompareViewPref();

  const combined = mode === "combined";
  const sideScroll = pane.querySelector(".compare-scroll:not(.compare-combined)");
  const combinedScroll = pane.querySelector(".compare-combined");
  if (sideScroll) sideScroll.style.display = combined ? "none" : "";
  if (combinedScroll) combinedScroll.style.display = combined ? "" : "none";
  pane.querySelectorAll(".cmp-view button").forEach(b =>
    b.classList.toggle("active", b.dataset.view === mode));
  pane.querySelector(".cmp-smooth")?.style.setProperty("display", combined ? "" : "none");
  pane.querySelector(".cmp-align:not(.cmp-smooth)")?.style
    .setProperty("display", combined ? "none" : "");
  const smoothSel = pane.querySelector(".cmp-smooth-sel");
  if (smoothSel) smoothSel.value = String(compareViewPref.smooth);

  sizeCompareAreas();
  updateExportButtons(tabId);
  if (combined) {
    const built = Object.keys(chartsByTabId[`${tabId}-combined`] || {}).length;
    if (!built || st.builtSmooth !== compareViewPref.smooth) {
      buildCombinedCharts(tabId);
    }
    resizeTabCharts(`${tabId}-combined`);
  } else {
    st.sides.forEach(resizeTabCharts);
  }
}

// `sources` is one descriptor per column (two or more); `cached` supplies already
// loaded payloads positionally so adding a column does not re-read the others.
// `newTab`: open alongside any tab already showing the same logs (opening files
// or a project) instead of rebuilding it in place (adding a log to a comparison).
async function openCompareTab(sources, cached = [], { newTab = false } = {}) {
  const app = sources[0].app;
  const odd = sources.find(s => s.app !== app);
  if (odd) {
    return alert(
      `Can't compare a ${appLabel(app)} log with a ${appLabel(odd.app)} log — ` +
      `they record different metrics.`);
  }
  const host = tabHost(app);
  let tabId = compareTabIdFor(sources);
  if (newTab) {
    const base = tabId;
    for (let k = 2; document.getElementById(`${tabId}-tab`); k++) tabId = `${base}-${k}`;
  }
  const sides = sources.map((_, i) => `${tabId}-${sideTag(i)}`);

  removeCompareTab(tabId);  // re-opening the same set rebuilds it

  const btn = document.createElement("button");
  btn.id = `${tabId}-tab-btn`;
  btn.className = host.btnClass;
  btn.title = sources.map(s => s.label).join("  vs  ");
  const label = document.createElement("span");
  label.className = "cmp-tab-label";
  label.textContent = compareTabLabel(sources);
  btn.appendChild(label);
  const close = document.createElement("span");
  close.textContent = " ✖";
  close.style.marginLeft = "8px";
  close.style.color = "#ccc";
  close.style.cursor = "pointer";
  close.onclick = (e) => {
    e.stopPropagation();
    closeTabFromButton(btn, () => {
      removeCompareTab(tabId);
      host.show(host.home);
    });
  };
  btn.appendChild(close);
  btn.onclick = () => showCompareTab(host, tabId);
  document.getElementById(host.header).appendChild(btn);

  const pane = document.createElement("div");
  pane.id = `${tabId}-tab`;
  pane.className = `${host.paneClass} compare-pane`;
  pane.style.display = "none";
  pane.appendChild(compareToolbar(tabId, sources));

  // The pairs scroll inside the pane rather than with the page: `html, body {
  // overflow-y: auto }` means a sticky header in the document flow never pins, and
  // an inner scroller also keeps the toolbar and column names in place.
  const scroller = document.createElement("div");
  scroller.className = "compare-scroll";

  // Column headers sit in their own sticky bar rather than in the grid's first
  // row: a sticky grid *item* is confined to its own row and scrolls away with it.
  const heads = document.createElement("div");
  heads.className = "compare-heads";
  sources.forEach((src, i) => heads.appendChild(compareColumnHead(src, sideTag(i))));
  scroller.appendChild(heads);

  const grid = document.createElement("div");
  grid.className = "compare-grid";
  scroller.appendChild(grid);
  // Columns get a floor width so more than about three logs scroll sideways
  // rather than squeezing every chart into an unreadable sliver.
  applyCompareColumns([heads, grid], sources.length);
  pane.appendChild(scroller);

  // Combined view: one chart per metric, every log on it. Built on first use.
  const combined = document.createElement("div");
  combined.className = "compare-scroll compare-combined";
  combined.style.display = "none";
  const combinedGrid = document.createElement("div");
  combinedGrid.className = "combined-grid";
  combined.appendChild(combinedGrid);
  pane.appendChild(combined);

  // Charts are built here first (off-screen but laid out, so canvases get a real
  // size) and then moved into the shared grid.
  const staging = document.createElement("div");
  staging.className = "cmp-staging";
  pane.appendChild(staging);

  document.getElementById(host.content).appendChild(pane);
  openedFileTabs.add(tabId);
  compareStateByTabId[tabId] = { sources, sides, data: sources.map(() => null) };
  showNoDeviceUI(false);
  ensureAppTab(app);   // the app's panel must be the visible one, otherwise the
  showAppTab(app);     // canvases are laid out at zero width and draw nothing
  showCompareTab(host, tabId);

  sides.forEach(sideId => buildCompareSide(staging, sideId, app));

  let loaded;
  try {
    loaded = await Promise.all(
      sources.map((src, i) => cached[i] || loadTelemetryFor(src)));
  } catch (err) {
    removeCompareTab(tabId);
    host.show(host.home);
    alert(`Could not build the comparison:\n\n${err.message || err}`);
    return null;
  }

  compareStateByTabId[tabId].data = loaded;
  [...heads.children].forEach((head, i) => fillCompareDeviceHead(head, loaded[i]));
  sides.forEach((sideId, i) => renderFileTelemetry(sideId, app, loaded[i], { comparison: true }));
  interleaveCompareGrid(grid, sides);
  staging.remove();
  sizeCompareAreas();
  sides.forEach(resizeTabCharts);
  applyCompareAlignment(sides, true);
  setCompareView(tabId, compareViewPref.mode);

  updateExportButtons(tabId);
  return tabId;
}


// ---- Standalone HTML export ---------------------------------------------------
// A self-contained file: stylesheet, Chart.js and the series are all inlined, so
// it opens from disk with no server and no network and still behaves like the
// comparison panel — real canvases with hover, legend toggling and zoom, not a
// picture of them. Works for a single log as well as a comparison; the layout is
// the same one row per metric, one column per log.

// The projects behind an exported report: the benchmark that produced the logs,
// and this tool that rendered them. A report travels away from here, so it should
// say where it came from and who owns the marks.
// vcat-ai is deliberately named but not linked — it is not public yet, and its
// presence in a report is the only trace of it.
const VCAT_D_URL = "https://github.com/Video-Codec-Acid-Test-VCAT/vcat-d";
const VCAT_WEB_URL = "https://github.com/Video-Codec-Acid-Test-VCAT-Web/vcat-web";
const RONCATECH_URL = "https://roncatech.com";

// Points kept per series. Far more than any screen can resolve, and ~0.8 MB of
// JSON per log against ~14 MB for every raw sample.
const HTML_EXPORT_POINTS = 1500;

// Pick which sample indices survive. Every series on a chart shares one x axis,
// so one index set is chosen for all of them: per bucket, keep where the summed
// (normalised) series is at its highest and lowest. That holds on to spikes and
// troughs, which plain every-nth striding would walk straight past.
function decimateIndices(datasets, length, target) {
  if (length <= target) return null;           // null = keep everything

  const ranges = datasets.map(ds => {
    const nums = ds.data.filter(v => typeof v === "number");
    const lo = nums.length ? Math.min(...nums) : 0;
    const hi = nums.length ? Math.max(...nums) : 1;
    return { lo, span: hi - lo || 1 };
  });
  const signal = i => datasets.reduce((acc, ds, d) => {
    const v = ds.data[i];
    return acc + (typeof v === "number" ? (v - ranges[d].lo) / ranges[d].span : 0);
  }, 0);

  const buckets = Math.max(1, Math.floor(target / 2));
  const size = length / buckets;
  const keep = new Set([0, length - 1]);
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor(b * size);
    const to = Math.min(length, Math.floor((b + 1) * size));
    if (to <= from) continue;
    let minI = from, maxI = from, minV = Infinity, maxV = -Infinity;
    for (let i = from; i < to; i++) {
      const v = signal(i);
      if (v < minV) { minV = v; minI = i; }
      if (v > maxV) { maxV = v; maxI = i; }
    }
    keep.add(minI);
    keep.add(maxI);
  }
  return [...keep].sort((a, b) => a - b);
}

// Lift a live Chart instance into plain JSON — whatever is on screen is what gets
// written, so the export can't drift from the panel as the charts change.
function serializeChart(chart) {
  if (!chart || !chart.data) return null;
  const datasets = chart.data.datasets || [];
  const labels = chart.data.labels || [];
  const idx = decimateIndices(datasets, labels.length, HTML_EXPORT_POINTS);
  const pick = arr => (idx ? idx.map(i => arr[i]) : arr.slice());

  // Axis settings come off the live chart too, so the export inherits the same
  // tick spacing and 0-100 clamping. The tick/tooltip *callbacks* can't survive
  // JSON, so only their inputs travel and the export reinstates the functions.
  const x = chart.options?.scales?.x || {};
  const y = chart.options?.scales?.y || {};

  // The f_rms caption lives in the DOM beside the canvas, not in the chart
  // config, so it has to be read off the wrapper to survive into the export.
  const wrapper = chart.canvas && chart.canvas.closest(".chart-wrapper");
  const footnote = (wrapper && wrapper.querySelector(".chart-footnote")
    ? wrapper.querySelector(".chart-footnote").textContent : "") || "";

  return {
    footnote,
    labels: pick(labels),
    kept: idx ? idx.length : labels.length,
    total: labels.length,
    datasets: datasets.map(ds => ({
      label: ds.label,
      data: pick(ds.data || []),
      borderColor: ds.borderColor,
      backgroundColor: ds.backgroundColor,
      borderWidth: ds.borderWidth ?? 2,
      tension: ds.tension ?? 0.1,
      pointRadius: ds.pointRadius ?? 0,
    })),
    yTitle: y.title?.text || "",
    xTitle: x.title?.text || "",
    xMin: x.min ?? 0,
    xSuggestedMax: x.suggestedMax ?? null,
    xStepSize: x.ticks?.stepSize ?? null,
    yMax: y.max ?? null,
    yBeginAtZero: y.beginAtZero !== false,
  };
}

function htmlEscape(v) {
  return String(v ?? "").replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

// </script> inside embedded JSON would end the script element early.
function jsonForScript(value) {
  return JSON.stringify(value).replace(/<\//g, "<\\/");
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

async function exportTabHtml(tabId) {
  const ctx = exportContextFor(tabId);
  if (!ctx || ctx.data.some(d => !d)) return;
  const { sources, sides, data, comparison } = ctx;

  // Same title-per-chart-key mapping the PDF uses, so both exports agree on
  // which metric a row is and in what order the rows run.
  const titleByKey = {};
  paneOf(tabId)?.querySelectorAll(".chart-wrapper:not(.cmb-chart)").forEach(w => {
    const h3 = w.querySelector("h3");
    const canvas = w.querySelector("canvas");
    if (!h3 || !canvas) return;
    const key = canvas.id.replace(/^.*-/, "");
    if (!titleByKey[key]) titleByKey[key] = h3.textContent.trim();
  });

  // Rows follow the order the charts are laid out on screen — the template's
  // grid is the single definition of that order, so the report and the panel
  // can't drift apart. Anything charted but absent from this pane's DOM is
  // appended rather than dropped.
  const keys = Object.keys(titleByKey);
  sides.forEach(sd => Object.keys(chartsByTabId[sd] || {}).forEach(k => {
    if (!keys.includes(k)) keys.push(k);
  }));
  if (!keys.length) return alert("Nothing to export — no charts have rendered yet.");

  const labels = compareRunNames(sources, data);
  const columns = sources.map((src, i) => ({
    tag: sideTag(i),
    label: src.label,
    series: labels[i],
    device: compareDeviceRows((data[i] && data[i].run_info) || {}),
  }));

  const rows = keys.map(key => ({
    title: titleByKey[key] || key,
    charts: sides.map(sd => serializeChart((chartsByTabId[sd] || {})[key])),
  }));

  let css, chartLib;
  try {
    [css, chartLib] = await Promise.all([
      fetchText("/static/style.css"),
      fetchText("/static/vendor/chart.umd.min.js"),
    ]);
  } catch (err) {
    return alert(`Could not read the files the export inlines:\n\n${err.message}`);
  }

  const kept = rows.reduce((a, r) => a + r.charts.reduce((b, c) => b + (c ? c.kept : 0), 0), 0);
  const total = rows.reduce((a, r) => a + r.charts.reduce((b, c) => b + (c ? c.total : 0), 0), 0);
  const title = comparison
    ? `VCAT comparison — ${sources.map(s => s.label).join(" vs ")}`
    : `VCAT results — ${sources[0].label}`;

  const stem = reportFilenameStem(ctx.app, data);
  const opts = await promptExportOptions(stem, "html", reportTitleFor(tabId));
  if (!opts) return;
  const { filename, title: reportTitle } = opts;

  const details = data.map(exportTestDetailsCell);
  const html = buildExportHtml({ title, columns, rows, details, css, chartLib,
                                 kept, total, app: ctx.app, reportTitle });
  downloadBlob(new Blob([html], { type: "text/html;charset=utf-8" }), filename);
}

// The Test Details panel for one column, rebuilt as static markup. It reuses the
// panel's own classes so the inlined stylesheet renders it identically — readonly
// inputs and all — rather than approximating it with a different layout.
function exportTestDetailsCell(payload) {
  const td = (payload && payload.test_details) || {};
  const v = td.currentTestVideo || {};
  const clock = ((payload && payload.test_conditions) || {}).audioClock;

  const field = (cls, value) =>
    `<input class="${cls}" readonly value="${htmlEscape(value ?? "")}" />`;
  const line = (label, cls, value) =>
    `<div style="display:flex;gap:8px;margin-bottom:6px;">` +
    `<label>${htmlEscape(label)}:</label> ${field(cls, value)}</div>`;
  const vrow = (label, cls, value) =>
    `<div class="test-video-row"><label>${htmlEscape(label)}:</label>${field(cls, value)}</div>`;

  const fps = (typeof v.framerate === "number" && v.framerate > 0)
    ? v.framerate.toFixed(1) : "";

  return `<div class="chart-wrapper" style="background:black;color:white;">
      <div class="test-details-top">
        <h3>Test Details</h3>
        ${line("State", "test-state", td.testState)}
        ${line("Start Time", "test-start-time", td.startTime)}
        ${line("Playlist", "test-playlist", getFileName(td.playlist || ""))}
        ${clock === true || clock === false
            ? line("Audio Clock", "test-audio-clock", clock ? "Yes" : "No")
            : ""}
        <fieldset class="current-test-video">
          <legend>Current Test Video</legend>
          <div class="test-video-list">
            ${vrow("Start", "current-start-time", v.startTime)}
            ${vrow("File", "test-file", getFileName(v.fileName || ""))}
            ${vrow("Codec", "test-codec", v.videoCodec)}
            ${vrow("Decoder", "test-decoder", v.videoDecoder)}
            ${vrow("Resolution", "test-resolution", v.resolution)}
            ${vrow("Mime Type", "test-mimetype", v.mimeType)}
            ${vrow("Bitrate", "test-bitrate", v.bitrate)}
            ${vrow("Frame Rate", "test-framerate", fps)}
          </div>
        </fieldset>
      </div>
    </div>`;
}

// Assemble the document. The panel's own stylesheet is inlined and reused, so the
// export inherits the real look rather than a hand-rolled imitation; a short
// override block replaces the parts that assume the live app shell.
function buildExportHtml({ title, columns, rows, details, css, chartLib, kept, total, app, reportTitle }) {
  const cols = columns.length;
  const headCells = columns.map(c => `
      <div class="cmp-col-head">
        <div class="cmp-col-name"><span class="cmp-col-tag">${htmlEscape(c.tag)}</span> ${htmlEscape(c.label)}</div>
        <div class="cmp-col-device">
          ${c.device.map(([k, v]) => `<div class="cmp-dev-row"><span class="cmp-dev-label">${htmlEscape(k)}</span><span class="cmp-dev-value">${htmlEscape(v)}</span></div>`).join("")}
          <div class="cmp-dev-row"><span class="cmp-dev-label">Run</span><span class="cmp-dev-value">${htmlEscape(c.series)}</span></div>
        </div>
      </div>`).join("");

  const cells = [...(details || [])];
  rows.forEach(row => row.charts.forEach(chart => { if (chart) chart.metric = row.title; }));
  rows.forEach((row, r) => row.charts.forEach((chart, c) => {
    const caption = chart && chart.footnote
      ? `<div class="chart-footnote">${htmlEscape(chart.footnote)}</div>` : "";
    const heading = reportTitle ? "" : `<h3>${htmlEscape(row.title)}</h3>`;
    cells.push(chart
      ? `<div class="chart-wrapper">${heading}<canvas id="ch-${r}-${c}"></canvas>${caption}</div>`
      : `<div class="chart-wrapper cmp-empty">${htmlEscape(row.title)} — not recorded in this log</div>`);
  }));

  const payload = rows.map(row => row.charts);
  const pct = total ? Math.round((kept / total) * 100) : 100;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${htmlEscape(title)}</title>
<style>${css}</style>
<style>
  /* The app shell is gone, so the scroller sizes to the viewport instead of
     being measured by sizeCompareAreas(). */
  body { margin: 0; background: #111; color: #eee;
         font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  .export-head { padding: 14px 18px 8px; border-bottom: 1px solid #444; }
  .export-head h1 { margin: 0 0 4px; font-size: 17px; }
  .export-head .credits { margin-bottom: 2px; font-size: 13px; color: #ccc; }
  .export-head .trademark { margin-bottom: 4px; font-size: 11px; color: #777; }
  .export-head a { color: #0a7; text-decoration: none; }
  .export-head a:hover { text-decoration: underline; }
  .export-head .sub { color: #888; font-size: 12px; }
  .compare-scroll { height: auto; overflow: visible; padding-bottom: 30px; }
  .compare-heads { grid-template-columns: repeat(${cols}, minmax(420px, 1fr)); }
  .compare-grid { display: grid; gap: 10px; padding: 10px;
                  grid-template-columns: repeat(${cols}, minmax(420px, 1fr)); }
  .chart-wrapper { background: #1b1b1b; border-radius: 8px; padding: 10px;
                   height: auto; display: flex; flex-direction: column; }
  .chart-wrapper h3 { margin: 0 0 8px; font-size: 14px; color: #ddd; }
  .chart-wrapper canvas { width: 100% !important; height: 260px !important; }
  /* Test Details is a form, not a chart — let it size to its content. */
  .test-details-top { font-size: 13px; }
  .test-details-top h3 { margin: 0 0 8px; font-size: 14px; color: #ddd; }
  .test-details-top input { background: #111; color: #eee; border: 1px solid #444;
                            border-radius: 4px; padding: 2px 6px; }
  .cmp-empty { display: flex; align-items: center; justify-content: center;
               min-height: 120px; }
</style>
</head><body>
<div class="export-head">
  <h1>${htmlEscape(reportTitle || title)}</h1>
  ${reportTitle ? `<div class="sub">${htmlEscape(title)}</div>` : ""}
  <div class="credits">
    Benchmarks run using ${app === "vcat_ai"
      ? "<strong>vcat-ai</strong>"
      : `<a href="${VCAT_D_URL}" target="_blank" rel="noopener noreferrer">vcat-d\u2122</a>`} —
    report generated using
    <a href="${VCAT_WEB_URL}" target="_blank" rel="noopener noreferrer">vcat-web\u2122</a>
  </div>
  <div class="trademark">
    ${app === "vcat_ai" ? "vcat-web\u2122 is a trademark" : "vcat-d\u2122 and vcat-web\u2122 are trademarks"}
    of <a href="${RONCATECH_URL}" target="_blank" rel="noopener noreferrer">RoncaTech LLC</a>
  </div>
  <div class="sub">Exported ${htmlEscape(new Date().toLocaleString())} —
    ${pct}% of samples retained (${kept.toLocaleString()} of ${total.toLocaleString()} points).
    Hover for exact values; click a legend entry to hide a series.</div>
</div>
<div class="compare-scroll">
  <div class="compare-heads">${headCells}</div>
  <div class="compare-grid">${cells.join("")}</div>
</div>
<script>${chartLib}</script>
<script>
const ROWS = ${jsonForScript(payload)};
const REPORT_TITLE = ${jsonForScript(reportTitle || "")};

// Same formatters the panel uses, restated here because a tick callback is a
// function and can't be carried across in JSON.
function fmtClock(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n)) return "";
  const totalMs = Math.round(Math.abs(n) * 1000);
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const sec = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  const pad = (v, w) => String(v).padStart(w, "0");
  return (n < 0 ? "-" : "") + h + ":" + pad(m, 2) + ":" + pad(sec, 2) + "." + pad(ms, 3);
}
function fmtRaw(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

ROWS.forEach((row, r) => row.forEach((spec, c) => {
  if (!spec) return;
  const el = document.getElementById("ch-" + r + "-" + c);
  if (!el) return;
  new Chart(el, {
    type: "line",
    data: { labels: spec.labels, datasets: spec.datasets },
    options: {
      responsive: true, maintainAspectRatio: false,
      elements: { point: { radius: 0 } },
      interaction: { mode: "index", intersect: false },
      plugins: {
        title: REPORT_TITLE
          ? { display: true, text: REPORT_TITLE, color: "#eee",
              font: { size: 14, weight: "bold" } }
          : { display: false },
        subtitle: REPORT_TITLE && spec.metric
          ? { display: true, text: spec.metric, color: "#aaa",
              font: { size: 12 }, padding: { bottom: 6 } }
          : { display: false },
        legend: { position: "bottom", labels: { color: "#ddd", boxWidth: 12, padding: 10 } },
        tooltip: { callbacks: { title: items => {
          if (!items || !items.length) return "";
          const it = items[0];
          const x = (it.parsed && typeof it.parsed.x === "number") ? it.parsed.x : Number(it.label);
          if (!Number.isFinite(x)) return it.label == null ? "" : it.label;
          return fmtRaw(x) + " (" + fmtClock(x) + ")";
        } } },
        zoom: false,
      },
      scales: {
        x: {
          type: "linear",
          min: spec.xMin,
          suggestedMax: spec.xSuggestedMax == null ? undefined : spec.xSuggestedMax,
          title: { display: !!spec.xTitle, text: spec.xTitle, color: "#aaa" },
          grid: { color: "#333" },
          ticks: {
            color: "#aaa",
            stepSize: spec.xStepSize == null ? undefined : spec.xStepSize,
            // Elapsed seconds as hh:mm, matching the panel's axis.
            callback: v => {
              const h = Math.floor(v / 3600);
              const m = Math.floor((v % 3600) / 60);
              return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
            },
          },
        },
        y: {
          beginAtZero: spec.yBeginAtZero,
          max: spec.yMax == null ? undefined : spec.yMax,
          title: { display: !!spec.yTitle, text: spec.yTitle, color: "#aaa" },
          grid: { color: "#333" },
          ticks: { color: "#aaa", precision: 0 },
        },
      },
    },
  });
}));
<\/script>
</body></html>`;
}

// Name a report after what was compared: the distinct codecs plus a timestamp.
// Naming it after the decoders ran long fast — "vcat-damo266d-alivvc-bbcfbc8-dirty"
// is one run — and several of those joined by _vs_ made the name unusable.
// Timestamp is YYMMDD_HHMMSS; no colons, which are illegal in a file name on
// Windows and shown as "/" by the macOS Finder.
function reportFilenameStem(app, payloads) {
  const codecs = [];
  payloads.forEach(d => {
    const v = ((d && d.test_details) || {}).currentTestVideo || {};
    // codecLabel strips the "video/" prefix and uppercases, so a log recording
    // "video/av02" and one recording "AV1" come out in the same shape.
    const c = codecLabel(v.videoCodec).replace(/[^A-Za-z0-9.-]/g, "");
    if (c && !codecs.includes(c)) codecs.push(c);
  });

  const t = new Date();
  const pad = v => String(v).padStart(2, "0");
  const stamp = `${pad(t.getFullYear() % 100)}${pad(t.getMonth() + 1)}${pad(t.getDate())}` +
                `_${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}`;
  const prefix = app === "vcat_ai" ? "vcatai_report" : "vcatd_report";

  return [prefix, ...(codecs.length ? codecs : ["unknown"]), stamp].join("_");
}

// Keep a download's name a bare file name: it can't choose a directory, and
// these characters are illegal on Windows (and confusing elsewhere).
function sanitizeFilename(answer, suggested, ext) {
  let name = (String(answer || "").trim() || suggested)
    .replace(/^.*[\\/]/, "")
    .replace(/[<>:"|?*\x00-\x1f]/g, "_");
  if (!name.toLowerCase().endsWith(`.${ext}`)) name += `.${ext}`;
  return name;
}

let _exportOptionsResolve = null;

// Ask how to save: file name, plus a report title that heads every graph. Resolves
// to null when cancelled, so the caller abandons the export rather than writing
// something that wasn't asked for. Built as a dialog rather than a prompt() so
// further options have somewhere to go.
function promptExportOptions(defaultStem, ext, defaultTitle = "") {
  const suggested = `${defaultStem}.${ext}`;
  const modal = document.getElementById("export-options-modal");
  const nameField = document.getElementById("export-filename");
  const titleField = document.getElementById("export-title");

  // No dialog in the page (an older cached index.html) — fall back rather than
  // leaving the user with a button that does nothing.
  if (!modal || !nameField || !titleField) {
    const answer = window.prompt(`Save ${ext.toUpperCase()} as:`, suggested);
    return Promise.resolve(
      answer === null ? null
        : { filename: sanitizeFilename(answer, suggested, ext), title: "" });
  }

  const heading = document.getElementById("export-options-heading");
  if (heading) heading.textContent = `Save ${ext.toUpperCase()} report`;
  nameField.value = suggested;
  titleField.value = defaultTitle;

  return new Promise(resolve => {
    _exportOptionsResolve = (value) => {
      _exportOptionsResolve = null;
      modal.style.display = "none";
      document.removeEventListener("keydown", onKey);
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === "Escape") _exportOptionsResolve(null);
      if (e.key === "Enter" && e.target.tagName === "INPUT") confirmExportOptions();
    };
    document.addEventListener("keydown", onKey);

    modal.style.display = "block";
    nameField.focus();
    // Select the name but not the extension, so typing a new name keeps ".xlsx"
    // (or ".html"/".pdf") rather than replacing it.
    nameField.setSelectionRange(0, defaultStem.length);
    modal._ext = ext;
    modal._suggested = suggested;
  });
}

function confirmExportOptions() {
  if (!_exportOptionsResolve) return;
  const modal = document.getElementById("export-options-modal");
  const title = (document.getElementById("export-title").value || "").trim();
  _exportOptionsResolve({
    filename: sanitizeFilename(
      document.getElementById("export-filename").value, modal._suggested, modal._ext),
    title,
  });
}

function closeExportOptions() {
  if (_exportOptionsResolve) _exportOptionsResolve(null);
  else {
    const modal = document.getElementById("export-options-modal");
    if (modal) modal.style.display = "none";
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoked on a later turn of the loop; revoking immediately can cancel the
  // download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---- Save a comparison as a PDF ----------------------------------------------
// The pages mirror the on-screen layout: a header identifying both runs, then one
// row per metric with A left and B right. Charts are exported straight from the
// live canvases, so what you compared is exactly what lands in the file (including
// the shared axes when "Align axes" is on).

// Floor width for a comparison column; past ~3 logs the grid scrolls sideways
// instead of squeezing every chart down to an unreadable sliver.
const COMPARE_MIN_COL_PX = 420;

const PDF_DARK = "#1b1b1b";   // matches .chart-wrapper — canvases are transparent
const PDF_INK = "#111111";
const PDF_MUTED = "#666666";

// Chart bitmaps dominate the file size, so they are re-rasterised before embedding:
// capped at PDF_IMG_WIDTH (a canvas on a retina screen has a 2x backing store, which
// otherwise doubles the PDF for no visible gain) and written as JPEG. A cell is
// ~386pt wide, so 900px is still ~170 DPI in print.
const PDF_IMG_WIDTH = 900;
const PDF_JPEG_QUALITY = 0.82;

// Labels can be long once disambiguated, so filenames get a trimmed version.
function exportStem(payloads) {
  const clean = v => String(v || "")
    .replace(/\.csv$/i, "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, 14)
    .replace(/_+$/, "");
  const stem = comparisonSeriesLabels(payloads).map(clean).join("_vs_");
  return stem.length > 80 ? `${payloads.length}_logs_${stem.slice(0, 60)}` : stem;
}

function pdfFileName(sources, payloads) {
  const kind = sources.length > 1 ? "compare" : "report";
  return `${kind}_${exportStem(payloads)}.pdf`;
}

// Chart.js canvases are transparent with light strokes, so the dark card colour is
// painted in behind them — both to stay legible on a white page and because JPEG
// has no alpha channel.
function pdfChartImage(chart) {
  const src = chart.canvas;
  const scale = Math.min(1, PDF_IMG_WIDTH / (src.width || PDF_IMG_WIDTH));
  const w = Math.max(1, Math.round(src.width * scale));
  const h = Math.max(1, Math.round(src.height * scale));
  const off = document.createElement("canvas");
  off.width = w;
  off.height = h;
  const ctx = off.getContext("2d");
  ctx.fillStyle = PDF_DARK;
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(src, 0, 0, w, h);
  return off.toDataURL("image/jpeg", PDF_JPEG_QUALITY);
}

// Park the tooltip on each chart's final sample before rasterising, so the PDF
// carries the end-of-run numbers (and the elapsed time they belong to) instead of
// leaving them to be read off the axes. Returns false if there is nothing to show.
function pdfActivateFinalTooltip(chart) {
  const elements = chart.data.datasets
    .map((ds, datasetIndex) => ({
      datasetIndex,
      index: ((ds && ds.data) || []).length - 1,
    }))
    .filter(e => e.index >= 0 && chart.isDatasetVisible(e.datasetIndex));
  if (!elements.length) return false;

  // Anchor the caret on the first series' last point; Chart.js keeps the box inside
  // the canvas from there.
  const meta = chart.getDatasetMeta(elements[0].datasetIndex);
  const point = meta && meta.data ? meta.data[elements[0].index] : null;
  chart.tooltip.setActiveElements(elements, {
    x: point ? point.x : chart.chartArea.right,
    y: point ? point.y : chart.chartArea.top,
  });
  chart.update("none");
  return true;
}

function pdfClearTooltip(chart) {
  chart.tooltip.setActiveElements([], { x: 0, y: 0 });
  chart.update("none");
}

// `finalTooltip` false skips the end-of-run tooltip: on a combined chart the
// logs end at different times, so one tooltip can't honestly label them all.
function pdfDrawChart(doc, chart, x, y, w, h, { finalTooltip = true } = {}) {
  doc.setFillColor(PDF_DARK);
  doc.roundedRect(x, y, w, h, 4, 4, "F");
  let activated = false;
  try {
    activated = finalTooltip && pdfActivateFinalTooltip(chart);
    doc.addImage(pdfChartImage(chart), "JPEG", x + 4, y + 4, w - 8, h - 8, undefined, "FAST");
  } catch (err) {
    console.error("chart -> image failed:", err);
    doc.setTextColor(PDF_MUTED);
    doc.setFontSize(9);
    doc.text("chart unavailable", x + 10, y + h / 2);
  } finally {
    // Never leave a stuck tooltip on the chart the user is looking at.
    if (activated) {
      try { pdfClearTooltip(chart); } catch (e) { console.error("tooltip reset failed:", e); }
    }
  }
}

// ---- PDF of the combined view ----------------------------------------------------
// Page 1 is the run summary (the table above the combined charts); then the
// combined charts two to a row, each with its f_rms line underneath. One chart
// holds every log, so unlike the side-by-side PDF there is no limit on how many
// logs it can carry.
function exportCombinedPdf(tabId) {
  const st = compareStateByTabId[tabId];
  const jsPDFCtor = window.jspdf && window.jspdf.jsPDF;
  if (!st || st.data.some(d => !d)) return;
  if (!jsPDFCtor) {
    return alert("PDF export needs the jsPDF library, which failed to load.\n" +
                 "Check the network connection and reload the page.");
  }
  const charts = chartsByTabId[`${tabId}-combined`] || {};
  const keys = Object.keys(charts);
  if (!keys.length) return alert("Nothing to export — the combined charts haven't rendered yet.");

  const { sources, data } = st;
  const names = compareRunNames(sources, data);
  const { test, results } = combinedSummaryRows(sources, data);
  const doc = new jsPDFCtor({ orientation: "landscape", unit: "pt", format: "a4", compress: true });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 28;
  const gap = 14;
  const n = sources.length;

  // --- page 1: summary ---
  doc.setFont("helvetica", "bold");
  doc.setFontSize(15);
  doc.setTextColor(PDF_INK);
  doc.text(reportTitleFor(tabId) || "VCAT result comparison", margin, margin + 6);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(PDF_MUTED);
  doc.text(`Generated ${new Date().toLocaleString()}`, margin, margin + 22);

  const labelW = 96;
  const colW = (pageW - margin * 2 - labelW) / n;
  const colX = i => margin + labelW + i * colW;
  const lineH = 13;
  let y = margin + 54;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(9.5);
  names.forEach((name, i) => {
    // A swatch in the run's chart colour stands in for a column letter.
    doc.setFillColor(runColor(i));
    doc.roundedRect(colX(i), y - 9, 10, 10, 2, 2, "F");
    doc.setTextColor(PDF_INK);
    doc.text(doc.splitTextToSize(name, colW - 22)[0], colX(i) + 15, y);
  });
  y += 8;
  doc.setDrawColor("#bbbbbb");
  doc.line(margin, y, pageW - margin, y);
  y += 4;

  const section = (title, rows) => {
    if (!rows.length) return;
    y += 14;
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(PDF_MUTED);
    doc.text(title.toUpperCase(), margin, y);
    rows.forEach(([field, ...values]) => {
      y += lineH;
      const same = new Set(values.map(String)).size === 1;
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(PDF_MUTED);
      doc.text(field, margin, y);
      // Values the runs share are muted, differences in full ink — as on screen.
      doc.setFont("helvetica", same ? "normal" : "bold");
      doc.setTextColor(same ? PDF_MUTED : PDF_INK);
      // jsPDF's built-in fonts are WinAnsi only; "→" has no glyph there.
      values.forEach((v, i) => doc.text(
        doc.splitTextToSize(String(v).replace(/→/g, "->"), colW - 6)[0], colX(i), y));
    });
    y += 4;
  };
  section("Test", test);
  section("Results", results);

  // --- charts, two per row, as many rows as fit a page ---
  const cellW = (pageW - margin * 2 - gap) / 2;
  const titleH = 16;
  // The f_rms caption carries every run's name, so it can need several lines;
  // lay each one out once to find the tallest and size every cell to fit it.
  const FOOT_LINE = 11;
  const footLayout = (wrapper) => {
    const parts = [...(wrapper?.querySelectorAll(".cmb-rms") || [])];
    if (!parts.length) return [];
    doc.setFontSize(8.5);
    doc.setFont("helvetica", "normal");
    const lead = doc.getTextWidth("f_rms") + 10;
    doc.setFont("helvetica", "bold");
    let fx = lead, line = 0;
    return parts.map(p => {
      const w = doc.getTextWidth(p.textContent);
      if (fx > lead && fx + w > cellW) { fx = lead; line++; }
      const at = { text: p.textContent, color: p.style.color || PDF_INK, dx: fx, line };
      fx += w + 12;
      return at;
    });
  };
  const footLines = Math.max(1, ...keys.map(k => {
    const lay = footLayout(charts[k].canvas.closest(".chart-wrapper"));
    return lay.length ? lay[lay.length - 1].line + 1 : 1;
  }));
  const footH = 4 + footLines * FOOT_LINE;
  const first = charts[keys[0]].canvas;
  const aspect = first.height && first.width ? first.height / first.width : 0.6;
  const imgH = Math.min(cellW * aspect, (pageH - margin * 2 - gap) / 2 - titleH - footH);
  const cellH = titleH + imgH + footH;
  const perRow = 2;
  const rowsPerPage = Math.max(1, Math.floor((pageH - margin * 2 + gap) / (cellH + gap)));
  const perPage = perRow * rowsPerPage;

  keys.forEach((key, idx) => {
    if (idx % perPage === 0) doc.addPage();
    const slot = idx % perPage;
    const x = margin + (slot % perRow) * (cellW + gap);
    const top = margin + Math.floor(slot / perRow) * (cellH + gap);
    const chart = charts[key];
    const wrapper = chart.canvas.closest(".chart-wrapper");

    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.setTextColor(PDF_INK);
    // Titles now carry the report title too; keep each inside its own cell.
    doc.text(doc.splitTextToSize(wrapper?.querySelector("h3")?.textContent.trim() || key, cellW)[0],
             x, top + 11);
    pdfDrawChart(doc, chart, x, top + titleH, cellW, imgH, { finalTooltip: false });

    // The f_rms caption is DOM beside the canvas, so it is drawn here in run colours.
    const lay = footLayout(wrapper);
    if (lay.length) {
      const fy = top + titleH + imgH + 10;
      doc.setFontSize(8.5);
      doc.setFont("helvetica", "normal");
      doc.setTextColor(PDF_MUTED);
      doc.text("f_rms", x, fy);
      doc.setFont("helvetica", "bold");
      lay.forEach(e => {
        doc.setTextColor(e.color);
        doc.text(e.text, x + e.dx, fy + e.line * FOOT_LINE);
      });
    }
  });

  const note = paneOf(tabId)?.querySelector(".cmb-note")?.textContent || "";
  const footer = names.join("   |   ");
  const pages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(PDF_MUTED);
    if (i === 1 && note) {
      doc.text(doc.splitTextToSize(note, pageW - margin * 2), margin, pageH - 40);
    }
    doc.text(doc.splitTextToSize(footer, pageW - margin * 2 - 40)[0], margin, pageH - 12);
    doc.text(`${i} / ${pages}`, pageW - margin - 24, pageH - 12);
  }

  doc.save(pdfFileName(sources, data));
}

// ---- PowerPoint export ----------------------------------------------------------
// A deck for presenting a result: the device & test details as a table slide, the
// results as a second table slide, then one slide per graph. Built in the browser
// with PptxGenJS, loaded on first use (like jsPDF it comes from a pinned CDN
// version), so it costs nothing until someone saves a deck.
//
// Graphs are the charts on screen — the Combined charts in Combined view, each
// metric's per-log charts side by side otherwise — redrawn at 3× resolution so they
// stay sharp full-screen. Tables are real PowerPoint tables, so they can be edited.
const PPTX_URL = "https://cdn.jsdelivr.net/npm/pptxgenjs@3.12.0/dist/pptxgen.bundle.js";
const PPTX_SCALE = 3;
const PPTX_W = 13.333;  // LAYOUT_WIDE, inches
const PPTX_H = 7.5;

const _scriptLoads = {};
function loadScriptOnce(url) {
  _scriptLoads[url] ||= new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = url;
    el.onload = resolve;
    el.onerror = () => { delete _scriptLoads[url]; reject(new Error(`could not load ${url}`)); };
    document.head.appendChild(el);
  });
  return _scriptLoads[url];
}

// A chart as a PNG on the dark card colour, re-rendered at PPTX_SCALE × its
// on-screen pixel density, then put back exactly as it was.
function pptxChartImage(chart) {
  const prev = chart.options.devicePixelRatio;
  chart.options.devicePixelRatio = PPTX_SCALE;
  chart.resize();
  try {
    const src = chart.canvas;
    const off = document.createElement("canvas");
    off.width = src.width;
    off.height = src.height;
    const ctx = off.getContext("2d");
    ctx.fillStyle = PDF_DARK;
    ctx.fillRect(0, 0, off.width, off.height);
    ctx.drawImage(src, 0, 0);
    return { data: off.toDataURL("image/png"), aspect: src.height / src.width };
  } finally {
    if (prev === undefined) delete chart.options.devicePixelRatio;
    else chart.options.devicePixelRatio = prev;
    chart.resize();
  }
}

// The caption under a chart: per-run f_rms in run colours (combined) or the
// plain footnote text (a single log's chart).
function pptxCaptionRuns(chart) {
  const wrapper = chart.canvas.closest(".chart-wrapper");
  const parts = [...(wrapper?.querySelectorAll(".cmb-rms") || [])];
  if (parts.length) {
    return [{ text: "f_rms   ", options: { color: "666666" } },
      ...parts.map(p => ({
        text: `${p.textContent}     `,
        options: { color: rgbToHex(p.style.color) || "111111", bold: true },
      }))];
  }
  const foot = wrapper?.querySelector(".chart-footnote")?.textContent;
  return foot ? [{ text: foot, options: { color: "666666" } }] : null;
}

// "rgb(79, 157, 255)" or "#4f9dff" -> "4F9DFF" (PptxGenJS wants bare hex).
function rgbToHex(color) {
  const c = String(color || "").trim();
  if (c.startsWith("#")) return c.slice(1).toUpperCase();
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c);
  return m ? m.slice(1, 4).map(v => Number(v).toString(16).padStart(2, "0")).join("").toUpperCase() : "";
}

function pptxSlideTitle(slide, text, sub) {
  slide.addText(text, {
    x: 0.4, y: 0.25, w: PPTX_W - 0.8, h: 0.6, fontSize: 24, bold: true, color: "111111",
    fontFace: "Helvetica", fit: "shrink",
  });
  if (sub) {
    slide.addText(sub, {
      x: 0.4, y: 0.82, w: PPTX_W - 0.8, h: 0.35, fontSize: 13, color: "666666", fontFace: "Helvetica",
    });
  }
}

// One table slide: header row of run names in run colours, then the rows; values
// the runs share are grey, differences in bold ink — as in the on-screen summary.
function pptxTableSlide(pptx, title, sub, names, rows) {
  const slide = pptx.addSlide();
  pptxSlideTitle(slide, title, sub);
  const n = names.length;
  const labelW = 2.4;
  const colW = (PPTX_W - 0.8 - labelW) / n;
  const head = [{ text: "", options: {} }, ...names.map((name, i) => ({
    text: name,
    options: { bold: true, color: rgbToHex(runColor(i)), fontSize: 14 },
  }))];
  const body = rows.map(([field, ...values]) => {
    const same = n > 1 && new Set(values.map(String)).size === 1;
    return [
      { text: field, options: { color: "0A7A5A" } },
      ...values.map(v => ({
        text: String(v),
        options: { color: same ? "888888" : "111111", bold: !same && n > 1 },
      })),
    ];
  });
  slide.addTable([head, ...body], {
    x: 0.4, y: 1.3, w: PPTX_W - 0.8, colW: [labelW, ...names.map(() => colW)],
    fontSize: 13, fontFace: "Helvetica", valign: "middle",
    border: { type: "solid", pt: 0.5, color: "DDDDDD" },
    rowH: 0.36, autoPage: false,
  });
}

// One slide per graph. Each entry: {title, charts: [chart, ...]} — one chart, or a
// metric's per-log charts in a row (side by side), each labelled by its run.
function pptxChartSlides(pptx, graphs, names) {
  graphs.forEach(({ title, charts }) => {
    const slide = pptx.addSlide();
    pptxSlideTitle(slide, title);
    const top = 1.0;
    const gap = 0.2;
    const avail = PPTX_H - top - 0.55;      // leave room for the caption
    const cols = charts.length;
    const cellW = (PPTX_W - 0.8 - gap * (cols - 1)) / cols;
    charts.forEach((chart, i) => {
      if (!chart) return;
      const img = pptxChartImage(chart);
      const labelH = cols > 1 ? 0.35 : 0;
      let w = cellW, h = cellW * img.aspect;
      if (h > avail - labelH) { h = avail - labelH; w = h / img.aspect; }
      const x = 0.4 + i * (cellW + gap) + (cellW - w) / 2;
      if (cols > 1) {
        slide.addText(names[i] || "", {
          x: 0.4 + i * (cellW + gap), y: top, w: cellW, h: labelH,
          fontSize: 14, bold: true, color: rgbToHex(runColor(i)), fontFace: "Helvetica",
        });
      }
      slide.addImage({ data: img.data, x, y: top + labelH, w, h });
      const caption = pptxCaptionRuns(chart);
      if (caption) {
        slide.addText(caption, {
          x: 0.4 + i * (cellW + gap), y: top + labelH + h + 0.05, w: cellW, h: 0.4,
          fontSize: 12, fontFace: "Helvetica", fit: "shrink",
        });
      }
    });
  });
}

async function exportTabPptx(tabId) {
  const ctx = exportContextFor(tabId);
  if (!ctx || ctx.data.some(d => !d)) return;
  const { sources, sides, data } = ctx;
  const st = compareStateByTabId[tabId];
  const names = compareRunNames(sources, data);

  // Graphs as they are laid out on screen.
  let graphs;
  if (st?.view === "combined") {
    graphs = Object.values(chartsByTabId[`${tabId}-combined`] || {}).map(chart => ({
      title: chart.canvas.closest(".chart-wrapper")?.querySelector("h3")?.textContent.trim() || "",
      charts: [chart],
    }));
  } else {
    const keys = [];
    sides.forEach(sd => Object.keys(chartsByTabId[sd] || {}).forEach(k => {
      if (!keys.includes(k)) keys.push(k);
    }));
    const title = reportTitleFor(tabId);
    graphs = keys.map(key => {
      const charts = sides.map(sd => chartsByTabId[sd]?.[key] || null);
      const first = charts.find(Boolean);
      const metric = first?.canvas.closest(".chart-wrapper")?.querySelector("h3")?.textContent.trim() || key;
      return { title: title ? `${title}: ${metric}` : metric, charts };
    }).filter(g => g.charts.some(Boolean));
  }
  if (!graphs.length) return alert("Nothing to export — no charts have rendered yet.");

  const opts = await promptExportOptions(reportFilenameStem(ctx.app, data), "pptx", reportTitleFor(tabId));
  if (!opts) return;
  const { filename, title } = opts;

  try {
    await loadScriptOnce(PPTX_URL);
  } catch (err) {
    console.error(err);
    return alert("PowerPoint export needs the PptxGenJS library, which failed to load.\n" +
                 "Check the network connection and try again.");
  }

  const pptx = new window.PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.title = title || "VCAT results";

  const heading = title || (sources.length > 1 ? "VCAT result comparison" : "VCAT result");
  const { test, results } = combinedSummaryRows(sources, data);
  pptxTableSlide(pptx, heading, "Device & test details", names, test);
  if (results.length) pptxTableSlide(pptx, heading, "Results", names, results);
  pptxChartSlides(pptx, graphs, names);

  try {
    const blob = await pptx.write({ outputType: "blob" });
    downloadBlob(blob, filename);
  } catch (err) {
    console.error("PowerPoint export failed:", err);
    alert("PowerPoint export failed.");
  }
}

function exportTabPdf(tabId) {
  // A comparison showing its combined view saves that view.
  if (compareStateByTabId[tabId]?.view === "combined") return exportCombinedPdf(tabId);
  const ctx = exportContextFor(tabId);
  if (!ctx) return;
  if (ctx.sources.length > PDF_MAX_COLUMNS) {
    return alert(
      `A PDF lays the logs out side by side, so it is limited to ${PDF_MAX_COLUMNS}. ` +
      `This comparison has ${ctx.sources.length} — switch to Combined, or save a Spreadsheet.`);
  }
  const jsPDFCtor = window.jspdf && window.jspdf.jsPDF;
  if (!jsPDFCtor) {
    return alert("PDF export needs the jsPDF library, which failed to load.\n" +
                 "Check the network connection and reload the page.");
  }

  const { sources, sides, data } = ctx;
  // compress: true -> FlateDecode on the page streams (jsPDF writes them raw otherwise).
  const doc = new jsPDFCtor({
    orientation: "landscape", unit: "pt", format: "a4", compress: true,
  });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 28;
  const gap = 14;
  const cols = sides.length;
  const colW = (pageW - margin * 2 - gap * (cols - 1)) / cols;

  // --- cover: what is being compared ---
  doc.setFont("helvetica", "bold");
  doc.setFontSize(15);
  doc.setTextColor(PDF_INK);
  doc.text(cols > 1 ? "VCAT result comparison" : "VCAT result", margin, margin + 6);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(PDF_MUTED);
  doc.text(`Generated ${new Date().toLocaleString()}`, margin, margin + 22);

  // One row per field, one column per run: reads the same as the spreadsheet block
  // and keeps working when there are more than two logs.
  const labelW = 78;
  const fieldColW = (pageW - margin * 2 - labelW - gap * (cols - 1)) / cols;
  let headY = margin + 48;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  sources.forEach((src, i) => {
    const x = margin + labelW + i * (fieldColW + gap);
    doc.setFillColor("#0aa77a");
    doc.roundedRect(x, headY - 11, 16, 14, 3, 3, "F");
    doc.setTextColor("#ffffff");
    doc.text(sideTag(i), x + 5, headY - 1);
    doc.setTextColor(PDF_INK);
    doc.text(doc.splitTextToSize(src.label, fieldColW - 22)[0], x + 22, headY - 1);
  });

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  let fieldY = headY + 18;
  runFieldRows(sources, data).forEach(([field, ...values]) => {
    doc.setTextColor(PDF_MUTED);
    doc.text(field, margin, fieldY);
    doc.setTextColor(PDF_INK);
    values.forEach((v, i) => {
      const x = margin + labelW + i * (fieldColW + gap);
      doc.text(doc.splitTextToSize(String(v), fieldColW - 4)[0], x, fieldY);
    });
    fieldY += 12;
  });

  // --- one row per metric, one column per log ---
  const titleByKey = {};
  paneOf(tabId)?.querySelectorAll(".chart-wrapper:not(.cmb-chart)").forEach(w => {
    const h3 = w.querySelector("h3");
    const canvas = w.querySelector("canvas");
    if (!h3 || !canvas) return;
    // Canvas ids are `${tabId}-${chartKey}` and chart keys never contain a
    // hyphen, so strip through the last one. (A stricter lookahead here used to
    // drop the whole id for any key with a capital in it, e.g. frameDropChart.)
    const key = canvas.id.replace(/^.*-/, "");
    if (!titleByKey[key]) titleByKey[key] = h3.textContent.trim();
  });

  const keys = [];
  sides.forEach(sd => Object.keys(chartsByTabId[sd] || {}).forEach(k => {
    if (!keys.includes(k)) keys.push(k);
  }));
  const rowsPerPage = 2;
  const titleH = 16;
  const rowH = (pageH - margin * 2 - rowsPerPage * titleH - (rowsPerPage - 1) * gap) / rowsPerPage;

  keys.forEach((key, idx) => {
    if (idx % rowsPerPage === 0) doc.addPage();
    const row = idx % rowsPerPage;
    const top = margin + row * (rowH + titleH + gap);

    doc.setFont("helvetica", "bold");
    doc.setFontSize(10);
    doc.setTextColor(PDF_INK);
    doc.text(titleByKey[key] || key, margin, top + 11);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(PDF_MUTED);
    if (cols > 1) {
      sides.forEach((_, i) => {
        doc.text(sideTag(i), margin + (i + 1) * colW + i * gap - 8, top + 11);
      });
    }

    sides.forEach((sideId, i) => {
      const chart = chartsByTabId[sideId]?.[key];
      if (chart) {
        pdfDrawChart(doc, chart, margin + i * (colW + gap), top + titleH, colW, rowH);
      }
    });
  });

  // --- page numbers ---
  const footer = sources.map(sc => sc.label).join("  vs  ");
  const pages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setTextColor(PDF_MUTED);
    doc.text(doc.splitTextToSize(footer, pageW - margin * 2 - 40)[0], margin, pageH - 12);
    doc.text(`${i} / ${pages}`, pageW - margin - 24, pageH - 12);
  }

  doc.save(pdfFileName(sources, data));
}

// ---- Save a comparison as a spreadsheet ---------------------------------------
// A per-hour table laid out for charting: hour 0..n down column A, one column per
// log. For each whole hour we take the sample nearest that hour mark, which is
// what "battery at hour 3" means for logs sampled every 30s or so.

const HOUR_S = 3600;

// Describes each run, one row per field and one value per log. Used for the block
// above the spreadsheet table and for the PDF cover, so both stay in step.
function runFieldRows(sources, payloads) {
  const labels = comparisonSeriesLabels(payloads);
  const dash = v => (v === undefined || v === null || v === "" ? "—" : v);
  const fps = v => (Number(v) > 0 ? `${Number(v).toFixed(2)} fps` : "—");
  const vids = payloads.map(d => ((d && d.test_details) || {}).currentTestVideo || {});
  const infos = payloads.map(d => (d && d.run_info) || {});
  const spans = payloads.map(d => {
    const b = ((d && d.telemetry_data) || {}).battery || [];
    return b.length ? b[b.length - 1].elapsed_time : 0;
  });
  const row = (field, fn) => [field, ...payloads.map((_, i) => dash(fn(vids[i], infos[i], i)))];
  return [
    row("Codec", (v, info, i) => labels[i]),
    row("Input resolution", v => v.resolution),
    row("Frame rate", v => fps(v.framerate)),
    row("Input file", v => v.fileName),
    row("Decoder", v => v.videoDecoder),
    row("Device", (v, info) => [info.manufacturer, info.model].filter(Boolean).join(" ")),
    row("SoC vendor", (v, info) => info.soc_manufacturer),
    row("SoC", (v, info) => info.soc_model),
    row("OS", (v, info) => runOsLabel(info)),
    row("vcat version", (v, info) => info.vcat_version),
    row("Playlist", (v, info) => info.playlist),
    row("Test duration", (v, info, i) => formatElapsedClock(spans[i])),
    row("Execution ID", (v, info) => info.execution_id),
    row("Log file", (v, info, i) => sources[i].label),
    row("Source", (v, info, i) => (sources[i].kind === "device"
      ? `on ${deviceLabel(sources[i].device) || "device"}` : "local file")),
  ];
}

// Nearest sample to `target`, or null if the closest one is further away than
// `tolerance` (a gap in the log, rather than a real reading for that hour).
function sampleNearest(series, target, tolerance, valueKey) {
  let best = null;
  let bestGap = Infinity;
  for (const p of series) {
    const gap = Math.abs(p.elapsed_time - target);
    if (gap < bestGap) { bestGap = gap; best = p; }
    else if (p.elapsed_time > target && bestGap < Infinity) break;  // series is ordered
  }
  if (!best || bestGap > tolerance) return null;
  const v = best[valueKey];
  return typeof v === "number" ? v : null;
}

// The longest-running test sets the axis: hours run to the hour that log *ends* in
// (ceil, not floor — flooring dropped the last partial hour, so a 5.9 h run stopped
// at hour 5 and its end-of-test reading was lost). A shorter log's trailing cells
// stay blank so a chart shows no line there instead of a false drop to zero.
function buildHourlyTable(seriesList, valueKey = "level") {
  const spans = seriesList.map(s => (s.length ? s[s.length - 1].elapsed_time : 0));
  const lastHour = Math.ceil(Math.max(0, ...spans) / HOUR_S);
  const rows = [];
  for (let h = 0; h <= lastHour; h++) {
    rows.push([
      h,
      ...seriesList.map(s => sampleNearest(s, h * HOUR_S, HOUR_S / 2, valueKey)),
    ]);
  }
  // A run ending just past the hour (5.01 h) would leave a final row with nothing
  // near enough to report; drop any trailing rows that are blank for every log.
  while (rows.length > 1 && rows[rows.length - 1].slice(1).every(v => v === null)) {
    rows.pop();
  }
  return rows;
}

// Counts, not levels: a frame-drop row says how many frames went missing in that
// sample, so an hour's figure is everything logged within it added up. The other
// sheets take the reading nearest the hour mark, which for a count would report
// one arbitrary second and call it the hour. Hours past the end of a log stay
// blank rather than 0, so a short run reads as "no data" and not "no drops".
function buildHourlySumTable(seriesList, valueKey) {
  const spans = seriesList.map(s => (s.length ? s[s.length - 1].elapsed_time : 0));
  const lastHour = Math.ceil(Math.max(0, ...spans) / HOUR_S);
  const rows = [];

  for (let h = 0; h <= lastHour; h++) {
    const from = h * HOUR_S;
    const to = from + HOUR_S;
    rows.push([h, ...seriesList.map((s, i) => {
      if (!s.length || from > spans[i]) return null;
      let sum = 0, seen = false;
      for (const p of s) {
        if (p.elapsed_time < from) continue;
        if (p.elapsed_time >= to) break;      // series is ordered by time
        if (typeof p[valueKey] === "number") { sum += p[valueKey]; seen = true; }
      }
      return seen ? sum : null;
    })]);
  }

  while (rows.length > 1 && rows[rows.length - 1].slice(1).every(v => v === null)) {
    rows.pop();
  }
  return rows;
}

// The decoder name is what distinguishes two runs — "vcat-dav1d-1.5.1" identifies
// the build that was measured, where the codec family ("AV1") is shared by every
// AV1 decoder and a log filename says nothing useful in a chart legend. Falls back
// to the codec family, then resolution / framerate / file, only if two runs would
// otherwise carry the same label.
// The codec's common name, from the MIME type a log records. Upper-casing the MIME as-is
// made one codec look like two ("AV1 vs. AV01"): vcat-d (Android) writes the standard
// "video/av01", while vcat-d-ios writes a bare "AV1", which the reader used to turn into
// "video/av1". Known MIMEs map to one name; anything else is shown as before.
const CODEC_NAMES = {
  "av01": "AV1", "av1": "AV1",
  "av02": "AV2", "av2": "AV2",
  "vvc": "VVC", "hevc": "HEVC", "avc": "H.264",
  "x-vnd.on2.vp9": "VP9", "vp9": "VP9",
  "mlvc": "MLVC",
};

function codecLabel(codec) {
  const bare = String(codec || "").trim().replace(/^video\//i, "").toLowerCase();
  return CODEC_NAMES[bare] || bare.toUpperCase();
}

function comparisonSeriesLabels(payloads) {
  const parts = payloads.map(d => {
    const v = ((d && d.test_details) || {}).currentTestVideo || {};
    const info = (d && d.run_info) || {};
    return {
      decoder: String(v.videoDecoder || "").trim(),
      device: String(info.model || "").trim(),
      codec: codecLabel(v.videoCodec),
      resolution: v.resolution || "",
      framerate: Number(v.framerate) > 0 ? `${Number(v.framerate).toFixed(2)} fps` : "",
      file: String(v.fileName || "").replace(/\.[^.]+$/, ""),
    };
  });
  // vcat-ai logs (and older vcat-d ones) record no decoder name; those keep the
  // codec family rather than collapsing to "unknown".
  const labels = parts.map(p => p.decoder || p.codec || "unknown");

  // Two runs of the same decoder would give identical columns; separate each clashing
  // group by the first field that actually tells its members apart.
  const groups = new Map();
  labels.forEach((l, i) => {
    if (!groups.has(l)) groups.set(l, []);
    groups.get(l).push(i);
  });
  groups.forEach((idxs, label) => {
    if (idxs.length < 2) return;
    // Device first: the same decoder on two devices (e.g. iOS vs Android) is the usual
    // reason two columns share a decoder name.
    const key = ["device", "codec", "framerate", "resolution", "file"].find(
      k => new Set(idxs.map(i => parts[i][k])).size === idxs.length);
    idxs.forEach(i => {
      labels[i] = key
        ? `${label} ${parts[i][key]}`.trim()
        : `${label} (${sideTag(i)})`;
    });
  });
  return labels;
}

// Collapse a log's per-core frequency samples into a single series for one
// cluster, so it fits the workbook's one-column-per-log layout. The value is the
// mean across that cluster's cores at each sample; cores are classified with the
// same rule the charts use, per log, since two logs may come from different SoCs.
function clusterFreqSeries(td, cluster) {
  const freq = (td && td.cpu_freq) || [];
  if (!freq.length) return [];
  const coreKeys = coreKeysOf(freq);
  const split = splitCoreKeys(coreKeys, td.core_classes, freq);
  const keys = cluster === "small" ? split.small : split.large;
  if (!keys.length) return [];

  return freq.map(p => {
    const vals = keys
      .map(k => p.frequencies[k])
      .filter(v => typeof v === "number");
    return {
      elapsed_time: p.elapsed_time,
      value: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null,
    };
  });
}

async function exportTabSpreadsheet(tabId) {
  const ctx = exportContextFor(tabId);
  if (!ctx || ctx.data.some(d => !d)) return;

  const { sources, data } = ctx;
  const seriesFor = (key) =>
    data.map(d => ((d.telemetry_data && d.telemetry_data[key]) || []));

  // Each entry is one table + chart. Entries sharing a `sheet` stack onto the same
  // worksheet in this order, so System Health reads battery temperature first and
  // system thermal status below it. A metric no log recorded is skipped rather
  // than written as an empty table, and a sheet left with no blocks is dropped.
  const blockDefs = [
    { sheet: "Battery Level", metric: "Battery Level", unit: "Battery Level (%)",
      value: "level", series: () => seriesFor("battery") },
    { sheet: "System Health", metric: "Battery Temperature", unit: "Battery Temp (°C)",
      value: "temp", series: () => seriesFor("battery_temp") },
    { sheet: "System Health", metric: "System Thermal Status", unit: "Thermal status (0-5)",
      value: "status", series: () => seriesFor("system_thermal") },
    // Frame Drops sits next to System Health: thermal throttling and dropped
    // frames are read together, so they shouldn't be separated by the CPU sheets.
    { sheet: "Frame Drops", metric: "Frame Drops", unit: "Dropped frames per hour",
      value: "delta_framedrops", sum: true, series: () => seriesFor("frame_drops") },
    { sheet: "Frame Drops", metric: "Dropped to Keyframe", unit: "Keyframe resyncs per hour",
      value: "dropped_to_keyframe", sum: true, series: () => seriesFor("frame_drops") },
    { sheet: "CPU Frequency - Large Cores", metric: "CPU Frequency - Large Cores",
      unit: "Mean Large-Core Frequency (MHz)", value: "value",
      series: () => data.map(d => clusterFreqSeries(d.telemetry_data, "large")) },
    { sheet: "CPU Frequency - Small Cores", metric: "CPU Frequency - Small Cores",
      unit: "Mean Small-Core Frequency (MHz)", value: "value",
      series: () => data.map(d => clusterFreqSeries(d.telemetry_data, "small")) },
  ];

  const sheets = [];
  blockDefs
    .map(b => ({ ...b, series: b.series() }))
    .filter(b => b.series.some(sr => sr.length))
    .forEach(b => {
      const rows = b.sum
        ? buildHourlySumTable(b.series, b.value)
        : buildHourlyTable(b.series, b.value);
      // A column the logs carry but never populate — dropped_to_keyframe on a
      // pre-3004 run — would otherwise become a sheet of blank cells.
      if (!rows.some(r => r.slice(1).some(v => v !== null))) return;

      const block = { metric: b.metric, unit: b.unit, rows };
      const last = sheets[sheets.length - 1];
      if (last && last.sheet === b.sheet) last.blocks.push(block);
      else sheets.push({ sheet: b.sheet, blocks: [block] });
    });

  if (!sheets.length) {
    return alert("No battery, temperature, CPU frequency or frame-drop data in these logs to tabulate.");
  }

  const labels = compareRunNames(sources, data);
  const stem = reportFilenameStem(ctx.app, data);
  const opts = await promptExportOptions(stem, "xlsx", reportTitleFor(tabId));
  if (!opts) return;
  const { filename, title: reportTitle } = opts;
  const infoRows = runFieldRows(sources, data);

  try {
    const res = await fetch(
      `/api/vcat_monitor/comparison_workbook?session=${session_token}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          series_labels: labels,
          sheets,
          info_rows: infoRows,
          name: stem,
          report_title: reportTitle,
          // Resolved and read server-side; the browser only names the files.
          raw_sources: sources.map(src => ({
            kind: src.kind,
            path: src.path,
            label: src.label,
            device: src.device || document.getElementById("device")?.value || "",
          })),
          notes: [
            `Sheets: ${sheets.map(sh => sh.sheet).join(", ")} — ` +
              "sampled at each whole hour of elapsed test time.",
            "For every hour the reading nearest that hour mark is used " +
              `(no further away than ${HOUR_S / 2 / 60} minutes; blank if the log has no sample that close).`,
            "Hours run to the hour in which the longest-running test stopped, so its " +
              "final reading is included; a shorter run simply ends early (blank cells).",
            "Each column is one log; the block above each table identifies them.",
            "The sheets after the charts hold each source log verbatim — JSON header " +
              "in column A, then the telemetry table — since the tables above resample " +
              "to the hour and lose the underlying samples.",
            "System Health stacks two tables: battery temperature in °C, then the " +
              "system thermal status below it. Both are instantaneous readings at the " +
              "hour mark, not averages over the hour.",
            "System thermal status is Android's 0-5 throttling severity (0 = none, " +
              "5 = shutdown), reported as logged rather than rescaled.",
            "Frame Drops is the only sheet that totals rather than samples: each hour " +
              "is the sum of every drop logged within it, since a drop count is an " +
              "event tally, not a level you can read off at a moment. Dropped to " +
              "Keyframe counts the subset severe enough to force a resync, and is " +
              "omitted entirely for logs predating header 3004, which never recorded it.",
            "The f_rms block under each CPU Frequency chart is computed from the full " +
              "source logs, not the hourly samples above it: every reading in the run, " +
              "time-weighted so uneven sample spacing can't skew it, combined as " +
              "sqrt((f1^2 + f2^2 + ... + fn^2) / n) across the cluster's cores. Squaring " +
              "before averaging is the point — a cluster spending half its time at 2500 " +
              "MHz and half at 500 MHz scores 1803, not 1500. It needs a log from header " +
              "3004 on, so older logs show no block.",
            "CPU frequency is the mean clock across that cluster's cores in the sample " +
              "nearest the hour mark — also instantaneous, not an average over the hour. " +
              "Small cores are the lowest-clocked cluster; every other core counts as large.",
          ],
        }),
      }
    );
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json()).message || msg; } catch (e) { /* not json */ }
      return alert(`Could not build the spreadsheet:\n\n${msg}`);
    }
    downloadBlob(await res.blob(), filename);
  } catch (err) {
    console.error("Spreadsheet export failed:", err);
    alert("Spreadsheet export failed.");
  }
}

// Toggle the Playlists / Test Results sub-tabs in the vcat-d Device tab.
function showDeviceSubTab(name) {
  const tabs = { playlists: "playlists-subtab", "test-results": "test-results-subtab" };
  Object.entries(tabs).forEach(([key, paneId]) => {
    const pane = document.getElementById(paneId);
    if (pane) pane.style.display = key === name ? "block" : "none";
    const btn = document.getElementById(`${key}-subtab-btn`);
    if (btn) btn.classList.toggle("active", key === name);
  });
  sizeScrollAreas();
}

function showTab(tabId) {
  const allTabs = document.querySelectorAll(".tab-pane");
  allTabs.forEach(tab => tab.style.display = "none");

  const tab = document.getElementById(`${tabId}-tab`);
  if (tab) tab.style.display = "block";

  // Update active tab button style
  document.querySelectorAll(".tab-button").forEach(btn => btn.classList.remove("active-tab"));
  const activeBtn = document.getElementById(`${tabId}-tab-btn`);
  if (activeBtn) activeBtn.classList.add("active-tab");

  sizeScrollAreas();
}


function updateDeviceTabLabel(deviceName) {
  const btn = document.getElementById("device-tab-btn");
  if (btn) btn.textContent = deviceName || "Device";
}

// "ARMv8: 4×2.0 GHz Cortex-A55, 4×2.5 GHz Cortex-A78" for Android, and
// "arm64: 2× performance, 4× efficiency" for iOS, which reports clusters with
// no clocks or core names.
function cpuSummary(cpu) {
  const groups = cpu.core_groups || [];
  if (groups.length) {
    const lines = groups.map(g => `${g.count}× ${g.type || "core"}`).join(", ");
    return `${cpu.architecture || "CPU"}: ${lines}`;
  }
  const coreCounts = {};
  Object.values(cpu.cores || {}).forEach(core => {
    const match = core.match(/Cortex-[A-Z0-9]+/);
    const freqMatch = core.match(/(\d+)\s*MHz/);
    if (match && freqMatch) {
      const label = `${(parseInt(freqMatch[1]) / 1000).toFixed(1)} GHz ${match[0]}`;
      coreCounts[label] = (coreCounts[label] || 0) + 1;
    }
  });
  const coreLines = Object.entries(coreCounts)
    .map(([label, count]) => `${count}×${label}`)
    .join(", ");
  return `ARMv8: ${coreLines}`;
}

function populateDeviceInfo(info) {
  if (!info) {
    document.getElementById("device-ip").textContent = "Unavailable";
    return;
  }

  document.getElementById("device-ip").textContent = formatIpAddr(info.ip_addr);

  document.getElementById("device-display").textContent =
    `${info.display_resolution.width}×${info.display_resolution.height}`;

  document.getElementById("device-soc").textContent =
    `${info.soc_manufacturer} ${info.soc}`;

  document.getElementById("device-storage").textContent =
    `${info.storage.total} / ${info.storage.available}`;

  document.getElementById("device-memory").textContent =
    `${info.memory.total} / ${info.memory.available}`;

  document.getElementById("device-cpu").textContent = cpuSummary(info.cpu || {});

  loadPlaylistFiles(info.device_id);
  loadTestResults(info.device_id)
  updateConsoleLog();

}

function populateDeviceDropdown() {
  console.log("➡️ Calling populateDeviceDropdown");

  const deviceSelect = document.getElementById("device");

  // Get session token first
  fetch(`${API_BASE}/api/session_token`)
    .then(res => res.json())
    .then(data => {
      session_token = data.session_token;
      console.log("✅ Session Token:", session_token);

      checkOrphanSessions();  // offer to recover any leftover session from a crash

      // Drop the "Loading devices..." placeholder, bind the change handler once,
      // then populate — and keep polling for hot-plugged / removed devices.
      const firstOption = deviceSelect.options[0];
      if (firstOption && firstOption.disabled) deviceSelect.remove(0);
      deviceSelect.addEventListener("change", handleDeviceSelection);

      return syncDeviceList(true);
    })
    .then(() => {
      if (_deviceListInterval) clearInterval(_deviceListInterval);
      _deviceListInterval = setInterval(() => syncDeviceList(false), 5000);
    })
    .catch(err => {
      console.error("❌ Failed during device/session load:", err);
      showNoDeviceUI(true);
    });
}

// Show/hide the "no device connected" overlay and the main tab UI. Files opened
// from disk keep the UI up even with no device: this runs on the 5s device poll,
// so without that guard a locally-opened session would vanish moments after load.
function showNoDeviceUI(none) {
  const hide = none && openedFileTabs.size === 0;
  const overlay = document.getElementById("no-device-overlay");
  const tabContent = document.getElementById("tab-content");
  const tabHeader = document.getElementById("tab-header");
  if (overlay) overlay.style.display = hide ? "block" : "none";
  if (tabContent) tabContent.style.display = hide ? "none" : "block";
  if (tabHeader) tabHeader.style.display = hide ? "none" : "flex";
}

// Poll the connected-device list (server-side `adb devices`) and reconcile the
// dropdown: add newly connected devices, drop ones that vanished — but never the
// current selection or a device with a live session. When the list goes from empty
// to non-empty, auto-select the first device.
let _deviceListInterval = null;
async function syncDeviceList(initial) {
  let devices;
  try {
    devices = await (await fetch(`${API_BASE}/api/all_connected_devices?session=${session_token}`)).json();
  } catch (e) { return; }
  if (!Array.isArray(devices)) return;

  // iOS devices ride along in the same list; this adds their names and marks
  // them so the Device tab can drop the ADB-only controls.
  try {
    const ios = await (await fetch(`${API_BASE}/api/ios_devices?session=${session_token}`)).json();
    if (Array.isArray(ios)) ios.forEach(d => { iosDevices[d.id] = d; });
  } catch (e) { /* no devicectl here — Android only */ }

  const sel = document.getElementById("device");
  const incoming = new Set(devices);
  const existing = new Set([...sel.options].map(o => o.value));
  const wasEmpty = existing.size === 0;

  devices.forEach(id => {
    if (!existing.has(id)) {
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = isIosDevice(id) ? `${iosDevices[id].name} (iOS)` : id;
      sel.appendChild(opt);
      if (!initial) console.log("🔌 Device connected:", id);
    }
  });

  const liveDevice = (aiLivePoll || window.telemetryInterval) ? _lastDeviceValue : null;
  [...sel.options].forEach(o => {
    if (!incoming.has(o.value) && o.value !== sel.value && o.value !== liveDevice) {
      o.remove();
    }
  });

  showNoDeviceUI(sel.options.length === 0);

  if (wasEmpty && sel.options.length > 0) {
    sel.value = sel.options[0].value;
    handleDeviceSelection();
    setTimeout(updateConsoleLog, 500);
  }
}


window.addEventListener("DOMContentLoaded", populateDeviceDropdown);


// Cache of resolved on-device VCAT root folders, keyed by device id.
// The folder is user-selected (no fixed name), so we ask the app via
// /api/device/root_folder rather than assuming a path.
const deviceRootFolderCache = {};

async function getDeviceRootFolder(deviceId) {
  if (deviceRootFolderCache[deviceId]) return deviceRootFolderCache[deviceId];

  const url = `/api/device/root_folder?session=${session_token}&device=${deviceId}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to resolve root folder (${res.status})`);

  const data = await res.json();
  const root = (data.root_folder || "").replace(/\/+$/, "");
  if (!root) throw new Error("Empty root folder");

  deviceRootFolderCache[deviceId] = root;
  return root;
}

async function loadPlaylistFiles() {
  const deviceSelect = document.getElementById("device");
  const selectedDeviceId = deviceSelect?.value;
  if (!selectedDeviceId) return;

  const ul = document.getElementById("playlist-list");
  const root = await getAppRoot(selectedDeviceId, "vcat_d");
  if (!root) {
    ul.innerHTML = "<li style='color:#aaa;'>No vcat-d data found on device</li>";
    return;
  }

    const path = `${root}/playlist/*.xspf`;
    const url = `/api/device/files?session=${session_token}&device=${selectedDeviceId}&path=${encodeURIComponent(path)}`;

  fetch(url)
    .then(res => {
      if (!res.ok) {
        throw new Error(`Server returned ${res.status}`);
      }
      return res.json();
    })
    .then(files => {
      const ul = document.getElementById("playlist-list");
      ul.innerHTML = "";

      files.forEach(name => {
        const li = document.createElement("li");
        li.textContent = name.split("/").pop();
        ul.appendChild(li);
      });
    })
    .catch(err => {
      console.error("Failed to load playlists:", err);
      const ul = document.getElementById("playlist-list");
      ul.innerHTML = "<li style='color: red;'>Failed to load playlists</li>";
    });
}

// ---- Test Results: file names vs. summary lines --------------------------------
// The app writes test_summary.json alongside the logs, describing each run. With
// it, a row can say what the run actually was instead of just naming a file.
// Devices on an older build have no summary, so the view falls back to names and
// the toggle stays hidden.
let resultsView = "summary";          // "summary" | "names"
let testSummaryByFile = {};           // basename -> summary entry

function setResultsView(view) {
  resultsView = view === "names" ? "names" : "summary";
  document.querySelectorAll("[data-results-view]").forEach(b =>
    b.classList.toggle("active", b.dataset.resultsView === resultsView));
  loadTestResults();
}

// "26/10/14 04:33:30" — local time, matching how the device's clock reads.
function fmtSummaryStamp(ms) {
  // No timestamp at all is better shown as nothing than as the 1970 epoch.
  if (!Number(ms)) return "";
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return "";
  const p = v => String(v).padStart(2, "0");
  return `${p(d.getFullYear() % 100)}/${p(d.getMonth() + 1)}/${p(d.getDate())} ` +
         `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// "8h01m" for a long run, "12m30s" for a short one — a battery run is hours, a
// single-clip check is minutes, and neither reads well in the other's units.
function fmtSummaryDuration(seconds) {
  const n = Math.max(0, Math.round(Number(seconds) || 0));
  const p = v => String(v).padStart(2, "0");
  if (n >= 3600) return `${Math.floor(n / 3600)}h${p(Math.floor((n % 3600) / 60))}m`;
  if (n >= 60) return `${Math.floor(n / 60)}m${p(n % 60)}s`;
  return `${n}s`;
}

// "26/10/14 04:33:30 8h01m VVC vcat-vvdec-3.2.0"
function summaryLine(entry) {
  if (!entry) return "";
  return [
    fmtSummaryStamp(entry.start_time_ms),
    fmtSummaryDuration(entry.duration_sec),
    codecLabel(entry.codec),
    entry.decoder || "",
  ].filter(Boolean).join(" ");
}

// Fetch the summary for a folder. Returns {} when the device hasn't got one,
// which is the signal to fall back to file names.
async function fetchTestSummary(deviceId, resultsDir) {
  const path = `${resultsDir}/test_summary.json`;
  try {
    const res = await fetch(
      `/api/device/test_summary?session=${session_token}&device=${deviceId}` +
      `&path=${encodeURIComponent(path)}`);
    if (!res.ok) return {};
    const data = await res.json();
    const byFile = {};
    (data.entries || []).forEach(e => {
      const name = String(e.file || "").replace(/^.*[\\/]/, "");
      if (name) byFile[name] = e;
    });
    return byFile;
  } catch (err) {
    console.warn("test_summary unavailable:", err);
    return {};
  }
}

async function loadTestResults() {
  const deviceSelect = document.getElementById("device");
  const selectedDeviceId = deviceSelect?.value;
  if (!selectedDeviceId) return;

  const body = document.getElementById("test-results-body");
  const root = await getAppRoot(selectedDeviceId, "vcat_d");
  if (!root) {
    if (body) {
      body.innerHTML =
        "<tr><td colspan='3' style='color:#aaa;'>No vcat-d data found on device</td></tr>";
    }
    return;
  }

  const resultsDir = `${root}/test_results`;
  const path = `${resultsDir}/*.csv`;
  const url = `/api/device/test_results_files?session=${session_token}&device=${selectedDeviceId}&path=${encodeURIComponent(path)}`;

  testSummaryByFile = await fetchTestSummary(selectedDeviceId, resultsDir);
  const haveSummary = Object.keys(testSummaryByFile).length > 0;

  // No summary on this device: nothing to toggle between, so hide the control.
  const toggle = document.getElementById("results-view-toggle");
  if (toggle) toggle.style.display = haveSummary ? "" : "none";
  const header = document.querySelector("#test-results-table thead tr");
  const asSummary = haveSummary && resultsView === "summary";
  if (header) {
    header.innerHTML = asSummary
      ? "<th>Run</th><th class='size-col'>Size</th>"
      : "<th>Name</th><th>Date</th><th class='size-col'>Size</th>";
  }

  fetch(url)
    .then(res => res.json())
    .then(files => {
      renderTestResultRows(document.getElementById("test-results-body"), files,
                           undefined, asSummary);
    })
    .catch(err => {
      console.error("Failed to load test results:", err);
      const body = document.getElementById("test-results-body");
      if (body) {
        body.innerHTML =
          "<tr><td colspan='3' style='color: red;'>Failed to load test results</td></tr>";
      }
    });
}

function fmtFileSize(b) {
  if (typeof b !== "number") return "";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

// Render Test Results rows (Name / Date / Size) into a <tbody>, shared by
// vcat-d and vcat-ai. Row click opens the Open/Download context menu.
function renderTestResultRows(body, files, opener, asSummary = false) {
  if (!body) return;
  body.innerHTML = "";
  files.forEach(file => {
    const tr = document.createElement("tr");
    tr.dataset.path = file.path;

    const sizeTd = document.createElement("td");
    sizeTd.className = "size-col";
    sizeTd.textContent = fmtFileSize(file.size);

    const entry = asSummary ? testSummaryByFile[file.filename] : null;
    if (entry) {
      // One line describing the run. The file name stays as the tooltip, since
      // it is still what you need when matching against an exported report.
      const runTd = document.createElement("td");
      runTd.textContent = summaryLine(entry);
      runTd.title = file.filename;
      tr.append(runTd, sizeTd);
    } else {
      const nameTd = document.createElement("td");
      nameTd.textContent = file.filename;
      if (asSummary) {
        // Summary exists but says nothing about this file — a log written after
        // it, most likely. Showing the name beats showing a blank row.
        nameTd.colSpan = 1;
        tr.append(nameTd, sizeTd);
      } else {
        const dateTd = document.createElement("td");
        dateTd.textContent = file.date || "";
        tr.append(nameTd, dateTd, sizeTd);
      }
    }

    tr.onclick = (event) => openTestResultMenu(event, file.path, opener);
    body.appendChild(tr);
  });
}

// Context menu (Open / Download as CSV|Excel) for a test-result row.
// `opener(filePath)` handles "Open" (vcat-d live-file view or vcat-ai chart tab).
function openTestResultMenu(event, filePath, opener) {
  const existingMenu = document.getElementById("context-menu");
  if (existingMenu) existingMenu.remove();

  const menu = document.createElement("div");
  menu.id = "context-menu";
  menu.style.position = "fixed";
  menu.style.background = "#fff";
  menu.style.border = "1px solid #ccc";
  menu.style.boxShadow = "0 2px 6px rgba(0,0,0,0.15)";
  menu.style.padding = "5px 0";
  menu.style.minWidth = "150px";
  menu.style.zIndex = 9999;
  menu.style.top = `${event.clientY}px`;
  menu.style.left = `${event.clientX}px`;

  const createMenuItem = (label, onClick) => {
    const item = document.createElement("div");
    item.textContent = label;
    item.style.padding = "6px 12px";
    item.style.cursor = "pointer";
    item.style.color = "#000";
    item.style.background = "#fff";
    item.onmouseenter = () => item.style.background = "#eee";
    item.onmouseleave = () => item.style.background = "#fff";
    item.onclick = () => {
      onClick();
      menu.remove();
    };
    return item;
  };

  // Open
  menu.appendChild(createMenuItem("Open", () => {
    (opener || handleConnectClick)(filePath);
  }));

  // Download as submenu container
  const downloadAs = document.createElement("div");
  downloadAs.textContent = "Download as ▸";
  downloadAs.style.position = "relative";
  downloadAs.style.padding = "6px 12px";
  downloadAs.style.cursor = "pointer";
  downloadAs.style.color = "#000";
  downloadAs.style.background = "#fff";
  downloadAs.onmouseenter = () => submenu.style.display = "block";
  downloadAs.onmouseleave = () => submenu.style.display = "none";

  // Submenu
  const submenu = document.createElement("div");
  submenu.style.display = "none";
  submenu.style.position = "absolute";
  submenu.style.left = "100%";
  submenu.style.top = "0";
  submenu.style.background = "#fff";
  submenu.style.border = "1px solid #ccc";
  submenu.style.boxShadow = "0 2px 6px rgba(0,0,0,0.15)";
  submenu.style.minWidth = "100px";

  submenu.appendChild(createMenuItem("CSV", () => {
    downloadLogFile(filePath, "text/csv");
  }));

  submenu.appendChild(createMenuItem("Excel", () => {
    downloadLogFile(filePath, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  }));

  downloadAs.appendChild(submenu);
  menu.appendChild(downloadAs);

  document.body.appendChild(menu);

  // Cleanup
  const removeMenu = (e) => {
    if (!menu.contains(e.target)) {
      menu.remove();
      document.removeEventListener("click", removeMenu);
    }
  };
  setTimeout(() => document.addEventListener("click", removeMenu), 0);
}

async function pickExportPath() {
  try {
    const handle = await window.showSaveFilePicker({
      suggestedName: "telemetry_export.xlsx",
      types: [{
        description: 'Excel Files',
        accept: {
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx']
        }
      }]
    });
    return handle.name || (await handle.getFile()).name; // You can adjust this as needed
  } catch (err) {
    console.warn("User canceled file picker:", err);
    return null;
  }
}

async function downloadLogFile(telemetryFilePath, mimetype) {
  const deviceSelect = document.getElementById("device");
  const selectedDeviceId = deviceSelect?.value;

  const params = new URLSearchParams({
    session: session_token,
    device: selectedDeviceId,
    telemetry_file_path: telemetryFilePath,
    mimetype: mimetype
  });

  try {
    const res = await fetch(`/api/vcat_monitor/download_telemetry_file?${params.toString()}`, {
      method: 'GET'
    });

    if (!res.ok) {
      alert("Export failed.");
      return;
    }

    const blob = await res.blob();

    // Use telemetryFilePath basename + extension based on MIME
    const baseName = telemetryFilePath?.split('/').pop()?.split('.').shift() || "telemetry_export";
    const ext = mimetype === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        ? ".xlsx"
        : ".csv";
    const filename = baseName + ext;

    const url = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);

    alert("Export successful!");
  } catch (err) {
    console.error("Download error:", err);
    alert("Export failed.");
  }
}
