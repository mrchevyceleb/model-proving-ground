// Shared run/job layout for the Open Arena.
//
// <root>/runs/<runId>/run.json                    run manifest
// <root>/runs/<runId>/scores.json                 Matt's scores
// <root>/runs/<runId>/jobs/<model>.<test>/job.json   live status (written by job.mjs)
//                                       events.jsonl  normalized live feed
//                                       raw.jsonl     harness stream, verbatim
//                                       cancel        flag file
// <root>/work/<runId>/<model>.<test>/              the model's working directory
//
// The root lives outside the user profile and outside any repo on purpose:
// Claude Code walks parent folders for CLAUDE.md and skills, and a specimen must
// not inherit Matt's instructions.
import fs from "fs";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { ARENA_TEST_BY_ID } from "./tests.mjs";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ARENA_ROOT = path.resolve(process.env.PG_ARENA_ROOT || (process.platform === "win32" ? "C:\\pg-arena" : path.join(process.env.HOME || "/tmp", "pg-arena")));
export const RUNS_DIR = path.join(ARENA_ROOT, "runs");
export const WORK_DIR = path.join(ARENA_ROOT, "work");
const SAFE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const isSafeId = (s) => typeof s === "string" && SAFE.test(s);
export const jobKey = (modelSlug, testId) => `${modelSlug}.${testId}`;
export function parseJobKey(key) {
  const [model, test, extra] = String(key).split(".");
  if (extra !== undefined || !isSafeId(model) || !isSafeId(test)) return null;
  return { model, test };
}
export const runDir = (runId) => path.join(RUNS_DIR, runId);
export const jobDir = (runId, key) => path.join(RUNS_DIR, runId, "jobs", key);
export const workDir = (runId, key) => path.join(WORK_DIR, runId, key);

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
export function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

export function newRunId(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `s4-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function listRuns() {
  if (!fs.existsSync(RUNS_DIR)) return [];
  return fs.readdirSync(RUNS_DIR).filter(isSafeId).map((id) => readJson(path.join(RUNS_DIR, id, "run.json"))).filter(Boolean).sort((a, b) => b.created - a.created);
}

export function listJobs(runId) {
  const dir = path.join(runDir(runId), "jobs");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((k) => parseJobKey(k)).map((k) => { const f = path.join(dir, k, "job.json"); return reconcileUsage(reap(readJson(f), f), f); }).filter(Boolean);
}

export function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}
// Effort is part of a model's identity: the same model at two effort levels is
// two contenders. Runs before per-model effort kept a single level on the run.
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const modelEffort = (m, run) => m.effort || run?.thinking || "xhigh";
export function seasonSlug(m, run) {
  const e = modelEffort(m, run);
  return m.effort ? m.slug : `${m.slug}-${e}`; // new runs already suffix the slug
}
// Claude Code result events: modelUsage and total_cost_usd are running totals
// for the session (a resumed handoff phase includes the build phase).
export function claudeResultTotals(ev) {
  const mu = ev?.modelUsage && Object.values(ev.modelUsage);
  if (mu?.length) return {
    cost: mu.reduce((a, m) => a + (m.costUSD || 0), 0),
    tokensOut: mu.reduce((a, m) => a + (m.outputTokens || 0), 0),
    tokensIn: mu.reduce((a, m) => a + (m.inputTokens || 0) + (m.cacheReadInputTokens || 0) + (m.cacheCreationInputTokens || 0), 0),
  };
  if (typeof ev?.total_cost_usd !== "number") return null;
  const u = ev.usage || {};
  return { cost: ev.total_cost_usd, tokensOut: u.output_tokens || 0, tokensIn: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) };
}
// Recount a finished Claude Code job from its raw stream once (older workers
// added session totals together and over-counted cost).
function reconcileUsage(job, file) {
  if (!job || job.usageV2 || job.modelInfo?.harness !== "claude-code" || !job.ended || isAlive(job.pid)) return job;
  const raw = path.join(path.dirname(file), "raw.jsonl");
  const sessions = new Map();
  try {
    for (const line of fs.readFileSync(raw, "utf8").split("\n")) {
      if (!line.includes('"type":"result"')) continue;
      try { const ev = JSON.parse(line); const t = claudeResultTotals(ev); if (t) sessions.set(ev.session_id || "_", t); } catch {}
    }
  } catch {}
  if (sessions.size) {
    const tot = { cost: 0, tokensOut: 0, tokensIn: 0 };
    for (const s of sessions.values()) { tot.cost += s.cost; tot.tokensOut += s.tokensOut; tot.tokensIn += s.tokensIn; }
    Object.assign(job, tot);
  }
  job.usageV2 = true;
  try { writeJson(file, job); } catch {}
  return job;
}
// A worker that vanished without writing a final status was killed from outside.
function reap(job, file) {
  if (!job || !["running", "handoff", "queued"].includes(job.status)) return job;
  const since = Date.now() - (job.started || job.created || 0);
  if (since < 20_000 || (job.status === "queued" && !job.pid && since < 120_000)) return job;
  if (isAlive(job.pid)) return job;
  Object.assign(job, { status: "failed", error: "Worker process was killed from outside the arena", ended: Date.now() });
  try { writeJson(file, job); } catch {}
  return job;
}

// Each job owns one port (41000+). Models often leave their test server running
// on it; free it when the job ends and before the viewer launches the app.
function listeners(port) {
  let pids = [];
  if (process.platform === "win32") {
    const out = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", windowsHide: true }).stdout || "";
    pids = out.split(/\r?\n/).filter((l) => /LISTENING/i.test(l) && new RegExp(`[:.]${port}\\s`).test(l)).map((l) => Number(l.trim().split(/\s+/).pop()));
  } else {
    pids = (spawnSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).stdout || "").split(/\s+/).map(Number);
  }
  return [...new Set(pids)].filter((p) => p > 4 && p !== process.pid);
}
function killPids(pids) {
  for (const pid of pids) {
    if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true });
    else try { process.kill(pid, "SIGKILL"); } catch {}
  }
  return pids.length;
}
export function freePort(port) {
  if (!(port >= 41000 && port < 42000)) return 0;
  return killPids(listeners(port));
}
// Frees any port, but only from processes started inside `dir` (a model's own
// leftover dev server). Anything else on the port is left alone.
export function freePortFromDir(port, dir) {
  const pids = listeners(port);
  if (!pids.length) return 0;
  const want = path.resolve(dir);
  const owned = pids.filter((pid) => {
    const cmd = process.platform === "win32"
      ? spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8", windowsHide: true }).stdout || ""
      : (() => { try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch { return ""; } })();
    const norm = (s) => s.replace(/\\/g, "/").toLowerCase();
    return norm(cmd).includes(norm(want));
  });
  return killPids(owned);
}

// Every process whose command line points into the work tree, tagged with the
// "<run>/<key>" folder it belongs to (models leave dev servers and watchers behind).
const SERVER_EXE = /^(node|python[\d.]*w?|py|deno|bun|cmd|esbuild|ruby|php|java|uvicorn|http-server|serve)(\.exe)?$/i;
function workProcesses() {
  const out = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | ? { $_.CommandLine -like '*${WORK_DIR.replace(/'/g, "''")}*' } | % { "$($_.ProcessId)\`t$($_.Name)\`t$($_.CommandLine)" }`], { encoding: "utf8", windowsHide: true, timeout: 30_000 }).stdout || ""
    : spawnSync("ps", ["-eo", "pid=,comm=,args="], { encoding: "utf8" }).stdout || "";
  const root = WORK_DIR.replace(/\\/g, "/").toLowerCase();
  return out.split(/\r?\n/).map((l) => {
    const m = l.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
    // Only server runtimes: an editor, terminal or agent shell that merely names the folder is left alone.
    if (!m || Number(m[1]) === process.pid || !SERVER_EXE.test(path.basename(m[2]))) return null;
    m[2] = m[3];
    const at = m[2].replace(/\\/g, "/").toLowerCase().indexOf(root + "/");
    if (at < 0) return null;
    const [run, key] = m[2].replace(/\\/g, "/").slice(at + root.length + 1).split(/[/"'\s]/);
    return run && key ? { pid: Number(m[1]), id: `${run}/${key}` } : null;
  }).filter(Boolean);
}
// Kills leftovers in the work tree. `keep(id)` protects a folder that is still
// building or has a launched app open. Files are never touched.
export function reapStrays(keep = () => false) {
  return killPids([...new Set(workProcesses().filter((p) => !keep(p.id)).map((p) => p.pid))]);
}

// Retry archives (<work>.attempt-*, session.attempt-*, ...) are scratch once the
// job has a newer attempt that finished. Results of the latest attempt are kept.
export function pruneAttempts(maxAgeMs = 24 * 3600_000) {
  let n = 0;
  // Age comes from the archive's own stamp (when it was retired), not file times a copy may keep.
  const old = (p) => { const m = /\.attempt-(\d+)/.exec(path.basename(p)); return !!m && Date.now() - Number(m[1]) > maxAgeMs; };
  const rm = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 2 }); n++; } catch {} };
  for (const run of fs.existsSync(RUNS_DIR) ? fs.readdirSync(RUNS_DIR).filter(isSafeId) : []) {
    const jobsDir = path.join(runDir(run), "jobs");
    const workRun = path.join(WORK_DIR, run);
    for (const key of fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir).filter((k) => parseJobKey(k)) : []) {
      const job = readJson(path.join(jobsDir, key, "job.json"));
      if (job?.status !== "done" || isAlive(job.pid)) continue;
      for (const f of fs.readdirSync(path.join(jobsDir, key))) if (/\.attempt-\d+/.test(f) && old(path.join(jobsDir, key, f))) rm(path.join(jobsDir, key, f));
      for (const f of fs.existsSync(workRun) ? fs.readdirSync(workRun) : []) if (f.startsWith(`${key}.attempt-`) && old(path.join(workRun, f))) rm(path.join(workRun, f));
    }
  }
  return n;
}

// Models sometimes clean up with `taskkill /IM node.exe` or `Stop-Process node`.
// Arena processes run under a renamed copy of Node so that cannot take down the
// studio, the other jobs, or Pi itself.
export function arenaNode() {
  if (process.platform !== "win32") return process.execPath;
  const bin = path.join(ARENA_ROOT, "bin", "pg-node.exe");
  try {
    const src = fs.statSync(process.execPath);
    const dst = fs.existsSync(bin) ? fs.statSync(bin) : null;
    if (!dst || dst.size !== src.size) {
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.copyFileSync(process.execPath, `${bin}.tmp`);
      fs.renameSync(`${bin}.tmp`, bin);
    }
    return bin;
  } catch { return fs.existsSync(bin) ? bin : process.execPath; }
}

// Launch one job worker as a detached process so the run survives the slash
// command (and the studio) exiting.
export function startJob(runId, key) {
  const dir = jobDir(runId, key);
  const job = readJson(path.join(dir, "job.json"));
  if (!job) throw new Error(`job ${key} not found`);
  try { fs.rmSync(path.join(dir, "cancel"), { force: true }); } catch {}
  const out = fs.openSync(path.join(dir, "worker.log"), "a");
  const child = spawn(arenaNode(), [path.join(__dirname, "job.mjs"), runId, key], {
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  fs.closeSync(out);
  return child.pid;
}

// Pick a stopped job's session back up where it left off (same folder, same
// conversation). For builds cut off by a wall clock or a crash, not model failures.
export function continueJob(id, key) {
  const dir = jobDir(id, key);
  const job = readJson(path.join(dir, "job.json"));
  if (!job) throw new Error(`no job ${key}`);
  // A crashed worker can leave "running" behind; only a live worker blocks a continue.
  if (isAlive(job.pid) || (job.status === "queued" && !job.pid)) throw new Error(`${key} is still running`);
  const hasSession = job.modelInfo?.harness === "claude-code" ? !!job.session : fs.existsSync(path.join(dir, "session"));
  if (!hasSession) throw new Error(`${key} has no session to continue; use --retry`);
  // The launch file came from the cut-off handoff; ask again once the build really ends.
  fs.rmSync(path.join(workDir(id, key), "PG_LAUNCH.json"), { force: true });
  writeJson(path.join(dir, "job.json"), { ...job, status: "queued", error: null, ended: null, pid: null, phase: null, continueRequested: true });
  startJob(id, key);
}

// Re-run a finished job from a clean folder; the old attempt is kept beside it.
export function retryJob(id, key) {
  const dir = jobDir(id, key);
  const job = readJson(path.join(dir, "job.json"));
  if (!job) throw new Error(`no job ${key}`);
  if (["queued", "running", "handoff"].includes(job.status) || isAlive(job.pid)) throw new Error(`${key} is still running`);
  const work = workDir(id, key);
  const stamp = Date.now();
  // Keep the failed attempt for the record; the retry starts from a clean folder.
  if (fs.existsSync(work)) {
    try { fs.renameSync(work, `${work}.attempt-${stamp}`); } catch (e) {
      // A leftover process (a dev server the model started) can hold the folder
      // open. Copy the attempt aside and empty the folder in place instead.
      if (!["EBUSY", "EPERM"].includes(e.code)) throw e;
      fs.cpSync(work, `${work}.attempt-${stamp}`, { recursive: true });
      for (const f of fs.readdirSync(work)) fs.rmSync(path.join(work, f), { recursive: true, force: true, maxRetries: 3 });
    }
  }
  for (const f of ["events.jsonl", "raw.jsonl", "artifacts.json"]) if (fs.existsSync(path.join(dir, f))) fs.renameSync(path.join(dir, f), path.join(dir, `${f}.attempt-${stamp}`));
  if (fs.existsSync(path.join(dir, "session"))) fs.renameSync(path.join(dir, "session"), path.join(dir, `session.attempt-${stamp}`));
  // The score belonged to the attempt that was just set aside; keep it with that attempt.
  const scoresFile = path.join(runDir(id), "scores.json");
  const scores = readJson(scoresFile, null);
  if (scores?.[key]) { writeJson(path.join(dir, `score.attempt-${stamp}.json`), scores[key]); delete scores[key]; writeJson(scoresFile, scores); }
  // A retry is re-prompted with the test's current wording, so it becomes that revision.
  const testRev = ARENA_TEST_BY_ID[job.test]?.rev || 1;
  const prompt = ARENA_TEST_BY_ID[job.test]?.prompt || job.prompt;
  writeJson(path.join(dir, "job.json"), { ...job, status: "queued", error: null, hero: null, ended: null, started: null, pid: null, created: Date.now(), phase: null, testRev, prompt });
  startJob(id, key);
}

// ---------- artifact discovery ----------
const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "venv", "__pycache__", ".cache", ".next", ".turbo", ".pytest_cache", "site-packages", ".pg"]);
const KIND_BY_EXT = {
  ".html": "html", ".htm": "html",
  ".mp4": "video", ".webm": "video", ".mov": "video", ".mkv": "video",
  ".svg": "svg",
  ".png": "image", ".jpg": "image", ".jpeg": "image", ".gif": "image", ".webp": "image",
  ".csv": "data", ".tsv": "data", ".json": "data",
  ".glb": "model", ".gltf": "model", ".blend": "model", ".fbx": "model", ".obj": "model", ".stl": "model",
  ".mp3": "audio", ".wav": "audio", ".ogg": "audio",
};
export function kindOf(file) {
  return KIND_BY_EXT[path.extname(file).toLowerCase()] || "file";
}

export function walkFiles(root, { maxFiles = 3000, maxDepth = 7 } = {}) {
  const files = [];
  const walk = (dir, rel, depth) => {
    if (files.length >= maxFiles || depth > maxDepth) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (files.length >= maxFiles) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), r, depth + 1);
      } else if (e.isFile()) {
        let st; try { st = fs.statSync(path.join(dir, e.name)); } catch { continue; }
        files.push({ path: r, size: st.size, mtime: st.mtimeMs, kind: kindOf(e.name), depth });
      }
    }
  };
  walk(root, "", 0);
  return files;
}

function pickBest(files, kind) {
  const pool = files.filter((f) => f.kind === kind && f.size > 0);
  if (!pool.length) return null;
  if (kind === "html") {
    // index.html closest to the root, then any shallow page.
    return pool.sort((a, b) => (/(^|\/)index\.html?$/i.test(b.path) - /(^|\/)index\.html?$/i.test(a.path)) || a.depth - b.depth || b.size - a.size)[0];
  }
  if (kind === "video") {
    // The final render is usually the newest sizeable video.
    const big = pool.filter((f) => f.size > 50_000);
    return (big.length ? big : pool).sort((a, b) => b.mtime - a.mtime)[0];
  }
  return pool.sort((a, b) => a.depth - b.depth || b.size - a.size)[0];
}

// Decide what the viewer shows first. PG_LAUNCH.json (written by the model in
// the post-task handoff) wins; otherwise fall back to the test's preferred kinds.
export function discoverArtifacts(work, test) {
  const files = walkFiles(work);
  const launch = readJson(path.join(work, "PG_LAUNCH.json"));
  let hero = null;
  if (launch && typeof launch === "object") {
    const entry = typeof launch.entry === "string" ? launch.entry.replace(/^\.?[\\/]+/, "").replace(/\\/g, "/") : null;
    const entryFile = entry && files.find((f) => f.path === entry);
    const command = typeof launch.command === "string" && launch.command.trim() ? launch.command.trim().slice(0, 500) : null;
    const port = Number(launch.port) > 0 && Number(launch.port) < 65536 ? Number(launch.port) : null;
    // A finished video/SVG/image plays as is; a command (often an editor or preview server) is only needed for apps.
    if (entryFile && ["video", "svg", "image"].includes(entryFile.kind)) hero = { kind: entryFile.kind, path: entryFile.path, title: launch.title || null, notes: launch.notes || null };
    else if (command) hero = { kind: "command", command, port, entry: entry || null, title: launch.title || null, notes: launch.notes || null };
    else if (entryFile) hero = { kind: entryFile.kind === "file" ? "html" : entryFile.kind, path: entryFile.path, title: launch.title || null, notes: launch.notes || null };
  }
  if (!hero) {
    for (const kind of test?.prefer || ["html", "video", "svg", "image"]) {
      if (kind === "command") {
        const pkg = readJson(path.join(work, "package.json"));
        if (pkg?.scripts?.start) { hero = { kind: "command", command: "npm start", port: null, entry: null }; break; }
        continue;
      }
      const best = pickBest(files, kind);
      if (best) { hero = { kind, path: best.path }; break; }
    }
  }
  if (!hero) {
    for (const kind of ["html", "video", "svg", "image"]) {
      const best = pickBest(files, kind);
      if (best) { hero = { kind, path: best.path }; break; }
    }
  }
  return { hero, files: files.map(({ depth, ...f }) => f), launch: launch || null, scanned: Date.now() };
}
