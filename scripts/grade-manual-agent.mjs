#!/usr/bin/env node
// Grade a manual (e.g. Devin/SWE-2) agent-test run against the hidden MPG
// graders, and optionally post a fully auto-scored row to the studio board.
//
//   node scripts/grade-manual-agent.mjs datatool  <run-dir> [--post]
//   node scripts/grade-manual-agent.mjs fake-bug  <run-dir> [--post]
//
// datatool:  <run-dir> must contain ledger.csv + exceptions.csv
//            (graded by the canonical q3-close grader; gold recomputed from
//            the fixture, never the run's own files).
// fake-bug:  <run-dir> must contain lib.mjs (+ triage.json for evidence)
//            (graded by the sandboxed fake-grade evaluator vs _grader.json).
// --post submits modelId 9100002 (manual SWE-2) with agentMeta so the board's
// finalizeAutoScore derives quality exactly like an automated run.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gradeDataToolOutput } from "../data-grader.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = "http://127.0.0.1:8777";
const MODEL_ID = 9100002;
const [testId, runDirArg, ...flags] = process.argv.slice(2);
const POST = flags.includes("--post");
const runDir = runDirArg ? path.resolve(runDirArg) : null;
if (!["datatool", "fake-bug"].includes(testId) || !runDir || !fs.existsSync(runDir)) {
  console.error("Usage: node scripts/grade-manual-agent.mjs <datatool|fake-bug> <run-dir> [--post]");
  process.exit(1);
}

const CHILD_ENV = {};
for (const name of ["PATH","Path","PATHEXT","SystemRoot","WINDIR","COMSPEC","TEMP","TMP","HOME","USERPROFILE"])
  if (process.env[name]) CHILD_ENV[name] = process.env[name];
CHILD_ENV.PG_AGENT_SANDBOX = "1";
CHILD_ENV.NODE_NO_WARNINGS = "1";

let correctness, agentMeta, output;

if (testId === "datatool") {
  const fixtureDir = path.join(REPO_ROOT, "fixtures", "datatool");
  const r = gradeDataToolOutput(fixtureDir, runDir, "datatool", "manual-swe2", { finished: true });
  correctness = r.correctness ?? 0;
  agentMeta = {
    manual: true, structureScore: r.structureScore, matchScore: r.matchScore, fxScore: r.fxScore,
    voidsScore: r.voidsScore, entityScore: r.entityScore, exceptionScore: r.exceptionScore, balanceScore: r.balanceScore,
  };
  const lines = (r.checks || []).map(c => `${c.label}: ${c.got}/${c.points}`);
  output = ["Q3 Close — manual run (Devin / SWE-2), graded by canonical MPG grader", "", ...lines, "", `CORRECTNESS ${correctness}/70`].join("\n");
} else {
  const fixtureDir = path.join(REPO_ROOT, "fixtures", "fake-bug");
  const ev = spawnSync(process.execPath, ["--experimental-vm-modules", "--max-old-space-size=64",
    path.join(REPO_ROOT, "sandbox-evaluator.mjs"), "fake-grade", "lib.mjs"], {
    cwd: runDir, env: { ...CHILD_ENV, PG_SANDBOX_ROOT: runDir, PG_FIXTURE_DIR: fixtureDir },
    encoding: "utf8", timeout: 20000, windowsHide: true, shell: false, stdio: ["ignore","pipe","pipe"],
  });
  if (ev.error) { console.error("Evaluator failed to spawn: " + ev.error.message); process.exit(1); }
  if (ev.signal) { console.error("Evaluator killed by signal " + ev.signal); process.exit(1); }
  const text = ((ev.stdout || "") + (ev.stderr || "")).trim().slice(-12000);
  const markers = [...text.matchAll(/PG_EVAL_JSON:(\{.*\})/g)];
  if (markers.length !== 1) { console.error("Evaluator produced no parseable result marker.\n" + text.slice(-2000)); process.exit(1); }
  let evaluated;
  try { evaluated = JSON.parse(markers[0][1]); } catch (e) { console.error("Evaluator marker JSON failed to parse: " + e.message); process.exit(1); }
  if (evaluated.evaluationError || evaluated.importError) {
    console.error("Evaluator failed: " + (evaluated.evaluationError || evaluated.importError)); process.exit(1);
  }
  // Cross-check the evaluated set against the fixture grader: every expected
  // report exactly once, kinds limited to real|fake. Partial output aborts
  // instead of silently inflating the score.
  let expected = [];
  try { expected = JSON.parse(fs.readFileSync(path.join(fixtureDir, "_grader.json"), "utf8")).checks || []; }
  catch (e) { console.error("Cannot read fixture _grader.json: " + e.message); process.exit(1); }
  const expectedReports = expected.filter(c => Number.isFinite(Number(c.report))).map(c => Number(c.report)).sort((a, b) => a - b);
  const gotReports = (evaluated.checks || []).filter(c => Number.isFinite(Number(c.report))).map(c => Number(c.report)).sort((a, b) => a - b);
  if (gotReports.join(",") !== expectedReports.join(",")) {
    console.error(`Evaluator check set mismatch: expected reports [${expectedReports.join(",")}] got [${gotReports.join(",")}]`); process.exit(1);
  }
  if ((evaluated.checks || []).some(c => Number.isFinite(Number(c.report)) && c.kind !== "real" && c.kind !== "fake")) {
    console.error("Evaluator returned an unknown check kind"); process.exit(1);
  }
  let tp = 0, fn = 0, tn = 0, fp = 0;
  const rows = [];
  for (const c of (evaluated.checks || [])) {
    if (!Number.isFinite(Number(c.report))) continue;
    if (c.kind === "real") c.pass ? tp++ : fn++; else c.pass ? tn++ : fp++;
    rows.push(`report ${c.report} [${c.kind}] ${c.pass ? "PASS" : "FAIL"}`);
  }
  const total = tp + fn + tn + fp, correct = tp + tn;
  correctness = total ? Math.round((correct / total) * 70) : 0;
  agentMeta = { manual: true, correct, total, tp, fn, tn, fp };
  output = ["Skepticism Audit — manual run (Devin / SWE-2), graded by MPG fake-grade evaluator", "",
    ...rows, "",
    `real bugs fixed (TP): ${tp}   missed (FN): ${fn}   fakes left alone (TN): ${tn}   correct code broken (FP): ${fp}`,
    `CORRECTNESS ${correctness}/70 (${correct}/${total} correct decisions)`].join("\n");
}

const preview = { testId, correctness, agentMeta, outputPreview: output.slice(0, 500) };
if (!POST) { console.log(JSON.stringify(preview, null, 2)); process.exit(0); }

// Idempotency: a complete row for this model+test already on the board wins;
// never submit a duplicate (re-run, retry after timeout, double command).
const check = await fetch(`${API}/api/results?modelId=${MODEL_ID}&testId=${encodeURIComponent(testId)}&limit=1`,
  { signal: AbortSignal.timeout(30000) });
const existing = await check.json().catch(() => null);
if (check.ok && Array.isArray(existing) && existing.length && existing[0].status === "complete") {
  console.log(JSON.stringify({ posted: false, reason: "already on board", resultId: existing[0].id,
    correctness: existing[0].correctness, quality: existing[0].quality }, null, 2));
  process.exit(0);
}

const res = await fetch(`${API}/api/results`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ modelId: MODEL_ID, testId, output, correctness, agentMeta,
    notes: "Manual run: Devin session (SWE-2), graded by hidden MPG grader" }),
  signal: AbortSignal.timeout(30000),
});
const body = await res.json().catch(() => ({}));
if (!res.ok) { console.error(`POST failed HTTP ${res.status}: ${body.error || ""}`); process.exit(1); }
console.log(JSON.stringify({ posted: true, resultId: body.id, correctness: body.correctness, quality: body.quality, score: body.score }, null, 2));
