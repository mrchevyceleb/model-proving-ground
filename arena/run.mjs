#!/usr/bin/env node
// Open Arena launcher. Fires every model x test as its own detached job, all in
// parallel, then exits. Watch it live at http://127.0.0.1:8777/arena
//
//   node arena/run.mjs --models "opus 5.5, gpt sol, gemini pro, kimi"
//   node arena/run.mjs --models "fable=Claude Fable 5.1" --tests milky-way,banana-drama
//   node arena/run.mjs --models "opus 5.5@max, opus 5.5@high"   same model, two effort levels
//   node arena/run.mjs --list "grok"              show how a name resolves
//   node arena/run.mjs --dry --models "..."        resolve only, launch nothing
//   node arena/run.mjs --status [runId]            print job states
//   node arena/run.mjs --retry <runId> <model.test>      fresh restart
//   node arena/run.mjs --continue <runId> <model.test>   resume a cut-off session
//   node arena/run.mjs --add <runId> --models "glm"   add models to an existing run
//   node arena/run.mjs --studio                     start the studio if it is down
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import http from "http";
import { ARENA_TESTS, ARENA_TEST_BY_ID, ARENA_SEASON } from "./tests.mjs";
import { resolveModel, candidates, pingPi, openRouterFallback } from "./router.mjs";
import { RUNS_DIR, newRunId, runDir, jobDir, workDir, jobKey, writeJson, readJson, listJobs, listRuns, startJob, retryJob, continueJob, isSafeId, parseJobKey, arenaNode, EFFORTS } from "./core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const usage = `Usage: node arena/run.mjs --models "model, model" [--tests ids] [--thinking level] [--dry]
       node arena/run.mjs --add <run> --models "model"
       node arena/run.mjs --status [run] | --list [query] | --retry <run> <model.test>
       node arena/run.mjs --continue <run> <model.test> | --studio | --help

Starting a run requires an explicit --models list. No jobs run for --help.`;
if (argv.includes("--help") || argv.includes("-h")) { console.log(usage); process.exit(0); }
const arity = new Map(Object.entries({ "--models": 1, "--tests": 1, "--thinking": 1, "--title": 1, "--timeout": 1, "--add": 1, "--retry": 2, "--continue": 2, "--list": -1, "--status": -1, "--studio": 0, "--dry": 0, "--no-preflight": 0 }));
const seen = new Set();
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (!arity.has(arg)) { console.error(`Unknown argument: ${arg}\n${usage}`); process.exit(2); }
  if (seen.has(arg)) { console.error(`Duplicate option: ${arg}`); process.exit(2); }
  seen.add(arg);
  const count = arity.get(arg);
  if (count === -1) { if (argv[i + 1] && !argv[i + 1].startsWith("-")) i++; continue; }
  for (let n = 0; n < count; n++) {
    if (!argv[i + 1] || argv[i + 1].startsWith("--")) { console.error(`Missing value for ${arg}`); process.exit(2); }
    i++;
  }
}
if (["--list", "--status", "--retry", "--continue", "--studio", "--add"].filter((arg) => seen.has(arg)).length > 1) {
  console.error("Choose only one Arena action."); process.exit(2);
}
for (const action of ["--retry", "--continue", "--studio"]) {
  if (seen.has(action) && seen.size !== 1) { console.error(`${action} cannot be combined with other options.`); process.exit(2); }
}
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const STUDIO = `http://127.0.0.1:${process.env.PG_PORT || 8777}`;

function parseModels(raw) {
  return String(raw).split(/[,\n]/).map((s) => s.trim()).filter(Boolean).map((s) => {
    const [lhs, display] = s.split("=").map((x) => x.trim());
    const [query, effort] = lhs.split("@").map((x) => x.trim());
    if (effort && !EFFORTS.includes(effort.toLowerCase())) { console.error(`Unknown effort "${effort}" for ${query}. Use one of: ${EFFORTS.join(", ")}`); process.exit(2); }
    return { query, effort: effort ? effort.toLowerCase() : null, display: display || null };
  });
}
if (flag("list")) {
  const q = opt("list");
  const c = candidates(q).slice(0, 8);
  if (!c.length) console.log(`No match for "${q}"`);
  c.forEach((e, i) => console.log(`${i === 0 ? "->" : "  "} ${e.provider}/${e.id}`));
  process.exit(0);
}

if (flag("status")) {
  const id = opt("status") || listRuns()[0]?.id;
  if (!id) { console.log("No runs yet."); process.exit(0); }
  if (!isSafeId(id)) { console.error(`Bad run id "${id}"`); process.exit(2); }
  const jobs = listJobs(id);
  console.log(`${id} · ${jobs.length} jobs`);
  for (const j of jobs.sort((a, b) => a.key.localeCompare(b.key))) {
    const mins = j.started ? Math.round(((j.ended || Date.now()) - j.started) / 60000) : 0;
    console.log(`  ${j.status.padEnd(9)} ${j.key.padEnd(44)} ${String(mins).padStart(4)}m  tools ${String(j.tools || 0).padStart(4)}  ${j.hero ? j.hero.kind : "-"}  ${j.error ? `! ${String(j.error).slice(0, 80)}` : ""}`);
  }
  console.log(`\n  ${STUDIO}/arena?run=${id}`);
  process.exit(0);
}

if (flag("continue")) {
  const i = argv.indexOf("--continue");
  const [id, key] = [argv[i + 1], argv[i + 2]];
  if (!isSafeId(id) || !parseJobKey(key)) { console.error("usage: --continue <runId> <model.test>"); process.exit(2); }
  continueJob(id, key);
  console.log(`Continuing ${key} in ${id}`);
  process.exit(0);
}

if (flag("retry")) {
  const i = argv.indexOf("--retry");
  const [id, key] = [argv[i + 1], argv[i + 2]];
  if (!isSafeId(id) || !parseJobKey(key)) { console.error("usage: --retry <runId> <model.test>"); process.exit(2); }
  retryJob(id, key);
  console.log(`Restarted ${key} in ${id}`);
  process.exit(0);
}

// The studio serves /arena. Start it (under the renamed Node, see arenaNode) if it is down.
async function ensureStudio() {
  const up = () => new Promise((resolve) => {
    const req = http.get(`${STUDIO}/api/arena/runs`, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on("error", () => resolve(false));
    req.setTimeout(2500, () => { req.destroy(); resolve(false); });
  });
  if (await up()) return;
  const root = path.join(__dirname, "..");
  const log = fs.openSync(path.join(path.dirname(RUNS_DIR), "studio.log"), "a");
  spawn(arenaNode(), ["--experimental-sqlite", path.join(root, "server.mjs")], { cwd: root, detached: true, windowsHide: true, stdio: ["ignore", log, log], env: { ...process.env, PG_NO_OPEN: "1" } }).unref();
  fs.closeSync(log);
  for (let i = 0; i < 30 && !(await up()); i++) await new Promise((r) => setTimeout(r, 1000));
  console.log((await up()) ? `Studio started at ${STUDIO}` : `! Studio did not come up; see ${path.join(path.dirname(RUNS_DIR), "studio.log")}`);
}
if (flag("studio")) { await ensureStudio(); process.exit(0); }

// ---------- launch ----------
const isAdd = flag("add");
const addId = isAdd ? opt("add") : null;
if (isAdd && !isSafeId(addId)) { console.error(`Bad run id "${addId}"`); process.exit(2); }
const addRun = isAdd ? readJson(path.join(runDir(addId), "run.json")) : null;
if (isAdd && !addRun) { console.error(`No run ${addId}`); process.exit(2); }
const modelSpecs = parseModels(opt("models", ""));
if (!modelSpecs.length) { console.error('No models specified. Pass --models "opus 5.5, gpt sol, ...".'); process.exit(2); }
// Adding a model to a run gives it that run's tests unless told otherwise.
const addTests = addRun?.tests;
const defaultEffort = opt("thinking") || addRun?.thinking || "xhigh";
if (!EFFORTS.includes(defaultEffort)) { console.error(`Unknown effort "${defaultEffort}". Use one of: ${EFFORTS.join(", ")}`); process.exit(2); }
const testIds = opt("tests") ? opt("tests").split(",").map((s) => s.trim()).filter(Boolean) : addTests || ARENA_TESTS.map((t) => t.id);
for (const t of testIds) if (!ARENA_TEST_BY_ID[t]) { console.error(`Unknown test "${t}". Tests: ${ARENA_TESTS.map((x) => x.id).join(", ")}`); process.exit(2); }

const models = [];
let resolutionFailed = false;
for (const spec of modelSpecs) {
  try {
    const m = resolveModel(spec.query, spec.display);
    m.effort = spec.effort || defaultEffort;
    m.slug = `${m.slug}-${m.effort}`;
    if (models.some((x) => x.provider === m.provider && x.model === m.model && x.effort === m.effort)) throw new Error("Model and effort listed more than once");
    if (models.some((x) => x.slug === m.slug)) m.slug = `${m.slug}-${models.length + 1}`;
    models.push(m);
  } catch (e) { resolutionFailed = true; console.error(`  ✗ ${spec.query}: ${e.message}`); }
}
if (resolutionFailed || !models.length) process.exit(2);
if (!flag("no-preflight")) {
  // Pi plans can be expired or out of quota; check each once, fall back to OpenRouter.
  const subs = models.filter((m) => m.harness === "pi" && m.provider !== "openrouter");
  if (subs.length) console.log(`\nChecking ${subs.length} subscription route(s)…`);
  await Promise.all(subs.map(async (m) => {
    const ping = await pingPi(m.provider, m.model);
    if (ping.ok) return;
    const fb = openRouterFallback(m);
    if (!fb) { console.log(`  ! ${m.display}: ${m.provider} failed (${ping.error}) and has no OpenRouter twin; keeping the plan route`); return; }
    console.log(`  ↪ ${m.display}: ${m.provider} failed (${ping.error}) → OpenRouter ${fb.model}`);
    Object.assign(m, fb);
  }));
}
for (let i = 0; i < models.length; i++) {
  const m = models[i];
  if (models.slice(0, i).some((x) => x.provider === m.provider && x.model === m.model && x.effort === m.effort)) {
    console.error(`Model and effort listed more than once after routing: ${m.display}`); process.exit(2);
  }
  if (addRun) {
    const base = m.slug.slice(0, -(m.effort.length + 1));
    const existing = addRun.models.find((x) => x.slug === m.slug || (addRun.thinking === m.effort && x.slug === base));
    if (existing && (existing.provider !== m.provider || existing.model !== m.model)) {
      console.error(`The existing ${m.display} contender uses a different route; choose a distinct model name.`); process.exit(2);
    }
  }
}
console.log("\nContenders:");
for (const m of models) console.log(`  ${m.display.padEnd(24)} ${m.via.padEnd(26)} ${m.effort.padEnd(7)} ${m.provider}/${m.model}`);
console.log(`Tests: ${testIds.join(", ")}  ->  ${models.length * testIds.length} parallel jobs`);
if (flag("dry")) process.exit(0);

let id;
let run;
if (isAdd) {
  id = opt("add");
  if (!isSafeId(id)) { console.error(`Bad run id "${id}"`); process.exit(2); }
  run = readJson(path.join(runDir(id), "run.json"));
  if (!run) { console.error(`No run ${id}`); process.exit(2); }
} else {
  id = newRunId();
  for (let n = 2; fs.existsSync(runDir(id)); n++) id = `${newRunId()}-${n}`;
  run = {
    id, season: ARENA_SEASON, title: opt("title") || ARENA_SEASON, created: Date.now(),
    thinking: defaultEffort, timeoutMin: Number(opt("timeout", 0)),
    tests: testIds, models: [],
  };
}
fs.mkdirSync(path.join(runDir(id), "jobs"), { recursive: true });
// Ports are global and every job keeps its own: a finished job's app can be
// launched again later on that port. Only when all 1000 are taken do finished
// jobs' ports get reused (never an unfinished job's, or this run's).
const usedPorts = new Set(), busyPorts = new Set();
for (const r of listRuns()) for (const j of listJobs(r.id)) {
  usedPorts.add(j.port);
  if (r.id === id || ["queued", "running", "handoff"].includes(j.status)) busyPorts.add(j.port);
}
let port = 41000, reuse = false;
const nextPort = () => {
  const taken = reuse ? busyPorts : usedPorts;
  while (taken.has(port)) port++;
  if (port > 41999) { if (reuse) throw new Error("No free arena ports left (41000-41999)"); reuse = true; port = 41000; return nextPort(); }
  usedPorts.add(port); busyPorts.add(port); return port;
};
const keys = [];
for (const m of models) {
  // Runs from before effort-in-slug store the bare slug with run.thinking as the effort.
  const base = m.slug.slice(0, -(m.effort.length + 1));
  if (isAdd && run.thinking === m.effort && run.models.some((x) => x.slug === base)) m.slug = base;
  // A model already in the run only gets the tests it has no job for yet.
  const existing = run.models.some((x) => x.slug === m.slug);
  if (!existing) run.models.push(m);
  for (const t of testIds) {
    const key = jobKey(m.slug, t);
    const dir = jobDir(id, key);
    if (existing && fs.existsSync(path.join(dir, "job.json"))) { console.log(`  (skip ${m.display} · ${t}: already in run)`); continue; }
    if (isAdd && !run.tests.includes(t)) run.tests.push(t);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(workDir(id, key), { recursive: true });
    writeJson(path.join(dir, "job.json"), {
      key, runId: id, model: m.slug, test: t, modelInfo: m,
      prompt: ARENA_TEST_BY_ID[t].prompt, testRev: ARENA_TEST_BY_ID[t].rev || 1, port: nextPort(), status: "queued", created: Date.now(),
    });
    keys.push(key);
  }
}
writeJson(path.join(runDir(id), "run.json"), run);
await ensureStudio();
for (const key of keys) startJob(id, key);
console.log(`\nLaunched ${keys.length} jobs · run ${id}`);
console.log(`Workspaces: ${path.join(path.dirname(RUNS_DIR), "work", id)}`);
console.log(`Watch:      ${STUDIO}/arena?run=${id}`);
console.log(`Status:     node arena/run.mjs --status ${id}\n`);
