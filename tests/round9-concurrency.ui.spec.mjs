import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-r9-races-ui-"));
const dbPath = path.join(tmpDir, "results.db");
const port = 19500 + Math.floor(Math.random() * 350);
const BASE = `http://127.0.0.1:${port}`;
let server, modelId;

const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

async function apiJson(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, { headers: { "content-type": "application/json" }, ...init });
  return { status: res.status, body: await res.json() };
}

test.beforeAll(async () => {
  server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, PG_PORT: String(port), PG_DB_PATH: dbPath, PG_NO_OPEN: "1", PG_PAUSE_QUEUE: "1", PG_SUPABASE_SYNC: "0" },
    stdio: "ignore",
  });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  modelId = (await apiJson("/api/models", {
    method: "POST", body: JSON.stringify({ source: "manual", displayName: "R9 Race Model", provider: "Test" }),
  })).body.id;
});

test.afterAll(async () => {
  if (server) server.kill();
  await new Promise((r) => setTimeout(r, 400));
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("B1, B2, B3, B4, B5, B6, M2, M3 real-browser concurrency regressions", async ({ page }) => {
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });

  // Seed initial runs across distinct tests so each case is isolated.
  const b1Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "gorilla-turtle", benchmarkVersion: "v3.0", output: "<html>b1</html>", autoScore: false }),
  })).body;
  const b2Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "drone-nyc", benchmarkVersion: "v3.0", output: "<html>b2-old</html>", score: 91, notes: "deleted note" }),
  })).body;
  const b4Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "tesla-app", benchmarkVersion: "v3.0", output: "<html>b4</html>", score: 50, notes: "" }),
  })).body;
  const b6Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({
      modelId,
      testId: "collab-chat",
      benchmarkVersion: "v3.0",
      output: JSON.stringify({ kind: "collab-v1", turns: [{ turn: 1, prompt: "p", reply: "ORIGINAL_OUTPUT_V1" }] }),
      score: 40,
      notes: "",
    }),
  })).body;

  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" }).first()).toBeVisible();

  // --- B1: Unscored client editing ONLY notes must not overwrite a peer's 97 -> 0 ---
  await page.evaluate(async (id) => {
    const r = window.state.results.find((x) => x.id === id);
    await openResultInspector(r);
  }, b1Run.id);
  await expect(page.locator("#inspectorModal.open")).toBeVisible();
  // Peer grades b1Run to 97 while our inspector sits unscored at default 0.
  await apiJson(`/api/results/${b1Run.id}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 97 }) });
  await page.fill("#scoreNotes", "Only a note");
  await page.click("#saveScore");
  await expect(page.locator("#scoreRange")).toHaveValue("97");
  const b1After = (await apiJson(`/api/results/${b1Run.id}?view=meta`)).body;
  expect(b1After.score).toBe("97");
  expect(b1After.notes).toBe("Only a note");
  await page.locator("#inspectorHead [data-close]").click();

  // --- B2: Reusing an ID after delete must not carry deleted run's grade/notes ---
  const b2MetaBefore = (await apiJson(`/api/results/${b2Run.id}?view=meta`)).body;
  // Open b2Run first so latestKnownResult caches its high meta_version (after a quick bump).
  await apiJson(`/api/results/${b2Run.id}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 91, notes: "deleted note" }) });
  await page.evaluate(async () => { await refreshResults(); render(); });
  const rw = new DatabaseSync(dbPath);
  try {
    const snap = rw.prepare("SELECT * FROM results WHERE id=?").get(b2Run.id);
    rw.prepare("DELETE FROM results WHERE id=?").run(b2Run.id);
    rw.prepare("INSERT INTO results(id,model,test,test_id,type,output,date,created,model_id,status,score,scored,notes,benchmark_version,source,rubric_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(snap.id, snap.model, snap.test, snap.test_id, snap.type, "<html>b2-new</html>", snap.date, snap.created, snap.model_id, "complete", "12", 1, "new note", snap.benchmark_version, "manual", "{}");
  } finally {
    rw.close();
  }
  await page.evaluate(async () => { await refreshResults(); render(); });
  const b2Client = await page.evaluate((id) => window.state.results.find((r) => r.id === id), b2Run.id);
  expect(b2Client.score).toBe("12");
  expect(b2Client.notes).toBe("new note");
  expect(Number(b2Client.row_gen)).toBeGreaterThan(Number(b2MetaBefore.row_gen));
  await page.evaluate(async (id) => {
    await openResultInspector(window.state.results.find((r) => r.id === id));
  }, b2Run.id);
  await expect(page.locator("#scoreRange")).toHaveValue("12");
  await expect(page.locator("#scoreNotes")).toHaveValue("new note");
  await page.locator("#scoreRange").fill("76");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.click("#saveScore");
  await expect(page.locator("#scoreRange")).toHaveValue("76");
  expect((await apiJson(`/api/results/${b2Run.id}?view=meta`)).body.score).toBe("76");
  await page.locator("#inspectorHead [data-close]").click();

  // --- B3: Two overlapping first-time Score Overrides must not create duplicate results ---
  const createPostPersisted = defer(), holdCreateResp = defer();
  let postIntercepted = 0;
  await page.route("**/api/results", async (route) => {
    if (route.request().method() === "POST" && postIntercepted === 0) {
      postIntercepted++;
      const resp = await route.fetch();
      const body = await resp.body();
      createPostPersisted.resolve();
      await holdCreateResp.promise;
      return route.fulfill({ status: resp.status(), headers: resp.headers(), body });
    }
    await route.continue();
  });
  await page.evaluate((mId) => openScoreOverride(mId, "elden-ring"), modelId);
  await expect(page.locator("#scoreOverrideModal.open")).toBeVisible();
  await page.locator("#scoreOverrideScore").fill("41");
  await page.locator("#scoreOverrideScore").dispatchEvent("input");
  await page.click("#scoreOverrideSave");
  await createPostPersisted.promise;
  await page.evaluate(() => closeModal("scoreOverrideModal"));
  const secondOpen = page.evaluate((mId) => openScoreOverride(mId, "elden-ring"), modelId);
  await new Promise((r) => setTimeout(r, 80));
  holdCreateResp.resolve();
  await secondOpen;
  await expect(page.locator("#scoreOverrideModal.open")).toBeVisible();
  await expect(page.locator("#scoreOverrideScore")).toHaveValue("41");
  await page.fill("#scoreOverrideNotes", "second editor note");
  await page.click("#scoreOverrideSave");
  await expect(page.locator("#scoreOverrideModal.open")).toHaveCount(0);
  await page.unroute("**/api/results");
  const eldenRows = (await apiJson(`/api/results?version=v3.0&modelId=${modelId}&testId=elden-ring`)).body;
  expect(eldenRows.length).toBe(1);
  expect(eldenRows[0].score).toBe("41");
  expect(eldenRows[0].notes).toBe("second editor note");

  // --- B4: Delayed PATCH response must not resurrect a deleted result ---
  const patchPersisted = defer(), holdPatchResp = defer();
  await page.route(`**/api/results/${b4Run.id}?view=score`, async (route) => {
    const resp = await route.fetch();
    const body = await resp.body();
    patchPersisted.resolve();
    await holdPatchResp.promise;
    await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
  });
  await page.evaluate(async (id) => { await openResultInspector(window.state.results.find((r) => r.id === id)); }, b4Run.id);
  await page.locator("#scoreRange").fill("93");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.click("#saveScore");
  await patchPersisted.promise;
  await page.locator("#inspectorHead [data-close]").click();
  await apiJson(`/api/results/${b4Run.id}`, { method: "DELETE" });
  await page.evaluate(async () => { await refreshResults(); render(); });
  expect(await page.evaluate((id) => window.state.results.some((r) => r.id === id), b4Run.id)).toBe(false);
  holdPatchResp.resolve();
  await new Promise((r) => setTimeout(r, 120));
  expect(await page.evaluate((id) => window.state.results.some((r) => r.id === id), b4Run.id)).toBe(false);
  await page.unroute(`**/api/results/${b4Run.id}?view=score`);

  // --- B5 (Ordering 1 & 2): Delayed manual-result POST never hijacks another inspector or rolls back fresher grade ---
  const manual1Persisted = defer(), holdManual1 = defer();
  let manualPhase = 1;
  await page.route("**/api/results", async (route) => {
    if (route.request().method() === "POST" && manualPhase === 1) {
      manualPhase = 0;
      const resp = await route.fetch();
      const body = await resp.body();
      manual1Persisted.resolve();
      await holdManual1.promise;
      return route.fulfill({ status: resp.status(), headers: resp.headers(), body });
    }
    await route.continue();
  });
  await page.evaluate(() => openDocumentResult("hollywood-parkour"));
  await expect(page.locator("#manualResultModal.open")).toBeVisible();
  await page.fill("#manualResultOutput", "<html>manual-A</html>");
  await page.click("#manualResultSave");
  await manual1Persisted.promise;
  await page.evaluate(() => closeModal("manualResultModal"));
  await page.evaluate(async (id) => { await openResultInspector(window.state.results.find((r) => r.id === id)); }, b1Run.id);
  await page.fill("#scoreNotes", "UNSAVED_B_DRAFT");
  holdManual1.resolve();
  await new Promise((r) => setTimeout(r, 150));
  expect(await page.evaluate(() => window.state.inspectorId)).toBe(b1Run.id);
  await expect(page.locator("#scoreNotes")).toHaveValue("UNSAVED_B_DRAFT");
  await page.locator("#inspectorHead [data-close]").click();
  await page.unroute("**/api/results");

  const manual2Persisted = defer(), holdManual2 = defer();
  let manual2Id = null, manual2Caught = false;
  await page.route("**/api/results", async (route) => {
    if (route.request().method() === "POST" && !manual2Caught) {
      manual2Caught = true;
      const resp = await route.fetch();
      const body = await resp.body();
      manual2Id = JSON.parse(body.toString("utf8")).id;
      manual2Persisted.resolve();
      await holdManual2.promise;
      return route.fulfill({ status: resp.status(), headers: resp.headers(), body });
    }
    await route.continue();
  });
  await page.evaluate(() => openDocumentResult("banana-coffee"));
  await page.fill("#manualResultOutput", "<html>manual-A2</html>");
  await page.click("#manualResultSave");
  await manual2Persisted.promise;
  await apiJson(`/api/results/${manual2Id}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 91 }) });
  await page.evaluate(async () => { await refreshResults(); render(); });
  holdManual2.resolve();
  await expect(page.locator("#inspectorModal.open")).toBeVisible();
  expect(await page.evaluate(() => window.state.inspectorId)).toBe(manual2Id);
  await expect(page.locator("#scoreRange")).toHaveValue("91");
  await page.locator("#inspectorHead [data-close]").click();
  await page.unroute("**/api/results");

  // --- B6: Cached non-HTML inspector reloads output when output_version advances ---
  await page.evaluate(async (id) => {
    await openResultInspector(window.state.results.find((r) => r.id === id));
  }, b6Run.id);
  await expect(page.locator("#artifactPanel")).toContainText("ORIGINAL_OUTPUT_V1");
  await page.locator("#inspectorHead [data-close]").click();
  const rw6 = new DatabaseSync(dbPath);
  try {
    rw6.prepare("UPDATE results SET output=?, score='91', scored=1 WHERE id=?").run(
      JSON.stringify({ kind: "collab-v1", turns: [{ turn: 1, prompt: "p", reply: "UPDATED_OUTPUT_V2" }] }),
      b6Run.id
    );
  } finally {
    rw6.close();
  }
  await page.evaluate(async (id) => {
    await openResultInspector(window.state.results.find((r) => r.id === id));
  }, b6Run.id);
  await expect(page.locator("#artifactPanel")).toContainText("UPDATED_OUTPUT_V2");
  await expect(page.locator("#scoreRange")).toHaveValue("91");
  await page.locator("#inspectorHead [data-close]").click();

  // --- M2: Older-started refresh with higher meta_version updates state instead of being dropped ---
  let releaseRefreshA;
  const holdRefreshA = new Promise((res) => { releaseRefreshA = res; });
  let markRefreshACaught;
  const refreshACaught = new Promise((res) => { markRefreshACaught = res; });
  let listCount = 0;
  await page.route("**/api/results?version=*", async (route) => {
    listCount++;
    if (listCount === 1) {
      markRefreshACaught();
      await holdRefreshA;
      await route.continue();
      return;
    }
    await route.continue();
  });
  await apiJson(`/api/results/${b1Run.id}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 41 }) });
  // Trigger refresh A (held BEFORE hitting server), then refresh B (captures 41).
  const pA = page.evaluate(() => refreshResults());
  await refreshACaught;
  await page.evaluate(() => refreshResults());
  expect(await page.evaluate((id) => window.state.results.find((r) => r.id === id)?.score, b1Run.id)).toBe("41");
  // Now persist 97 on server, then let refresh A hit server and return 97 (higher meta_version).
  await apiJson(`/api/results/${b1Run.id}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 97 }) });
  releaseRefreshA();
  await pA;
  expect(await page.evaluate((id) => window.state.results.find((r) => r.id === id)?.score, b1Run.id)).toBe("97");
  await page.unroute("**/api/results?version=*");

  // --- M3: Score Override retargets to newer run B if B arrives while A's ?view=meta is in flight ---
  const runA = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "nba-2k", benchmarkVersion: "v3.0", output: "<html>A</html>", score: 25 }),
  })).body;
  await page.evaluate(async () => { await refreshResults(); render(); });
  let markMetaA;
  const metaACaught = new Promise((res) => { markMetaA = res; });
  let releaseMetaA;
  const holdMetaA = new Promise((res) => { releaseMetaA = res; });
  await page.route(`**/api/results/${runA.id}?view=meta`, async (route) => {
    markMetaA();
    await holdMetaA;
    await route.continue();
  });
  const openOvP = page.evaluate((mId) => openScoreOverride(mId, "nba-2k"), modelId);
  await metaACaught;
  const runB = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "nba-2k", benchmarkVersion: "v3.0", output: "<html>B</html>", score: 55 }),
  })).body;
  await page.evaluate(async () => { await refreshResults(); render(); });
  releaseMetaA();
  await openOvP;
  await expect(page.locator("#scoreOverrideModal.open")).toBeVisible();
  await expect(page.locator("#scoreOverrideScore")).toHaveValue("55");
  await page.locator("#scoreOverrideScore").fill("97");
  await page.locator("#scoreOverrideScore").dispatchEvent("input");
  await page.click("#scoreOverrideSave");
  await expect(page.locator("#scoreOverrideModal.open")).toHaveCount(0);
  await page.unroute(`**/api/results/${runA.id}?view=meta`);
  expect((await apiJson(`/api/results/${runB.id}?view=meta`)).body.score).toBe("97");
  expect((await apiJson(`/api/results/${runA.id}?view=meta`)).body.score).toBe("25");

  expect(consoleErrors).toEqual([]);
});
