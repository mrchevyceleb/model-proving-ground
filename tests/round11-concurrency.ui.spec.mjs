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
  srv = await startIsolatedUiServer("mpg-r11-races-ui-");
  dbPath = srv.dbPath;
  BASE = srv.baseUrl;
  modelId = (await apiJson("/api/models", {
    method: "POST", body: JSON.stringify({ source: "manual", displayName: "R11 Race Model", provider: "Test" }),
  })).body.id;
});

test.afterAll(async () => {
  if (srv) await srv.stop();
});

test("B15, B16, B17, B18, M13, M14 real-browser concurrency regressions", async ({ page }) => {
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().includes("409 (Conflict)")) consoleErrors.push(m.text());
  });

  // Seed runs for B15 (gorilla-turtle HTML), B16/M13 (drone-nyc), B18 (hollywood-parkour), M14 (voice-editor).
  const b15Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "gorilla-turtle", benchmarkVersion: "v3.0", output: "<html>OLD_V1</html>", score: 12, notes: "old note", autoScore: false }),
  })).body;
  const b16Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "drone-nyc", benchmarkVersion: "v3.0", output: "<html>DRONE_OLD</html>", score: 30, autoScore: false }),
  })).body;
  const b18Run = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "hollywood-parkour", benchmarkVersion: "v3.0", output: "<html>PARKOUR_REV1</html>", autoScore: false }),
  })).body;
  const m14Old = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "voice-editor", benchmarkVersion: "v3.0", output: "<html>VOICE_SCORED</html>", score: 65, autoScore: false }),
  })).body;
  await new Promise((r) => setTimeout(r, 15));
  const m14Rerun = (await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({ modelId, testId: "voice-editor", benchmarkVersion: "v3.0", output: "<html>VOICE_RERUN</html>", autoScore: false }),
  })).body;

  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await expect(page.locator("text=Gorilla vs Turtle").first()).toBeVisible();

  // --- B15: HTML ?view=output replacement must NOT stamp deleted run's score/notes onto new row_gen ---
  {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("DELETE FROM results WHERE id=?").run(b15Run.id);
      db.prepare(
        "INSERT INTO results(id,model,test,test_id,type,output,date,created,model_id,status,score,scored,notes,benchmark_version,source,rubric_json) VALUES(?,'R11 Race Model','Gorilla vs Turtle','gorilla-turtle','html','<html>REPLACED_V2</html>','2026-12-29',?,?,'complete','91',1,'new note','v3.0','manual','{}')"
      ).run(b15Run.id, Date.now(), modelId);
    } finally { db.close(); }

    const fetched = await page.evaluate(async (id) => {
      const staleRow = state.results.find((r) => r.id === id);
      const det = await getResultDetail(staleRow);
      return {
        output: det.output,
        score: String(det.score),
        notes: det.notes,
        rowGen: det.row_gen,
        knownScore: String(latestKnownResult.get(id)?.score),
        knownNotes: latestKnownResult.get(id)?.notes,
      };
    }, b15Run.id);
    expect(fetched.output).toContain("REPLACED_V2");
    expect(fetched.score).toBe("91");
    expect(fetched.notes).toBe("new note");
    expect(fetched.knownScore).toBe("91");
    expect(fetched.knownNotes).toBe("new note");
    expect(fetched.rowGen).toBeGreaterThan(b15Run.row_gen);
  }

  // --- B16 + M13: Out-of-order refresh MUST NEVER resurrect older row_gen, and replacement re-sorts newest-first ---
  {
    const heldA = defer(), releaseA = defer(), capturedB = defer(), releaseB = defer();
    let count = 0;
    const handler = async route => {
      if (++count === 1) {
        heldA.resolve();
        await releaseA.promise;
        return route.continue();
      }
      if (count === 2) {
        const response = await route.fetch();
        capturedB.resolve(await response.json());
        await releaseB.promise;
        return route.fulfill({ response });
      }
      await route.continue();
    };
    await page.route("**/api/results?*", handler);
    const a = page.evaluate(() => refreshResults());
    await heldA.promise;
    const b = page.evaluate(() => refreshResults());
    const stale = await capturedB.promise;
    expect(stale.find(r => r.id === b16Run.id)).toMatchObject({ row_gen: b16Run.row_gen, score: "30" });
    expect(stale[0].id).not.toBe(b16Run.id);

    // Replace b16Run in DB with a much newer created timestamp and higher row_gen + score 88.
    const newerCreated = Date.now() + 60_000;
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("DELETE FROM results WHERE id=?").run(b16Run.id);
      db.prepare(
        "INSERT INTO results(id,model,test,test_id,type,output,date,created,model_id,status,score,scored,notes,benchmark_version,source,rubric_json) VALUES(?,'R11 Race Model','Drone NYC','drone-nyc','html','<html>DRONE_NEW</html>','2026-12-29',?,?,'complete','88',1,'fresh','v3.0','manual','{}')"
      ).run(b16Run.id, newerCreated, modelId);
    } finally { db.close(); }

    // A executes on the new generation. B has a higher request sequence but older bytes.
    releaseA.resolve();
    await a;
    expect(await page.evaluate(() => state.results[0].id)).toBe(b16Run.id);
    releaseB.resolve();
    await b;
    await page.unroute("**/api/results?*", handler);

    const b16State = await page.evaluate((id) => {
      const row = state.results.find((r) => r.id === id);
      return {
        score: String(row?.score),
        rowGen: row?.row_gen,
        firstId: state.results[0]?.id,
      };
    }, b16Run.id);
    expect(b16State.score).toBe("88");
    expect(b16State.rowGen).toBeGreaterThan(b16Run.row_gen);
    expect(b16State.firstId).toBe(b16Run.id);
  }

  // --- B17: switchBattery records deletion watermark so deleted create never resurrects ---
  {
    const create = await holdJsonResponse(page, "**/api/results");
    await page.evaluate(() => openDocumentResult("banana-coffee"));
    await page.locator("#manualResultOutput").fill("<html>TMP</html>");
    await page.locator("#manualResultSave").click();
    const created = await create.body;
    expect(created).toMatchObject({ test_id: "banana-coffee", output: "<html>TMP</html>" });
    await page.evaluate(() => refreshResults());
    expect(await page.evaluate(id => lastListSnapshotByVer.get("v3.0").ids.get(id), created.id)).toBe(created.row_gen);
    const db = new DatabaseSync(dbPath);
    try { db.prepare("DELETE FROM results WHERE id=?").run(created.id); } finally { db.close(); }

    await page.evaluate(async () => {
      await switchBattery("v2.0");
      await switchBattery("v3.0");
    });
    expect(await page.evaluate(id => {
      const snap = lastListSnapshotByVer.get("v3.0");
      return [activeBatteryVersion(), pendingCreates.size, snap.ids.has(id), snap.maxRowGen];
    }, created.id)).toEqual(["v3.0", 1, false, created.row_gen + 1]);
    create.release();
    await page.waitForFunction(() => pendingCreates.size === 0);
    await expect(page.locator("#toast")).toHaveText("This result was already deleted.");
    const resurrected = await page.evaluate((id) => ({
      inState: state.results.some((r) => r.id === id),
      inLocal: localCreated.has(id),
    }), created.id);
    expect(resurrected.inState).toBe(false);
    expect(resurrected.inLocal).toBe(false);
  }

  // --- B18: Artifact change during grading -> Raw stays fresh + Save Grade rejects stale output_version with 409 ---
  {
    await page.evaluate(() => refreshResults());
    await page.evaluate((id) => openResultInspector(state.results.find((r) => r.id === id)), b18Run.id);
    await expect(page.locator("#inspectorModal.open")).toBeVisible();
    await expect(page.locator("#saveScore")).toBeEnabled();

    await page.locator("#playCtaPreview").click();
    const preview = page.frameLocator("#artifactFrame").locator("body");
    await expect(preview).toContainText("PARKOUR_REV1");

    // Another writer changes output bytes in DB (bumping output_version) while inspector is open on REV1.
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE result_outputs SET output='<html>PARKOUR_REV2</html>' WHERE result_id=?").run(b18Run.id);
    } finally { db.close(); }

    await page.evaluate(() => refreshResults());
    await page.locator('[data-inspector-tab="raw"]').click();
    await expect(page.locator("#artifactPanel")).toContainText("PARKOUR_REV2");

    await page.locator('[data-inspector-tab="artifact"]').click();
    await page.locator("#playCtaPreview").click();
    await expect(preview).toContainText("PARKOUR_REV2");

    // Attempt to save grade prepared for REV1 -> server must reject with 409 (expectedOutputVersion mismatch).
    const patchPromise = page.waitForResponse((r) => r.url().includes(`/api/results/${b18Run.id}`) && r.request().method() === "PATCH");
    await page.evaluate(() => {
      const s = document.getElementById("scoreRange");
      s.value = "77";
      s.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.locator("#saveScore").click();
    const patchResp = await patchPromise;
    expect(patchResp.status()).toBe(409);

    // Confirm score was NOT silently written to DB on REV2.
    const afterB18 = (await apiJson(`/api/results/${b18Run.id}?view=meta`)).body;
    expect(Boolean(afterB18.scored)).toBe(false);
    await page.locator("#inspectorHead [data-close]").click();
  }

  // --- M14: Score Override targets newer unscored completed rerun instead of older scored run ---
  {
    await page.evaluate(() => refreshResults().then(render));
    const card = page.locator(".test-card", { hasText: "Voice-Controlled" }).first();
    await card.hover();
    await card.locator('[data-score-test="voice-editor"]').click();
    await expect(page.locator("#scoreOverrideModal.open")).toBeVisible();

    const patchPromise = page.waitForResponse((r) => r.url().includes("/api/results/") && r.request().method() === "PATCH");
    await page.locator("#scoreOverrideScore").fill("94");
    await page.locator("#scoreOverrideNotes").fill("graded rerun");
    await page.locator("#scoreOverrideSave").click();
    const patchResp = await patchPromise;
    expect(patchResp.status()).toBe(200);
    expect(patchResp.url()).toContain(`/api/results/${m14Rerun.id}`);

    const oldMeta = (await apiJson(`/api/results/${m14Old.id}?view=meta`)).body;
    const newMeta = (await apiJson(`/api/results/${m14Rerun.id}?view=meta`)).body;
    expect(String(oldMeta.score)).toBe("65");
    expect(String(newMeta.score)).toBe("94");
    expect(newMeta.notes).toBe("graded rerun");
  }

  expect(consoleErrors).toEqual([]);
});
