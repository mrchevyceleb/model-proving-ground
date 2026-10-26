// Roster and run management for the arena viewer: start runs, add models,
// delete jobs/models/runs (moved to <root>/trash, never hard-deleted), and the
// season-wide model preferences (name, colour, hidden, order).
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { ARENA_ROOT, WORK_DIR, runDir, jobDir, workDir, readJson, writeJson, listJobs, listRuns, isSafeId, arenaNode, seasonSlug, EFFORTS } from "./core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TRASH = path.join(ARENA_ROOT, "trash");
const SEASON_FILE = path.join(ARENA_ROOT, "season.json");
const ACTIVE = ["queued", "running", "handoff"];

// ---------- season preferences ----------
export function readSeason() {
  const s = readJson(SEASON_FILE, {});
  return {
    models: s.models && typeof s.models === "object" ? s.models : {},
    compare: Array.isArray(s.compare) ? s.compare : [],
    tags: Array.isArray(s.tags) ? s.tags : ["open", "closed", "frontier", "local"],
  };
}
function saveSeason(s) { fs.mkdirSync(ARENA_ROOT, { recursive: true }); writeJson(SEASON_FILE, s); }
const TAG = /^[a-z0-9_-]{1,24}$/;
export function addTag(tag) {
  const t = String(tag || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 24);
  if (!TAG.test(t)) throw new Error("Enter a tag name");
  const s = readSeason();
  if (!s.tags.includes(t)) s.tags.push(t);
  saveSeason(s);
  return s.tags;
}
export function deleteTag(tag) {
  const s = readSeason();
  s.tags = s.tags.filter((t) => t !== tag);
  for (const m of Object.values(s.models)) if (Array.isArray(m.tags)) m.tags = m.tags.filter((t) => t !== tag);
  saveSeason(s);
  return s.tags;
}
export function patchSeasonModel(slug, patch) {
  if (!isSafeId(slug)) throw new Error("bad model");
  const s = readSeason();
  const cur = s.models[slug] || {};
  if (typeof patch.display === "string") cur.display = patch.display.trim().slice(0, 60) || undefined;
  if (typeof patch.color === "string") cur.color = /^#[0-9a-f]{6}$/i.test(patch.color) ? patch.color : undefined;
  if (typeof patch.hidden === "boolean") cur.hidden = patch.hidden || undefined;
  if (Number.isFinite(patch.order)) cur.order = patch.order;
  if (Array.isArray(patch.tags)) cur.tags = patch.tags.filter((t) => s.tags.includes(t));
  s.models[slug] = JSON.parse(JSON.stringify(cur));
  saveSeason(s);
  return s.models[slug];
}
export function setCompare(slugs) {
  const s = readSeason();
  s.compare = (Array.isArray(slugs) ? slugs : []).filter(isSafeId).slice(0, 4);
  saveSeason(s);
  return s.compare;
}

// ---------- deletes (to trash) ----------
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
function moveToTrash(src, name) {
  if (!fs.existsSync(src)) return;
  const dst = path.join(TRASH, `${name}-${stamp()}`);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  // Windows keeps a folder locked for a moment after a process inside it is killed.
  for (let i = 0; ; i++) {
    try { fs.renameSync(src, dst); return; } catch (e) {
      if (i >= 8 || !["EBUSY", "EPERM", "EACCES"].includes(e.code)) throw new Error(`Could not move ${path.basename(src)} (${e.code}); close anything using it and try again`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
    }
  }
}
function dropScores(runId, keys) {
  const file = path.join(runDir(runId), "scores.json");
  const scores = readJson(file, null);
  if (!scores) return;
  for (const k of keys) delete scores[k];
  writeJson(file, scores);
}
export function deleteJob(runId, key) {
  const job = readJson(path.join(jobDir(runId, key), "job.json"));
  if (!job) throw new Error("no such job");
  if (ACTIVE.includes(job.status)) throw new Error("Cancel the job before deleting it");
  moveToTrash(workDir(runId, key), `${runId}.${key}.work`);
  moveToTrash(jobDir(runId, key), `${runId}.${key}.job`);
  dropScores(runId, [key]);
  // A run with no jobs left for a test or model keeps its manifest; empty columns simply render blank.
}
export function deleteModel(runId, slug) {
  const run = readJson(path.join(runDir(runId), "run.json"));
  if (!run) throw new Error("no such run");
  const jobs = listJobs(runId).filter((j) => j.model === slug);
  if (jobs.some((j) => ACTIVE.includes(j.status))) throw new Error("Cancel this model's running jobs first");
  for (const j of jobs) deleteJob(runId, j.key);
  run.models = run.models.filter((m) => m.slug !== slug);
  writeJson(path.join(runDir(runId), "run.json"), run);
}
// Remove a model from the whole season: every run it appears in.
// `slug` is the season slug (model + effort); each run may store it under its own run slug.
export function seasonEntries(slug) {
  return listRuns().flatMap((r) => r.models.filter((m) => seasonSlug(m, r) === slug).map((m) => ({ runId: r.id, runSlug: m.slug })));
}
export function purgeModel(slug) {
  const runs = seasonEntries(slug);
  for (const h of runs) if (listJobs(h.runId).some((j) => j.model === h.runSlug && ACTIVE.includes(j.status))) throw new Error("Cancel this model’s running jobs first");
  for (const h of runs) deleteModel(h.runId, h.runSlug);
  const s = readSeason();
  delete s.models[slug];
  s.compare = s.compare.filter((x) => x !== slug);
  saveSeason(s);
  return runs.length;
}
export function deleteRun(runId) {
  if (!fs.existsSync(runDir(runId))) throw new Error("no such run");
  if (listJobs(runId).some((j) => ACTIVE.includes(j.status))) throw new Error("Cancel the run's jobs first");
  moveToTrash(path.join(WORK_DIR, runId), `${runId}.work`);
  moveToTrash(runDir(runId), `${runId}.run`);
}

// ---------- launcher (run.mjs) ----------
function runCli(args, timeoutMs = 240_000) {
  return new Promise((resolve) => {
    const child = spawn(arenaNode(), [path.join(__dirname, "run.mjs"), ...args], { cwd: path.join(__dirname, ".."), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.on("close", (code) => { clearTimeout(t); resolve({ code, out: out.trim() }); });
  });
}
const cleanList = (s) => String(s || "").replace(/[\r\n]+/g, ",").slice(0, 2000);
const testArgs = (tests) => (Array.isArray(tests) && tests.length ? ["--tests", tests.filter(isSafeId).join(",")] : []);

export async function previewModels(models) {
  const r = await runCli(["--dry", "--no-preflight", "--models", cleanList(models)], 60_000);
  return { ok: r.code === 0, out: r.out };
}
const THINKING = EFFORTS; // run.mjs maps max to xhigh for Pi
export async function startRun({ models, tests, title, timeout, thinking } = {}) {
  if (!cleanList(models).trim()) throw new Error("Name at least one model");
  const args = ["--models", cleanList(models), ...testArgs(tests)];
  if (title) args.push("--title", String(title).slice(0, 80));
  if (Number(timeout) > 0) args.push("--timeout", String(Math.min(600, Number(timeout))));
  if (THINKING.includes(thinking)) args.push("--thinking", thinking);
  const r = await runCli(args);
  const id = r.out.match(/run (s4-[0-9-]+)/)?.[1];
  if (r.code !== 0 || !id) throw new Error(r.out.split("\n").slice(-4).join(" ") || "Launch failed");
  return { id, out: r.out };
}
export async function addModels(runId, models) {
  if (!cleanList(models).trim()) throw new Error("Name at least one model");
  const r = await runCli(["--add", runId, "--models", cleanList(models)]);
  if (r.code !== 0) throw new Error(r.out.split("\n").slice(-4).join(" ") || "Add failed");
  return { out: r.out };
}
