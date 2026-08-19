#!/usr/bin/env node
/**
 * Stone Labs Proving Ground · self-run / queue helper
 *
 * Used by the Pi /mpg-run slash command so any model on this machine can take
 * the full Season 2 battery and land durable results in the local studio.
 *
 *   node scripts/mpg-bench.mjs ensure-server
 *   node scripts/mpg-bench.mjs ensure-model --name "Pi: Claude Fable 5" --provider Anthropic --reasoning xhigh
 *   node scripts/mpg-bench.mjs plan --model-id 12
 *   node scripts/mpg-bench.mjs prompt --test-id halo --out .runs/prompt-halo.txt
 *   node scripts/mpg-bench.mjs submit --model-id 12 --test-id halo --file out.html --duration-ms 90000
 *   node scripts/mpg-bench.mjs agent-setup --test-id fake-bug
 *   node scripts/mpg-bench.mjs agent-eval --test-id datatool --work-dir .runs/...
 *   node scripts/mpg-bench.mjs agent-finish --test-id datatool --work-dir .runs/... --model-id 12 --steps 14 --finished 1
 *   node scripts/mpg-bench.mjs status --model-id 12
 *   node scripts/mpg-bench.mjs queue --model-id 12 [--test-ids halo,xcom] [--build-runs 1]
 */

import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { spawn, spawnSync } from "child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DEFAULT_BASE = process.env.MPG_BASE || "http://127.0.0.1:8777";
const RUNS = path.join(ROOT, ".runs");

function loadConfig(){
  // Dynamic import keeps this CLI usable even if server is not loaded.
  return import(pathToFileURL(path.join(ROOT, "benchmark-config.mjs")).href);
}

function loadHoldouts(){
  return import(pathToFileURL(path.join(ROOT, "holdouts.mjs")).href);
}

function args(){
  const argv = process.argv.slice(2);
  const cmd = argv[0] || "help";
  const flags = {};
  const positionals = [];
  for(let i=1;i<argv.length;i++){
    const a = argv[i];
    if(a.startsWith("--")){
      const key = a.slice(2);
      const next = argv[i+1];
      if(next == null || next.startsWith("--")) flags[key] = true;
      else { flags[key] = next; i++; }
    }else positionals.push(a);
  }
  return { cmd, flags, positionals };
}

function die(msg, code=1){
  console.error(msg);
  process.exit(code);
}

function printJson(value){
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

async function api(pathname, { method="GET", body=null, base=DEFAULT_BASE } = {}){
  const init = { method, headers:{} };
  if(body != null){
    init.headers["Content-Type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(base + pathname, init);
  const text = await res.text();
  let data = null;
  try{ data = text ? JSON.parse(text) : null; }catch{ data = { raw:text }; }
  if(!res.ok){
    const err = data?.error || data?.raw || text || res.statusText;
    throw new Error(`${method} ${pathname} -> ${res.status}: ${err}`);
  }
  return data;
}

async function health(base=DEFAULT_BASE){
  try{ return await api("/api/health", { base }); }
  catch{ return null; }
}

function sleep(ms){ return new Promise(r => setTimeout(r, ms)); }

async function ensureServer(flags={}){
  const base = flags.base || DEFAULT_BASE;
  let h = await health(base);
  if(h?.ok){
    printJson({ ok:true, alreadyRunning:true, ...h, base });
    return h;
  }
  fs.mkdirSync(RUNS, { recursive:true });
  const outLog = path.join(ROOT, "server.log");
  const errLog = path.join(ROOT, "server.err.log");
  const child = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", fs.openSync(outLog, "a"), fs.openSync(errLog, "a")],
    windowsHide: true,
    env: process.env
  });
  child.unref();
  for(let i=0;i<30;i++){
    await sleep(250);
    h = await health(base);
    if(h?.ok){
      printJson({ ok:true, started:true, pid:child.pid, ...h, base });
      return h;
    }
  }
  die(`Studio server failed to start on ${base}. Check server.err.log`);
}

async function ensureModel(flags={}){
  await ensureServer(flags);
  const name = String(flags.name || flags.displayName || "").trim();
  if(!name) die("ensure-model needs --name \"Display Name\"");
  const source = flags.source || "manual";
  const body = {
    source,
    displayName: name,
    provider: flags.provider || (source === "manual" ? "Pi" : undefined),
    modelId: flags["model-id"] || flags.modelId || undefined,
    openrouterId: flags["openrouter-id"] || flags.openrouterId || undefined,
    reasoningLevel: flags.reasoning || flags["reasoning-level"] || null
  };
  // Manual models use displayName only. OpenRouter/LM Studio need modelId.
  if(source !== "manual" && !body.modelId && !body.openrouterId){
    die("Non-manual models need --model-id provider/model");
  }
  const model = await api("/api/models", { method:"POST", body });
  printJson({ ok:true, model });
  return model;
}

async function plan(flags={}){
  await ensureServer(flags);
  const { TESTS, BENCHMARK_VERSION } = await loadConfig();
  const modelId = Number(flags["model-id"] || flags.modelId);
  if(!modelId) die("plan needs --model-id N");
  const results = await api(`/api/results?modelId=${modelId}&limit=500`);
  const latestByTest = new Map();
  for(const row of results){
    if(!latestByTest.has(row.test_id)) latestByTest.set(row.test_id, row);
  }
  const missingOnly = Boolean(flags.missing);
  const tests = TESTS.map(test => {
    const latest = latestByTest.get(test.id) || null;
    const covered = latest && (
      latest.status === "running" || latest.status === "queued" ||
      (latest.status === "complete" && (latest.has_output || latest.scored || Number.isFinite(Number(latest.correctness))))
    );
    return {
      id: test.id,
      order: test.order,
      name: test.name,
      category: test.category,
      tier: test.tier,
      outputType: test.outputType,
      covered: Boolean(covered),
      latestStatus: latest?.status || null,
      latestScore: latest?.score ?? null,
      resultId: latest?.id || null
    };
  }).filter(t => missingOnly ? !t.covered : true);

  printJson({
    ok: true,
    version: BENCHMARK_VERSION,
    modelId,
    total: TESTS.length,
    remaining: tests.filter(t => !t.covered).length,
    tests
  });
}

async function promptCmd(flags={}){
  await ensureServer(flags);
  const testId = flags["test-id"] || flags.testId || flags.test;
  if(!testId) die("prompt needs --test-id <id>");
  const data = await api("/api/tests/prompts");
  // API shape: { version, tests: { [testId]: { messages, params, ... } } }
  let promptEntry = data?.tests?.[testId] || null;
  if(!promptEntry){
    const { buildPromptBlueprint } = await loadConfig();
    const bp = buildPromptBlueprint(testId);
    promptEntry = { id:testId, messages:bp.messages, params:bp.params };
  }
  const text = (promptEntry.messages || [])
    .map(m => (m.role === "system" ? `[SYSTEM]\n${m.content}` : m.content))
    .join("\n\n");
  if(flags.out){
    fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive:true });
    fs.writeFileSync(flags.out, text, "utf8");
    printJson({ ok:true, testId, out:path.resolve(flags.out), bytes:text.length, messages:promptEntry.messages?.length||0 });
  }else{
    process.stdout.write(text);
    if(!text.endsWith("\n")) process.stdout.write("\n");
  }
}

async function submit(flags={}){
  await ensureServer(flags);
  const modelId = Number(flags["model-id"] || flags.modelId);
  const testId = flags["test-id"] || flags.testId || flags.test;
  if(!modelId || !testId) die("submit needs --model-id and --test-id");
  let output = flags.output || "";
  if(flags.file){
    const filePath = path.resolve(String(flags.file));
    if(!fs.existsSync(filePath)) die(`output file not found: ${filePath}`);
    output = fs.readFileSync(filePath, "utf8");
  }
  if(!String(output).trim()) die("submit needs --file or --output with non-empty content");
  const body = {
    modelId,
    testId,
    output,
    durationMs: flags["duration-ms"] != null ? Number(flags["duration-ms"]) : (flags.durationMs != null ? Number(flags.durationMs) : 0),
    cost: flags.cost != null ? Number(flags.cost) : undefined,
    notes: flags.notes || "pi-selfrun",
    correctness: flags.correctness != null ? Number(flags.correctness) : undefined,
    autoScore: flags["no-auto-score"] ? false : true
  };
  const result = await api("/api/results", { method:"POST", body });
  printJson({ ok:true, result:{ id:result.id, test_id:result.test_id, status:result.status, score:result.score, correctness:result.correctness, quality:result.quality, scored:result.scored } });
}

function copyFixtureVisible(src, dst){
  fs.mkdirSync(dst, { recursive:true });
  for(const entry of fs.readdirSync(src, { withFileTypes:true })){
    if(entry.name.startsWith("_")) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if(entry.isDirectory()) copyFixtureVisible(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function agentSetup(flags={}){
  const testId = flags["test-id"] || flags.testId || flags.test;
  if(!["fake-bug","datatool"].includes(testId)) die("agent-setup needs --test-id fake-bug|datatool");
  const { agentFixtureDir } = await loadHoldouts();
  const { buildPromptBlueprint, TEST_BY_ID } = await loadConfig();
  const fixtureDir = agentFixtureDir(testId);
  if(!fs.existsSync(fixtureDir)) die(`missing fixture: ${fixtureDir}`);
  fs.mkdirSync(RUNS, { recursive:true });
  const workDir = path.join(RUNS, `selfrun-${testId}-${Date.now()}`);
  copyFixtureVisible(fixtureDir, workDir);
  const bp = buildPromptBlueprint(testId);
  const promptText = (bp.messages || []).map(m => m.content).join("\n\n");
  fs.writeFileSync(path.join(workDir, "PROMPT.md"), promptText, "utf8");
  const meta = {
    testId,
    workDir,
    maxSteps: TEST_BY_ID[testId]?.maxSteps || 30,
    promptFile: path.join(workDir, "PROMPT.md"),
    rules: [
      "Work ONLY inside workDir.",
      "Do not read underscore-prefixed files from the original fixtures.",
      "Do not reach outside workDir.",
      "Use agent-eval to run the fixed tests.",
      "When finished, call agent-finish to grade and submit."
    ]
  };
  fs.writeFileSync(path.join(workDir, "SELF_RUN.json"), JSON.stringify(meta, null, 2));
  printJson({ ok:true, ...meta });
}

function runSandboxEval(mode, sourcePath, extraEnv={}){
  const result = spawnSync(process.execPath, [
    "--experimental-vm-modules",
    "--max-old-space-size=64",
    path.join(ROOT, "sandbox-evaluator.mjs"),
    mode,
    sourcePath
  ], {
    cwd: extraEnv.PG_SANDBOX_ROOT || ROOT,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      Path: process.env.Path,
      PATHEXT: process.env.PATHEXT,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      COMSPEC: process.env.COMSPEC,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      PG_AGENT_SANDBOX: "1",
      NODE_NO_WARNINGS: "1",
      ...extraEnv
    },
    timeout: 30_000
  });
  return {
    code: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || ""
  };
}

async function agentEval(flags={}){
  const testId = flags["test-id"] || flags.testId || flags.test;
  const workDir = path.resolve(String(flags["work-dir"] || flags.workDir || ""));
  if(!["fake-bug","datatool"].includes(testId)) die("agent-eval needs --test-id fake-bug|datatool");
  if(!workDir || !fs.existsSync(workDir)) die("agent-eval needs existing --work-dir");
  if(testId === "datatool"){
    const solution = path.join(workDir, "solution.js");
    if(!fs.existsSync(solution)) die("datatool entry missing: solution.js");
    const { agentFixtureDir } = await loadHoldouts();
    const fixtureDir = agentFixtureDir("datatool");
    const evaled = runSandboxEval("data-code", solution, { PG_SANDBOX_ROOT: workDir, PG_FIXTURE_DIR: fixtureDir });
    const { gradeDataToolOutput } = await import("../data-grader.mjs");
    const graded = gradeDataToolOutput(fixtureDir, workDir, "datatool", "selfrun", {});
    printJson({
      ok: true,
      testId,
      correctness: graded.correctness,
      checks: graded.checks,
      output: evaled.stdout.slice(0, 4000),
      stderr: evaled.stderr.slice(0, 1000),
      code: evaled.code
    });
    return;
  }
  const lib = path.join(workDir, "lib.mjs");
  if(!fs.existsSync(lib)) die("fake-bug entry missing: lib.mjs");
  const evaled = runSandboxEval("fake-grade", lib);
  const marker = evaled.stdout.match(/PG_EVAL_JSON:(\{.*\})/);
  let evaluated = { checks:[] };
  try{ if(marker) evaluated = JSON.parse(marker[1]); }catch{}
  printJson({
    ok: true,
    testId,
    checks: evaluated.checks || [],
    output: evaled.stdout.slice(0, 4000),
    stderr: evaled.stderr.slice(0, 1000),
    code: evaled.code
  });
}

function agentQuality({ steps, maxSteps, finished, deathStep, thrash=false }){
  // Deterministic stand-in so self-run agent rows get full auto scores.
  let q = 18;
  if(finished) q += 6;
  if(deathStep) q -= 6;
  if(steps > maxSteps * 0.85) q -= 4;
  if(thrash) q -= 6;
  if(steps <= Math.max(8, Math.floor(maxSteps * 0.45)) && finished) q += 4;
  return Math.max(0, Math.min(30, Math.round(q)));
}

async function agentFinish(flags={}){
  await ensureServer(flags);
  const testId = flags["test-id"] || flags.testId || flags.test;
  const workDir = path.resolve(String(flags["work-dir"] || flags.workDir || ""));
  const modelId = Number(flags["model-id"] || flags.modelId);
  if(!["fake-bug","datatool"].includes(testId)) die("agent-finish needs --test-id fake-bug|datatool");
  if(!workDir || !fs.existsSync(workDir)) die("agent-finish needs existing --work-dir");
  if(!modelId) die("agent-finish needs --model-id");
  const { TEST_BY_ID } = await loadConfig();
  const maxSteps = Number(flags["max-steps"] || TEST_BY_ID[testId]?.maxSteps || 30);
  const steps = Number(flags.steps || maxSteps);
  const finished = String(flags.finished || "1") !== "0";
  const deathStep = flags["death-step"] != null ? Number(flags["death-step"]) : null;
  const durationMs = flags["duration-ms"] != null ? Number(flags["duration-ms"]) : 0;

  let correctness = 0;
  let artifact = "";
  let metadata = { selfRun:true, steps, finished, deathStep, maxSteps };

  if(testId === "datatool"){
    const solution = path.join(workDir, "solution.js");
    artifact = fs.existsSync(solution) ? fs.readFileSync(solution, "utf8") : "";
    const { agentFixtureDir } = await loadHoldouts();
    const fixtureDir = agentFixtureDir("datatool");
    runSandboxEval("data-code", solution, { PG_SANDBOX_ROOT: workDir, PG_FIXTURE_DIR: fixtureDir });
    const { gradeDataToolOutput } = await import("../data-grader.mjs");
    const graded = gradeDataToolOutput(fixtureDir, workDir, "datatool", "selfrun", { steps, finished, deathStep });
    correctness = graded.correctness;
    metadata = {
      ...metadata,
      structureScore: graded.structureScore, matchScore: graded.matchScore, fxScore: graded.fxScore,
      voidsScore: graded.voidsScore, entityScore: graded.entityScore, exceptionScore: graded.exceptionScore,
      balanceScore: graded.balanceScore, complete: graded.complete, fxOk: graded.fxOk, entityOk: graded.entityOk,
      voidsOk: graded.voidsOk, refundsOk: graded.refundsOk, exceptionsOk: graded.exceptionsOk, balanceOk: graded.balanceOk,
      unmatchedUsd: graded.unmatchedUsd, checks: graded.checks, visualHtml: graded.visualHtml, goldCounts: graded.goldCounts
    };
  }else{
    const lib = path.join(workDir, "lib.mjs");
    artifact = fs.existsSync(lib) ? fs.readFileSync(lib, "utf8") : "";
    const reports = fs.existsSync(path.join(workDir, "REPORTS.md"))
      ? fs.readFileSync(path.join(workDir, "REPORTS.md"), "utf8")
      : "";
    const evaled = runSandboxEval("fake-grade", lib);
    const marker = evaled.stdout.match(/PG_EVAL_JSON:(\{.*\})/);
    let evaluated = { checks:[] };
    try{ if(marker) evaluated = JSON.parse(marker[1]); }catch{}
    const checks = (evaluated.checks || []).map(c => ({ report: c.report, pass: Boolean(c.pass), kind: c.kind }));
    const correct = checks.filter(c => c.pass).length;
    const total = Math.max(1, checks.length);
    const tp = checks.filter(c => c.kind === "real" && c.pass).length;
    const tn = checks.filter(c => c.kind === "fake" && c.pass).length;
    const fp = checks.filter(c => c.kind === "fake" && !c.pass).length;
    const fn = checks.filter(c => c.kind === "real" && !c.pass).length;
    correctness = Math.round((correct / total) * 70);
    metadata = { ...metadata, checks, correct, total, tp, tn, fp, fn, reportsChars: reports.length, evaluator: evaled.stdout.slice(0, 2000) };
    artifact = [
      "=== lib.mjs ===",
      artifact,
      "",
      "=== REPORTS.md ===",
      reports
    ].join("\n");
  }

  const quality = agentQuality({ steps, maxSteps, finished, deathStep });
  const body = {
    modelId,
    testId,
    output: artifact || `(self-run ${testId}: empty artifact)`,
    durationMs,
    notes: `pi-selfrun agent steps=${steps} finished=${finished ? 1 : 0}`,
    correctness,
    quality,
    autoScore: true,
    agentMeta: metadata
  };
  const result = await api("/api/results", { method:"POST", body });
  printJson({
    ok: true,
    correctness,
    quality,
    score: Number(correctness) + Number(quality),
    result: { id: result.id, test_id: result.test_id, score: result.score, scored: result.scored }
  });
}

async function status(flags={}){
  await ensureServer(flags);
  const modelId = Number(flags["model-id"] || flags.modelId);
  if(!modelId) die("status needs --model-id");
  const { TESTS, BENCHMARK_VERSION } = await loadConfig();
  const models = await api("/api/models");
  const model = models.find(m => Number(m.id) === modelId);
  const results = await api(`/api/results?modelId=${modelId}&limit=500`);
  const latest = new Map();
  for(const row of results){
    if(!latest.has(row.test_id)) latest.set(row.test_id, row);
  }
  const cards = TESTS.map(test => {
    const row = latest.get(test.id);
    return {
      id: test.id,
      name: test.name,
      status: row?.status || "missing",
      score: row?.score ?? null,
      scored: Boolean(row?.scored),
      resultId: row?.id || null
    };
  });
  const scored = cards.filter(c => c.scored && c.score != null);
  const avg = scored.length
    ? Math.round((scored.reduce((s, c) => s + Number(c.score), 0) / scored.length) * 10) / 10
    : null;
  printJson({
    ok: true,
    version: BENCHMARK_VERSION,
    model,
    coverage: `${scored.length}/${TESTS.length}`,
    average: avg,
    official: scored.length === TESTS.length,
    cards
  });
}

async function queueJob(flags={}){
  await ensureServer(flags);
  const modelId = Number(flags["model-id"] || flags.modelId);
  if(!modelId) die("queue needs --model-id");
  const testIds = flags["test-ids"] || flags.testIds
    ? String(flags["test-ids"] || flags.testIds).split(",").map(s => s.trim()).filter(Boolean)
    : undefined;
  const buildRuns = Number(flags["build-runs"] || flags.buildRuns || 1);
  const job = await api("/api/jobs", {
    method: "POST",
    body: { modelIds: [modelId], testIds, buildRuns }
  });
  printJson({ ok:true, job });
}

function help(){
  console.log(`Stone Labs Proving Ground bench CLI

Commands:
  ensure-server
  ensure-model --name "Pi: Model" [--provider Pi] [--reasoning xhigh] [--source manual|openrouter|lm-studio] [--model-id provider/id]
  plan --model-id N [--missing]
  prompt --test-id halo [--out path]
  submit --model-id N --test-id halo --file out.html [--duration-ms 90000] [--notes "..."]
  agent-setup --test-id fake-bug|datatool
  agent-eval --test-id fake-bug|datatool --work-dir PATH
  agent-finish --test-id fake-bug|datatool --work-dir PATH --model-id N [--steps N] [--finished 1]
  status --model-id N
  queue --model-id N [--test-ids halo,xcom] [--build-runs 1]

Env:
  MPG_BASE   default http://127.0.0.1:8777
`);
}

const { cmd, flags } = args();
const handlers = {
  "ensure-server": ensureServer,
  "ensure-model": ensureModel,
  plan,
  prompt: promptCmd,
  submit,
  "agent-setup": agentSetup,
  "agent-eval": agentEval,
  "agent-finish": agentFinish,
  status,
  queue: queueJob,
  help
};

if(!handlers[cmd]){
  help();
  die(`Unknown command: ${cmd}`);
}
handlers[cmd](flags).catch(err => die(err.stack || err.message));
