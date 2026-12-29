import { test, expect } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { holdJsonResponse, startIsolatedUiServer } from "./ui-server-helper.mjs";

let srv, dbPath, BASE, modelId;
const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

async function apiJson(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, { headers: { "content-type": "application/json" }, ...init });
  return { status: res.status, body: await res.json() };
}

test.beforeAll(async () => {
  srv = await startIsolatedUiServer("mpg-r10-races-ui-");
  dbPath = srv.dbPath;
  BASE = srv.baseUrl;
  modelId = (await apiJson("/api/models", {
    method: "POST", body: JSON.stringify({ source: "manual", displayName: "R10 Race Model", provider: "Test" }),
  })).body.id;
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test("B8, B10 (A+B), B11, B12, B13, M7, M8, B1-override real-browser concurrency regressions", async ({ page, context }) => {
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });

  const b8Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "gorilla-turtle", benchmarkVersion: "v3.0", output: "<html>b8-v1</html>", score: 50, autoScore: false }),
  })).body;
  const transcript = rev => JSON.stringify({ turns: [{ turn: 1, prompt: "Hello", reply: `COLLAB_OUTPUT_V${rev}` }] });
  const b10Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "collab-chat", benchmarkVersion: "v3.0", output: transcript(1), score: 40, autoScore: false }),
  })).body;
  const b11Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "drone-nyc", benchmarkVersion: "v3.0", output: "<html>b11-v1</html>", score: 35, autoScore: false }),
  })).body;
  const m8RunA = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "tesla-app", benchmarkVersion: "v3.0", output: "<html>m8-A</html>", score: 22, autoScore: false }),
  })).body;
  const b1OvRun = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "hollywood-parkour", benchmarkVersion: "v3.0", output: "<html>b1-ov</html>", autoScore: false }),
  })).body;

  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await expect(page.locator("text=Gorilla vs Turtle").first()).toBeVisible();

  // --- B8: Stale open inspector must NOT adopt replacement row_gen after overlapping refreshes ---
  const gateB8 = defer();
  let holdB8List = false, b8ListHit = 0;
  await page.route("**/api/results?*", async (route) => {
    if (holdB8List && b8ListHit === 0) { b8ListHit++; await gateB8.promise; }
    await route.continue();
  });
  holdB8List = true;
  const refreshAP = page.evaluate(() => refreshResults());
  await expect.poll(() => b8ListHit).toBe(1);
  holdB8List = false;
  await page.evaluate(() => refreshResults()); // refresh B completes first (gen 1)
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect(page.locator("#scoreNotes")).toBeVisible();
  await page.locator("#scoreRange").fill("96");
  await page.locator("#scoreNotes").fill("stale inspector edit");

  const dbB8 = new DatabaseSync(dbPath);
  const oldB8 = dbB8.prepare("SELECT * FROM results WHERE id=?").get(b8Run.id);
  dbB8.prepare("DELETE FROM results WHERE id=?").run(b8Run.id);
  dbB8.prepare("INSERT INTO results(id,model,test,test_id,type,output,date,created,model_id,status,score,scored,notes,benchmark_version,source,rubric_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(oldB8.id, oldB8.model, oldB8.test, oldB8.test_id, oldB8.type, "<html>b8-v2</html>", oldB8.date, oldB8.created + 1000, oldB8.model_id, "complete", "12", 1, "replacement", oldB8.benchmark_version, oldB8.source, oldB8.rubric_json);
  dbB8.close();
  gateB8.resolve();
  await refreshAP;

  let b8PatchStatus = 0;
  await page.route(`**/api/results/${b8Run.id}?view=score`, async (route) => {
    const resp = await route.fetch();
    b8PatchStatus = resp.status();
    await route.fulfill({ response: resp });
  });
  await page.locator("#saveScore").click();
  await expect.poll(() => b8PatchStatus).toBe(409);
  expect((await apiJson(`/api/results/${b8Run.id}?view=meta`)).body.score).toBe("12");
  await page.unroute(`**/api/results/${b8Run.id}?view=score`);
  await page.unroute("**/api/results?*");
  await page.locator("#inspectorHead [data-close]").click();

  // --- B10 Repro A: Delayed old full-detail response must NOT cache stale bytes under newer output_version ---
  const detail = await holdJsonResponse(page, `**/api/results/${b10Run.id}`);
  const openB10P = page.evaluate((id) => openResultInspector(state.results.find((r) => r.id === id)), b10Run.id);
  expect(await detail.body).toMatchObject({ output: transcript(1), output_version: 1 });
  const dbB10 = new DatabaseSync(dbPath);
  dbB10.prepare("UPDATE results SET output=? WHERE id=?").run(transcript(2), b10Run.id);
  dbB10.close();
  await page.evaluate(() => refreshResults());
  detail.release();
  await openB10P;
  await page.locator('[data-inspector-tab="raw"]').click();
  await expect(page.locator("#artifactPanel")).toContainText("COLLAB_OUTPUT_V2");

  // --- B10 Repro B: Notes save while output changed on server must NOT label stale V2 bytes as V3 ---
  await page.locator('[data-inspector-tab="artifact"]').click();
  await expect(page.locator("#artifactPanel .collab-feed")).toContainText("COLLAB_OUTPUT_V2");
  const dbB10B = new DatabaseSync(dbPath);
  dbB10B.prepare("UPDATE results SET output=? WHERE id=?").run(transcript(3), b10Run.id);
  dbB10B.close();
  await page.locator("#scoreNotes").fill("saved after server output changed");
  await page.locator("#saveScore").click();
  await page.waitForFunction(id => !savingResultPromises.has(id), b10Run.id);
  await expect.poll(async () => (await apiJson(`/api/results/${b10Run.id}?view=meta`)).body.notes).toBe("saved after server output changed");
  await page.locator('[data-inspector-tab="raw"]').click();
  await expect(page.locator("#artifactPanel")).toContainText("COLLAB_OUTPUT_V3");
  await page.locator('[data-inspector-tab="artifact"]').click();
  await expect(page.locator("#artifactPanel .collab-feed")).toContainText("COLLAB_OUTPUT_V3");
  await page.locator("#inspectorHead [data-close]").click();

  // --- B11: Replaced ID during openScoreOverride settles in <= 4 meta requests (zero loop) ---
  const dbB11 = new DatabaseSync(dbPath);
  const oldB11 = dbB11.prepare("SELECT * FROM results WHERE id=?").get(b11Run.id);
  dbB11.prepare("DELETE FROM results WHERE id=?").run(b11Run.id);
  dbB11.prepare("INSERT INTO results(id,model,test,test_id,type,output,date,created,model_id,status,score,scored,notes,benchmark_version,source,rubric_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(oldB11.id, oldB11.model, oldB11.test, oldB11.test_id, oldB11.type, "<html>b11-v2</html>", oldB11.date, oldB11.created + 1000, oldB11.model_id, "complete", "64", 1, "replaced", oldB11.benchmark_version, oldB11.source, oldB11.rubric_json);
  dbB11.close();
  let b11MetaCalls = 0;
  await page.route(`**/api/results/${b11Run.id}?view=meta`, async (route) => { b11MetaCalls++; await route.continue(); });
  await page.evaluate((m) => openScoreOverride(m, "drone-nyc"), modelId);
  await expect(page.locator("#scoreOverrideModal.open")).toBeVisible();
  expect(b11MetaCalls).toBeGreaterThanOrEqual(1);
  expect(b11MetaCalls).toBeLessThanOrEqual(4);
  await expect(page.locator("#scoreOverrideScore")).toHaveValue("64");
  await page.unroute(`**/api/results/${b11Run.id}?view=meta`);
  await page.locator("#scoreOverrideModal [data-close]").first().click();

  // --- B12: Two independent browser tabs racing first-time Score Override on empty test ---
  const page2 = await context.newPage();
  await page2.goto(BASE, { waitUntil: "domcontentloaded" });
  await expect(page2.locator("text=Gorilla vs Turtle").first()).toBeVisible();
  await page.evaluate((m) => openScoreOverride(m, "banana-coffee"), modelId);
  await page2.evaluate((m) => openScoreOverride(m, "banana-coffee"), modelId);
  await expect(page.locator("#scoreOverrideModal.open")).toBeVisible();
  await expect(page2.locator("#scoreOverrideModal.open")).toBeVisible();
  await page.locator("#scoreOverrideScore").fill("97");
  await page.locator("#scoreOverrideNotes").fill("tab A winner");
  await page.locator("#scoreOverrideSave").click();
  await expect(page.locator("#scoreOverrideModal.open")).toHaveCount(0);

  let tabBPostStatus = 0;
  await page2.route("**/api/results", async (route) => {
    if (route.request().method() === "POST") {
      const resp = await route.fetch();
      tabBPostStatus = resp.status();
      await route.fulfill({ response: resp });
      return;
    }
    await route.continue();
  });
  await page2.locator("#scoreOverrideNotes").fill("tab B notes only");
  await page2.locator("#scoreOverrideSave").click();
  await expect.poll(() => tabBPostStatus).toBe(409);
  const bcRows = (await apiJson(`/api/results?version=v3.0&modelId=${modelId}&testId=banana-coffee`)).body;
  expect(bcRows.length).toBe(1);
  expect(bcRows[0].score).toBe("97");
  await page2.close();

  // --- B13: Delayed POST response cannot resurrect a row deleted before response arrives ---
  const create = await holdJsonResponse(page, "**/api/results");
  await page.evaluate((m) => openScoreOverride(m, "elden-ring"), modelId);
  await expect(page.locator("#scoreOverrideModal.open")).toBeVisible();
  await page.locator("#scoreOverrideScore").fill("83");
  await page.locator("#scoreOverrideSave").click();
  const erCreated = await create.body;
  expect(erCreated).toMatchObject({ test_id: "elden-ring", score: "83" });
  await page.evaluate(() => refreshResults());
  expect(await page.evaluate(id => state.results.some(r => r.id === id), erCreated.id)).toBe(true);
  const dbB13 = new DatabaseSync(dbPath);
  dbB13.prepare("DELETE FROM results WHERE id=?").run(erCreated.id);
  dbB13.close();
  await page.evaluate(() => refreshResults());
  expect(await page.evaluate(() => pendingCreates.size)).toBe(1);
  create.release();
  await page.waitForFunction(() => pendingCreates.size === 0);
  await expect(page.locator("#scoreOverrideModal.open")).toHaveCount(0);
  await expect.poll(() => page.evaluate((id) => state.results.some((r) => r.id === id), erCreated.id)).toBe(false);
  await page.unroute("**/api/results");

  // --- M7: Stale refresh B completing after fresher refresh A must not revert brand-new row X ---
  const m7Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "nba-2k", benchmarkVersion: "v3.0", output: "<html>m7</html>", score: 15, autoScore: false }),
  })).body;
  const gateA = defer(), gateB = defer();
  const m7Captured = defer();
  let m7ListCalls = 0;
  await page.route("**/api/results?*", async (route) => {
    m7ListCalls++;
    if (m7ListCalls === 1) { await gateA.promise; await route.continue(); return; }
    if (m7ListCalls === 2) {
      const resp = await route.fetch();
      m7Captured.resolve((await resp.json()).find(r => r.id === m7Run.id));
      await gateB.promise;
      return route.fulfill({ response: resp });
    }
    await route.continue();
  });
  const pA = page.evaluate(() => refreshResults());
  await expect.poll(() => m7ListCalls).toBe(1);
  const pB = page.evaluate(() => refreshResults());
  expect(await m7Captured.promise).toMatchObject({ score: "15", row_gen: m7Run.row_gen });
  await apiJson(`/api/results/${m7Run.id}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 97 }) });
  gateA.resolve();
  await pA;
  expect(await page.evaluate(id => latestKnownResult.get(id)?.score, m7Run.id)).toBe("97");
  gateB.resolve();
  await pB;
  await page.unroute("**/api/results?*");
  expect(await page.evaluate((id) => state.results.find((r) => r.id === id)?.score, m7Run.id)).toBe("97");

  // --- M8: Score Override opened against run A refuses to grade A once newer run B exists ---
  await page.evaluate(() => refreshResults());
  await page.evaluate((m) => openScoreOverride(m, "tesla-app"), modelId);
  await expect(page.locator("#scoreOverrideModal.open")).toBeVisible();
  await new Promise((r) => setTimeout(r, 15));
  await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "tesla-app", benchmarkVersion: "v3.0", output: "<html>m8-B</html>", score: 55, autoScore: false }),
  });
  let m8Status = 0;
  await page.route(`**/api/results/${m8RunA.id}?view=score`, async (route) => {
    const resp = await route.fetch();
    m8Status = resp.status();
    await route.fulfill({ response: resp });
  });
  await page.locator("#scoreOverrideScore").fill("91");
  await page.locator("#scoreOverrideSave").click();
  await expect.poll(() => m8Status).toBe(409);
  expect((await apiJson(`/api/results/${m8RunA.id}?view=meta`)).body.score).toBe("22");
  await page.unroute(`**/api/results/${m8RunA.id}?view=score`);
  await page.locator("#scoreOverrideModal [data-close]").first().click();

  // --- B1 in Score Override: untouched default slider preserves peer's concurrent grade ---
  await page.evaluate((m) => openScoreOverride(m, "hollywood-parkour"), modelId);
  await expect(page.locator("#scoreOverrideModal.open")).toBeVisible();
  await apiJson(`/api/results/${b1OvRun.id}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 88, notes: "peer" }) });
  await page.locator("#scoreOverrideNotes").fill("notes only from override");
  await page.locator("#scoreOverrideSave").click();
  await expect(page.locator("#scoreOverrideModal.open")).toHaveCount(0);
  const b1OvAfter = (await apiJson(`/api/results/${b1OvRun.id}?view=meta`)).body;
  expect(b1OvAfter.score).toBe("88");
  expect(b1OvAfter.notes).toBe("notes only from override");

  expect(consoleErrors.filter((e) => !/409|Conflict|deleted and replaced|already exists|newer run exists/i.test(e))).toEqual([]);
});
