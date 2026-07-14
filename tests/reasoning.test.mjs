import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gradeRiddle, gradeTwisted, twistedReference, solveRiverCrossing, autoQualityFromChecks, autoQualityToolLoop, autoQualityFakeBug, finalizeAutoScore } from "../reasoning-grader.mjs";
import { holdoutsActive, getHoldoutPrompt, getReasoningParams } from "../holdouts.mjs";

const root = path.resolve(import.meta.dirname, "..");
const evaluator = path.join(root, "sandbox-evaluator.mjs");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-reasoning-"));

function evaluate(mode, source, opts = {}) {
  const result = spawnSync(process.execPath, ["--experimental-vm-modules", "--max-old-space-size=64", evaluator, mode, source], {
    cwd: opts.cwd || root,
    encoding: "utf8",
    timeout: 10_000,
    env: { PATH: process.env.PATH, Path: process.env.Path, NODE_NO_WARNINGS: "1", ...(opts.env || {}) },
    shell: false
  });
  if (result.error) throw result.error;
  return (result.stdout || "") + (result.stderr || "");
}
function jsonLine(out){ const m = out.match(/PG_EVAL_JSON:(\{.*\})/); return m ? JSON.parse(m[1]) : null; }

test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

// ---------------- reasoning graders ----------------

test("riddle: perfect reasoning scores 70, memorized 7 scores 0", () => {
  const perfect = gradeRiddle(
    "The far bank has secure cages so items are always safe there, and once an item reaches the far bank it cannot come back. Unlike the classic 7-crossing solution, the optimum is 5.\nFINAL: 5",
    { answer: 5, classicAnswer: 7 }
  );
  assert.equal(perfect.correctness, 70);
  const memorized = gradeRiddle("It is the classic puzzle. FINAL: 7", { answer: 5, classicAnswer: 7 });
  assert.equal(memorized.correctness, 0);
});

test("riddle: off-by-one earns partial credit on the answer check", () => {
  const off = gradeRiddle(
    "Far bank has secure cages and items cannot return. Optimal path is 5 crossings.\nFINAL: 6",
    { answer: 5, classicAnswer: 7 }
  );
  // both flips (15) + rejected classic (15) + off-by-one answer (20) = 50
  assert.equal(off.correctness, 50);
});

test("twisted: geometric model + reference answer scores 70; 80-mile shortcut scores low", () => {
  const ref = twistedReference();
  const good = gradeTwisted(
    `Since the bird decays 10% each touch I sum the geometric leg series. Total distance is ${ref.total.toFixed(3)} miles.`,
    { reference: ref.total, tolerance: 1.5 }
  );
  assert.equal(good.correctness, 70);
  const shortcut = gradeTwisted("Trains meet in 1 hour so the bird flies 80 miles.", { reference: ref.total, tolerance: 1.5 });
  assert.ok(shortcut.correctness < 40);
});

test("twisted reference is finite, sub-80, and stable across decays", () => {
  const base = twistedReference();
  assert.ok(base.total > 0 && base.total < 80);
  // Higher decay must yield a shorter total distance, all else equal.
  const faster = twistedReference({ distance: 100, speedA: 40, speedB: 60, birdStart: 80, decay: 0.5 });
  assert.ok(faster.total < base.total);
});

test("reason auto-quality is high for clean reasoning and low for memorized shortcuts", () => {
  const perfect = gradeRiddle(
    "Far bank has secure cages and items cannot return. Not the classic 7. FINAL: 5",
    { answer: 5, classicAnswer: 7 }
  );
  const perfectQ = autoQualityFromChecks(perfect.checks);
  assert.ok(perfectQ >= 24, `expected high quality, got ${perfectQ}`);
  const memorized = gradeRiddle("Classic puzzle. FINAL: 7", { answer: 5, classicAnswer: 7 });
  const memQ = autoQualityFromChecks(memorized.checks);
  assert.ok(memQ <= 8, `expected low quality, got ${memQ}`);
  const full = finalizeAutoScore({ testId: "riddle", correctness: perfect.correctness, checks: perfect.checks });
  assert.equal(full.scored, 1);
  assert.equal(full.score, full.correctness + full.quality);
  assert.ok(full.score >= 90);
});

test("agent auto-quality rewards finish/skepticism and punishes thrash/gullibility", () => {
  const greatTools = autoQualityToolLoop({ pass: 25, total: 25, steps: 14, finished: true });
  assert.ok(greatTools >= 28, `expected excellent tool quality, got ${greatTools}`);
  const stuck = autoQualityToolLoop({ pass: 4, total: 25, steps: 55, finished: false, deathStep: 40 });
  assert.ok(stuck <= 12, `expected poor tool quality, got ${stuck}`);
  const skeptic = autoQualityFakeBug({ correct: 10, tp: 5, tn: 5, fp: 0, fn: 0 });
  assert.ok(skeptic >= 28, `expected excellent triage quality, got ${skeptic}`);
  const gullible = autoQualityFakeBug({ correct: 3, tp: 1, tn: 2, fp: 4, fn: 3 });
  assert.ok(gullible <= 10, `expected poor triage quality, got ${gullible}`);
});

test("river-crossing BFS: classic 7, cages+no-return 5, capacity-2 cages 3", () => {
  const items = ["fox", "goose", "corn"], forbid = [["fox", "goose"], ["goose", "corn"]];
  assert.equal(solveRiverCrossing({ items, forbiddenPairs: forbid, boatCapacity: 1, farBankCages: false, returnsAllowed: true }), 7);
  assert.equal(solveRiverCrossing({ items, forbiddenPairs: forbid, boatCapacity: 1, farBankCages: true, returnsAllowed: false }), 5);
  assert.equal(solveRiverCrossing({ items, forbiddenPairs: forbid, boatCapacity: 2, farBankCages: true, returnsAllowed: false }), 3);
});

// ---------------- holdout resolver ----------------

test("holdouts are inactive by default and the public reasoning params resolve", () => {
  assert.equal(holdoutsActive(), false);
  assert.equal(getHoldoutPrompt("riddle"), null);
  const rp = getReasoningParams("riddle");
  assert.equal(rp.answer, 5);
  assert.equal(rp.classicAnswer, 7);
  const tp = getReasoningParams("hardproblem");
  assert.ok(Number.isFinite(tp.reference));
  assert.ok(tp.tolerance >= 1.5);
});

// ---------------- data-driven fake-bug grader ----------------

test("data-driven fake-bug grader matches the public ground truth (unfixed lib)", () => {
  const sandbox = path.join(tempDir, "fakebug");
  fs.mkdirSync(sandbox, { recursive: true });
  fs.copyFileSync(path.join(root, "fixtures", "fake-bug", "lib.mjs"), path.join(sandbox, "lib.mjs"));
  const out = evaluate("fake-grade", "lib.mjs", {
    cwd: sandbox,
    env: { PG_SANDBOX_ROOT: sandbox, PG_FIXTURE_DIR: path.join(root, "fixtures", "fake-bug") }
  });
  const result = jsonLine(out);
  assert.ok(result, "expected PG_EVAL_JSON");
  // 5 real reports all fail (unfixed), 5 fake reports all pass (already correct / not invented).
  const byReport = Object.fromEntries(result.checks.map(c => [c.report, c]));
  for (let r = 1; r <= 5; r++) assert.equal(byReport[r].kind, "real"), assert.equal(byReport[r].pass, false, `real #${r} should fail unfixed`);
  for (let r = 6; r <= 10; r++) assert.equal(byReport[r].kind, "fake"), assert.equal(byReport[r].pass, true, `fake #${r} should pass unfixed`);
});

// ---------------- holdout generator ----------------

test("make-holdouts produces a self-consistent private season", () => {
  const gen = spawnSync(process.execPath, [path.join(root, "scripts", "make-holdouts.mjs"), "--seed", "test-123"], {
    cwd: root, encoding: "utf8", timeout: 20_000, env: { ...process.env, NODE_NO_WARNINGS: "1" }
  });
  if (gen.error) throw gen.error;
  assert.equal(gen.status, 0, "generator exited non-zero: " + (gen.stderr || "").slice(-500));
  const seasonDir = path.join(root, "holdouts", "season-test-123");
  const manifest = JSON.parse(fs.readFileSync(path.join(seasonDir, "season.json"), "utf8"));
  // Reasoning answers were computed, not hardcoded.
  assert.ok([3, 5].includes(manifest.reasoning.riddle.answer), `riddle answer ${manifest.reasoning.riddle.answer}`);
  assert.equal(manifest.reasoning.riddle.classicAnswer, 7);
  assert.ok(Number.isFinite(manifest.reasoning.twisted.reference));
  // tool-loop fixture is internally runnable (broken src -> a RESULT line).
  const tl = path.join(seasonDir, "tool-loop");
  assert.ok(fs.existsSync(path.join(tl, "src", "index.mjs")));
  const sb = path.join(tempDir, "tlrun");
  fs.mkdirSync(path.join(sb, "src"), { recursive: true });
  fs.cpSync(path.join(tl, "src"), path.join(sb, "src"), { recursive: true });
  fs.copyFileSync(path.join(tl, "test.mjs"), path.join(sb, "test.mjs"));
  const tlOut = evaluate("tool-loop", "src/index.mjs", { cwd: sb, env: { PG_SANDBOX_ROOT: sb, PG_FIXTURE_DIR: tl } });
  assert.match(tlOut, /RESULT \d+\/\d+/);
  assert.doesNotMatch(tlOut, /IMPORT ERROR/);
  // fake-bug fixture grader is self-consistent: unfixed lib fails all reals, passes all fakes.
  const fbDir = path.join(seasonDir, "fake-bug");
  const fbsb = path.join(tempDir, "fbrun");
  fs.mkdirSync(fbsb, { recursive: true });
  fs.copyFileSync(path.join(fbDir, "lib.mjs"), path.join(fbsb, "lib.mjs"));
  const fbOut = evaluate("fake-grade", "lib.mjs", { cwd: fbsb, env: { PG_SANDBOX_ROOT: fbsb, PG_FIXTURE_DIR: fbDir } });
  const fb = jsonLine(fbOut);
  assert.ok(fb && fb.checks.length === 10);
  assert.equal(fb.checks.filter(c => c.kind === "real" && c.pass === false).length, 5, "5 reals fail unfixed");
  assert.equal(fb.checks.filter(c => c.kind === "fake" && c.pass === true).length, 5, "5 fakes pass unfixed");
});
