import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { V2_TESTS, V2_VERSION, V3_TESTS, V3_VERSION } from "../benchmark-config.mjs";
import {
  V3_SLOWEST_FIRST_ORDER,
  createGlobalTestPool,
  orderPendingItems,
  runJobItemsWithPool
} from "../test-scheduler.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flushMicrotasks = async (n = 4) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

test("(a) single 9-test job runs all 9 concurrently when global=9 and perJob=9", async () => {
  const pool = createGlobalTestPool(9);
  const items = V3_TESTS.map((t) => ({ test: t }));
  let active = 0;
  let peakActive = 0;
  const allNineStarted = deferred();
  const completed = [];

  await runJobItemsWithPool({
    jobId: "launch-day-job",
    items,
    benchmarkVersion: V3_VERSION,
    perJobConcurrency: 9,
    pool,
    runItem: async (item) => {
      active++;
      if (active > peakActive) peakActive = active;
      if (active === 9) allNineStarted.resolve();
      await allNineStarted.promise;
      completed.push(item.test.id);
      active--;
    }
  });

  assert.equal(peakActive, 9);
  assert.equal(completed.length, 9);
  assert.deepEqual(pool.stats(), { limit: 9, active: 0, waiting: 0, activeByJob: {} });
});

test("(b) two 9-test jobs share global=9 fairly, never exceed 9 active, and leak zero slots", async () => {
  const pool = createGlobalTestPool(9);
  let activeTotal = 0;
  let peakTotal = 0;
  const activePerJob = { "job-1": 0, "job-2": 0 };
  let firstWave = null;
  let onNextStart = null;
  const waveFull = deferred();
  const inFlight = [];
  const completed = [];

  const makeRunner = (jobId) => async (item) => {
    activeTotal++;
    activePerJob[jobId]++;
    assert.ok(activeTotal <= 9, `global concurrency exceeded 9 (saw ${activeTotal})`);
    if (activeTotal > peakTotal) peakTotal = activeTotal;

    const gate = deferred();
    inFlight.push(gate);
    if (!firstWave && activeTotal === 9) {
      firstWave = { ...activePerJob };
      waveFull.resolve();
    }
    if (onNextStart) { const notify = onNextStart; onNextStart = null; notify(); }

    await gate.promise;
    completed.push(`${jobId}:${item.test.id}`);
    activePerJob[jobId]--;
    activeTotal--;
  };

  const bothJobs = Promise.all([
    runJobItemsWithPool({ jobId: "job-1", items: V3_TESTS.map((t) => ({ test: t })), benchmarkVersion: V3_VERSION, perJobConcurrency: 9, pool, runItem: makeRunner("job-1") }),
    runJobItemsWithPool({ jobId: "job-2", items: V3_TESTS.map((t) => ({ test: t })), benchmarkVersion: V3_VERSION, perJobConcurrency: 9, pool, runItem: makeRunner("job-2") })
  ]);

  await waveFull.promise;
  // Both jobs share the initial wave (5/4 split, never 9/0 starvation).
  assert.deepEqual(firstWave, { "job-1": 5, "job-2": 4 });
  assert.deepEqual(pool.stats().activeByJob, { "job-1": 5, "job-2": 4 });

  // Release one item at a time; each of the first 9 completions refills the freed slot immediately.
  for (let i = 0; i < 18; i++) {
    const nextFilled = i < 9 ? deferred() : null;
    if (nextFilled) onNextStart = nextFilled.resolve;
    inFlight.shift().resolve();
    if (nextFilled) {
      await nextFilled.promise;
      assert.equal(activeTotal, 9, `freed slot did not refill immediately at step ${i + 1}`);
    }
  }

  await bothJobs;
  assert.equal(peakTotal, 9);
  assert.equal(completed.length, 18);
  assert.deepEqual(pool.stats(), { limit: 9, active: 0, waiting: 0, activeByJob: {} });
});

test("(b2) cancelWaiters wakes blocked waiters and throwing jobs leak zero slots", async () => {
  const pool = createGlobalTestPool(3);
  const holderGates = [];
  const holderFull = deferred();
  const holder = runJobItemsWithPool({
    jobId: "holder",
    items: [1, 2, 3].map((n) => ({ test: { id: `h-${n}` } })),
    benchmarkVersion: V2_VERSION,
    perJobConcurrency: 3,
    pool,
    runItem: async () => {
      const g = deferred();
      holderGates.push(g);
      if (holderGates.length === 3) holderFull.resolve();
      await g.promise;
    }
  });
  await holderFull.promise;

  // Queue a second job while all 3 slots are occupied so cancelWaiters actually wakes queued waiters.
  let cancelled = false;
  const victim = runJobItemsWithPool({
    jobId: "victim",
    items: [1, 2, 3].map((n) => ({ test: { id: `v-${n}` } })),
    benchmarkVersion: V2_VERSION,
    perJobConcurrency: 3,
    pool,
    isStopped: () => cancelled,
    runItem: async () => { assert.fail("cancelled waiter should never run"); }
  });
  await flushMicrotasks();
  assert.equal(pool.stats().waiting, 3);

  cancelled = true;
  pool.cancelWaiters("victim");
  await victim;
  assert.equal(pool.stats().waiting, 0);

  for (const g of holderGates) g.resolve();
  await holder;
  assert.deepEqual(pool.stats(), { limit: 3, active: 0, waiting: 0, activeByJob: {} });

  // Thrown errors inside runItem always release every slot cleanly.
  const errGate = deferred();
  const errJob = runJobItemsWithPool({
    jobId: "throws",
    items: [1, 2, 3, 4].map((n) => ({ test: { id: `t-${n}` } })),
    benchmarkVersion: V2_VERSION,
    perJobConcurrency: 4,
    pool,
    runItem: async (item) => {
      if (item.test.id === "t-1") { errGate.resolve(); throw new Error("boom"); }
      await errGate.promise;
    }
  });
  await assert.rejects(errJob, /boom/);
  assert.deepEqual(pool.stats(), { limit: 3, active: 0, waiting: 0, activeByJob: {} });
});

test("(c) slowest-first ordering puts V3 outliers ahead of banana-coffee and preserves other/V2 order", () => {
  const orderedV3 = orderPendingItems(V3_TESTS.map((t) => ({ test: t })), V3_VERSION).map((i) => i.test.id);
  assert.deepEqual(orderedV3, [...V3_SLOWEST_FIRST_ORDER]);
  const bananaIdx = orderedV3.indexOf("banana-coffee");
  for (const outlier of ["nba-2k", "universe-video", "hollywood-parkour", "elden-ring"]) {
    assert.ok(orderedV3.indexOf(outlier) < bananaIdx, `${outlier} must come before banana-coffee`);
  }

  assert.deepEqual(
    orderPendingItems(["banana-coffee", "custom-z", "elden-ring", "custom-a", "nba-2k"], V3_VERSION),
    ["nba-2k", "elden-ring", "banana-coffee", "custom-z", "custom-a"]
  );
  assert.deepEqual(
    orderPendingItems(V2_TESTS.map((t) => ({ test: t })), V2_VERSION).map((i) => i.test.id),
    V2_TESTS.map((t) => t.id)
  );
});

test("isolated server exposes globalTestConcurrency=9, service config sets 9/9, and runs all 9 V3 tests concurrently", async (t) => {
  const svc = fs.readFileSync(path.join(REPO_ROOT, "run-v3-service.ps1"), "utf8");
  assert.match(svc, /\$env:PG_JOB_CONCURRENCY\s*=\s*"3"/);
  assert.match(svc, /\$env:PG_TEST_CONCURRENCY\s*=\s*"9"/);
  assert.match(svc, /\$env:PG_GLOBAL_TEST_CONCURRENCY\s*=\s*"9"/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-pool-e2e-"));
  const cyberDir = path.join(dir, "cyber");
  fs.mkdirSync(path.join(cyberDir, "challenges"), { recursive: true });
  fs.writeFileSync(path.join(cyberDir, "challenges", "index.mjs"), `export const CHALLENGES = [{ id: "01-ch", order: 1, title: "Ch1", category: "Sec", maxPoints: 10, prompt: "Solve 1" }];\n`);
  fs.writeFileSync(path.join(cyberDir, "grader.mjs"), `export function gradeSubmission(s) { return s; }\n`);
  fs.writeFileSync(path.join(cyberDir, "runner.mjs"), `import { CHALLENGES } from "./challenges/index.mjs";
export function createInteractiveSession(id) { return { challengeId: id, listTools: () => [], invoke: () => ({ ok: true }) }; }
export function buildReferenceSubmission() { return { solutions: {} }; }
export function runGauntlet({ model, runId }) { return { result: { model, runId, score: 10, maxScore: 10, challenges: CHALLENGES.map(c => ({ ...c, score: 10, maxScore: 10, status: "CLEARED" })), summary: "10/10" }, events: [] }; }\n`);

  let inFlight = 0;
  let peakInFlight = 0;
  let waitingForNine = true;
  const barrier = deferred();
  let barrierTimer = null;

  const mockLm = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "local/m1" }] }));
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        try {
          const body = JSON.parse(raw || "{}");
          const isFirstTurn = body.messages?.at(-1)?.role !== "tool";
          if (isFirstTurn && waitingForNine) {
            if (inFlight >= 9) { waitingForNine = false; clearTimeout(barrierTimer); barrier.resolve(); }
            else {
              if (!barrierTimer) barrierTimer = setTimeout(() => { waitingForNine = false; barrier.resolve(); }, 8000);
              await barrier.promise;
            }
          }
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          if (Array.isArray(body.tools) && body.tools.length) {
            const fn = isFirstTurn
              ? { name: "write_file", arguments: JSON.stringify({ path: "index.html", content: "<!doctype html><html><body>ok</body></html>" }) }
              : { name: "done", arguments: '{"summary":"done"}' };
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: fn }] } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
          } else {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ exploit: {}, patch: { safe: true } }) } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
          }
          res.end("data: [DONE]\n\n");
        } finally {
          inFlight--;
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockLm.listen(0, "127.0.0.1", r));
  const srvPort = 19900 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${srvPort}`;
  const server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: REPO_ROOT,
    stdio: "ignore",
    env: {
      ...process.env,
      PG_PORT: String(srvPort), PG_DB_PATH: path.join(dir, "results.db"), PG_ARENA_ROOT: path.join(dir, "arena"),
      PG_ONESHOT_DIR: "", PG_CYBERSEC_DIR: cyberDir, PG_LM_STUDIO_URL: `http://127.0.0.1:${mockLm.address().port}/v1`,
      PG_NO_OPEN: "1", PG_PAUSE_QUEUE: "0", PG_SUPABASE_SYNC: "0", PG_ONESHOT_SUBSCRIPTIONS: "0", PG_V3_ALLOW_SUBSCRIPTION_CLI: "0",
      PG_JOB_CONCURRENCY: "3", PG_TEST_CONCURRENCY: "9", PG_GLOBAL_TEST_CONCURRENCY: "9",
      OPENROUTER_API_KEY: "", GOOGLE_API_KEY: "", ELEVENLABS_API_KEY: ""
    }
  });

  t.after(async () => {
    clearTimeout(barrierTimer);
    barrier.resolve();
    server.kill();
    await new Promise((r) => server.once("close", r));
    mockLm.closeAllConnections();
    await new Promise((r) => mockLm.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const until = async (fn, label, ms = 30_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 60))) {
      const v = await fn();
      if (v) return v;
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  await until(() => fetch(`${base}/api/health`).then((r) => r.ok, () => false), "server health");
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.jobConcurrency, 3);
  assert.equal(health.testConcurrency, 9);
  assert.equal(health.globalTestConcurrency, 9);

  const api = async (p, body) => {
    const r = await fetch(base + p, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
    return { status: r.status, body: await r.json() };
  };
  const m1 = (await api("/api/models", { source: "lm-studio", modelId: "local/m1", displayName: "Local M1" })).body.id;
  const created = await api("/api/jobs", { modelIds: [m1], benchmarkVersion: V3_VERSION });
  assert.equal(created.status, 202);
  assert.equal(created.body.total, 9);

  const done = await until(async () => {
    const { body } = await api(`/api/jobs/${created.body.id}`);
    return ["complete", "error"].includes(body.status) && body;
  }, "9-test V3 job completion");
  assert.equal(done.status, "complete", JSON.stringify(done.items.filter((i) => i.status !== "complete")));
  assert.equal(peakInFlight, 9, `expected all 9 V3 tests concurrently (saw ${peakInFlight})`);
});
