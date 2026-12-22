const path = require("path");
// Load .env from the directory containing server.js (not process.cwd(), which
// can differ inside Electron or when the app is launched from a shortcut).
// Also try the data root set by Electron's main process — installed builds store
// user data in %AppData%/my-projects and have no .env next to the source files.
try {
  const dotenv = require("dotenv");
  dotenv.config({ path: path.join(__dirname, ".env") });
  if (process.env.APP_DATA_PATH && process.env.APP_DATA_PATH !== __dirname) {
    dotenv.config({ path: path.join(process.env.APP_DATA_PATH, ".env") });
  }
} catch (_) { /* dotenv is optional in packaged builds */ }
const express = require("express");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3201;
const APP_VERSION = require("./package.json").version;

const ROOT = process.env.APP_DATA_PATH || __dirname;
const DATA = path.join(ROOT, "data");
const STATE_FILE = path.join(DATA, "state.json");
const GOALS_DIR = path.join(DATA, "goals");
const ARCHIVE_DIR = path.join(DATA, "archive");
const REPORTS_DIR = path.join(DATA, "reports");
const HISTORY_DIR = path.join(DATA, ".history");
const DRAFTS_DIR = path.join(DATA, "drafts");
const GOAL_MAP_FILE = path.join(GOALS_DIR, "goal_project_map.json");
const CONFIG_FILE = path.join(ROOT, "config.json");
const UPLOADS_DIR = path.join(ROOT, "uploads");
const MEMORY_FILE = path.join(DATA, "memory.md");
const BRIEFING_DIR = path.join(DATA, "briefing");
const BRIEFING_FILE = path.join(BRIEFING_DIR, "latest.json");
const RESOLVED_FILE = path.join(BRIEFING_DIR, "resolved.json");
const NOTES_FILE = path.join(DATA, "notes.json");
const FOLDERS_FILE = path.join(DATA, "folders.json");
const PROFILE_FILE = path.join(DATA, "profile.json");
const NOTES_HTML_DIR = path.join(DATA, "notes-html");
const NOTES_EXPORT_DIR = path.join(DATA, "notes-exports");
const QUICKNOTE_FILE = path.join(DATA, "quicknote.json");

[DATA, GOALS_DIR, ARCHIVE_DIR, REPORTS_DIR, HISTORY_DIR, DRAFTS_DIR, UPLOADS_DIR, BRIEFING_DIR, NOTES_HTML_DIR, NOTES_EXPORT_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

let _upload = null;
function getUpload() {
  if (!_upload) _upload = require("multer")({ dest: UPLOADS_DIR, limits: { fileSize: 250 * 1024 * 1024 } });
  return _upload;
}

let _uploadExtract = null;
function getUploadExtract() {
  if (!_uploadExtract) _uploadExtract = require("multer")({ dest: UPLOADS_DIR, limits: { fileSize: 25 * 1024 * 1024 } });
  return _uploadExtract;
}

app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "public")));

function readJSON(fp, fallback) {
  try { if (!fs.existsSync(fp)) return fallback; return JSON.parse(fs.readFileSync(fp, "utf8")); }
  catch (e) { console.error("readJSON failed for", fp, e.message); return fallback; }
}
function writeJSON(fp, data) { fs.writeFileSync(fp, JSON.stringify(data, null, 2), "utf8"); }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function today() { return new Date().toISOString().split("T")[0]; }
function parseGoalRef(ref, defaultYear) {
  if (!ref) return { year: defaultYear, id: ref };
  const c = ref.indexOf(":");
  if (c === -1) return { year: defaultYear, id: ref };
  return { year: parseInt(ref.slice(0, c)), id: ref.slice(c + 1) };
}
function hasGoalRef(refs, year, id) {
  return (refs || []).some(ref => { const r = parseGoalRef(ref, year); return r.year === year && r.id === id; });
}
let _configCache = null;
function getConfig() {
  if (!_configCache) _configCache = readJSON(CONFIG_FILE, { name: "My", team: "", org: "", primaryColor: "#0F3A85", secondBrainPath: "", oneNoteExportPath: "", setupComplete: false });
  return _configCache;
}
function getVaultPath() {
  const cfg = getConfig();
  const configured = (cfg.secondBrainPath || "").trim();
  return configured || process.env.OBSIDIAN_VAULT || "";
}
function getVaultProfileFile() {
  const vault = getVaultPath();
  return vault ? path.join(vault, "_claude", "artifacts", "profile.md") : null;
}
// Folder where the user periodically drops OneNote page exports (.mht/.zip/.docx) for later
// scanning/import. NOTE: no watcher/importer reads this yet — this is settings-only scaffolding
// for a future "scan folder" import feature (see project notes on OneNote sync options).
function getOneNoteExportPath() {
  const cfg = getConfig();
  return (cfg.oneNoteExportPath || "").trim();
}

// ═══ CONFIG ═══
app.get("/api/config", (req, res) => { res.json({ ...getConfig(), version: APP_VERSION, updateSupported: !!global.__appUpdater, effectiveSecondBrainPath: getVaultPath(), effectiveOneNoteExportPath: getOneNoteExportPath() }); });

app.get("/api/app/update-status", (req, res) => {
  const updater = global.__appUpdater;
  res.json(updater ? updater.getStatus() : { state: "unsupported" });
});

app.post("/api/app/check-update", async (req, res) => {
  const updater = global.__appUpdater;
  if (!updater) return res.json({ ok: false, state: "unsupported", message: "Updates are only available in the installed desktop app." });
  try {
    await updater.checkNow();
    await new Promise(r => setTimeout(r, 500)); // let update-available/not-available events settle
    res.json({ ok: true, ...updater.getStatus() });
  } catch (e) {
    res.json({ ok: false, state: "error", message: e.message });
  }
});
app.put("/api/config", (req, res) => {
  const updated = { ...getConfig(), ...req.body, setupComplete: true };
  writeJSON(CONFIG_FILE, updated);
  _configCache = updated;
  const vaultPathExists = updated.secondBrainPath ? fs.existsSync(updated.secondBrainPath) : true;
  const oneNoteExportPathExists = updated.oneNoteExportPath ? fs.existsSync(updated.oneNoteExportPath) : true;
  res.json({ ok: true, config: updated, vaultPathExists, oneNoteExportPathExists });
});

// ═══ DATA LOCATION ═══
// Electron-only concept: ROOT is wherever electron/main.js resolved dataRoot to. Only the
// DATA_ROOT env var (a power-user .env setting) is truly fixed -- it outranks everything,
// including an explicit Settings choice, since changing it requires editing a file directly.
// ELECTRON_DATA_ROOT=local is just the *default* until a choice is made (see main.js's
// precedence comment) -- it's overridable via the picker, so it must NOT be reported as fixed.
app.get("/api/data-location", (req, res) => {
  res.json({
    currentPath: ROOT,
    isElectron: !!process.env.ELECTRON_APP,
    isFixedByEnv: !!process.env.DATA_ROOT,
  });
});

app.post("/api/data-location", (req, res) => {
  if (!process.env.ELECTRON_APP) {
    return res.status(400).json({ ok: false, error: "Data location can only be changed when running the installed app." });
  }
  const newPath = (req.body && req.body.newPath || "").trim();
  if (!newPath) return res.status(400).json({ ok: false, error: "newPath is required." });
  if (path.resolve(newPath) === path.resolve(ROOT)) {
    return res.status(400).json({ ok: false, error: "That's already the current data location." });
  }
  try {
    fs.mkdirSync(newPath, { recursive: true });
    // Copy only the items this app actually manages — never the whole ROOT, since the default
    // userData ROOT also holds Electron/Chromium's own cache/profile files (Cache, GPUCache,
    // Local Storage, etc.) that must not be dragged along.
    if (fs.existsSync(DATA)) {
      fs.cpSync(DATA, path.join(newPath, "data"), { recursive: true });
    }
    if (fs.existsSync(CONFIG_FILE)) {
      fs.cpSync(CONFIG_FILE, path.join(newPath, "config.json"));
    }
    // Only copy .env when the current ROOT is itself a data folder (userData or a previously
    // chosen location) -- never when ROOT is a project/source checkout (ELECTRON_DATA_ROOT=local,
    // e.g. richards-projects), since that .env holds dev-only settings (ELECTRON_DATA_ROOT=local
    // itself, PORT, AI gateway config, ...) that would make no sense -- and would actively break
    // the new location by telling it to redirect right back to the project folder.
    const isProjectFolderRoot = ROOT === path.join(__dirname);
    const envFile = path.join(ROOT, ".env");
    if (!isProjectFolderRoot && fs.existsSync(envFile)) {
      fs.cpSync(envFile, path.join(newPath, ".env"));
    }
    // Record the choice at the fixed bootstrap location so the next launch picks it up.
    // require("electron") here resolves to the real module (not the binary-path string you'd
    // get outside Electron) because this file only reaches this branch inside the Electron
    // main process — guarded above by the ELECTRON_APP check.
    const electronApp = require("electron").app;
    const dataLocationFile = path.join(electronApp.getPath("userData"), "data-location.json");
    fs.writeFileSync(dataLocationFile, JSON.stringify({ dataRoot: newPath }, null, 2));
    res.json({ ok: true, restartRequired: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/app/relaunch", (req, res) => {
  if (typeof global.__appRestart !== "function") {
    return res.status(400).json({ ok: false, error: "Restart is only available in the installed app." });
  }
  res.json({ ok: true });
  setTimeout(() => global.__appRestart(), 300);
});

// ═══ STICKY NOTES MIGRATION ═══
// One-time: fold the old single quicknote.json into the notes collection under a "Sticky Notes"
// notebook, so existing jotted text isn't lost when the sticky-note panel became multi-note.
(function migrateQuickNoteToStickyNotes() {
  if (!fs.existsSync(QUICKNOTE_FILE)) return;
  const qn = readJSON(QUICKNOTE_FILE, { text: "", updated: null });
  if (qn.text && qn.text.trim()) {
    const data = readJSON(NOTES_FILE, { notes: [] });
    if (!data.notes) data.notes = [];
    const firstLine = qn.text.split("\n")[0].trim().slice(0, 60);
    data.notes.push({
      id: uid(),
      title: firstLine || "Untitled",
      notebook: "Sticky Notes",
      section: "",
      content: qn.text,
      tags: [], links: [], goalRefs: [], projectRefs: [],
      pinned: false,
      created: today(),
      updated: today(),
    });
    writeJSON(NOTES_FILE, data);
  }
  fs.unlinkSync(QUICKNOTE_FILE);
})();

// ═══ FOLDER TREE HELPERS ═══
function isDescendant(folders, candidateId, ofId) {
  let cur = folders.find(f => f.id === candidateId);
  while (cur && cur.parentId) {
    if (cur.parentId === ofId) return true;
    cur = folders.find(f => f.id === cur.parentId);
  }
  return false;
}
// Finds or creates the folder chain for pathSegments under parentId (default root), mutates `folders`, returns leaf folder id.
function resolveFolderPath(folders, pathSegments, parentId = null) {
  let curParentId = parentId;
  for (const rawName of pathSegments) {
    const name = String(rawName).trim();
    if (!name) continue;
    let existing = folders.find(f => f.parentId === curParentId && f.name === name);
    if (!existing) {
      const siblingMaxOrder = folders.filter(f => f.parentId === curParentId).reduce((m, f) => Math.max(m, f.order || 0), -1);
      existing = { id: uid(), name, parentId: curParentId, order: siblingMaxOrder + 1 };
      folders.push(existing);
    }
    curParentId = existing.id;
  }
  return curParentId;
}
function getFolderPath(folders, folderId) {
  const parts = [];
  let cur = folders.find(f => f.id === folderId);
  while (cur) {
    parts.unshift(cur.name);
    cur = cur.parentId ? folders.find(f => f.id === cur.parentId) : null;
  }
  return parts;
}
function getDescendantFolderIds(folders, folderId) {
  const ids = [folderId];
  let frontier = [folderId];
  while (frontier.length) {
    const children = folders.filter(f => frontier.includes(f.parentId)).map(f => f.id);
    ids.push(...children);
    frontier = children;
  }
  return ids;
}

// ═══ FOLDER MIGRATION (notebook/section strings → folder tree) ═══
// One-time: converts each note's flat notebook/section strings into a real folder-tree entry
// (data/folders.json) and points the note at it via folderId, so folders can nest to any depth.
// Sticky Notes are left untouched — that's a widget invariant, not a place in the filing tree.
(function migrateNotebookSectionToFolders() {
  if (!fs.existsSync(FOLDERS_FILE)) writeJSON(FOLDERS_FILE, { folders: [] });
  const notesData = readJSON(NOTES_FILE, { notes: [] });
  if (!notesData.notes) notesData.notes = [];
  if (notesData._migrations && notesData._migrations.notebookSectionToFolders) return;

  const foldersData = readJSON(FOLDERS_FILE, { folders: [] });
  if (!foldersData.folders) foldersData.folders = [];
  let notesMigrated = 0;
  const foldersBefore = foldersData.folders.length;

  notesData.notes.forEach(note => {
    if (note.notebook === "Sticky Notes") return;
    const pathSegments = [note.notebook, ...(note.section ? String(note.section).split(" / ") : [])].filter(Boolean);
    note.folderId = pathSegments.length ? resolveFolderPath(foldersData.folders, pathSegments) : null;
    delete note.notebook;
    delete note.section;
    notesMigrated++;
  });

  notesData._migrations = { ...(notesData._migrations || {}), notebookSectionToFolders: new Date().toISOString() };
  writeJSON(FOLDERS_FILE, foldersData);
  writeJSON(NOTES_FILE, notesData);
  console.log(`[folders migration] ${notesMigrated} notes migrated, ${foldersData.folders.length - foldersBefore} folders created`);
})();

// ═══ UNDO/REDO ═══
const MAX_HISTORY = 30;
let redoStack = [];

function pushHistory(clearRedo = true) {
  if (!fs.existsSync(STATE_FILE)) return;
  const current = fs.readFileSync(STATE_FILE, "utf8");
  const files = fs.readdirSync(HISTORY_DIR).filter(f => f.endsWith(".json")).sort();
  const next = files.length ? parseInt(files[files.length - 1]) + 1 : 1;
  fs.writeFileSync(path.join(HISTORY_DIR, String(next).padStart(6, "0") + ".json"), current, "utf8");
  const all = fs.readdirSync(HISTORY_DIR).filter(f => f.endsWith(".json")).sort();
  while (all.length > MAX_HISTORY) fs.unlinkSync(path.join(HISTORY_DIR, all.shift()));
  if (clearRedo) redoStack = [];
}

function saveState(state) {
  pushHistory();
  if (Array.isArray(state.journal)) {
    state.journal.forEach(j => { if (!j.date) j.date = today(); });
  }
  state.lastUpdated = new Date().toISOString();
  writeJSON(STATE_FILE, state);
}

app.post("/api/undo", (req, res) => {
  const files = fs.readdirSync(HISTORY_DIR).filter(f => f.endsWith(".json")).sort();
  if (!files.length) return res.json({ ok: false, message: "Nothing to undo" });
  if (fs.existsSync(STATE_FILE)) redoStack.push(fs.readFileSync(STATE_FILE, "utf8"));
  const latest = files[files.length - 1];
  fs.writeFileSync(STATE_FILE, fs.readFileSync(path.join(HISTORY_DIR, latest), "utf8"));
  fs.unlinkSync(path.join(HISTORY_DIR, latest));
  res.json({ ok: true, remaining: files.length - 1 });
});

app.post("/api/redo", (req, res) => {
  if (!redoStack.length) return res.json({ ok: false, message: "Nothing to redo" });
  pushHistory(false);
  fs.writeFileSync(STATE_FILE, redoStack.pop());
  res.json({ ok: true, remaining: redoStack.length });
});

app.get("/api/history/count", (req, res) => {
  res.json({ undo: fs.readdirSync(HISTORY_DIR).filter(f => f.endsWith(".json")).length, redo: redoStack.length });
});

// ═══ STATE ═══
app.get("/api/state", (req, res) => { res.json(readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] })); });
app.put("/api/state", (req, res) => { saveState(req.body); res.json({ ok: true }); });

app.post("/api/project", (req, res) => {
  const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
  const p = { id: uid(), ...req.body, archived: false };
  ["milestones","dependencies","risks","syncItems","goalRefs"].forEach(k => { if (!p[k]) p[k] = []; });
  state.projects.push(p); saveState(state); res.json({ ok: true, project: p });
});

app.patch("/api/project/:id", (req, res) => {
  const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
  const idx = state.projects.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Not found" });
  const ALLOWED_PROJECT_FIELDS = ["name","shortName","color","owner","sponsor","targetDate","description","dependencies","risks","links","goalRefs","milestones","syncItems","archived"];
  const updates = Object.fromEntries(Object.entries(req.body).filter(([k]) => ALLOWED_PROJECT_FIELDS.includes(k)));
  state.projects[idx] = { ...state.projects[idx], ...updates };
  saveState(state); res.json({ ok: true });
});

app.delete("/api/project/:id", (req, res) => {
  const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
  state.projects = state.projects.filter(p => p.id !== req.params.id);
  saveState(state); res.json({ ok: true });
});

// ═══ CLOSE PROJECT ═══
app.post("/api/project/:id/close", (req, res) => {
  const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
  const idx = state.projects.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Not found" });
  const project = state.projects[idx], closeDate = today();
  const totalMs = project.milestones.length, completeMs = project.milestones.filter(m => m.status === "complete").length;
  const relJ = state.journal.filter(j => j.project === project.id || j.project === "all");
  const summary = { closedAt: new Date().toISOString(), closeDate, project: { ...project },
    statistics: { totalMilestones: totalMs, completedMilestones: completeMs,
      completionRate: totalMs ? Math.round((completeMs / totalMs) * 100) : 0,
      projectTarget: project.targetDate, actualCloseDate: closeDate },
    lessonsLearned: relJ.filter(j => j.type === "lesson").map(j => ({ date: j.date, text: j.text })),
    decisions: relJ.filter(j => j.type === "decision").map(j => ({ date: j.date, text: j.text })),
    closureNotes: req.body.notes || "" };
  let md = "# Closure Report: " + project.shortName + " — " + project.name + "\n\n";
  md += "**Closed:** " + closeDate + " | **Completion:** " + completeMs + "/" + totalMs + " (" + summary.statistics.completionRate + "%)\n\n";
  md += "## Milestones\n\n| Milestone | Target | Status | Notes |\n|---|---|---|---|\n";
  project.milestones.forEach(m => { md += "| " + m.name + " | " + (m.target||"—") + " | " + m.status + " | " + (m.notes||"") + " |\n"; });
  if (summary.lessonsLearned.length) { md += "\n## Lessons Learned\n\n"; summary.lessonsLearned.forEach(l => { md += "- " + l.date + ": " + l.text + "\n"; }); }
  if (summary.closureNotes) md += "\n## Notes\n\n" + summary.closureNotes + "\n";
  const slug = project.id + "_" + project.shortName + "_" + closeDate;
  writeJSON(path.join(ARCHIVE_DIR, slug + ".json"), summary);
  fs.writeFileSync(path.join(ARCHIVE_DIR, slug + ".md"), md, "utf8");
  state.projects.splice(idx, 1);
  state.journal.unshift({ id: uid(), date: closeDate, text: "Project " + project.shortName + " closed. " + completeMs + "/" + totalMs + " milestones.", project: "all", type: "decision" });
  saveState(state); res.json({ ok: true, archiveFile: slug + ".json", summary });
});

// ═══ GOALS ═══
app.get("/api/goals", (req, res) => {
  const files = fs.readdirSync(GOALS_DIR).filter(f => f.match(/^\d{4}_goals\.json$/));
  const all = {};
  files.forEach(f => { const yr = f.split("_")[0]; all[yr] = readJSON(path.join(GOALS_DIR, f), { year: parseInt(yr), goals: [] }); });
  res.json(all);
});

app.post("/api/goals/import", (req, res) => {
  const { year, goals, sourceFile } = req.body;
  if (!year || !goals) return res.status(400).json({ error: "year and goals required" });
  const file = path.join(GOALS_DIR, year + "_goals.json");
  const existing = readJSON(file, null);
  if (existing) {
    const map = new Map(existing.goals.map(g => [g.id, g]));
    const ids = new Set();
    goals.forEach(g => { ids.add(g.id); const ex = map.get(g.id); if (ex) { ex.text = g.text; ex.category = g.category; } else { map.set(g.id, { ...g, status: "on-track" }); } });
    map.forEach((g, id) => { if (!ids.has(id) && g.status !== "discontinued") g.status = "discontinued"; });
    existing.goals = Array.from(map.values()); existing.importedAt = new Date().toISOString();
    writeJSON(file, existing); res.json({ ok: true, merged: true, goalCount: existing.goals.length });
  } else {
    const data = { year, importedAt: new Date().toISOString(), sourceFile, quarterlyReviews: emptyQuarterlyReviews(), goals: goals.map(g => ({ ...g, status: "on-track" })) };
    writeJSON(file, data); res.json({ ok: true, merged: false, goalCount: data.goals.length });
  }
});

app.get("/api/goals/map", (req, res) => { res.json(readJSON(GOAL_MAP_FILE, { lastUpdated: null, mappings: [] })); });
app.put("/api/goals/map", (req, res) => { writeJSON(GOAL_MAP_FILE, { ...req.body, lastUpdated: new Date().toISOString() }); res.json({ ok: true }); });

// Goal categories per year
app.get("/api/goals/categories/:year", (req, res) => {
  const year = parseInt(req.params.year);
  if (isNaN(year)) return res.status(400).json({ error: "invalid year" });
  const fp = path.join(GOALS_DIR, `categories_${year}.json`);
  let cats = readJSON(fp, null);
  if (!cats) {
    const goalFile = path.join(GOALS_DIR, `${year}_goals.json`);
    const data = readJSON(goalFile, null);
    const catSet = new Set();
    if (data) data.goals.forEach(g => { if (g.category) catSet.add(g.category); });
    cats = [...catSet].sort();
    writeJSON(fp, cats);
  }
  res.json(cats);
});

app.put("/api/goals/categories/:year", (req, res) => {
  const year = parseInt(req.params.year);
  if (isNaN(year)) return res.status(400).json({ error: "invalid year" });
  const cats = req.body;
  if (!Array.isArray(cats)) return res.status(400).json({ error: "expected array" });
  writeJSON(path.join(GOALS_DIR, `categories_${year}.json`), cats.filter(c => typeof c === "string" && c.trim()));
  res.json({ ok: true });
});

// Quarterly reviews: one short overall-performance paragraph per quarter, stored at
// the year level of {year}_goals.json. Deliberately not attached to individual goals.
const QUARTERS = ["q1", "q2", "q3", "q4"];
function emptyQuarterlyReviews() { return { q1: "", q2: "", q3: "", q4: "" }; }

app.put("/api/goals/reviews/:year/:quarter", (req, res) => {
  const year = parseInt(req.params.year);
  const quarter = String(req.params.quarter || "").toLowerCase();
  if (isNaN(year)) return res.status(400).json({ error: "invalid year" });
  if (!QUARTERS.includes(quarter)) return res.status(400).json({ error: "quarter must be q1, q2, q3 or q4" });
  if (typeof req.body.text !== "string") return res.status(400).json({ error: "text (string) required" });
  const file = path.join(GOALS_DIR, year + "_goals.json");
  const data = readJSON(file, { year, importedAt: new Date().toISOString(), goals: [] });
  data.quarterlyReviews = { ...emptyQuarterlyReviews(), ...(data.quarterlyReviews || {}), [quarter]: req.body.text };
  writeJSON(file, data);
  res.json({ ok: true, quarterlyReviews: data.quarterlyReviews });
});

// Update a single goal's fields (status, text, description, ...)
app.patch("/api/goals/:goalId", (req, res) => {
  const { goalId } = req.params;
  const files = fs.readdirSync(GOALS_DIR).filter(f => f.match(/^\d{4}_goals\.json$/));
  for (const f of files) {
    const fp = path.join(GOALS_DIR, f);
    const data = readJSON(fp, null);
    if (!data) continue;
    const idx = data.goals.findIndex(g => g.id === goalId);
    if (idx !== -1) {
      const allowed = ["status","text","description","category","subItems","dueDate","orgAlignment"];
      allowed.forEach(k => { if (req.body[k] !== undefined) data.goals[idx][k] = req.body[k]; });
      writeJSON(fp, data);
      return res.json({ ok: true, goal: data.goals[idx] });
    }
  }
  res.status(404).json({ error: "Goal not found" });
});

// Add a single goal manually
app.post("/api/goals", (req, res) => {
  const year = req.body.year || new Date().getFullYear();
  const { category, text, description = "", orgAlignment = "", subItems = [], dueDate = "" } = req.body;
  if (!category || !text) return res.status(400).json({ error: "category and text required" });
  const file = path.join(GOALS_DIR, year + "_goals.json");
  const data = readJSON(file, { year, importedAt: new Date().toISOString(), goals: [] });
  const goal = { id: "g-" + uid(), category, text, description, orgAlignment, subItems, dueDate, linkedProjects: [],
    status: "on-track" };
  data.goals.push(goal);
  writeJSON(file, data);
  res.json({ ok: true, goal });
});

// ═══ DOCX GOALS UPLOAD ═══
app.post("/api/goals/upload-docx", (req, res, next) => getUpload().single("goalsFile")(req, res, next), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  try {
    const mammoth = require("mammoth");
    const result = await mammoth.convertToHtml({ path: req.file.path });
    const html = result.value;

    // Parse HTML into structured goals
    const goals = parseGoalsFromHtml(html);
    fs.unlinkSync(req.file.path);

    if (!goals.length) return res.status(422).json({ error: "No goals could be parsed from this document. Make sure it uses headings or bold text for categories and numbered/bulleted lists for goals." });

    const year = parseInt(req.body.year) || new Date().getFullYear();
    const file = path.join(GOALS_DIR, year + "_goals.json");
    const existing = readJSON(file, null);
    let goalsAdded = 0, goalsUpdated = 0;

    if (existing) {
      const map = new Map(existing.goals.map(g => [g.id, g]));
      goals.forEach(g => {
        const ex = map.get(g.id);
        if (ex) { ex.text = g.text; ex.category = g.category; ex.subItems = g.subItems; goalsUpdated++; }
        else { const {_fromPara,...rest}=g; map.set(g.id, { ...rest, status: "on-track" }); goalsAdded++; }
      });
      existing.goals = Array.from(map.values()).map(({_fromPara,...rest})=>rest);
      existing.importedAt = new Date().toISOString();
      writeJSON(file, existing);
    } else {
      goalsAdded = goals.length;
      writeJSON(file, { year, importedAt: new Date().toISOString(), quarterlyReviews: emptyQuarterlyReviews(), goals: goals.map(({_fromPara,...g}) => ({ ...g, status: "on-track" })) });
    }
    res.json({ ok: true, goalsAdded, goalsUpdated, total: goalsAdded + goalsUpdated, goals });
  } catch (e) {
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    console.error("DOCX parse error:", e);
    res.status(500).json({ error: e.message });
  }
});

function parseGoalsFromHtml(html) {
  const goals = [];
  let currentCategory = "General";
  let gIndex = 0;
  const isOurExport = html.includes("_GOALS_EXPORT_V2_");

  const clean = s => s.replace(/<[^>]+>/g, "")
    .replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">")
    .replace(/&nbsp;/g," ").replace(/&#(\d+);/g,(_,n)=>String.fromCharCode(+n))
    .replace(/\s+/g," ").trim();

  const skipLabel = s => {
    if (/^(organization\s+alignment|supporting\s+activit|measure|success\s+criteria|alignment|due\s+date|status)\s*[:;]?\s*$/i.test(s)) return true;
    if (/^(status|due\s+date?|q[1-4]|org\.?\s+alignment|quarterly\s+notes?)\s*:/i.test(s)) return true;
    return false;
  };

  const prep = html.replace(/<li([^>]*)>((?:(?!<li|<\/li>)[\s\S])*)<\/li>/gi, (_, attrs, inner) => {
    const flat = inner.replace(/<p[^>]*>/gi, "").replace(/<\/p>/gi, "\x00");
    return "<li" + attrs + ">" + flat + "</li>";
  });

  const chunks = prep.split(/(?=<(?:h[1-6]|p|ul|ol)\b)/i).filter(s => s.trim());

  for (const chunk of chunks) {
    const hm = chunk.match(/^<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/i);
    if (hm) {
      const text = clean(hm[2]);
      if (text && !/^\d{4}\s.*(goals?|annual)/i.test(text)) currentCategory = text;
      continue;
    }

    const pm = chunk.match(/^<p[^>]*>([\s\S]*?)<\/p>/i);
    if (pm) {
      const inner = pm[1];
      const text = clean(inner);
      if (!text || text.length < 3 || /^page \d+/i.test(text) || skipLabel(text)) continue;
      if (text.includes("_GOALS_EXPORT_V2_")) continue;

      const isBold = /^<(?:strong|b)[^>]*>[\s\S]*?<\/(?:strong|b)>$/i.test(inner.trim());

      if (isOurExport) {
        // In our exports: categories come from <h1> tags, NOT bold <p>.
        // Bold <p> = new goal; plain <p> after a goal = description free text.
        // Skip preamble (before first real category heading has been seen).
        if (isBold && currentCategory && currentCategory !== "General") {
          gIndex++;
          goals.push({ id:"g-"+gIndex, category:currentCategory, text, description:"", orgAlignment:"", subItems:[], linkedProjects:[], _fromPara:true });
        } else {
          const lastGoal = goals.length ? goals[goals.length - 1] : null;
          if (lastGoal && !skipLabel(text)) {
            if (lastGoal.description) lastGoal.description += '\n' + text;
            else lastGoal.description = text;
          }
        }
        continue;
      }

      // Non-export: short bold paragraph heuristic for category headings
      if (isBold && text.split(/\s+/).length <= 8) { currentCategory = text; continue; }

      const lastGoal = goals.length ? goals[goals.length - 1] : null;
      const sameCategory = lastGoal && lastGoal.category === currentCategory;
      if (sameCategory && !lastGoal.description) {
        lastGoal.description = text;
      } else {
        gIndex++;
        goals.push({ id:"g-"+gIndex, category:currentCategory, text, description:"", orgAlignment:"", subItems:[], linkedProjects:[], _fromPara:true });
      }
      continue;
    }

    if (/^<(?:ul|ol)\b/i.test(chunk)) {
      if (isOurExport) {
        // All list items are description bullets for the previous goal.
        // Flatten by stripping all tags and collecting non-empty lines.
        const lastGoal = goals.length ? goals[goals.length - 1] : null;
        if (lastGoal) {
          chunk.replace(/<[^>]+>/g, '\n').split('\n').forEach(line => {
            const t = clean(line);
            if (t && t.length > 1 && !skipLabel(t)) {
              if (lastGoal.description) lastGoal.description += '\n• ' + t;
              else lastGoal.description = '• ' + t;
            }
          });
        }
        continue;
      }

      const lastGoal = goals.length ? goals[goals.length - 1] : null;
      const sameCategory = lastGoal && lastGoal.category === currentCategory;
      const foldIntoSubs = !!(sameCategory && lastGoal && lastGoal._fromPara);

      const liRe = /<li[^>]*>([\s\S]*?)<\/li>/gi;
      let lim;
      while ((lim = liRe.exec(chunk)) !== null) {
        const nestedMatch = lim[1].match(/<(?:ul|ol)[^>]*>([\s\S]*?)<\/(?:ul|ol)>/i);
        const mainContent = lim[1].replace(/<(?:ul|ol)[^>]*>[\s\S]*?<\/(?:ul|ol)>/gi, "");
        const parts = mainContent.split("\x00").map(p => clean(p)).filter(s => s.length > 1);
        if (!parts.length) {
          // Empty outer <li> with only a nested <ul> — this is our export's description block.
          // Fold the nested items into the previous goal's subItems.
          if (nestedMatch && goals.length) {
            const prevGoal = goals[goals.length - 1];
            [...nestedMatch[1].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)]
              .forEach(n => { const t = clean(n[1].split("\x00")[0]); if (t && !skipLabel(t)) prevGoal.subItems.push(t); });
          }
          continue;
        }

        const liText = parts[0];
        const liDesc = parts.slice(1).join(" ");

        if (!liText || liText.length < 2 || skipLabel(liText)) continue;

        if (foldIntoSubs) {
          lastGoal.subItems.push(liText);
        } else {
          const subItems = [];
          if (nestedMatch) {
            [...nestedMatch[1].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)]
              .forEach(n => { const t = clean(n[1].split("\x00")[0]); if (t) subItems.push(t); });
          }
          gIndex++;
          goals.push({ id:"g-"+gIndex, category:currentCategory, text:liText, description:liDesc, orgAlignment:"", subItems, linkedProjects:[] });
        }
      }
      continue;
    }
  }

  // For our own re-imported exports: fold nested subItems back into description free-text
  if (isOurExport) {
    goals.forEach(g => {
      if (!g.description && g.subItems && g.subItems.length > 0) {
        g.description = g.subItems.map(s => '• ' + s).join('\n');
        g.subItems = [];
      }
    });
    return goals.filter(g => g.category !== "General");
  }

  return goals;
}

// ═══ GOALS EXPORT DOCX ═══

// Parse description text with _underline_ markers into TextRun arrays
function parseDescRuns(text, TextRun, color='212121') {
  const parts = text.split(/(_[^_\n]+_)/);
  return parts.filter(p => p).map(p => {
    if (/^_[^_\n]+_$/.test(p)) {
      return new TextRun({ text: p.slice(1,-1), font: 'Arial', size: 16, color, underline: { type: 'single' } });
    }
    return new TextRun({ text: p, font: 'Arial', size: 16, color });
  });
}

app.post("/api/goals/export-docx", async (req, res) => {
  try {
    const docx = require("docx");
    const { Document, Packer, Paragraph, TextRun, Header, Footer, PageNumber, BorderStyle,
            HeadingLevel, LevelFormat, AlignmentType } = docx;
    const year = req.body.year || new Date().getFullYear();
    const file = path.join(GOALS_DIR, year + "_goals.json");
    const goalsData = readJSON(file, null);
    if (!goalsData) return res.status(404).json({ error: "No goals for " + year });
    const cfg = getConfig();
    const BLUE = "0F3A85", DARK = "212121", GRAY = "888888", LGRAY = "C0C0C0", GREEN = "144B2D";
    const SC = { "on-track": GREEN, "complete": GRAY, "needs-attention": "B8860B", "in-progress": BLUE };
    const SName = { "on-track": "On Track", "complete": "Complete", "needs-attention": "Needs Attention", "in-progress": "In Progress" };
    const appTitle = cfg.name ? cfg.name + "'s Goals — " + year : "Goals " + year;
    const c = [];

    // Invisible round-trip marker (white 1pt text — invisible to reader, detectable by importer)
    c.push(new Paragraph({ children: [new TextRun({ text: "_GOALS_EXPORT_V2_", color: "FFFFFF", size: 1 })] }));

    // Visual title (plain paragraph, NOT a heading — importer skips preamble for our exports)
    c.push(new Paragraph({ spacing: { after: 40 }, children: [
      new TextRun({ text: String(year) + " Annual Goals", font: "Times New Roman", size: 36, bold: true, color: BLUE }),
    ]}));
    if (cfg.name || cfg.team) {
      c.push(new Paragraph({ spacing: { after: 20 }, children: [
        new TextRun({ text: [cfg.name, cfg.team].filter(Boolean).join("  ·  "), font: "Arial", size: 22, color: GRAY }),
      ]}));
    }
    c.push(new Paragraph({ border: { bottom: { color: BLUE, space: 4, style: BorderStyle.SINGLE, size: 2 } }, spacing: { after: 240 } }));

    // Quarterly review — placed before the first category heading so the importer
    // treats it as preamble and never turns it into goals on re-import.
    const qr = goalsData.quarterlyReviews || {};
    const qrRows = QUARTERS.filter(q => (qr[q] || "").trim());
    if (qrRows.length) {
      c.push(new Paragraph({ spacing: { after: 60 }, children: [
        new TextRun({ text: "Quarterly Review", font: "Arial", size: 22, color: BLUE, characterSpacing: 40 }),
      ]}));
      qrRows.forEach(q => c.push(new Paragraph({ spacing: { after: 80 }, indent: { left: 240 }, children: [
        new TextRun({ text: q.toUpperCase() + ":  ", font: "Arial", size: 18, color: GRAY }),
        new TextRun({ text: qr[q].trim(), font: "Arial", size: 18, color: DARK }),
      ]})));
      c.push(new Paragraph({ spacing: { after: 200 } }));
    }

    const active = goalsData.goals.filter(g => g.status !== "discontinued");
    const categories = [...new Set(active.map(g => g.category))];

    for (const cat of categories) {
      const catGoals = active.filter(g => g.category === cat);
      // Real H1 heading → importer picks this up as a category on re-import
      c.push(new Paragraph({
        heading: HeadingLevel.HEADING_1,
        spacing: { before: 200, after: 60 },
        children: [new TextRun({ text: cat, font: "Arial", size: 22, bold: true, color: BLUE, characterSpacing: 40 })],
      }));

      for (const g of catGoals) {
        const statusColor = SC[g.status] || GREEN;
        const statusName = SName[g.status] || g.status;

        // Goal text as plain bold paragraph (not a bullet) — importer detects bold <p> as a goal
        c.push(new Paragraph({
          spacing: { after: 8 },
          children: [new TextRun({ text: g.text, font: "Arial", size: 24, bold: true, color: DARK })],
        }));

        // Status / meta line — indented plain paragraph (skipLabel filters it on re-import)
        const meta = [statusName, g.dueDate ? "Due: " + g.dueDate : null, g.orgAlignment ? "Alignment: " + g.orgAlignment : null].filter(Boolean).join("  ·  ");
        if (meta) c.push(new Paragraph({ spacing: { after: 4 }, indent: { left: 480 }, children: [
          new TextRun({ text: "Status: " + meta, font: "Arial", size: 18, color: GRAY }),
        ]}));

        // Description lines: • = level-0 bullet, "  • " or "◦" = level-1 sub-bullet, plain = free text
        const descText = g.description || (g.subItems && g.subItems.length ? g.subItems.map(s => '• ' + s).join('\n') : '');
        if (descText) {
          descText.split('\n').forEach(line => {
            const raw = line;
            const trimmed = line.trimStart();
            if (!trimmed) return;
            const leadSpaces = raw.length - trimmed.length;
            const isSubBullet = /^[◦o]\s/.test(trimmed) || (leadSpaces >= 2 && /^[•▸▪]\s/.test(trimmed));
            const isMainBullet = !isSubBullet && /^[•▸▪]\s/.test(trimmed);
            const text = trimmed.replace(/^[•◦▸▪o]\s*/, '');
            if (!text) return;
            const runs = parseDescRuns(text, TextRun, DARK);
            if (isSubBullet) {
              c.push(new Paragraph({ numbering: { reference: "bullet-list", level: 1 }, children: runs }));
            } else if (isMainBullet) {
              c.push(new Paragraph({ numbering: { reference: "bullet-list", level: 0 }, children: runs }));
            } else {
              c.push(new Paragraph({ spacing: { after: 4 }, indent: { left: 360 }, children: runs }));
            }
          });
        }

        c.push(new Paragraph({ spacing: { after: 16 } }));
      }
    }

    const doc = new Document({
      numbering: {
        config: [{
          reference: "bullet-list",
          levels: [
            {
              level: 0,
              format: LevelFormat.BULLET,
              text: "•",
              alignment: AlignmentType.LEFT,
              style: {
                run: { font: "Arial", size: 16 },
                paragraph: { indent: { left: 480, hanging: 240 }, spacing: { after: 4 } },
              },
            },
            {
              level: 1,
              format: LevelFormat.BULLET,
              text: "◦",
              alignment: AlignmentType.LEFT,
              style: {
                run: { font: "Arial", size: 16 },
                paragraph: { indent: { left: 960, hanging: 240 }, spacing: { after: 4 } },
              },
            },
          ],
        }],
      },
      sections: [{
        properties: { page: { margin: { top: 1200, bottom: 1000, left: 1100, right: 1100 } } },
        headers: { default: new Header({ children: [new Paragraph({ children: [
          new TextRun({ text: appTitle, font: "Times New Roman", size: 16, color: LGRAY }),
          new TextRun({ text: (cfg.team ? "  ·  " + cfg.team : "") + "  ·  " + today(), font: "Arial", size: 14, color: LGRAY }),
        ]})]})},
        footers: { default: new Footer({ children: [new Paragraph({ children: [
          new TextRun({ text: "Confidential" + (cfg.org ? "  ·  " + cfg.org : "") + "          Page ", font: "Arial", size: 14, color: LGRAY }),
          new TextRun({ children: [PageNumber.CURRENT], font: "Arial", size: 14, color: LGRAY }),
        ]})]})},
        children: c,
      }],
    });

    const buffer = await Packer.toBuffer(doc);
    const filename = year + "_goals.docx";
    fs.writeFileSync(path.join(REPORTS_DIR, filename), buffer);
    res.json({ ok: true, filename, downloadUrl: "/api/reports/" + filename });
  } catch (e) { console.error("Goals DOCX error:", e); res.status(500).json({ error: e.message }); }
});

// ═══ REPORTS ═══
app.get("/api/reports", (req, res) => {
  const files = fs.readdirSync(REPORTS_DIR).filter(f => f.endsWith(".md") || f.endsWith(".docx") || f.endsWith(".xlsx")).sort().reverse();
  res.json(files.map(f => ({ filename: f, date: f.split("_")[0], type: f.replace(/^\d{4}-\d{2}-\d{2}_/, "").replace(/\.(md|docx|xlsx)$/, ""), format: f.endsWith(".docx") ? "docx" : f.endsWith(".xlsx") ? "xlsx" : "md" })));
});
app.get("/api/reports/:filename", (req, res) => {
  const file = path.resolve(REPORTS_DIR, req.params.filename);
  if (!file.startsWith(REPORTS_DIR + path.sep) && file !== REPORTS_DIR) return res.status(400).json({ error: "Invalid filename" });
  if (!fs.existsSync(file)) return res.status(404).json({ error: "Not found" });
  if (req.params.filename.endsWith(".docx") || req.params.filename.endsWith(".xlsx")) res.download(file);
  else res.type("text/markdown").send(fs.readFileSync(file, "utf8"));
});

app.post("/api/reports/generate", (req, res) => {
  const { type = "checkin", quarter, notes, projectIds } = req.body;
  const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
  const selected = projectIds && projectIds.length ? state.projects.filter(p => projectIds.includes(p.id)) : state.projects.filter(p => !p.archived);
  let md = "# " + (type === "quarterly" ? "Q" + (quarter||"?") : type) + " Progress Report — " + today() + "\n\n";
  if (type === "quarterly" && quarter) {
    const gd = readJSON(path.join(GOALS_DIR, new Date().getFullYear() + "_goals.json"), null);
    const review = ((gd && gd.quarterlyReviews) || {})["q" + quarter];
    if (review && review.trim()) md += "## Quarterly Review\n\n" + review.trim() + "\n\n";
  }
  selected.forEach(p => {
    const comp = p.milestones.filter(m => m.status === "complete").length;
    md += "## " + p.shortName + ": " + p.name + "\n\n**" + getHealth(p) + "** | " + comp + "/" + p.milestones.length + " milestones | Target: " + (p.targetDate || "TBD") + "\n\n";
    p.milestones.filter(m => m.status !== "not-started").forEach(m => { md += "- _" + m.status + "_: " + m.name + (m.notes ? " — " + m.notes : "") + "\n"; });
    md += "\n";
  });
  if (notes) md += "## Notes\n\n" + notes + "\n";
  const filename = today() + "_" + type + ".md";
  fs.writeFileSync(path.join(REPORTS_DIR, filename), md, "utf8");
  res.json({ ok: true, filename, content: md });
});

// ═══ DOCX REPORT EXPORT ═══
app.post("/api/reports/export-docx", async (req, res) => {
  try {
    const docx = require("docx");
    const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
            WidthType, BorderStyle, Header, Footer, PageNumber, ShadingType, TableLayoutType } = docx;
    let { type = "checkin", quarter, notes, projectIds, title,
            detail = "checkin", includeTables = false, includeTasks = false,
            dateFrom = null, dateTo = null } = req.body;
    const cfg = getConfig();
    const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
    const yr = new Date().getFullYear();
    const goalsData = readJSON(path.join(GOALS_DIR, yr + "_goals.json"), null);
    const selected = projectIds && projectIds.length
      ? state.projects.filter(p => projectIds.includes(p.id))
      : state.projects.filter(p => !p.archived);

    if (detail === "comprehensive") { includeTables = true; includeTasks = true; }

    const inRange = (dateStr) => {
      if (!dateStr) return true;
      if (dateFrom && dateStr < dateFrom) return false;
      if (dateTo && dateStr > dateTo) return false;
      return true;
    };
    const rangeLabel = dateFrom || dateTo ? (dateFrom || "start") + " → " + (dateTo || "present") : "all time";

    const DARK = "333333", GRAY = "888888", LGRAY = "C0C0C0", RED = "E1251B", BLUE = "0F3A85", GREEN = "144B2D";
    const SC = { "complete": GREEN, "in-progress": BLUE, "at-risk": "B8860B", "blocked": RED, "not-started": "999999" };
    const SL = { "complete": "✓", "in-progress": "▸", "at-risk": "△", "blocked": "✕", "not-started": "○" };
    const noBorder = { top: { style: BorderStyle.NONE, size: 0 }, bottom: { style: BorderStyle.NONE, size: 0 }, left: { style: BorderStyle.NONE, size: 0 }, right: { style: BorderStyle.NONE, size: 0 } };
    const thinBottom = { ...noBorder, bottom: { style: BorderStyle.SINGLE, size: 1, color: "E0E0E0" } };

    const c = [];

    // Title block
    c.push(new Paragraph({ spacing: { after: 40 }, children: [
      new TextRun({ text: title || (type === "quarterly" ? "Q" + (quarter||"") + " " + yr + " Progress Report" : "Progress Report"), font: "Times New Roman", size: 28, color: RED }),
    ]}));
    c.push(new Paragraph({ spacing: { after: 20 }, children: [
      new TextRun({ text: new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" }) + (dateFrom || dateTo ? "  ·  Scope: " + rangeLabel : ""), font: "Arial", size: 18, color: GRAY }),
    ]}));
    if (cfg.name || cfg.team) {
      c.push(new Paragraph({ spacing: { after: 20 }, children: [
        new TextRun({ text: [cfg.name, cfg.team].filter(Boolean).join("  ·  "), font: "Arial", size: 18, color: GRAY }),
      ]}));
    }
    c.push(new Paragraph({ border: { bottom: { color: RED, space: 4, style: BorderStyle.SINGLE, size: 2 } }, spacing: { after: 240 } }));

    // Summary snapshot
    const totalMs = selected.reduce((s,p) => s + p.milestones.length, 0);
    const compMs = selected.reduce((s,p) => s + p.milestones.filter(m => m.status === "complete").length, 0);
    const pctComplete = totalMs ? Math.round((compMs/totalMs)*100) : 0;

    c.push(new Paragraph({ spacing: { after: 60 }, children: [new TextRun({ text: "Overview", font: "Times New Roman", size: 22, color: BLUE })] }));
    c.push(new Paragraph({ spacing: { after: 20 }, children: [
      new TextRun({ text: selected.length + " active projects  ·  " + compMs + " of " + totalMs + " milestones complete (" + pctComplete + "%)  ·  " + (state.tasks||[]).filter(t=>t.status==="done").length + " ad-hoc tasks completed", font: "Arial", size: 18, color: DARK }),
    ]}));

    selected.forEach(p => {
      const h = getHealth(p), comp = p.milestones.filter(m=>m.status==="complete").length;
      const hKey = h === "ON TRACK" ? "complete" : h === "AT RISK" ? "at-risk" : h === "CRITICAL" ? "blocked" : "complete";
      c.push(new Paragraph({ spacing: { after: 8 }, indent: { left: 200 }, children: [
        new TextRun({ text: SL[hKey] + "  ", font: "Arial", size: 18, color: SC[hKey] }),
        new TextRun({ text: p.shortName, font: "Arial", size: 18, bold: true, color: DARK }),
        new TextRun({ text: "  " + p.name + "  —  " + comp + "/" + p.milestones.length, font: "Arial", size: 18, color: GRAY }),
      ]}));
    });
    c.push(new Paragraph({ spacing: { after: 200 } }));

    // Quarterly review paragraph for the selected quarter (quarterly reports only)
    const qReview = type === "quarterly" && quarter ? ((goalsData && goalsData.quarterlyReviews) || {})["q" + quarter] : "";
    if (qReview && qReview.trim()) {
      c.push(new Paragraph({ spacing: { after: 60 }, children: [new TextRun({ text: "Q" + quarter + " Quarterly Review", font: "Times New Roman", size: 22, color: BLUE })] }));
      c.push(new Paragraph({ spacing: { after: 200 }, children: [new TextRun({ text: qReview.trim(), font: "Arial", size: 18, color: DARK })] }));
    }

    // Per-project checkin breakdown
    if (detail === "checkin") {
      c.push(new Paragraph({ border: { bottom: { color: "E0E0E0", space: 2, style: BorderStyle.SINGLE, size: 1 } }, spacing: { after: 120 }, children: [
        new TextRun({ text: "Project Updates", font: "Times New Roman", size: 22, color: BLUE }),
      ]}));
      for (const p of selected) {
        const compMs = p.milestones.filter(m => m.status === "complete");
        const inProgMs = p.milestones.filter(m => m.status === "in-progress" || m.status === "at-risk" || m.status === "blocked");
        const pTasks = (state.tasks||[]).filter(t => t.project === p.id && t.status === "done");
        if (!compMs.length && !inProgMs.length && !pTasks.length) continue;
        const h = getHealth(p);
        const hKey = h === "ON TRACK" ? "complete" : h === "AT RISK" ? "at-risk" : h === "CRITICAL" ? "blocked" : "complete";
        c.push(new Paragraph({ spacing: { before: 160, after: 20 }, children: [
          new TextRun({ text: p.shortName + "  ", font: "Times New Roman", size: 22, bold: true, color: BLUE }),
          new TextRun({ text: p.name, font: "Times New Roman", size: 22, color: DARK }),
          new TextRun({ text: "  ·  " + h, font: "Arial", size: 16, color: SC[hKey] }),
        ]}));
        if (inProgMs.length) {
          c.push(new Paragraph({ spacing: { after: 6 }, children: [new TextRun({ text: "ACTIVE MILESTONES", font: "Arial", size: 14, bold: true, color: LGRAY, characterSpacing: 80 })] }));
          inProgMs.forEach(m => c.push(new Paragraph({ spacing: { after: 4 }, indent: { left: 200 }, children: [
            new TextRun({ text: SL[m.status] + "  ", font: "Arial", size: 16, color: SC[m.status] || DARK }),
            new TextRun({ text: m.name, font: "Arial", size: 16, color: DARK }),
            m.target ? new TextRun({ text: "  — " + m.target, font: "Arial", size: 14, color: GRAY }) : new TextRun({ text: "" }),
          ]})));
        }
        if (compMs.length) {
          c.push(new Paragraph({ spacing: { before: inProgMs.length ? 60 : 0, after: 6 }, children: [new TextRun({ text: "COMPLETED MILESTONES", font: "Arial", size: 14, bold: true, color: LGRAY, characterSpacing: 80 })] }));
          compMs.forEach(m => c.push(new Paragraph({ spacing: { after: 4 }, indent: { left: 200 }, children: [
            new TextRun({ text: "✓  ", font: "Arial", size: 16, color: GREEN }),
            new TextRun({ text: m.name, font: "Arial", size: 16, color: GRAY }),
          ]})));
        }
        if (pTasks.length) {
          c.push(new Paragraph({ spacing: { before: (inProgMs.length || compMs.length) ? 60 : 0, after: 6 }, children: [new TextRun({ text: "AD-HOC TASKS COMPLETED", font: "Arial", size: 14, bold: true, color: LGRAY, characterSpacing: 80 })] }));
          pTasks.forEach(t => c.push(new Paragraph({ spacing: { after: 4 }, indent: { left: 200 }, children: [
            new TextRun({ text: "✓  ", font: "Arial", size: 16, color: GREEN }),
            new TextRun({ text: t.text, font: "Arial", size: 16, color: GRAY }),
          ]})));
        }
      }
      const unassignedTasks = (state.tasks||[]).filter(t => !t.project && t.status === "done");
      if (unassignedTasks.length) {
        c.push(new Paragraph({ spacing: { before: 160, after: 20 }, children: [
          new TextRun({ text: "Other Completed Tasks", font: "Times New Roman", size: 22, color: DARK }),
        ]}));
        unassignedTasks.forEach(t => c.push(new Paragraph({ spacing: { after: 4 }, indent: { left: 200 }, children: [
          new TextRun({ text: "✓  ", font: "Arial", size: 16, color: GREEN }),
          new TextRun({ text: t.text, font: "Arial", size: 16, color: GRAY }),
        ]})));
      }
      c.push(new Paragraph({ spacing: { after: 200 } }));
    }
    if (detail !== "summary" && detail !== "checkin" && goalsData && goalsData.goals && goalsData.goals.length) {
      c.push(new Paragraph({ border: { bottom: { color: "E0E0E0", space: 2, style: BorderStyle.SINGLE, size: 1 } }, spacing: { after: 160 }, children: [
        new TextRun({ text: "Progress by Goal", font: "Times New Roman", size: 22, color: BLUE }),
      ]}));
      const categories = [...new Set(goalsData.goals.map(g => g.category))];
      for (const cat of categories) {
        const catGoals = goalsData.goals.filter(g => g.category === cat);
        c.push(new Paragraph({ spacing: { before: 120, after: 40 }, children: [
          new TextRun({ text: cat.toUpperCase(), font: "Arial", size: 16, bold: true, color: LGRAY, characterSpacing: 80 }),
        ]}));
        for (const goal of catGoals) {
          c.push(new Paragraph({ spacing: { after: 30 }, children: [
            new TextRun({ text: goal.text, font: "Times New Roman", size: 20, color: DARK }),
          ]}));
          const linked = selected.filter(p => hasGoalRef(p.goalRefs, yr, goal.id));
          if (linked.length) {
            for (const p of linked) {
              const comp = p.milestones.filter(m => m.status === "complete").length;
              c.push(new Paragraph({ spacing: { after: 12 }, indent: { left: 240 }, children: [
                new TextRun({ text: p.shortName + ": " + p.name, font: "Arial", size: 18, bold: true, color: DARK }),
                new TextRun({ text: "  ·  " + getHealth(p) + "  ·  " + comp + "/" + p.milestones.length, font: "Arial", size: 16, color: GRAY }),
              ]}));
              const inProg = p.milestones.filter(m => m.status === "in-progress" && inRange(m.target));
              const atRsk = p.milestones.filter(m => (m.status === "at-risk" || m.status === "blocked") && inRange(m.target));
              const done = p.milestones.filter(m => m.status === "complete" && inRange(m.target)).slice(-3);
              done.forEach(m => c.push(new Paragraph({ spacing: { after: 4 }, indent: { left: 480 }, children: [new TextRun({ text: "✓  " + m.name, font: "Arial", size: 16, color: GRAY })] })));
              inProg.forEach(m => c.push(new Paragraph({ spacing: { after: 4 }, indent: { left: 480 }, children: [new TextRun({ text: "▸  " + m.name + (m.target ? " — " + m.target : ""), font: "Arial", size: 16, color: DARK })] })));
              atRsk.forEach(m => c.push(new Paragraph({ spacing: { after: 4 }, indent: { left: 480 }, children: [new TextRun({ text: "⚠  " + m.name, font: "Arial", size: 16, color: RED })] })));
            }
          }
          const linkedGoalTasks = (state.tasks || []).filter(t => hasGoalRef(t.goalRefs, yr, goal.id) && (inRange(t.created) || inRange(t.completed)));
          if (linkedGoalTasks.length) {
            linkedGoalTasks.forEach(t => c.push(new Paragraph({ spacing: { after: 4 }, indent: { left: 240 }, children: [
              new TextRun({ text: (t.status === "done" ? "✓  " : "○  "), font: "Arial", size: 16, color: t.status === "done" ? GREEN : GRAY }),
              new TextRun({ text: t.text, font: "Arial", size: 16, color: t.status === "done" ? GRAY : DARK }),
            ]})));
          }
        }
      }
      c.push(new Paragraph({ spacing: { after: 160 } }));
    }

    // Project detail tables
    if (detail === "full" || includeTables) {
      c.push(new Paragraph({ border: { bottom: { color: "E0E0E0", space: 2, style: BorderStyle.SINGLE, size: 1 } }, spacing: { after: 120 }, children: [
        new TextRun({ text: "Project Detail", font: "Times New Roman", size: 22, color: BLUE }),
      ]}));
      for (const p of selected) {
        const filteredMs = p.milestones.filter(m => inRange(m.target));
        if (!filteredMs.length) continue;
        c.push(new Paragraph({ spacing: { before: 100, after: 40 }, children: [
          new TextRun({ text: p.shortName + "  ", font: "Arial", size: 18, bold: true, color: BLUE }),
          new TextRun({ text: p.name, font: "Arial", size: 18, color: DARK }),
        ]}));
        const hdr = new TableRow({ children: ["Milestone","Target","Status","Owner / Notes"].map(h =>
          new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: h, font: "Arial", size: 16, bold: true, color: BLUE })] })],
            shading: { type: ShadingType.CLEAR, fill: "F5F5F5" }, borders: thinBottom,
            width: { size: h === "Milestone" ? 35 : h === "Owner / Notes" ? 35 : 15, type: WidthType.PERCENTAGE } })
        )});
        const rows = filteredMs.map(m => new TableRow({ children: [
          new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: m.name, font: "Arial", size: 16, color: m.status === "complete" ? GRAY : DARK })] })], borders: thinBottom }),
          new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: m.target || "—", font: "Arial", size: 16, color: GRAY })] })], borders: thinBottom }),
          new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: SL[m.status] + " " + m.status.replace(/-/g," "), font: "Arial", size: 16, color: SC[m.status] || DARK })] })], borders: thinBottom }),
          new TableCell({ children: [new Paragraph({ children: [
            m.owner ? new TextRun({ text: m.owner + "  ", font: "Arial", size: 14, bold: true, color: BLUE }) : new TextRun({ text: "" }),
            new TextRun({ text: m.notes || "", font: "Arial", size: 14, italics: true, color: GRAY }),
          ]})], borders: thinBottom }),
        ]}));
        c.push(new Table({ rows: [hdr, ...rows], width: { size: 100, type: WidthType.PERCENTAGE }, layout: TableLayoutType.FIXED }));
        c.push(new Paragraph({ spacing: { after: 60 } }));
      }
    }

    // Tasks
    const allTasks = (state.tasks||[]).filter(t => inRange(t.created) || inRange(t.completed));
    const showTasks = detail === "comprehensive" ? allTasks : allTasks.filter(t => t.status === "done");
    if (includeTasks && showTasks.length) {
      c.push(new Paragraph({ border: { bottom: { color: "E0E0E0", space: 2, style: BorderStyle.SINGLE, size: 1 } }, spacing: { before: 160, after: 80 }, children: [
        new TextRun({ text: "Tasks (" + showTasks.length + ")", font: "Times New Roman", size: 22, color: BLUE }),
      ]}));
      showTasks.forEach(t => {
        const proj = state.projects.find(p => p.id === t.project);
        const goalNames = (t.goalRefs || []).map(ref => {
          const { year: ry, id: rid } = parseGoalRef(ref, yr);
          const gd = ry === yr ? goalsData : readJSON(path.join(GOALS_DIR, ry + "_goals.json"), null);
          return gd && gd.goals ? gd.goals.find(g => g.id === rid)?.text : null;
        }).filter(Boolean);
        c.push(new Paragraph({ spacing: { after: 4 }, children: [
          new TextRun({ text: (t.status === "done" ? "✓" : "○") + "  ", font: "Arial", size: 16, color: t.status === "done" ? GREEN : GRAY }),
          proj ? new TextRun({ text: "[" + proj.shortName + "]  ", font: "Arial", size: 16, bold: true, color: GRAY }) : new TextRun({ text: "" }),
          new TextRun({ text: t.text, font: "Arial", size: 16, color: DARK }),
          t.owner ? new TextRun({ text: "  (" + t.owner + ")", font: "Arial", size: 14, color: BLUE }) : new TextRun({ text: "" }),
          goalNames.length ? new TextRun({ text: "  [Goal: " + goalNames.join(", ") + "]", font: "Arial", size: 14, italics: true, color: GRAY }) : new TextRun({ text: "" }),
        ]}));
      });
    }

    // Journal
    const filteredJournal = state.journal.filter(j => inRange(j.date));
    const journalToShow = detail === "comprehensive" ? filteredJournal : filteredJournal.slice(0, 8);
    if (journalToShow.length && detail !== "summary" && detail !== "checkin") {
      c.push(new Paragraph({ border: { bottom: { color: "E0E0E0", space: 2, style: BorderStyle.SINGLE, size: 1 } }, spacing: { before: 160, after: 80 }, children: [
        new TextRun({ text: "Recent Activity", font: "Times New Roman", size: 22, color: BLUE }),
      ]}));
      journalToShow.forEach(j => {
        const proj = state.projects.find(pr => pr.id === j.project);
        c.push(new Paragraph({ spacing: { after: 6 }, children: [
          new TextRun({ text: j.date + "  ", font: "Arial", size: 14, color: LGRAY }),
          new TextRun({ text: "[" + (proj?.shortName || "ALL") + "]  ", font: "Arial", size: 14, bold: true, color: GRAY }),
          new TextRun({ text: j.text, font: "Arial", size: 16, color: DARK }),
        ]}));
      });
    }

    if (notes) {
      c.push(new Paragraph({ spacing: { before: 200, after: 60 }, children: [new TextRun({ text: "Notes", font: "Times New Roman", size: 20, color: BLUE })] }));
      c.push(new Paragraph({ spacing: { after: 100 }, children: [new TextRun({ text: notes, font: "Arial", size: 18, color: DARK })] }));
    }

    const appTitle = cfg.name ? cfg.name + "'s Projects" : "My Projects";
    const doc = new Document({ sections: [{
      properties: { page: { margin: { top: 1200, bottom: 1000, left: 1100, right: 1100 } } },
      headers: { default: new Header({ children: [new Paragraph({ children: [
        new TextRun({ text: appTitle, font: "Times New Roman", size: 16, color: LGRAY }),
        new TextRun({ text: (cfg.team ? "  ·  " + cfg.team : "") + "  ·  " + today(), font: "Arial", size: 14, color: LGRAY }),
      ]})]})},
      footers: { default: new Footer({ children: [new Paragraph({ children: [
        new TextRun({ text: "Confidential" + (cfg.org ? "  ·  " + cfg.org : "") + "          Page ", font: "Arial", size: 14, color: LGRAY }),
        new TextRun({ children: [PageNumber.CURRENT], font: "Arial", size: 14, color: LGRAY }),
      ]})]})},
      children: c,
    }]});

    const buffer = await Packer.toBuffer(doc);
    const filename = today() + "_" + type + ".docx";
    fs.writeFileSync(path.join(REPORTS_DIR, filename), buffer);
    res.json({ ok: true, filename, downloadUrl: "/api/reports/" + filename });
  } catch (e) { console.error("DOCX error:", e); res.status(500).json({ error: e.message }); }
});

// ═══ XLSX COMPREHENSIVE EXPORT ═══
app.post("/api/reports/export-xlsx", (req, res) => {
  try {
    const xlsx = require("xlsx");
    const { projectIds, dateFrom = null, dateTo = null } = req.body;
    const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
    const yr = new Date().getFullYear();
    const goalsData = readJSON(path.join(GOALS_DIR, yr + "_goals.json"), null);
    const selected = projectIds && projectIds.length
      ? state.projects.filter(p => projectIds.includes(p.id))
      : state.projects.filter(p => !p.archived);
    const selectedIds = new Set(selected.map(p => p.id));

    const inRange = (dateStr) => {
      if (!dateStr) return true;
      if (dateFrom && dateStr < dateFrom) return false;
      if (dateTo && dateStr > dateTo) return false;
      return true;
    };

    const wb = xlsx.utils.book_new();
    const addSheet = (name, rows) => {
      const ws = xlsx.utils.json_to_sheet(rows.length ? rows : [{}]);
      xlsx.utils.book_append_sheet(wb, ws, name.slice(0, 31));
    };

    addSheet("Summary", selected.map(p => {
      const total = p.milestones.length;
      const comp = p.milestones.filter(m => m.status === "complete").length;
      return {
        ID: p.id, ShortName: p.shortName, Name: p.name, Owner: p.owner || "", Sponsor: p.sponsor || "",
        TargetDate: p.targetDate || "", Health: getHealth(p),
        MilestonesComplete: comp, MilestonesTotal: total,
        PercentComplete: total ? Math.round((comp / total) * 100) : 0,
      };
    }));

    const msRows = [];
    selected.forEach(p => p.milestones.filter(m => inRange(m.target)).forEach(m => msRows.push({
      ProjectShortName: p.shortName, ProjectName: p.name, Milestone: m.name, Target: m.target || "",
      Status: m.status, Owner: m.owner || "", Notes: m.notes || "",
    })));
    addSheet("Milestones", msRows);

    const taskRows = (state.tasks || []).filter(t => inRange(t.created) || inRange(t.completed))
      .filter(t => !t.project || selectedIds.has(t.project))
      .map(t => {
        const proj = state.projects.find(p => p.id === t.project);
        const goalNames = (t.goalRefs || []).map(ref => {
          const { year: ry, id: rid } = parseGoalRef(ref, yr);
          const gd = ry === yr ? goalsData : readJSON(path.join(GOALS_DIR, ry + "_goals.json"), null);
          return gd && gd.goals ? gd.goals.find(g => g.id === rid)?.text : null;
        }).filter(Boolean).join("; ");
        return {
          Project: proj ? proj.shortName : "", Task: t.text, Status: t.status,
          Created: t.created || "", Completed: t.completed || "", Owner: t.owner || "",
          Tags: (t.tags || []).join(", "), Notes: t.notes || "", "Goal(s)": goalNames,
        };
      });
    addSheet("Tasks", taskRows);

    const journalRows = state.journal.filter(j => inRange(j.date))
      .filter(j => j.project === "all" || !j.project || selectedIds.has(j.project))
      .map(j => {
        const proj = state.projects.find(p => p.id === j.project);
        return { Date: j.date, Project: proj ? proj.shortName : "All", Type: j.type || "", Text: j.text };
      });
    addSheet("Journal", journalRows);

    const riskRows = [];
    selected.forEach(p => (p.risks || []).forEach(r => riskRows.push({
      Project: p.shortName, Risk: r.text, Severity: r.severity,
    })));
    addSheet("Risks", riskRows);

    const depRows = [];
    selected.forEach(p => (p.dependencies || []).forEach(d => depRows.push({
      Project: p.shortName, Dependency: d,
    })));
    addSheet("Dependencies", depRows);

    const linkRows = [];
    selected.forEach(p => (p.links || []).forEach(l => linkRows.push({
      Project: p.shortName, Label: l.label, URL: l.url,
    })));
    addSheet("Links", linkRows);

    if (goalsData && goalsData.goals && goalsData.goals.length) {
      addSheet("Goals", goalsData.goals.map(g => ({
        Category: g.category, Goal: g.text, Status: g.status,
        LinkedProjects: state.projects.filter(p => hasGoalRef(p.goalRefs, yr, g.id)).map(p => p.shortName).join(", "),
        LinkedTasks: (state.tasks || []).filter(t => hasGoalRef(t.goalRefs, yr, g.id)).map(t => t.text).join("; "),
      })));
    }
    if (goalsData && goalsData.quarterlyReviews) {
      const qrRows = QUARTERS.filter(q => (goalsData.quarterlyReviews[q] || "").trim())
        .map(q => ({ Year: yr, Quarter: q.toUpperCase(), Review: goalsData.quarterlyReviews[q].trim() }));
      if (qrRows.length) addSheet("Quarterly Review", qrRows);
    }

    const buffer = xlsx.write(wb, { type: "buffer", bookType: "xlsx" });
    const filename = today() + "_xlsx-export.xlsx";
    fs.writeFileSync(path.join(REPORTS_DIR, filename), buffer);
    res.json({ ok: true, filename, downloadUrl: "/api/reports/" + filename });
  } catch (e) { console.error("XLSX error:", e); res.status(500).json({ error: e.message }); }
});

// ═══ AI REPORT → DOCX ═══
function mdRuns(line, TextRun, color = "333333") {
  const parts = [];
  const regex = /\*\*(.*?)\*\*/g;
  let last = 0, m;
  while ((m = regex.exec(line)) !== null) {
    if (m.index > last) parts.push(new TextRun({ text: line.slice(last, m.index), font: "Arial", size: 18, color }));
    parts.push(new TextRun({ text: m[1], font: "Arial", size: 18, bold: true, color }));
    last = regex.lastIndex;
  }
  if (last < line.length) parts.push(new TextRun({ text: line.slice(last), font: "Arial", size: 18, color }));
  return parts.length ? parts : [new TextRun({ text: line, font: "Arial", size: 18, color })];
}

app.post("/api/reports/ai-export-docx", async (req, res) => {
  try {
    const docx = require("docx");
    const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
            WidthType, BorderStyle, Header, Footer, PageNumber, ShadingType, TableLayoutType } = docx;
    const { text, type = "ai-report" } = req.body;
    if (!text) return res.status(400).json({ error: "text required" });
    const cfg = getConfig();
    const DARK = "333333", GRAY = "888888", LGRAY = "C0C0C0", RED = "E1251B", BLUE = "0F3A85";
    const noBorder = { top:{style:BorderStyle.NONE,size:0}, bottom:{style:BorderStyle.NONE,size:0}, left:{style:BorderStyle.NONE,size:0}, right:{style:BorderStyle.NONE,size:0} };
    const thinBottom = { ...noBorder, bottom:{style:BorderStyle.SINGLE,size:1,color:"E0E0E0"} };

    const c = [];
    const lines = text.split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      // Table block
      if (line.startsWith("|")) {
        const tLines = [];
        while (i < lines.length && lines[i].startsWith("|")) { tLines.push(lines[i]); i++; }
        const dataRows = tLines.filter(l => !/^\|[\s\-|:]+\|$/.test(l));
        if (dataRows.length > 1) {
          const rows = dataRows.map((row, ri) => {
            const cells = row.split("|").slice(1, -1);
            return new TableRow({ children: cells.map(cell => new TableCell({
              children: [new Paragraph({ children: [new TextRun({ text: cell.trim().replace(/\*\*/g,""), font:"Arial", size:16, bold:ri===0, color:ri===0?BLUE:DARK })] })],
              borders: thinBottom,
              shading: ri === 0 ? { type: ShadingType.CLEAR, fill: "F5F5F5" } : undefined,
            })) });
          });
          c.push(new Table({ rows, width:{size:100,type:WidthType.PERCENTAGE}, layout:TableLayoutType.FIXED }));
          c.push(new Paragraph({ spacing:{after:80} }));
        }
        continue;
      }

      if (line.startsWith("# ")) {
        c.push(new Paragraph({ spacing:{after:40}, children:[new TextRun({text:line.slice(2),font:"Times New Roman",size:28,color:RED})] }));
        i++; continue;
      }
      if (line.startsWith("## ")) {
        c.push(new Paragraph({ border:{bottom:{color:"E0E0E0",space:2,style:BorderStyle.SINGLE,size:1}}, spacing:{before:180,after:80}, children:[new TextRun({text:line.slice(3),font:"Times New Roman",size:22,color:BLUE})] }));
        i++; continue;
      }
      if (line.startsWith("### ")) {
        c.push(new Paragraph({ spacing:{before:120,after:40}, children:[new TextRun({text:line.slice(4),font:"Arial",size:18,bold:true,color:DARK})] }));
        i++; continue;
      }
      if (line.match(/^---+$/)) {
        c.push(new Paragraph({ border:{bottom:{color:"E0E0E0",space:4,style:BorderStyle.SINGLE,size:1}}, spacing:{after:80} }));
        i++; continue;
      }
      if (line.startsWith("- ") || line.startsWith("* ")) {
        c.push(new Paragraph({ spacing:{after:20}, indent:{left:240}, children: mdRuns(line.slice(2), TextRun, DARK) }));
        i++; continue;
      }
      if (!line.trim()) { i++; continue; }

      // Regular paragraph with inline bold
      c.push(new Paragraph({ spacing:{after:60}, children: mdRuns(line, TextRun, DARK) }));
      i++;
    }

    const appTitle = cfg.name ? cfg.name + "'s Projects" : "My Projects";
    const doc = new Document({ sections: [{
      properties: { page:{margin:{top:1200,bottom:1000,left:1100,right:1100}} },
      headers: { default: new Header({ children:[new Paragraph({children:[
        new TextRun({text:appTitle,font:"Times New Roman",size:16,color:LGRAY}),
        new TextRun({text:(cfg.team?"  ·  "+cfg.team:"")+"  ·  "+today(),font:"Arial",size:14,color:LGRAY}),
      ]})]})},
      footers: { default: new Footer({ children:[new Paragraph({children:[
        new TextRun({text:"Confidential"+(cfg.org?"  ·  "+cfg.org:"")+"          Page ",font:"Arial",size:14,color:LGRAY}),
        new TextRun({children:[PageNumber.CURRENT],font:"Arial",size:14,color:LGRAY}),
      ]})]})},
      children: c,
    }]});

    const buffer = await Packer.toBuffer(doc);
    const filename = today() + "_" + type + ".docx";
    fs.writeFileSync(path.join(REPORTS_DIR, filename), buffer);
    res.json({ ok: true, filename, downloadUrl: "/api/reports/" + filename });
  } catch (e) { console.error("AI DOCX error:", e); res.status(500).json({ error: e.message }); }
});

// ═══ ARCHIVE ═══
app.get("/api/archive", (req, res) => {
  const files = fs.readdirSync(ARCHIVE_DIR).filter(f => f.endsWith(".json")).sort().reverse();
  res.json(files.map(f => { const d = readJSON(path.join(ARCHIVE_DIR, f), {}); return { filename: f, markdownFile: f.replace(".json", ".md"), closedAt: d.closedAt, projectName: d.project?.name, shortName: d.project?.shortName, completionRate: d.statistics?.completionRate }; }));
});
app.get("/api/archive/:filename", (req, res) => {
  const file = path.resolve(ARCHIVE_DIR, req.params.filename);
  if (!file.startsWith(ARCHIVE_DIR + path.sep) && file !== ARCHIVE_DIR) return res.status(400).json({ error: "Invalid filename" });
  if (!fs.existsSync(file)) return res.status(404).json({ error: "Not found" });
  if (req.params.filename.endsWith(".md")) res.type("text/markdown").send(fs.readFileSync(file, "utf8"));
  else if (req.params.filename.endsWith(".docx")) res.download(file);
  else res.json(readJSON(file, {}));
});

app.post("/api/archive/:id/export-docx", async (req, res) => {
  try {
    const jsonFile = fs.readdirSync(ARCHIVE_DIR).find(f => f.startsWith(req.params.id) && f.endsWith(".json"));
    if (!jsonFile) return res.status(404).json({ error: "Not found" });
    const summary = readJSON(path.join(ARCHIVE_DIR, jsonFile), {});
    const cfg = getConfig();
    const docx = require("docx");
    const { Document, Packer, Paragraph, TextRun, Header, Footer, PageNumber, BorderStyle } = docx;
    const yr = new Date().getFullYear();
    const RED = "E1251B", BLUE = "0F3A85", DARK = "212121", GRAY = "888888";
    const appTitle = cfg.name ? cfg.name + "'s Projects" : "My Projects";
    const children = [];
    children.push(new Paragraph({ children: [new TextRun({ text: "Closure Report: " + summary.project.shortName + " — " + summary.project.name, font: "Times New Roman", size: 48, bold: true, color: RED })], spacing: { after: 200 } }));
    children.push(new Paragraph({ children: [new TextRun({ text: "Closed: " + summary.closeDate + "  |  Completion: " + summary.statistics.completionRate + "%", font: "Arial", size: 22, color: BLUE })], spacing: { after: 300 } }));
    const doc = new Document({ sections: [{ properties: {},
      headers: { default: new Header({ children: [new Paragraph({ children: [new TextRun({ text: appTitle + " — Archive", font: "Times New Roman", size: 18, bold: true, color: RED })] })] }) },
      footers: { default: new Footer({ children: [new Paragraph({ children: [
        new TextRun({ text: "Confidential" + (cfg.org ? "  ·  " + cfg.org : ""), font: "Arial", size: 16, color: GRAY }),
        new TextRun({ children: [PageNumber.CURRENT], font: "Arial", size: 14, color: GRAY }),
      ] })] }) },
      children }] });
    const buffer = await Packer.toBuffer(doc);
    const filename = jsonFile.replace(".json", ".docx");
    fs.writeFileSync(path.join(ARCHIVE_DIR, filename), buffer);
    res.json({ ok: true, filename, downloadUrl: "/api/archive/" + filename });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══ AI MEMORY ═══
function getMemory() {
  // Primary: profile.json.memory; fallback: memory.md (legacy)
  const profile = readJSON(PROFILE_FILE, null);
  if (profile && typeof profile.memory === "string" && profile.memory.trim()) return profile.memory.trim();
  if (!fs.existsSync(MEMORY_FILE)) return "";
  try { return fs.readFileSync(MEMORY_FILE, "utf8").trim(); } catch(_) { return ""; }
}
function saveMemory(content) {
  // Write to profile.json AND keep memory.md in sync
  const profile = readJSON(PROFILE_FILE, {});
  profile.memory = content;
  profile.memoryUpdatedAt = new Date().toISOString();
  fs.writeFileSync(PROFILE_FILE, JSON.stringify(profile, null, 2), "utf8");
  fs.writeFileSync(MEMORY_FILE, content, "utf8");
}

// ═══ CLAUDE AI ═══
const DEFAULT_AI_MODEL = "claude-sonnet-4-5";
const DEFAULT_CODING_AGENT_CMD = "claude --dangerously-skip-permissions";
let _tokenCache = { value: null, expiresAt: 0 };

function getAIConfig() {
  const cfg = getConfig();
  return {
    mode: "none",
    apiKey: "",
    baseUrl: "",
    model: "",
    tokenCmd: "",
    codingAgentCmd: DEFAULT_CODING_AGENT_CMD,
    ...(cfg.aiConfig || {}),
  };
}

function maskSecret(secret) {
  if (!secret) return "";
  return "••••••••" + (secret.length > 4 ? secret.slice(-4) : "");
}

function isMaskedSecret(value) {
  return typeof value === "string" && value.startsWith("••••••••");
}

// Env vars always win — preserves existing corporate SSO setups; config.json is the fallback
// for users without env vars configured.
function resolveAICredentials() {
  const tokenCmd = process.env.AI_TOKEN_CMD;
  if (tokenCmd) {
    return { mode: "tokenCmd", tokenCmd, baseUrl: process.env.AI_BASE_URL || "", model: process.env.AI_MODEL || "", source: "env" };
  }
  const envKey = process.env.AI_API_KEY || process.env.ANTHROPIC_API_KEY;
  if (envKey) {
    return { mode: "apiKey", apiKey: envKey, baseUrl: process.env.AI_BASE_URL || "", model: process.env.AI_MODEL || "", source: "env" };
  }
  const aiConfig = getAIConfig();
  if (aiConfig.mode === "tokenCmd" && aiConfig.tokenCmd) {
    return { mode: "tokenCmd", tokenCmd: aiConfig.tokenCmd, baseUrl: aiConfig.baseUrl, model: aiConfig.model, source: "config" };
  }
  if ((aiConfig.mode === "apiKey" || aiConfig.mode === "gateway") && aiConfig.apiKey) {
    return { mode: aiConfig.mode, apiKey: aiConfig.apiKey, baseUrl: aiConfig.baseUrl, model: aiConfig.model, source: "config" };
  }
  return { mode: "none", source: "none" };
}

function getAIModel() {
  return resolveAICredentials().model || DEFAULT_AI_MODEL;
}

function getAIBaseURL() {
  return resolveAICredentials().baseUrl || "";
}

function makeAnthropicClient(apiKey) {
  const Anthropic = require("@anthropic-ai/sdk");
  const baseUrl = getAIBaseURL();
  if (baseUrl) {
    // Some corporate gateways require Authorization: Bearer — override the SDK's default x-api-key header
    return new Anthropic({
      apiKey: "placeholder",
      baseURL: baseUrl,
      defaultHeaders: { authorization: "Bearer " + apiKey, "x-api-key": undefined },
    });
  }
  return new Anthropic({ apiKey });
}

// Gateway may prepend a "thinking" block when extended thinking is enabled,
// so the text block is not reliably at content[0].
function extractAIText(message) {
  const block = message.content.find(b => b.type === "text");
  if (!block) throw new Error("No text content in AI response");
  return block.text;
}

function getAIToken() {
  const now = Date.now();
  if (_tokenCache.value && _tokenCache.expiresAt > now + 30000) return _tokenCache.value;
  const creds = resolveAICredentials();
  if (creds.mode === "tokenCmd") {
    try {
      const { execSync } = require("child_process");
      const token = execSync(creds.tokenCmd, { timeout: 10000, shell: true }).toString().trim();
      if (!token) throw new Error("empty token");
      _tokenCache = { value: token, expiresAt: now + 270000 };
      return token;
    } catch (e) {
      throw new Error("Could not get AI token via token command: " + e.message);
    }
  }
  if (creds.apiKey) return creds.apiKey;
  throw new Error("No AI credentials configured. Set AI_API_KEY/AI_TOKEN_CMD in your environment, or configure AI in Settings.");
}

app.get("/api/ai-config", (req, res) => {
  const aiConfig = getAIConfig();
  const creds = resolveAICredentials();
  const secret = creds.mode === "tokenCmd" ? creds.tokenCmd : creds.apiKey;
  res.json({
    mode: creds.mode,
    configured: creds.mode !== "none",
    source: creds.source,
    maskedKey: secret ? maskSecret(secret) : "",
    baseUrl: aiConfig.baseUrl,
    model: aiConfig.model,
    codingAgentCmd: aiConfig.codingAgentCmd || DEFAULT_CODING_AGENT_CMD,
  });
});

app.put("/api/ai-config", (req, res) => {
  const existing = getAIConfig();
  const body = req.body || {};
  const apiKey = isMaskedSecret(body.apiKey) ? existing.apiKey : (body.apiKey || "");
  const tokenCmd = isMaskedSecret(body.tokenCmd) ? existing.tokenCmd : (body.tokenCmd || "");
  const updatedAIConfig = {
    mode: body.mode || existing.mode,
    apiKey,
    baseUrl: body.baseUrl !== undefined ? body.baseUrl : existing.baseUrl,
    model: body.model !== undefined ? body.model : existing.model,
    tokenCmd,
    codingAgentCmd: body.codingAgentCmd !== undefined ? body.codingAgentCmd : existing.codingAgentCmd,
  };
  const cfg = getConfig();
  const updated = { ...cfg, aiConfig: updatedAIConfig };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(updated, null, 2), "utf8");
  _configCache = updated;
  _tokenCache = { value: null, expiresAt: 0 };
  const creds = resolveAICredentials();
  const secret = creds.mode === "tokenCmd" ? creds.tokenCmd : creds.apiKey;
  res.json({
    ok: true,
    mode: creds.mode,
    source: creds.source,
    maskedKey: secret ? maskSecret(secret) : "",
    baseUrl: updatedAIConfig.baseUrl,
    model: updatedAIConfig.model,
    codingAgentCmd: updatedAIConfig.codingAgentCmd,
  });
});

app.post("/api/ai-config/test", async (req, res) => {
  try {
    const body = req.body || {};
    const existing = getAIConfig();
    const mode = body.mode || existing.mode;
    let apiKey;
    if (mode === "tokenCmd") {
      const tokenCmd = isMaskedSecret(body.tokenCmd) ? existing.tokenCmd : body.tokenCmd;
      if (!tokenCmd) throw new Error("No token command provided");
      const { execSync } = require("child_process");
      apiKey = execSync(tokenCmd, { timeout: 10000, shell: true }).toString().trim();
      if (!apiKey) throw new Error("Token command returned an empty token");
    } else if (mode === "apiKey" || mode === "gateway") {
      apiKey = isMaskedSecret(body.apiKey) ? existing.apiKey : body.apiKey;
      if (!apiKey) throw new Error("No API key provided");
    } else {
      throw new Error("Select a mode before testing");
    }
    const Anthropic = require("@anthropic-ai/sdk");
    const baseUrl = body.baseUrl !== undefined ? body.baseUrl : existing.baseUrl;
    const client = baseUrl
      ? new Anthropic({ apiKey: "placeholder", baseURL: baseUrl, defaultHeaders: { authorization: "Bearer " + apiKey, "x-api-key": undefined } })
      : new Anthropic({ apiKey });
    const model = (body.model !== undefined ? body.model : existing.model) || DEFAULT_AI_MODEL;
    const message = await client.messages.create({
      model,
      max_tokens: 16,
      messages: [{ role: "user", content: "Reply with the single word OK." }],
    });
    extractAIText(message);
    res.json({ ok: true });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post("/api/claude", async (req, res) => {
  try {
    const apiKey = getAIToken();
    const client = makeAnthropicClient(apiKey);
    const { prompt } = req.body;
    if (!prompt) return res.status(400).json({ error: "prompt required" });
    const mem = getMemory();
    const userContent = mem
      ? [
          { type: "text", text: `Project context and memory:\n\n${mem}`, cache_control: { type: "ephemeral" } },
          { type: "text", text: prompt },
        ]
      : prompt;
    const message = await client.messages.create({
      model: getAIModel(),
      max_tokens: 2048,
      messages: [{ role: "user", content: userContent }]
    });
    res.json({ ok: true, text: extractAIText(message) });
  } catch (e) {
    console.error("Claude API error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══ PROFILE (AI) ═══
app.get("/api/profile", (req, res) => {
  const profile = readJSON(PROFILE_FILE, null);
  if (!profile) return res.json(null);
  // Inject memory if not yet stored in profile.json (migration from memory.md)
  if (!profile.memory && fs.existsSync(MEMORY_FILE)) {
    try { profile.memory = fs.readFileSync(MEMORY_FILE, "utf8").trim(); } catch(_) {}
  }
  res.json(profile);
});

app.patch("/api/profile", (req, res) => {
  const existing = readJSON(PROFILE_FILE, null);
  if (!existing) return res.status(404).json({ error: "No profile yet — generate one first" });
  const merged = { ...existing, ...req.body, updatedAt: new Date().toISOString(), manuallyEdited: true };
  fs.writeFileSync(PROFILE_FILE, JSON.stringify(merged, null, 2), "utf8");
  // Keep memory.md in sync if memory field was updated
  if (typeof req.body.memory === "string") fs.writeFileSync(MEMORY_FILE, req.body.memory, "utf8");
  res.json({ ok: true, profile: merged });
});

app.post("/api/profile/generate", async (req, res) => {
  try {
    const apiKey = getAIToken();
    const client = makeAnthropicClient(apiKey);
    const { notes } = readJSON(NOTES_FILE, { notes: [] });
    if (!notes.length) return res.json({ ok: false, error: "No notes to analyze" });
    const { folders } = readJSON(FOLDERS_FILE, { folders: [] });

    // Build condensed corpus — title + folder path + first 250 chars of content
    const corpus = notes.map(n => {
      const loc = getFolderPath(folders, n.folderId).join(" / ");
      const snippet = (n.content || "").replace(/<[^>]+>/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, 250);
      return `[${loc}]\nTitle: ${n.title || "Untitled"}\n${snippet ? "Content: " + snippet : ""}`;
    }).join("\n\n");

    const prompt = `You are building a personal knowledge profile for someone based on their notes. Analyze the notes and return ONLY a valid JSON object with exactly this structure (no other text, no markdown, no explanation):
{
  "summary": "2-3 sentence professional overview of who this person is",
  "role": "their current role, team, and company context",
  "workThemes": ["key recurring work themes, 3-8 words each"],
  "skills": ["technical and professional skills evident in the notes"],
  "knowledge": ["domains of knowledge — pharma, software, process, etc."],
  "activeProjects": ["current or recent project names/areas"],
  "relationships": [{"name": "person name", "context": "brief relationship context"}],
  "interests": ["personal interests and hobbies from notes"],
  "insights": ["3-5 interesting observations about work style, priorities, or expertise"],
  "tags": ["20-30 searchable single-word or short tags"]
}

NOTES CORPUS (${notes.length} notes):
${corpus}`;

    const message = await client.messages.create({
      model: getAIModel(),
      max_tokens: 3000,
      messages: [{ role: "user", content: prompt }]
    });

    const raw = extractAIText(message);
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return res.status(500).json({ ok: false, error: "No JSON in response" });
    const profile = JSON.parse(jsonMatch[0]);
    profile.updatedAt = new Date().toISOString();
    profile.noteCount = notes.length;
    fs.writeFileSync(PROFILE_FILE, JSON.stringify(profile, null, 2), "utf8");
    res.json({ ok: true, profile });
  } catch (e) {
    console.error("Profile generate error:", e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ═══ SCAN NOTES (AI) ═══
function buildScanSystemPrompt(cfg, existing) {
  const projectList = existing.length
    ? existing.map(p => `  {id:"${p.id}", name:"${p.name}", shortName:"${p.shortName}"}`).join("\n")
    : "  (none yet)";
  return `You are helping ${cfg.name || "a professional"}${cfg.team ? " (" + cfg.team + ")" : ""}${cfg.org ? " at " + cfg.org : ""} manage their workload.

Analyze the content and extract actionable work items. Follow these rules strictly:

QUALITY OVER QUANTITY: Extract only the most important, distinct items. Aim for 3–8 tasks, 2–5 milestones, and 2–5 journal entries. Never extract every sentence.

CONCISENESS REQUIRED — paraphrase all items, never copy verbatim text:
  - Task text: 10–80 characters, starts with an action verb (e.g. "Draft MTS validation protocol")
  - Milestone name: 10–60 characters, a concrete deliverable (e.g. "MTS UAT sign-off complete")
  - Journal text: 1–2 sentences max
  - Project name: ≤40 characters

Classify each item as:
PROJECT — Multi-week initiative with phases and a strategic deliverable. NOT a project: anything completable in 1–2 days.
MILESTONE — A concrete deliverable or checkpoint within a project. Be generous with milestones — link to existing or plausible new projects.
TASK — Single discrete action, completable in hours to one day. Starts with a verb.
JOURNAL — Decision, risk, blocker, or important context worth remembering. Keep to 1–2 sentences.
SKIP — Other people's responsibilities, admin trivia, or anything redundant with a task/milestone.

Existing projects:
${projectList}

Return ONLY valid JSON with no markdown fencing:
{
  "projects":   [{"name":"≤40 chars","description":"≤80 chars","targetDate":"YYYY-MM-DD or null","confidence":0.9,"sourceHint":"≤12-word quote"}],
  "milestones": [{"name":"≤60 chars","projectRef":"existing project id OR new project name OR null","target":"YYYY-MM-DD or null","confidence":0.8,"sourceHint":"≤12-word quote"}],
  "tasks":      [{"text":"≤80 chars, starts with verb","projectRef":"existing project id OR new project name OR null","confidence":0.9,"sourceHint":"≤12-word quote"}],
  "journal":    [{"text":"1-2 sentences","type":"decision|risk|action|note|meeting","date":"YYYY-MM-DD","confidence":0.9}]
}
If a milestone's projectRef names a project not in the existing list, include that project in "projects" too.`;
}

app.post("/api/scan", (req, res, next) => getUpload().array("files", 20)(req, res, next), async (req, res) => {
  const tempFiles = (req.files || []).map(f => f.path);
  try {
    const cfg = getConfig();
    const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
    const existing = state.projects.map(p => ({ id: p.id, name: p.name, shortName: p.shortName }));

    const textParts = [];
    const imageBlocks = [];

    for (const file of (req.files || [])) {
      const ext = path.extname(file.originalname).toLowerCase();
      const label = file.originalname;
      if (ext === ".txt") {
        textParts.push(`--- ${label} ---\n${fs.readFileSync(file.path, "utf8")}`);
      } else if (ext === ".docx") {
        const result = await require("mammoth").extractRawText({ path: file.path });
        textParts.push(`--- ${label} ---\n${result.value}`);
      } else if (ext === ".xlsx" || ext === ".xls") {
        const xlsx = require("xlsx");
        const wb = xlsx.readFile(file.path);
        let text = "";
        wb.SheetNames.forEach(sn => { text += `[Sheet: ${sn}]\n${xlsx.utils.sheet_to_csv(wb.Sheets[sn])}\n`; });
        textParts.push(`--- ${label} ---\n${text}`);
      } else if (ext === ".pptx" || ext === ".ppt") {
        const AdmZip = require("adm-zip");
        const zip = new AdmZip(file.path);
        const slides = zip.getEntries()
          .filter(e => /^ppt\/slides\/slide\d+\.xml$/.test(e.entryName))
          .sort((a, b) => a.entryName.localeCompare(b.entryName));
        const text = slides.map(e => e.getData().toString("utf8").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()).join("\n");
        textParts.push(`--- ${label} ---\n${text}`);
      } else if (ext === ".mht" || ext === ".mhtml") {
        const pages = parseMhtFile(file.path);
        // Limit total scan content — take first 30 pages to avoid token overflow
        const limited = pages.slice(0, 30);
        limited.forEach(p => textParts.push(`--- ${label} / ${p.filename} ---\n${p.text.slice(0, 3000)}`));
      } else if ([".jpg",".jpeg",".png",".gif",".webp"].includes(ext)) {
        const mime = {".jpg":"image/jpeg",".jpeg":"image/jpeg",".png":"image/png",".gif":"image/gif",".webp":"image/webp"}[ext];
        imageBlocks.push({ type: "image", source: { type: "base64", media_type: mime, data: fs.readFileSync(file.path).toString("base64") } });
      }
    }

    const pasteText = (req.body.pasteText || "").trim();
    if (pasteText) textParts.unshift(`--- Pasted Notes ---\n${pasteText}`);

    if (!textParts.length && !imageBlocks.length) return res.status(400).json({ error: "No content to scan" });

    const systemText = buildScanSystemPrompt(cfg, existing);
    const mem = getMemory();
    const userContent = [];
    if (mem) {
      userContent.push({ type: "text", text: `Project context and memory:\n\n${mem}`, cache_control: { type: "ephemeral" } });
    }
    userContent.push(
      { type: "text", text: systemText + "\n\nContent to analyze:\n\n" + textParts.join("\n\n") },
      ...imageBlocks,
    );

    const apiKey = getAIToken();
    const client = makeAnthropicClient(apiKey);
    const message = await client.messages.create({
      model: getAIModel(), max_tokens: 4096,
      messages: [{ role: "user", content: userContent }],
    });

    let raw = extractAIText(message).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
    let suggestions;
    try { suggestions = JSON.parse(raw); }
    catch(e) { return res.status(500).json({ error: "Claude returned unparseable JSON", raw: raw.slice(0,300) }); }

    suggestions.projects   = suggestions.projects   || [];
    suggestions.milestones = suggestions.milestones || [];
    suggestions.tasks      = suggestions.tasks      || [];
    suggestions.journal    = suggestions.journal    || [];

    // Auto-promote orphaned milestone projectRefs into project suggestions
    const knownNames = new Set([
      ...existing.map(p => p.name.toLowerCase()),
      ...suggestions.projects.map(p => p.name.toLowerCase()),
    ]);
    suggestions.milestones.forEach(m => {
      if (m.projectRef && !existing.find(p => p.id === m.projectRef)) {
        const lower = m.projectRef.toLowerCase();
        if (!knownNames.has(lower)) {
          suggestions.projects.push({ name: m.projectRef, description: "", targetDate: null, confidence: 0.7, sourceHint: m.sourceHint || "" });
          knownNames.add(lower);
        }
      }
    });

    [...suggestions.projects, ...suggestions.milestones, ...suggestions.tasks, ...suggestions.journal]
      .forEach(item => { item._uid = uid(); });

    tempFiles.forEach(f => { try { fs.unlinkSync(f); } catch(_) {} });
    res.json({ ok: true, suggestions, fileCount: (req.files||[]).length + (pasteText ? 1 : 0) });
  } catch(e) {
    tempFiles.forEach(f => { try { fs.unlinkSync(f); } catch(_) {} });
    console.error("Scan error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// Scan a single existing note by ID
app.post("/api/scan/note/:id", async (req, res) => {
  try {
    const { notes } = readJSON(NOTES_FILE, { notes: [] });
    const note = (notes || []).find(n => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: "Note not found" });

    let text = "";
    const htmlFile = path.join(NOTES_HTML_DIR, note.id + ".html");
    if (note.richContent && fs.existsSync(htmlFile)) {
      const $ = require("cheerio").load(fs.readFileSync(htmlFile, "utf8"), { decodeEntities: true });
      text = $.text().replace(/\s+/g, " ").trim().slice(0, 12000);
    } else {
      text = (note.content || "").trim().slice(0, 12000);
    }
    if (!text) return res.status(400).json({ error: "Note has no text content to scan" });

    const cfg = getConfig();
    const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
    const existing = state.projects.map(p => ({ id: p.id, name: p.name, shortName: p.shortName }));

    const systemText = buildScanSystemPrompt(cfg, existing);
    const mem = getMemory();
    const userContent = [];
    if (mem) userContent.push({ type: "text", text: `Project context and memory:\n\n${mem}`, cache_control: { type: "ephemeral" } });
    userContent.push({ type: "text", text: systemText + "\n\nNote: " + (note.title || "Untitled") + "\n\n" + text });

    const apiKey = getAIToken();
    const client = makeAnthropicClient(apiKey);
    const message = await client.messages.create({
      model: getAIModel(), max_tokens: 4096,
      messages: [{ role: "user", content: userContent }],
    });

    let raw = extractAIText(message).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
    let suggestions;
    try { suggestions = JSON.parse(raw); }
    catch(e) { return res.status(500).json({ error: "Claude returned unparseable JSON", raw: raw.slice(0,300) }); }

    suggestions.projects   = suggestions.projects   || [];
    suggestions.milestones = suggestions.milestones || [];
    suggestions.tasks      = suggestions.tasks      || [];
    suggestions.journal    = suggestions.journal    || [];

    const knownNames = new Set([
      ...existing.map(p => p.name.toLowerCase()),
      ...suggestions.projects.map(p => p.name.toLowerCase()),
    ]);
    suggestions.milestones.forEach(m => {
      if (m.projectRef && !existing.find(p => p.id === m.projectRef)) {
        const lower = m.projectRef.toLowerCase();
        if (!knownNames.has(lower)) {
          suggestions.projects.push({ name: m.projectRef, description: "", targetDate: null, confidence: 0.7, sourceHint: "" });
          knownNames.add(lower);
        }
      }
    });

    [...suggestions.projects, ...suggestions.milestones, ...suggestions.tasks, ...suggestions.journal]
      .forEach(item => { item._uid = uid(); });

    res.json({ ok: true, suggestions, noteTitle: note.title || "Note" });
  } catch(e) {
    console.error("Scan note error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/scan/apply", (req, res) => {
  try {
    const { projects = [], milestones = [], tasks = [], journal = [] } = req.body;
    const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
    if (!state.tasks) state.tasks = [];
    if (!state.journal) state.journal = [];

    const newProjMap = {};
    for (const p of projects) {
      const id = uid();
      newProjMap[p.name.toLowerCase()] = id;
      const shortName = p.name.split(/\s+/).filter(Boolean).map(w => w[0]).join("").toUpperCase().slice(0, 4) || "PROJ";
      state.projects.push({ id, name: p.name, shortName, color: "#0F3A85", owner: "", sponsor: "",
        targetDate: p.targetDate || null, archived: false, description: p.description || "",
        dependencies: [], risks: [], milestones: [], goalRefs: [] });
    }

    const resolveRef = ref => {
      if (!ref) return null;
      if (state.projects.find(p => p.id === ref)) return ref;
      const lower = ref.toLowerCase();
      return newProjMap[lower] || (state.projects.find(p => p.name.toLowerCase() === lower) || {}).id || null;
    };

    for (const m of milestones) {
      const proj = state.projects.find(p => p.id === resolveRef(m.projectRef));
      if (proj) proj.milestones.push({ id: uid(), name: m.name, target: m.target || null, status: "not-started", notes: "" });
    }

    for (const t of tasks) {
      state.tasks.unshift({ id: uid(), text: t.text, status: "open", created: today(), completed: null,
        notes: "", tags: [], project: resolveRef(t.projectRef), owner: "", bullets: [], links: [], goalRefs: [] });
    }

    for (const j of journal) {
      state.journal.unshift({ id: uid(), date: j.date || today(), text: j.text, project: "all", type: j.type || "note" });
    }

    saveState(state);
    res.json({ ok: true, added: { projects: projects.length, milestones: milestones.length, tasks: tasks.length, journal: journal.length } });
  } catch(e) {
    console.error("Scan apply error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══ MEMORY ═══
app.get("/api/memory", (req, res) => {
  res.json({ ok: true, content: getMemory() });
});

app.put("/api/memory", (req, res) => {
  try {
    const { content } = req.body;
    if (typeof content !== "string") return res.status(400).json({ error: "content required" });
    saveMemory(content);
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/memory/refresh", async (req, res) => {
  try {
    const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
    const projectSummary = state.projects.filter(p => !p.archived).map(p => {
      const ms = (p.milestones || []).map(m => `  - [${m.status}] ${m.name}${m.target ? " (target: " + m.target + ")" : ""}`).join("\n");
      return `Project: ${p.name} (${p.shortName}) — ${p.description || "no description"}\n${ms}`;
    }).join("\n\n");
    const recentJournal = (state.journal || []).slice(0, 20).map(j => `[${j.date}] ${j.type}: ${j.text}`).join("\n");
    const openTasks = (state.tasks || []).filter(t => t.status === "open").slice(0, 30).map(t => `- ${t.text}`).join("\n");
    const existing = getMemory();

    const refreshPrompt = `You are maintaining a project memory file for ${(getConfig() || {}).name || "a professional"}.

Current state summary:

ACTIVE PROJECTS:
${projectSummary || "(none)"}

RECENT JOURNAL ENTRIES:
${recentJournal || "(none)"}

OPEN TASKS:
${openTasks || "(none)"}

EXISTING MEMORY FILE:
${existing || "(empty)"}

Rewrite the memory file to be a concise, accurate reference (max 800 words). Include:
- Key projects and their current status/phase
- Important decisions, risks, or blockers from recent journal entries
- Recurring themes or patterns in the work
- Context that would help an AI assistant give better suggestions in future sessions

Write in clear, factual prose. No markdown headers needed — plain paragraphs are fine.`;

    const apiKey = getAIToken();
    const client = makeAnthropicClient(apiKey);
    const message = await client.messages.create({
      model: getAIModel(), max_tokens: 1200,
      messages: [{ role: "user", content: refreshPrompt }],
    });
    const newMemory = extractAIText(message).trim();
    saveMemory(newMemory);
    res.json({ ok: true, content: newMemory });
  } catch(e) {
    console.error("Memory refresh error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══ OBSIDIAN SYNC ═══
function profileToMarkdown(profile) {
  const cfg = getConfig();
  const lines = [];
  const dt = new Date().toISOString().slice(0, 10);
  lines.push("---");
  lines.push(`updated: ${dt}`);
  lines.push("tags: [profile, work]");
  lines.push("---");
  lines.push("");
  lines.push(`# ${cfg.name || "My"} — Profile`);
  lines.push("");
  if (profile.summary) { lines.push("## Summary"); lines.push(""); lines.push(profile.summary); lines.push(""); }
  if (profile.role) { lines.push("## Role"); lines.push(""); lines.push(profile.role); lines.push(""); }
  if (profile.workThemes?.length) { lines.push("## Work Themes"); lines.push(""); profile.workThemes.forEach(t => lines.push("- " + t)); lines.push(""); }
  if (profile.skills?.length) { lines.push("## Skills"); lines.push(""); profile.skills.forEach(s => lines.push("- " + s)); lines.push(""); }
  if (profile.knowledge?.length) { lines.push("## Knowledge"); lines.push(""); profile.knowledge.forEach(k => lines.push("- " + k)); lines.push(""); }
  if (profile.activeProjects?.length) { lines.push("## Active Projects"); lines.push(""); profile.activeProjects.forEach(p => lines.push("- " + p)); lines.push(""); }
  if (profile.relationships?.length) {
    lines.push("## Relationships"); lines.push("");
    profile.relationships.forEach(r => lines.push(`- **${r.name}** — ${r.context || ""}`));
    lines.push("");
  }
  if (profile.interests?.length) { lines.push("## Interests"); lines.push(""); profile.interests.forEach(i => lines.push("- " + i)); lines.push(""); }
  if (profile.insights?.length) { lines.push("## Insights"); lines.push(""); profile.insights.forEach(i => lines.push("- " + i)); lines.push(""); }
  if (profile.tags?.length) { lines.push("## Tags"); lines.push(""); lines.push(profile.tags.join(", ")); lines.push(""); }
  if (profile.memory) { lines.push("## Memory Notes"); lines.push(""); lines.push(profile.memory); lines.push(""); }
  return lines.join("\n");
}

app.post("/api/obsidian/push", (req, res) => {
  const obsidianProfileFile = getVaultProfileFile();
  if (!obsidianProfileFile) return res.status(400).json({ error: "Second Brain location not configured. Set it in Settings." });
  try {
    const profile = readJSON(PROFILE_FILE, null);
    if (!profile) return res.status(404).json({ error: "No profile to push" });
    const md = profileToMarkdown(profile);
    const dir = path.dirname(obsidianProfileFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(obsidianProfileFile, md, "utf8");
    res.json({ ok: true, path: obsidianProfileFile });
  } catch(e) {
    console.error("Obsidian push error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/obsidian/pull", async (req, res) => {
  const obsidianProfileFile = getVaultProfileFile();
  const obsidianVault = getVaultPath();
  if (!obsidianProfileFile) return res.status(400).json({ error: "Second Brain location not configured. Set it in Settings." });
  try {
    const sections = [];
    // Read existing profile.md from vault (if it exists)
    if (fs.existsSync(obsidianProfileFile)) {
      sections.push("=== VAULT: _claude/artifacts/profile.md ===\n" + fs.readFileSync(obsidianProfileFile, "utf8"));
    }
    // Read team.md for relationship info
    const teamFile = path.join(obsidianVault, "04-people", "team.md");
    if (fs.existsSync(teamFile)) {
      sections.push("=== VAULT: 04-people/team.md ===\n" + fs.readFileSync(teamFile, "utf8"));
    }
    // Read any .md files in 01-lp1-work (top-level only)
    const lpWorkDir = path.join(obsidianVault, "01-lp1-work");
    if (fs.existsSync(lpWorkDir)) {
      fs.readdirSync(lpWorkDir).filter(f => f.endsWith(".md")).slice(0, 5).forEach(f => {
        const content = fs.readFileSync(path.join(lpWorkDir, f), "utf8");
        sections.push(`=== VAULT: 01-lp1-work/${f} ===\n${content.slice(0, 2000)}`);
      });
    }
    if (!sections.length) return res.json({ ok: true, message: "No relevant vault files found", merged: null });

    const currentProfile = readJSON(PROFILE_FILE, {});
    const apiKey = getAIToken();
    const client = makeAnthropicClient(apiKey);

    // Ask Claude to extract ONLY new additions — small output, easy to parse reliably
    const existingSummary = {
      relationships: (currentProfile.relationships || []).map(r => r.name),
      skills: (currentProfile.skills || []).slice(0, 10),
      knowledge: (currentProfile.knowledge || []).slice(0, 10),
      workThemes: (currentProfile.workThemes || []),
      activeProjects: (currentProfile.activeProjects || []),
    };

    const prompt = `You are extracting NEW information from Obsidian vault files to add to a user profile. Only return things NOT already present. Return ONLY a valid JSON object — no markdown, no explanation.

ALREADY IN PROFILE (don't repeat these):
- Relationships: ${existingSummary.relationships.join(", ") || "none"}
- Skills (sample): ${existingSummary.skills.join(", ") || "none"}
- Knowledge (sample): ${existingSummary.knowledge.join(", ") || "none"}
- Work Themes: ${existingSummary.workThemes.join(", ") || "none"}
- Active Projects: ${existingSummary.activeProjects.join(", ") || "none"}

VAULT FILES:
${sections.join("\n\n")}

Return JSON with ONLY the new items to add (omit any array that has nothing new):
{
  "relationships": [{"name": "...", "context": "..."}],
  "skills": ["new skill"],
  "knowledge": ["new knowledge domain"],
  "workThemes": ["new theme"],
  "activeProjects": ["new project"],
  "interests": ["new interest"],
  "insights": ["new insight"],
  "tags": ["new tag"]
}`;

    const message = await client.messages.create({
      model: getAIModel(), max_tokens: 1500,
      messages: [{ role: "user", content: prompt }],
    });
    const raw = extractAIText(message);
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return res.status(500).json({ ok: false, error: "No JSON in response from Claude" });
    const additions = JSON.parse(jsonMatch[0]);

    // Merge additions into current profile (union — never remove existing)
    const dedup = (existing, newItems) => {
      const lc = new Set((existing || []).map(s => (typeof s === "string" ? s : s.name || "").toLowerCase()));
      return [...(existing || []), ...(newItems || []).filter(s => !lc.has((typeof s === "string" ? s : s.name || "").toLowerCase()))];
    };
    const merged = { ...currentProfile };
    ["skills","knowledge","workThemes","activeProjects","interests","insights","tags"].forEach(field => {
      if (additions[field]?.length) merged[field] = dedup(currentProfile[field], additions[field]);
    });
    if (additions.relationships?.length) merged.relationships = dedup(currentProfile.relationships, additions.relationships);
    merged.obsidianLastSync = new Date().toISOString();

    res.json({ ok: true, merged, additionSummary: Object.fromEntries(Object.entries(additions).map(([k,v]) => [k, Array.isArray(v) ? v.length : 0])) });
  } catch(e) {
    console.error("Obsidian pull error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══ MICROSOFT 365 MCP ═══
// The Daily Briefing's coding-agent subprocess reads MCP server config from the same
// ~/.claude.json that `claude mcp add` writes to — check that file directly rather than
// shelling out to `claude mcp list` on every status poll.
function getM365MCPStatus() {
  const claudeConfigPath = path.join(process.env.USERPROFILE || process.env.HOME || "", ".claude.json");
  const cfg = readJSON(claudeConfigPath, {});
  const entry = (cfg.mcpServers || {}).ms365;
  return { configured: !!entry, command: entry ? [entry.command, ...(entry.args || [])].join(" ") : null };
}

app.get("/api/mcp/m365-status", (req, res) => {
  res.json(getM365MCPStatus());
});

app.post("/api/mcp/m365-register", (req, res) => {
  const { spawn } = require("child_process");
  // Registers the standard Microsoft 365 MCP server (@softeria/ms-365-mcp-server) in
  // org mode (Teams/Outlook) under Claude Code's user-scoped MCP config. Requires the
  // npm registry to be reachable — on networks that block registry.npmjs.org this will
  // fail with an ECONNRESET-style error, which is surfaced verbatim below.
  const proc = spawn("claude", ["mcp", "add", "ms365", "-s", "user", "--", "cmd", "/c", "npx -y @softeria/ms-365-mcp-server --org-mode"], {
    shell: true,
    windowsHide: true,
    env: { ...process.env, HOME: process.env.USERPROFILE || process.env.HOME || "" },
  });
  let out = "";
  proc.stdout?.on("data", d => out += d.toString());
  proc.stderr?.on("data", d => out += d.toString());
  proc.on("error", e => res.json({ ok: false, error: e.message }));
  proc.on("exit", code => {
    const status = getM365MCPStatus();
    res.json({ ok: code === 0 && status.configured, code, output: out.trim(), status });
  });
});

// ═══ DAILY BRIEFING ═══
let _briefingStatus = { status: "idle", startedAt: null, completedAt: null, error: null };

function getBriefingData() {
  if (!fs.existsSync(BRIEFING_FILE)) return null;
  try { return JSON.parse(fs.readFileSync(BRIEFING_FILE, "utf8")); } catch(_) { return null; }
}

app.get("/api/briefing", (req, res) => {
  res.json({ ok: true, data: getBriefingData(), status: _briefingStatus });
});

function getResolved() {
  if (!fs.existsSync(RESOLVED_FILE)) return [];
  try {
    const all = JSON.parse(fs.readFileSync(RESOLVED_FILE, "utf8"));
    const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - 30);
    return all.filter(r => new Date(r.resolvedAt) > cutoff);
  } catch(_) { return []; }
}
function saveResolved(list) {
  fs.writeFileSync(RESOLVED_FILE, JSON.stringify(list, null, 2));
}

app.get("/api/briefing/resolved", (req, res) => {
  res.json({ ok: true, resolved: getResolved() });
});

app.post("/api/briefing/resolve", (req, res) => {
  const { from_email, subject, source, reason } = req.body;
  if (!subject) return res.status(400).json({ error: "subject required" });
  const list = getResolved();
  const existing = list.findIndex(r => r.from_email === from_email && r.subject === subject);
  const entry = { resolvedAt: new Date().toISOString(), reason: reason || "complete", from_email: from_email || "", subject, source: source || "outlook" };
  if (existing >= 0) list[existing] = entry; else list.push(entry);
  saveResolved(list);
  res.json({ ok: true });
});

app.delete("/api/briefing/resolve", (req, res) => {
  const { from_email, subject } = req.body;
  const list = getResolved().filter(r => !(r.from_email === from_email && r.subject === subject));
  saveResolved(list);
  res.json({ ok: true });
});

app.post("/api/briefing/run", (req, res) => {
  if (_briefingStatus.status === "running") {
    return res.json({ ok: false, error: "Briefing scan already in progress" });
  }
  const outputPath = BRIEFING_FILE.replace(/\\/g, "/");
  const jsonShape = `{\n  "metadata": { "generated_at": "<ISO timestamp>", "scan_window": "<e.g. last 24 hours>", "total_scanned": 0, "total_action_items": 0 },\n  "summary": { "p1": 0, "p2": 0, "p3": 0, "p4": 0 },\n  "items": [\n    { "id": "1", "priority": "P1", "category": "Email", "from_name": "Jane Smith", "subject": "Approval needed", "action_required": "Review and approve by EOD", "deadline": "2026-04-27", "deep_link": null, "source": "outlook", "body_preview": "..." }\n  ]\n}`;

  // Embed the skill instructions directly so Claude doesn't need the skill registered
  let skillBody = null;
  const cfg = getConfig();
  const skillPath = cfg.dailyBriefingSkillPath || null;
  try {
    const AdmZip = require("adm-zip");
    const zip = new AdmZip(skillPath);
    const allEntries = zip.getEntries();
    // Search by suffix so directory prefix doesn't matter
    const skillEntry = allEntries.find(e => e.entryName.replace(/\\/g, "/").endsWith("/SKILL.md") || e.entryName === "SKILL.md");
    if (skillEntry) skillBody = skillEntry.getData().toString("utf8");
    // Embed all reference files inline — SKILL.md tells Claude to "Read references/X.md"
    // but in subprocess mode those files aren't accessible; embed them directly
    const refEntries = allEntries.filter(e => e.entryName.endsWith(".md") && !e.entryName.endsWith("SKILL.md") && e.entryName.replace(/\\/g, "/").includes("references/"));
    for (const ref of refEntries) {
      skillBody += `\n\n--- ${ref.name} (reference file — use this instead of reading from disk) ---\n\n${ref.getData().toString("utf8")}`;
    }
  } catch (_) {}

  let prompt;
  const resolved = getResolved();
  const resolvedBlock = resolved.length
    ? `\n\nPREVIOUSLY RESOLVED ITEMS — do NOT include these in the output JSON unless a brand-new message on the same topic arrived after the resolved date:\n${resolved.map(r=>`- From: ${r.from_email} | Subject: "${r.subject}" | Resolved: ${r.resolvedAt.slice(0,10)} (${r.reason})`).join("\n")}`
    : "";
  const noM365Fallback = `CRITICAL FALLBACK — READ FIRST: Before doing anything else, check whether you have Microsoft 365 MCP tools available (Outlook mail access, Teams message access, or similar tools named "mail", "outlook", "teams", etc.). If you do NOT have these tools available:\n1. Write this exact JSON to: ${outputPath}\n   {"metadata":{"generated_at":"${new Date().toISOString()}","scan_window":"N/A","total_scanned":0,"total_action_items":0,"total_suppressed":0,"error":"Microsoft 365 MCP tools not available. Configure M365 MCP access to enable email and Teams scanning."},"summary":{"p1":0,"p2":0,"p3":0,"p4":0},"items":[]}\n2. Output only: "Briefing written to ${outputPath}. M365 tools not available — 0 items."\n3. DO NOT discuss alternatives. DO NOT suggest scripts or Graph API. DO NOT ask questions. Just write the file and stop.\n\nOnly if M365 tools ARE available: ignore this fallback and proceed with the skill instructions below.\n\n`;
  if (skillBody) {
    prompt = `${noM365Fallback}Execute the following daily briefing skill instructions exactly as written. Write ONLY a valid JSON object (no markdown fences, no explanation text) to this exact file path: ${outputPath}\n\nRequired JSON shape:\n${jsonShape}\n\nPriority definitions: P1=urgent/action needed today, P2=action needed this week, P3=soon, P4=low/FYI.${resolvedBlock}\n\n--- SKILL INSTRUCTIONS (all reference files are embedded at the bottom — use those instead of reading from disk) ---\n\n${skillBody}`;
  } else {
    prompt = `${noM365Fallback}Scan my Microsoft 365 inbox (Outlook) and Teams messages. Identify every item requiring my action. Assign each a priority: P1=urgent/today, P2=this week, P3=soon, P4=low. When done, write ONLY valid JSON (no markdown) to: ${outputPath}\n\nRequired shape:\n${jsonShape}${resolvedBlock}`;
  }

  const os = require("os");
  const tmpPrompt = path.join(os.tmpdir(), "briefing-prompt.txt");
  try { fs.writeFileSync(tmpPrompt, prompt, "utf8"); } catch(e) {
    return res.status(500).json({ error: "Could not write prompt file: " + e.message });
  }

  _briefingStatus = { status: "running", startedAt: new Date().toISOString(), completedAt: null, error: null };

  const { spawn } = require("child_process");
  const logFile = path.join(BRIEFING_DIR, "run.log");
  const aiConfig = getAIConfig();

  // Prompt is piped via stdin (not passed as a command-line arg) so it never hits
  // Windows' 32767-char command-line limit. shell:true lets Node resolve the agent
  // command (claude/claude.cmd/claude.exe) the same way a terminal would — no bash needed.
  // HOME must be set so claude finds ~/.claude/settings.json and MCP config.
  const logStream = fs.createWriteStream(logFile, { flags: "w" });
  let proc;
  try {
    proc = spawn(aiConfig.codingAgentCmd || DEFAULT_CODING_AGENT_CMD, {
      shell: true,
      windowsHide: true,
      env: { ...process.env, HOME: process.env.USERPROFILE || process.env.HOME || "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch(spawnErr) {
    logStream.end();
    try { fs.unlinkSync(tmpPrompt); } catch(_) {}
    _briefingStatus = { status: "error", startedAt: _briefingStatus.startedAt, completedAt: new Date().toISOString(), error: "Failed to start briefing process: " + spawnErr.message };
    return res.json({ ok: true, status: "error" });
  }
  fs.createReadStream(tmpPrompt).pipe(proc.stdin);
  proc.stdout.pipe(logStream);
  proc.stderr.pipe(logStream);

  proc.on("exit", (code) => {
    logStream.end();
    try { fs.unlinkSync(tmpPrompt); } catch(_) {}
    if (getBriefingData()) {
      _briefingStatus = { status: "done", startedAt: _briefingStatus.startedAt, completedAt: new Date().toISOString(), error: null };
    } else {
      let logExcerpt = "";
      try { logExcerpt = fs.readFileSync(logFile, "utf8").slice(-800); } catch(_) {}
      _briefingStatus = { status: "error", startedAt: _briefingStatus.startedAt, completedAt: new Date().toISOString(), error: `Briefing exited (code ${code}) but no data file was written. Check the daily-agenda skill and M365 MCP auth.\n\nLog:\n${logExcerpt}` };
    }
  });
  proc.on("error", (e) => {
    logStream.end();
    try { fs.unlinkSync(tmpPrompt); } catch(_) {}
    _briefingStatus = { status: "error", startedAt: _briefingStatus.startedAt, completedAt: new Date().toISOString(), error: e.message };
  });

  res.json({ ok: true, status: "running" });
});

app.post("/api/briefing/reset", (req, res) => {
  _briefingStatus = { status: "idle", startedAt: null, completedAt: null, error: null };
  res.json({ ok: true });
});

app.get("/api/briefing/log", (req, res) => {
  const logFile = path.join(BRIEFING_DIR, "run.log");
  if (!fs.existsSync(logFile)) return res.json({ ok: true, log: "" });
  try { res.json({ ok: true, log: fs.readFileSync(logFile, "utf8") }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// ═══ TASKS ═══
app.get("/api/tasks", (req, res) => {
  const state = readJSON(STATE_FILE, { tasks: [] });
  res.json(state.tasks || []);
});
app.post("/api/tasks", (req, res) => {
  const state = readJSON(STATE_FILE, { projects: [], journal: [], tasks: [] });
  if (!state.tasks) state.tasks = [];
  const task = { id: uid(), text: req.body.text, status: "open", created: today(), completed: null,
    notes: req.body.notes || "", tags: req.body.tags || [], project: req.body.project || null,
    owner: req.body.owner || "", bullets: req.body.bullets || [], links: req.body.links || [],
    goalRefs: req.body.goalRefs || [] };
  state.tasks.unshift(task);
  saveState(state);
  res.json({ ok: true, task });
});
app.patch("/api/tasks/:id", (req, res) => {
  const state = readJSON(STATE_FILE, { tasks: [] });
  if (!state.tasks) state.tasks = [];
  const task = state.tasks.find(t => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: "Not found" });
  const ALLOWED_TASK_FIELDS = ["text","status","notes","tags","project","owner","bullets","links","completed","goalRefs"];
  const updates = Object.fromEntries(Object.entries(req.body).filter(([k]) => ALLOWED_TASK_FIELDS.includes(k)));
  Object.assign(task, updates);
  if (req.body.status === "done" && !task.completed) task.completed = today();
  if (req.body.status === "open") task.completed = null;
  saveState(state);
  res.json({ ok: true, task });
});
app.delete("/api/tasks/:id", (req, res) => {
  const state = readJSON(STATE_FILE, { tasks: [] });
  state.tasks = (state.tasks || []).filter(t => t.id !== req.params.id);
  saveState(state);
  res.json({ ok: true });
});

// ═══ NOTES ═══
// List notes — metadata only, no large HTML blobs; content is fetched per-note via GET /api/notes/:id
app.get("/api/notes", (req, res) => {
  const data = readJSON(NOTES_FILE, { notes: [] });
  const list = (data.notes || []).map(({ contentHtml, ...rest }) => ({
    ...rest,
    richContent: !!rest.richContent || fs.existsSync(path.join(NOTES_HTML_DIR, rest.id + ".html")),
  }));
  res.json(list);
});
// Full note including HTML content (lazy-loaded on demand)
app.get("/api/notes/:id", (req, res) => {
  const data = readJSON(NOTES_FILE, { notes: [] });
  const note = (data.notes || []).find(n => n.id === req.params.id);
  if (!note) return res.status(404).json({ error: "Not found" });
  const htmlFile = path.join(NOTES_HTML_DIR, note.id + ".html");
  const result = { ...note };
  if (fs.existsSync(htmlFile)) { result.contentHtml = fs.readFileSync(htmlFile, "utf8"); result.richContent = true; }
  res.json({ ok: true, note: result });
});
app.post("/api/notes", (req, res) => {
  const data = readJSON(NOTES_FILE, { notes: [] });
  if (!data.notes) data.notes = [];
  const id = uid();
  const note = {
    id,
    title: req.body.title || "Untitled",
    folderId: req.body.folderId || null,
    content: req.body.content || "",
    tags: req.body.tags || [],
    links: req.body.links || [],
    goalRefs: req.body.goalRefs || [],
    projectRefs: req.body.projectRefs || [],
    pinned: false,
    created: today(),
    updated: today(),
  };
  const { richContentTempId, contentHtml } = req.body;
  if (richContentTempId) {
    const tmpFile = path.join(NOTES_HTML_DIR, richContentTempId + ".html");
    if (fs.existsSync(tmpFile)) { fs.renameSync(tmpFile, path.join(NOTES_HTML_DIR, id + ".html")); note.richContent = true; }
  } else if (contentHtml) {
    fs.writeFileSync(path.join(NOTES_HTML_DIR, id + ".html"), contentHtml, "utf8");
    note.richContent = true;
  }
  data.notes.push(note);
  writeJSON(NOTES_FILE, data);
  res.json({ ok: true, note });
});
app.patch("/api/notes/:id", (req, res) => {
  const data = readJSON(NOTES_FILE, { notes: [] });
  const note = (data.notes || []).find(n => n.id === req.params.id);
  if (!note) return res.status(404).json({ error: "Not found" });
  const { contentHtml, richContentTempId, ...fields } = req.body;
  Object.assign(note, fields);
  note.updated = today();
  const htmlFile = path.join(NOTES_HTML_DIR, note.id + ".html");
  if (richContentTempId) {
    const tmpFile = path.join(NOTES_HTML_DIR, richContentTempId + ".html");
    if (fs.existsSync(tmpFile)) { fs.renameSync(tmpFile, htmlFile); note.richContent = true; }
  } else if (contentHtml === null || contentHtml === "") {
    if (fs.existsSync(htmlFile)) fs.unlinkSync(htmlFile);
    note.richContent = false;
  } else if (typeof contentHtml === "string" && contentHtml) {
    fs.writeFileSync(htmlFile, contentHtml, "utf8"); note.richContent = true;
  }
  writeJSON(NOTES_FILE, data);
  res.json({ ok: true, note });
});
app.delete("/api/notes/:id", (req, res) => {
  const data = readJSON(NOTES_FILE, { notes: [] });
  data.notes = (data.notes || []).filter(n => n.id !== req.params.id);
  writeJSON(NOTES_FILE, data);
  const htmlFile = path.join(NOTES_HTML_DIR, req.params.id + ".html");
  if (fs.existsSync(htmlFile)) fs.unlinkSync(htmlFile);
  res.json({ ok: true });
});

// ═══ FOLDERS ═══
app.get("/api/folders", (req, res) => {
  const data = readJSON(FOLDERS_FILE, { folders: [] });
  res.json({ folders: data.folders || [] });
});
app.post("/api/folders", (req, res) => {
  const data = readJSON(FOLDERS_FILE, { folders: [] });
  if (!data.folders) data.folders = [];
  const parentId = req.body.parentId || null;
  const siblingMaxOrder = data.folders.filter(f => f.parentId === parentId).reduce((m, f) => Math.max(m, f.order || 0), -1);
  const folder = { id: uid(), name: req.body.name || "New folder", parentId, order: siblingMaxOrder + 1 };
  data.folders.push(folder);
  writeJSON(FOLDERS_FILE, data);
  res.json({ ok: true, folder });
});
app.patch("/api/folders/:id", (req, res) => {
  const data = readJSON(FOLDERS_FILE, { folders: [] });
  const folder = (data.folders || []).find(f => f.id === req.params.id);
  if (!folder) return res.status(404).json({ error: "Not found" });
  const { parentId, ...fields } = req.body;
  if (parentId !== undefined && parentId !== null) {
    if (parentId === folder.id || isDescendant(data.folders, parentId, folder.id)) {
      return res.status(400).json({ error: "Cannot move a folder into itself or one of its own descendants" });
    }
  }
  Object.assign(folder, fields);
  if (parentId !== undefined) folder.parentId = parentId;
  writeJSON(FOLDERS_FILE, data);
  res.json({ ok: true, folder });
});
app.delete("/api/folders/:id", (req, res) => {
  const foldersData = readJSON(FOLDERS_FILE, { folders: [] });
  const notesData = readJSON(NOTES_FILE, { notes: [] });
  const idsToDelete = new Set(getDescendantFolderIds(foldersData.folders || [], req.params.id));
  foldersData.folders = (foldersData.folders || []).filter(f => !idsToDelete.has(f.id));
  const notesToDelete = (notesData.notes || []).filter(n => idsToDelete.has(n.folderId));
  notesData.notes = (notesData.notes || []).filter(n => !idsToDelete.has(n.folderId));
  notesToDelete.forEach(n => {
    const htmlFile = path.join(NOTES_HTML_DIR, n.id + ".html");
    if (fs.existsSync(htmlFile)) fs.unlinkSync(htmlFile);
  });
  writeJSON(FOLDERS_FILE, foldersData);
  writeJSON(NOTES_FILE, notesData);
  res.json({ ok: true, deletedFolders: idsToDelete.size, deletedNotes: notesToDelete.length });
});

// ═══ 1:1 VAULT NOTES ═══
function get1on1Dir() { return path.join(getVaultPath(), "01-lp1-work", "1on1"); }
app.get("/api/1on1", (req, res) => {
  const on1Dir = get1on1Dir();
  if (!fs.existsSync(on1Dir)) return res.json([]);
  const files = fs.readdirSync(on1Dir).filter(f => f.endsWith(".md") && f !== "README.md");
  const notes = [];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(on1Dir, file), "utf8");
      const fm = {};
      const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (fmMatch) {
        fmMatch[1].split(/\r?\n/).forEach(line => {
          const m = line.match(/^(\w+):\s*"?([^"\r\n]+)"?\s*$/);
          if (m) fm[m[1]] = m[2].trim();
        });
      }
      const base = file.replace(/\.md$/, "");
      const datePart = base.match(/\d{4}-\d{2}-\d{2}$/);
      const date = datePart ? datePart[0] : (fm.date || "");
      const person = datePart ? base.slice(0, -11).trim() : base;
      const openActions = [], doneActions = [], watchItems = [];
      let inActions = false, inWatch = false;
      for (const line of raw.split(/\r?\n/)) {
        if (/^## Action Items/.test(line)) { inActions = true; inWatch = false; continue; }
        if (/^## What to Watch/.test(line)) { inWatch = true; inActions = false; continue; }
        if (/^## /.test(line)) { inActions = false; inWatch = false; }
        if (inActions) {
          const om = line.match(/^- \[ \] (.+)/); if (om) openActions.push(om[1].trim());
          const dm = line.match(/^- \[x\] (.+)/i); if (dm) doneActions.push(dm[1].trim());
        }
        if (inWatch) { const wm = line.match(/^- (.+)/); if (wm) watchItems.push(wm[1].trim()); }
      }
      notes.push({ file, person, date, description: fm.description || "", status: fm.status || "completed", openActions, doneActions, watchItems });
    } catch (e) { /* skip unparseable files */ }
  }
  const byPerson = {};
  for (const n of notes) { if (!byPerson[n.person]) byPerson[n.person] = []; byPerson[n.person].push(n); }
  Object.values(byPerson).forEach(arr => arr.sort((a, b) => b.date.localeCompare(a.date)));
  const result = Object.entries(byPerson)
    .map(([person, meetings]) => ({ person, meetings, lastDate: meetings[0].date }))
    .sort((a, b) => b.lastDate.localeCompare(a.lastDate));
  res.json(result);
});
app.patch("/api/1on1/:file/action", (req, res) => {
  const on1Dir = get1on1Dir();
  const fileParam = req.params.file || "";
  if (!fileParam.endsWith(".md")) return res.status(400).json({ error: "Invalid file" });
  const filePath = path.resolve(on1Dir, fileParam);
  if (!filePath.startsWith(path.resolve(on1Dir) + path.sep)) return res.status(400).json({ error: "Invalid file" });
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Not found" });
  const { action, text } = req.body;
  if ((action !== "close" && action !== "delete") || !text || !text.trim()) return res.status(400).json({ error: "Invalid action" });
  const raw = fs.readFileSync(filePath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  let inActions = false, matched = false;
  const out = [];
  for (const line of lines) {
    if (/^## Action Items/.test(line)) { inActions = true; out.push(line); continue; }
    if (/^## /.test(line)) inActions = false;
    if (inActions && !matched) {
      const om = line.match(/^- \[ \] (.+)/);
      if (om && om[1].trim() === text.trim()) {
        matched = true;
        if (action === "close") out.push(line.replace("- [ ] ", "- [x] "));
        continue; // delete: drop the line entirely
      }
    }
    out.push(line);
  }
  if (!matched) return res.status(404).json({ error: "Action item not found" });
  fs.writeFileSync(filePath, out.join(eol), "utf8");
  res.json({ ok: true });
});

app.post("/api/notes/export-docx", async (req, res) => {
  try {
    const { noteIds, title: exportTitle } = req.body;
    if (!noteIds || !noteIds.length) return res.status(400).json({ error: "noteIds required" });
    const data = readJSON(NOTES_FILE, { notes: [] });
    const selected = noteIds.map(id => (data.notes || []).find(n => n.id === id)).filter(Boolean);
    if (!selected.length) return res.status(404).json({ error: "No matching notes" });
    const { folders } = readJSON(FOLDERS_FILE, { folders: [] });

    const docxLib = require("docx");
    const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
            WidthType, BorderStyle, AlignmentType } = docxLib;
    const cheerio = require("cheerio");

    const DARK = "212121", GRAY = "777777", BLUE = "0F3A85", LGRAY = "DDDDDD";
    const FONT = "Arial", BASE_SIZE = 20;
    const noBorder = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
    const cellBorder = { style: BorderStyle.SINGLE, size: 4, color: LGRAY };

    // Convert HTML string → array of docx Paragraph/Table objects
    function htmlToDocxElements(html) {
      const $ = cheerio.load(`<div id="_root">${html}</div>`, { decodeEntities: true });
      const elems = [];
      const BLOCK = new Set(["p","div","h1","h2","h3","h4","h5","h6","ul","ol","table","blockquote","pre"]);

      function inlineRuns(el, fmt = {}) {
        const runs = [];
        $(el).contents().each((_, node) => {
          if (node.type === "text") {
            const text = (node.data || "").replace(/​/g, "").replace(/ /g, " ");
            if (!text) return;
            runs.push(new TextRun({ text, font: FONT, size: fmt.size || BASE_SIZE,
              color: fmt.color || DARK, bold: !!fmt.bold, italics: !!fmt.italics,
              underline: fmt.underline || undefined }));
          } else if (node.type === "tag") {
            const tag = node.tagName.toLowerCase();
            if (BLOCK.has(tag)) return; // skip nested blocks inside inline scan
            const cf = { ...fmt };
            if (tag === "strong" || tag === "b") cf.bold = true;
            if (tag === "em" || tag === "i") cf.italics = true;
            if (tag === "u") cf.underline = { type: "single" };
            if (tag === "a") cf.underline = { type: "single" };
            if (tag === "br") { runs.push(new TextRun({ break: 1, font: FONT, size: cf.size || BASE_SIZE })); return; }
            runs.push(...inlineRuns(node, cf));
          }
        });
        return runs;
      }

      function makePara(el, fmt = {}, opts = {}) {
        const runs = inlineRuns(el, fmt);
        if (!runs.length && !opts.allowEmpty) return null;
        return new Paragraph({ spacing: { after: opts.after ?? 60 }, ...opts.para,
          children: runs.length ? runs : [new TextRun({ text: "", font: FONT, size: BASE_SIZE })] });
      }

      function processTable(el, out) {
        out = out || elems;
        const rows = [];
        $(el).find("tr").each((_, tr) => {
          const cells = [];
          $(tr).children("td, th").each((_, td) => {
            const isHdr = td.tagName.toLowerCase() === "th";
            const cellParas = [];
            let hasBlocks = false;
            $(td).children().each((_, child) => { if (BLOCK.has((child.tagName || "").toLowerCase())) hasBlocks = true; });
            if (hasBlocks) {
              // Iterate children directly — don't pass the <td> node itself
              $(td).children().each((_, child) => processEl(child, 0, null, cellParas));
            } else {
              const runs = inlineRuns(td, { bold: isHdr });
              cellParas.push(new Paragraph({ children: runs.length ? runs : [new TextRun({ text: " ", font: FONT, size: BASE_SIZE })] }));
            }
            cells.push(new TableCell({
              children: cellParas.length ? cellParas : [new Paragraph({ children: [new TextRun({ text: " ", font: FONT, size: BASE_SIZE })] })],
              shading: isHdr ? { fill: "F0F0F0" } : undefined,
              borders: { top: cellBorder, bottom: cellBorder, left: cellBorder, right: cellBorder },
            }));
          });
          if (cells.length) rows.push(new TableRow({ children: cells }));
        });
        if (!rows.length) return;
        out.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows,
          borders: { top: cellBorder, bottom: cellBorder, left: cellBorder, right: cellBorder,
            insideH: cellBorder, insideV: cellBorder } }));
        out.push(new Paragraph({ spacing: { after: 80 }, children: [new TextRun({ text: "" })] }));
      }

      function processEl(el, listDepth, listType, target) {
        const out = target || elems;
        const tag = (el.tagName || "").toLowerCase();
        if (tag === "table") { processTable(el, out); return; }
        if (tag === "ul" || tag === "ol") {
          $(el).children("li").each((_, li) => {
            // Clone li without nested lists to get just the text
            const $liClone = $(li).clone();
            $liClone.children("ul, ol").remove();
            const runs = inlineRuns($liClone[0]);
            const numRef = (tag === "ol") ? "note-num" : "note-bullets";
            out.push(new Paragraph({ numbering: { reference: numRef, level: Math.min(listDepth, 8) }, children: runs.length ? runs : [new TextRun({ text: "", font: FONT, size: BASE_SIZE })] }));
            // Recurse into nested lists
            $(li).children("ul, ol").each((_, nested) => {
              processEl(nested, listDepth + 1, nested.tagName.toLowerCase(), out);
            });
          });
          // Process non-<li> block children (OneNote places <div><table> directly inside <ul>)
          $(el).children().not("li").each((_, child) => {
            const childTag = (child.tagName || "").toLowerCase();
            if (BLOCK.has(childTag)) processEl(child, listDepth, listType, out);
          });
          return;
        }
        if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4" || tag === "h5" || tag === "h6") {
          const sz = { h1: 28, h2: 26, h3: 24, h4: 22, h5: 20, h6: 20 };
          const runs = inlineRuns(el, { bold: true, size: sz[tag] });
          out.push(new Paragraph({ spacing: { before: 120, after: 40 }, children: runs.length ? runs : [new TextRun({ text: "", font: FONT, size: sz[tag] })] }));
          return;
        }
        if (tag === "p") {
          const p = makePara(el);
          if (p) out.push(p);
          else out.push(new Paragraph({ spacing: { after: 40 }, children: [new TextRun({ text: "" })] }));
          return;
        }
        if (tag === "div" || tag === "section" || tag === "article" || !tag) {
          let hasBlocks = false;
          $(el).children().each((_, child) => { if (BLOCK.has((child.tagName || "").toLowerCase())) hasBlocks = true; });
          if (hasBlocks) {
            $(el).contents().each((_, child) => {
              if (child.type === "text") {
                const text = (child.data || "").trim();
                if (text) out.push(new Paragraph({ spacing: { after: 60 }, children: [new TextRun({ text, font: FONT, size: BASE_SIZE, color: DARK })] }));
              } else { processEl(child, listDepth, listType, out); }
            });
          } else {
            const p = makePara(el);
            if (p) out.push(p);
          }
          return;
        }
        if (tag === "br") { out.push(new Paragraph({ spacing: { after: 40 }, children: [new TextRun({ text: "" })] })); return; }
        if (tag === "blockquote" || tag === "pre") {
          const runs = inlineRuns(el, { italics: tag === "blockquote" });
          out.push(new Paragraph({ spacing: { after: 60 }, indent: { left: 480 }, children: runs.length ? runs : [new TextRun({ text: "" })] }));
          return;
        }
        // Fallback: treat as paragraph
        const p = makePara(el);
        if (p) out.push(p);
      }

      $("#_root").children().each((_, el) => processEl(el, 0, null, null));
      return elems;
    }

    // Fallback for notes without HTML files: plain text parser
    function plainTextToDocxElements(text) {
      const out = [];
      const lines = (text || "").replace(/\r\n/g, "\n").split("\n");
      lines.forEach(line => {
        const trimmed = line.trimStart();
        const leadSpaces = line.length - trimmed.length;
        if (!trimmed) { out.push(new Paragraph({ spacing: { after: 40 }, children: [new TextRun({ text: "" })] })); return; }
        const isSubBullet = /^[◦o]\s/.test(trimmed) || (leadSpaces >= 2 && /^[•▸▪]\s/.test(trimmed));
        const isMainBullet = !isSubBullet && /^[•▸▪]\s/.test(trimmed);
        const t = trimmed.replace(/^[•◦▸▪o]\s*/, "");
        const runs = t.split(/(_[^_\n]+_)/).filter(p => p).map(p =>
          /^_[^_\n]+_$/.test(p)
            ? new TextRun({ text: p.slice(1,-1), font: FONT, size: BASE_SIZE, color: DARK, underline: { type: "single" } })
            : new TextRun({ text: p, font: FONT, size: BASE_SIZE, color: DARK }));
        if (isSubBullet) out.push(new Paragraph({ numbering: { reference: "note-bullets", level: 1 }, children: runs }));
        else if (isMainBullet) out.push(new Paragraph({ numbering: { reference: "note-bullets", level: 0 }, children: runs }));
        else out.push(new Paragraph({ spacing: { after: 60 }, children: runs }));
      });
      return out;
    }

    const c = [];
    const docLabel = exportTitle || ("Notes Export — " + new Date().toLocaleDateString("en-US", { year:"numeric", month:"long", day:"numeric" }));
    c.push(new Paragraph({ spacing: { after: 80 }, children: [new TextRun({ text: docLabel, font: "Times New Roman", size: 32, bold: true, color: BLUE })] }));
    c.push(new Paragraph({ spacing: { after: 240 }, border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: BLUE } },
      children: [new TextRun({ text: selected.length + " note" + (selected.length !== 1 ? "s" : ""), font: FONT, size: 16, color: GRAY })] }));

    selected.forEach((note, idx) => {
      if (idx > 0) c.push(new Paragraph({ spacing: { before: 320, after: 0 }, border: { top: { style: BorderStyle.SINGLE, size: 4, color: LGRAY } }, children: [new TextRun({ text: "" })] }));
      c.push(new Paragraph({ spacing: { before: 200, after: 40 }, children: [new TextRun({ text: note.title || "Untitled", font: "Times New Roman", size: 26, bold: true, color: DARK })] }));
      const loc = getFolderPath(folders, note.folderId).join(" › ");
      if (loc) c.push(new Paragraph({ spacing: { after: 8 }, children: [new TextRun({ text: loc, font: FONT, size: 16, italics: true, color: GRAY })] }));
      const dt = note.updated || note.created || "";
      if (dt) c.push(new Paragraph({ spacing: { after: 80 }, children: [new TextRun({ text: dt, font: FONT, size: 14, color: GRAY })] }));
      c.push(new Paragraph({ spacing: { after: 120 }, border: { bottom: { style: BorderStyle.SINGLE, size: 3, color: LGRAY } }, children: [new TextRun({ text: "" })] }));

      // Use HTML file if available, otherwise fall back to plain text
      const htmlFile = path.join(NOTES_HTML_DIR, note.id + ".html");
      let contentElems;
      if (fs.existsSync(htmlFile)) {
        try {
          const html = fs.readFileSync(htmlFile, "utf8");
          contentElems = htmlToDocxElements(html);
        } catch(e) {
          console.error("HTML parse error for note", note.id, e.message);
          contentElems = plainTextToDocxElements(note.content);
        }
      } else {
        contentElems = plainTextToDocxElements(note.content);
      }
      c.push(...contentElems);
    });

    const doc = new Document({
      numbering: {
        config: [
          { reference: "note-bullets", levels: [
            { level: 0, format: "bullet", text: "•", alignment: AlignmentType.LEFT,
              style: { run: { font: FONT, size: BASE_SIZE }, paragraph: { indent: { left: 480, hanging: 240 }, spacing: { after: 40 } } } },
            { level: 1, format: "bullet", text: "◦", alignment: AlignmentType.LEFT,
              style: { run: { font: FONT, size: BASE_SIZE }, paragraph: { indent: { left: 960, hanging: 240 }, spacing: { after: 40 } } } },
            { level: 2, format: "bullet", text: "▪", alignment: AlignmentType.LEFT,
              style: { run: { font: FONT, size: BASE_SIZE }, paragraph: { indent: { left: 1440, hanging: 240 }, spacing: { after: 40 } } } },
          ]},
          { reference: "note-num", levels: [
            { level: 0, format: "decimal", text: "%1.", alignment: AlignmentType.LEFT,
              style: { run: { font: FONT, size: BASE_SIZE }, paragraph: { indent: { left: 480, hanging: 240 }, spacing: { after: 40 } } } },
            { level: 1, format: "lowerLetter", text: "%2.", alignment: AlignmentType.LEFT,
              style: { run: { font: FONT, size: BASE_SIZE }, paragraph: { indent: { left: 960, hanging: 240 }, spacing: { after: 40 } } } },
          ]},
        ],
      },
      sections: [{ properties: { page: { margin: { top: 1080, bottom: 1080, left: 1080, right: 1080 } } }, children: c }],
    });

    const buf = await Packer.toBuffer(doc);
    const filename = "notes-export-" + new Date().toISOString().slice(0, 10) + ".docx";
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    res.send(buf);
  } catch (e) {
    console.error("notes export-docx error:", e);
    res.status(500).json({ error: e.message });
  }
});

// ═══ NOTES EXPORT — single (.html/.md) and .zip (folder / all) ═══
function escNoteHtml(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function sanitizeExportFilename(name) {
  const cleaned = String(name || "Untitled").replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, " ").trim();
  return cleaned || "Untitled";
}
function dedupeExportFilename(used, base, ext) {
  let name = base, n = 2;
  while (used.has((name + ext).toLowerCase())) { name = base + "-" + n; n++; }
  used.add((name + ext).toLowerCase());
  return name + ext;
}
// Build the exportable {ext, content} for a single note — rich HTML if present, else plain markdown/text
function noteExportFile(note, folders) {
  const htmlFile = path.join(NOTES_HTML_DIR, note.id + ".html");
  const safeTitle = escNoteHtml(note.title || "Untitled");
  if (fs.existsSync(htmlFile)) {
    const body = fs.readFileSync(htmlFile, "utf8");
    const loc = getFolderPath(folders, note.folderId).join(" › ");
    const meta = [loc, note.updated || note.created || ""].filter(Boolean).join(" — ");
    const html = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>" + safeTitle + "</title>"
      + "<style>body{font-family:Arial,Helvetica,sans-serif;color:#212121;max-width:800px;margin:40px auto;padding:0 20px;line-height:1.6}"
      + "h1{font-size:22px;border-bottom:2px solid #0F3A85;padding-bottom:8px;margin-bottom:4px}"
      + ".meta{color:#777;font-size:12px;margin-bottom:24px}"
      + "table{border-collapse:collapse;width:100%;margin:10px 0}td,th{border:1px solid #ddd;padding:6px}</style></head><body>"
      + "<h1>" + safeTitle + "</h1>" + (meta ? "<div class=\"meta\">" + escNoteHtml(meta) + "</div>" : "")
      + body + "</body></html>";
    return { ext: ".html", content: html };
  }
  const lines = ["# " + (note.title || "Untitled")];
  const loc = getFolderPath(folders, note.folderId).join(" › ");
  if (loc) lines.push("_" + loc + "_");
  if (note.updated || note.created) lines.push("_" + (note.updated || note.created) + "_");
  lines.push("", note.content || "");
  return { ext: ".md", content: lines.join("\n") };
}
function buildNotesZip(selectedNotes, prefix, folders) {
  const AdmZip = require("adm-zip");
  const zip = new AdmZip();
  const used = new Set();
  selectedNotes.forEach(note => {
    const { ext, content } = noteExportFile(note, folders);
    const filename = dedupeExportFilename(used, sanitizeExportFilename(note.title), ext);
    zip.addFile(filename, Buffer.from(content, "utf8"));
  });
  const filename = prefix + "-" + uid() + ".zip";
  fs.writeFileSync(path.join(NOTES_EXPORT_DIR, filename), zip.toBuffer());
  return filename;
}
// Single-note export — no zip needed, direct file download
app.get("/api/notes/:id/export", (req, res) => {
  try {
    const data = readJSON(NOTES_FILE, { notes: [] });
    const note = (data.notes || []).find(n => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: "Not found" });
    const { folders } = readJSON(FOLDERS_FILE, { folders: [] });
    const { ext, content } = noteExportFile(note, folders);
    const filename = sanitizeExportFilename(note.title) + ext;
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.type(ext === ".html" ? "text/html" : "text/markdown");
    res.send(content);
  } catch (e) {
    console.error("note export error:", e);
    res.status(500).json({ error: e.message });
  }
});
// Export a specific set of notes (e.g. one notebook/section) as a .zip
app.post("/api/notes/export-zip", (req, res) => {
  try {
    const { noteIds } = req.body;
    if (!noteIds || !noteIds.length) return res.status(400).json({ error: "noteIds required" });
    const data = readJSON(NOTES_FILE, { notes: [] });
    const selected = noteIds.map(id => (data.notes || []).find(n => n.id === id)).filter(Boolean);
    if (!selected.length) return res.status(404).json({ error: "No matching notes" });
    const { folders } = readJSON(FOLDERS_FILE, { folders: [] });
    const filename = buildNotesZip(selected, "notes-export", folders);
    res.json({ ok: true, filename, downloadUrl: "/api/notes/export-zip-file/" + filename });
  } catch (e) {
    console.error("notes export-zip error:", e);
    res.status(500).json({ error: e.message });
  }
});
// Export every note as a .zip
app.post("/api/notes/export-zip-all", (req, res) => {
  try {
    const data = readJSON(NOTES_FILE, { notes: [] });
    const selected = data.notes || [];
    if (!selected.length) return res.status(404).json({ error: "No notes to export" });
    const { folders } = readJSON(FOLDERS_FILE, { folders: [] });
    const filename = buildNotesZip(selected, "notes-export-all", folders);
    res.json({ ok: true, filename, downloadUrl: "/api/notes/export-zip-file/" + filename });
  } catch (e) {
    console.error("notes export-zip-all error:", e);
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/notes/export-zip-file/:filename", (req, res) => {
  const file = path.resolve(NOTES_EXPORT_DIR, req.params.filename);
  if (!file.startsWith(NOTES_EXPORT_DIR + path.sep) && file !== NOTES_EXPORT_DIR) return res.status(400).json({ error: "Invalid filename" });
  if (!fs.existsSync(file)) return res.status(404).json({ error: "Not found" });
  res.download(file);
});

function decodeQP(str) {
  str = str.replace(/=\r?\n/g, "");
  const bytes = [];
  let i = 0;
  while (i < str.length) {
    if (str[i] === "=" && i + 2 < str.length && /[0-9A-Fa-f]{2}/.test(str.substr(i + 1, 2))) {
      bytes.push(parseInt(str.substr(i + 1, 2), 16));
      i += 3;
    } else {
      bytes.push(str.charCodeAt(i) & 0xff);
      i++;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripHtmlMht(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s{3,}/g, "\n\n").trim();
}

function parseMhtFile(filePath) {
  // Read as latin1 to preserve raw bytes before QP decoding
  const raw = fs.readFileSync(filePath, "latin1");
  const boundaryMatch = raw.match(/boundary="([^"]+)"/);
  if (!boundaryMatch) return [];
  const boundary = boundaryMatch[1];
  const parts = raw.split("--" + boundary);

  // First pass: collect embedded images as data URLs
  const imageMap = {};
  for (const part of parts) {
    const ctMatch = part.match(/Content-Type:\s*([^\r\n;]+)/i);
    if (!ctMatch) continue;
    const ct = ctMatch[1].trim().toLowerCase();
    if (!ct.startsWith("image/")) continue;
    const locMatch = part.match(/Content-Location:\s*([^\r\n]+)/i);
    if (!locMatch) continue;
    const fname = locMatch[1].trim().split("/").pop().split("\\").pop();
    const encMatch = part.match(/Content-Transfer-Encoding:\s*([^\r\n]+)/i);
    const enc = (encMatch ? encMatch[1].trim() : "").toLowerCase();
    const bodyStart = part.indexOf("\r\n\r\n");
    if (bodyStart === -1) continue;
    if (enc === "base64") {
      const imgData = part.slice(bodyStart + 4).replace(/\r?\n/g, "").trim();
      imageMap[fname] = `data:${ct};base64,${imgData}`;
    }
  }

  // Second pass: find HTML part, embed images, split into pages
  for (const part of parts) {
    const ctMatch = part.match(/Content-Type:\s*([^\r\n;]+)/i);
    if (!ctMatch || !ctMatch[1].toLowerCase().includes("text/html")) continue;
    const encMatch = part.match(/Content-Transfer-Encoding:\s*([^\r\n]+)/i);
    const enc = (encMatch ? encMatch[1].trim() : "").toLowerCase();
    const bodyStart = part.indexOf("\r\n\r\n");
    if (bodyStart === -1) continue;
    let html = part.slice(bodyStart + 4);
    if (enc === "quoted-printable") html = decodeQP(html);

    // Embed images as data URLs
    html = html.replace(/src="([^"]+)"/gi, (match, src) => {
      const fname = src.split("/").pop().split("\\").pop();
      return imageMap[fname] ? `src="${imageMap[fname]}"` : match;
    });

    // Split into OneNote pages (each wrapped in border-width:100% div)
    const blocks = html.split(/<div[^>]*border-width:100%[^>]*>/i);
    const results = [];
    const processBlock = (block) => {
      const titleMatch = block.match(/font-size:20\.0pt[^>]*>([^<]+)<\/p>/i);
      const title = titleMatch ? titleMatch[1].trim() : null;
      const dateMatch = block.match(/color:#767676[^>]*>([^<\r\n]{4,30})<\/p>/i);
      const date = dateMatch ? dateMatch[1].trim() : "";
      const cleanHtml = cleanMhtPageHtml(block);
      const text = stripHtmlMht(block);
      return { title, date, html: cleanHtml, text };
    };

    if (blocks.length <= 1) {
      const p = processBlock(html);
      if (p.text.length > 50) results.push({ filename: "OneNote.mht-page", html: p.html, text: p.text });
    } else {
      blocks.slice(1).forEach((block, idx) => {
        const p = processBlock(block);
        const title = p.title || "Page " + (idx + 1);
        if (p.text.length > 50) {
          results.push({
            filename: title + (p.date ? " (" + p.date + ")" : "") + ".mht-page",
            html: p.html,
            text: p.text,
          });
        }
      });
    }
    return results;
  }
  return [];
}

function cleanMhtPageHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    // Strip inline styles (OneNote inlines everything)
    .replace(/\s+style="[^"]*"/gi, "")
    .replace(/\s+style='[^']*'/gi, "")
    // Strip namespace/metadata attributes
    .replace(/\s+(?:class|lang|dir|xmlns(?::[a-z]+)?|[a-z]+:[a-z]+)="[^"]*"/gi, "")
    // Collapse span tags (keep content)
    .replace(/<span[^>]*>/gi, "").replace(/<\/span>/gi, "")
    // Fix links — preserve external, nullify internal OneNote links
    .replace(/href="(?!https?:\/\/)[^"]*"/gi, 'href="#"')
    // Decode common entities
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    // Remove empty paragraphs
    .replace(/<p>\s*<\/p>/gi, "").replace(/<p>\s*&nbsp;\s*<\/p>/gi, "")
    .replace(/\s{3,}/g, " ").trim();
}

app.post("/api/notes/extract", (req, res, next) => getUploadExtract().array("files", 60)(req, res, next), async (req, res) => {
  const uploaded = req.files || [];
  if (!uploaded.length) return res.status(400).json({ error: "No files uploaded" });
  const results = [];
  try {
    for (const file of uploaded) {
      const ext = path.extname(file.originalname).toLowerCase();
      const name = file.originalname;
      if (ext === ".txt") {
        results.push({ filename: name, text: fs.readFileSync(file.path, "utf8") });
      } else if (ext === ".docx") {
        const r = await require("mammoth").extractRawText({ path: file.path });
        results.push({ filename: name, text: r.value });
      } else if (ext === ".mht" || ext === ".mhtml") {
        const mhtPages = parseMhtFile(file.path);
        mhtPages.forEach(p => {
          // Save HTML to a temp file — client never needs to download the large base64 blob
          let tempId = null;
          if (p.html) {
            tempId = uid();
            fs.writeFileSync(path.join(NOTES_HTML_DIR, tempId + ".html"), p.html, "utf8");
          }
          results.push({ filename: p.filename, text: p.text, tempId, sourceFile: file.originalname });
        });
      } else if (ext === ".zip") {
        const AdmZip = require("adm-zip");
        const zip = new AdmZip(file.path);
        const entries = zip.getEntries();
        // Build image map: entryPath → data URL (by full path and by bare filename)
        const imgMap = {};
        entries.filter(e => !e.isDirectory && /\.(png|jpe?g|gif|bmp|webp|svg)$/i.test(e.entryName))
          .forEach(e => {
            const m = e.entryName.match(/\.(\w+)$/i);
            const mime = m ? ({jpg:"image/jpeg",jpeg:"image/jpeg",png:"image/png",gif:"image/gif",bmp:"image/bmp",webp:"image/webp",svg:"image/svg+xml"}[m[1].toLowerCase()] || "image/"+m[1].toLowerCase()) : "image/png";
            const dataUrl = `data:${mime};base64,${e.getData().toString("base64")}`;
            imgMap[e.entryName.replace(/\\/g, "/")] = dataUrl;
            imgMap[e.entryName.split(/[/\\]/).pop()] = dataUrl;
          });
        // Process HTML files
        entries
          .filter(e => !e.isDirectory && /\.html?$/i.test(e.entryName))
          .sort((a, b) => a.entryName.localeCompare(b.entryName))
          .forEach(e => {
            const normalEntry = e.entryName.replace(/\\/g, "/");
            const parts = normalEntry.split("/");
            const rawName = parts[parts.length - 1];
            const folderParts = parts.slice(0, -1);
            // Skip files inside a _files asset directory
            if (folderParts.some(p => p.endsWith("_files"))) return;
            // Skip TOC / section-index files (they have a matching _files sibling folder)
            const lc = rawName.toLowerCase();
            if (/_toc\.html?$/.test(lc) || /^toc\.html?$/.test(lc)) return;
            const stem = rawName.replace(/\.html?$/i, "");
            const hasSiblingFilesDir = entries.some(se =>
              se.isDirectory && se.entryName.replace(/\\/g, "/").startsWith(folderParts.join("/") + (folderParts.length ? "/" : "") + stem + "_files/")
            );
            if (hasSiblingFilesDir) return;
            // Keep the full folder path — one segment per nesting level
            const folderPath = folderParts.map(p => p.replace(/_files$/, "").trim()).filter(Boolean);
            // Embed images — resolve relative src paths against the file's directory
            let html = e.getData().toString("utf8");
            const entryDir = folderParts.join("/");
            html = html.replace(/src="([^"]+)"/gi, (match, src) => {
              const decoded = decodeURIComponent(src.replace(/\+/g, " "));
              const fullPath = (entryDir ? entryDir + "/" : "") + decoded;
              const normalized = fullPath.split("/").reduce((acc, p) => { if (p === "..") acc.pop(); else if (p && p !== ".") acc.push(p); return acc; }, []).join("/");
              const fname = decoded.split("/").pop();
              const found = imgMap[normalized] || imgMap[fullPath] || imgMap[decoded] || imgMap[fname];
              return found ? `src="${found}"` : match;
            });
            const cleanHtml = cleanMhtPageHtml(html);
            const text = stripHtmlMht(html);
            if (text.length < 30) return;
            let tempId = null;
            if (cleanHtml) {
              tempId = uid();
              fs.writeFileSync(path.join(NOTES_HTML_DIR, tempId + ".html"), cleanHtml, "utf8");
            }
            results.push({ filename: stem + ".zip-page", text, tempId, folderPath });
          });
      } else {
        results.push({ filename: name, text: `[Unsupported file type: ${ext}]` });
      }
      fs.unlink(file.path, () => {});
    }
    res.json({ ok: true, files: results });
  } catch (e) {
    uploaded.forEach(f => fs.unlink(f.path, () => {}));
    res.status(500).json({ error: e.message });
  }
});

const MS_PER_DAY = 864e5;

function getHealth(p) {
  const b = p.milestones.filter(m => m.status === "blocked").length;
  const a = p.milestones.filter(m => m.status === "at-risk").length;
  const o = p.milestones.filter(m => { if (m.status === "complete" || !m.target) return false; return (new Date(m.target) - new Date()) / MS_PER_DAY < 0; }).length;
  const c = p.milestones.filter(m => m.status === "complete").length;
  if (b || o > 1) return "CRITICAL"; if (a || o === 1) return "AT RISK";
  if (c === p.milestones.length && p.milestones.length) return "COMPLETE"; return "ON TRACK";
}

const server = app.listen(PORT, () => {
  const url = "http://localhost:" + PORT;
  const cfg = getConfig();
  const title = cfg.name ? cfg.name + "'s Projects" : "My Projects";
  console.log("\n  " + title + " — " + url);
  console.log("  Data: " + DATA + "\n");
  if (!process.env.ELECTRON_APP) {
    const { exec } = require("child_process");
    exec(process.platform === "win32" ? "start " + url : process.platform === "darwin" ? "open " + url : "xdg-open " + url, () => {});
  }
});
server.on("error", err => {
  if (err.code === "EADDRINUSE") {
    console.log("  Port " + PORT + " already in use — using existing server.\n");
  } else {
    throw err;
  }
});
