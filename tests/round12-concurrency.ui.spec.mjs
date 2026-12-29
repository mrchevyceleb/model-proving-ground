import { test, expect } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { holdJsonResponse, startIsolatedUiServer } from "./ui-server-helper.mjs";

let srv, db, first, second;
const post = async (route, body) => {
  const answer = await srv.req(route, { method: "POST", body: JSON.stringify(body) });
  expect(answer.status, answer.text).toBeLessThan(300);
  return answer.json;
};
const create = (testId, output) => post("/api/results", {
  modelId: first.id, testId, output, benchmarkVersion: "v3.0", autoScore: false,
});
async function openBoard(page) {
  await page.goto(srv.baseUrl);
  await page.waitForFunction(() => lastListSnapshotByVer.has("v3.0") && state.models.length === 2);
}
async function compare(page, testId) {
  await page.evaluate(({ ids, testId }) => {
    state.compareIds = ids;
    state.compareTestId = testId;
    state.compareLayout = "pair";
    setView("compare");
  }, { ids: [first.id, second.id], testId });
  return page.locator(`#outputColumns [data-mid="${first.id}"]`);
}

test.beforeEach(async () => {
  srv = await startIsolatedUiServer("pg-r12-ui-");
  db = new DatabaseSync(srv.dbPath);
  const model = displayName => post("/api/models", { source: "manual", displayName, provider: "Local" });
  first = await model("First model");
  second = await model("Second model");
});
test.afterEach(async () => {
  db?.close();
  await srv?.stop();
});

test("B19: manual Save and score keeps the opening revision through refresh and Raw", async ({ page }) => {
  await openBoard(page);
  await page.evaluate(() => openDocumentResult("nba-2k"));
  await page.locator("#manualResultOutput").fill("<html>ORIGINAL</html>");
  await page.locator("#manualResultSave").click();
  await expect(page.locator("#inspectorModal.open")).toBeVisible();
  const opened = await page.evaluate(() => state.inspectorTarget);
  expect(opened.outputVersion).toBe(1);
  await page.locator("#scoreRange").fill("87");
  db.prepare("UPDATE result_outputs SET output='<html>REPLACED</html>' WHERE result_id=?").run(opened.id);
  await page.evaluate(() => refreshResults());
  await page.locator('[data-inspector-tab="raw"]').click();
  await expect(page.locator("#artifactPanel")).toContainText("REPLACED");
  const saving = page.waitForResponse(r => r.request().method() === "PATCH");
  await page.locator("#saveScore").click();
  const saved = await saving;
  expect(saved.request().postDataJSON()).toMatchObject({ expectedOutputVersion: 1, expectedRowGen: opened.rowGen, score: 87 });
  expect(saved.status()).toBe(409);
  expect((await saved.json()).error).toContain("artifact changed");
  expect(db.prepare("SELECT scored FROM results WHERE id=?").get(opened.id).scored).toBe(0);
});

test("B20: another model reusing an ID cannot supply the download, prompt or Compare pane", async ({ page }) => {
  const run = await create("nba-2k", "<html>ORIGINAL</html>");
  await openBoard(page);
  await page.evaluate(id => openResultInspector(state.results.find(r => r.id === id)), run.id);
  await expect(page.locator("#inspectorModal.open")).toBeVisible();
  db.prepare("DELETE FROM results WHERE id=?").run(run.id);
  db.prepare(`INSERT INTO results(id,model,model_id,test_id,type,output,created,benchmark_version,source,rubric_json)
    VALUES(?,'Second model',?,'nba-2k','html','<html>OTHER_MODEL</html>',?,'v3.0','manual','{}')`)
    .run(run.id, second.id, run.created + 1);
  const dir = path.join(srv.tmpDir, "arena", "v3", "r" + run.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    key: "replacement|" + (run.created + 1), messages: [{ role: "user", content: "OTHER_PROMPT" }, { role: "assistant" }],
  }));
  const prompt = (await srv.req(`/api/results/${run.id}?view=prompt`)).json;
  expect(prompt.row_gen).toBeGreaterThan(run.row_gen);
  expect(prompt.sent_messages[0].content).toBe("OTHER_PROMPT");
  await page.locator('[data-inspector-tab="prompt"]').click();
  await expect(page.locator("#artifactPanel")).toContainText("deleted and replaced");
  expect(await page.evaluate(() => state.inspectorResult.sent_messages)).toBeUndefined();
  const downloads = [];
  page.on("download", data => downloads.push(data.suggestedFilename()));
  await page.locator("#downloadArtifact").click();
  await expect(page.locator("#toast")).toContainText("deleted and replaced");
  expect(await page.evaluate(id => latestKnownResult.get(id).row_gen, run.id)).toBe(prompt.row_gen);
  await page.locator("#inspectorHead [data-close]").click();
  const pane = await compare(page, run.test_id);
  await expect(pane).toContainText("Could not load artifact");
  await expect(pane.locator("iframe")).toHaveCount(0);
  expect(downloads).toEqual([]);
  for (const resource of ["play", "work-play/index.html", "video", "workspace.zip", "artifacts"]) {
    const answer = await srv.req(`/api/results/${run.id}/${resource}?row_gen=${run.row_gen}`);
    expect(answer.status, resource).toBe(409);
  }
  await page.evaluate(async () => { await refreshResults(); render(); });
  const otherPane = page.locator(`#outputColumns [data-mid="${second.id}"]`);
  await expect(otherPane.frameLocator("iframe").locator("body")).toContainText("OTHER_MODEL");
  const playing = await otherPane.locator("iframe").elementHandle();
  await srv.req(`/api/results/${run.id}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 84 }) });
  await page.evaluate(async () => { await refreshResults(); render(); });
  await expect(otherPane.locator(".output-column-score")).toHaveText("84");
  expect(await playing.evaluate(frame => frame.isConnected)).toBe(true);
});

// A is held before executing. B takes its snapshot first and delivers it last.
async function reverseRefresh(page, mutate) {
  const held = Promise.withResolvers(), proceed = Promise.withResolvers();
  const captured = Promise.withResolvers(), release = Promise.withResolvers();
  let requests = 0;
  const route = async r => {
    if (++requests === 1) {
      held.resolve();
      await proceed.promise;
      return r.continue();
    }
    if (requests !== 2) return r.continue();
    const response = await r.fetch();
    captured.resolve({ rows: await response.json(), watermark: response.headers()["x-pg-max-row-gen"] });
    await release.promise;
    await r.fulfill({ response });
  };
  await page.route("**/api/results?*", route);
  const a = page.evaluate(() => refreshResults());
  await held.promise;
  const b = page.evaluate(() => refreshResults());
  try {
    await mutate(await captured.promise);
    proceed.resolve();
    await a;
    const newer = await page.evaluate(() => state.results);
    release.resolve();
    await b;
    return newer;
  } finally {
    proceed.resolve();
    release.resolve();
    await page.unroute("**/api/results?*", route);
  }
}

test("B22: zero is an authoritative empty snapshot and cannot roll back membership", async ({ page }) => {
  await openBoard(page);
  expect(await page.evaluate(() => [listWatermark(new Headers()), lastListSnapshotByVer.get("v3.0").maxRowGen])).toEqual([null, 0]);
  let created;
  const newer = await reverseRefresh(page, async snapshot => {
    expect(snapshot).toEqual({ rows: [], watermark: "0" });
    created = await create("nba-2k", "<html>FIRST</html>");
  });
  expect(newer.map(r => r.id)).toEqual([created.id]);
  expect(await page.evaluate(() => state.results.map(r => r.id))).toEqual([created.id]);
  const installed = await page.evaluate(() => {
    const accepted = setResults([], { version: "v3.0", fetchSeq: ++listFetchSeq, maxRowGen: 0 });
    return [accepted, state.results[0]?.id, lastListSnapshotByVer.get("v3.0").maxRowGen];
  });
  expect(installed).toEqual([false, created.id, created.row_gen]);
});

test("M13: a detail advances generation while the newest list is held, forcing client reordering", async ({ page }) => {
  const old = await create("nba-2k", "<html>OLD</html>");
  const other = await create("tesla-app", "<html>OTHER</html>");
  await openBoard(page);
  const list = await holdJsonResponse(page, "**/api/results?*");
  const refresh = page.evaluate(() => refreshResults());
  expect((await list.body).map(r => r.id)).toEqual([other.id, old.id]);
  db.prepare("UPDATE results SET created=?, output='<html>NEW</html>' WHERE id=?").run(other.created + 60_000, old.id);
  const detail = await page.evaluate(id => getResultDetail(state.results.find(r => r.id === id)), old.id);
  expect(detail.row_gen).toBeGreaterThan(old.row_gen);
  expect(detail.output).toContain("NEW");
  list.release();
  await refresh;
  expect(await page.evaluate(() => state.results.map(r => [r.id, r.row_gen]))).toEqual([
    [old.id, detail.row_gen], [other.id, other.row_gen],
  ]);
});

test("M18: newer video and reasoning metadata survive late lists without retaining agent traces", async ({ page }) => {
  const run = await create("universe-video", "initial description");
  await openBoard(page);
  const pane = await compare(page, run.test_id);
  await expect(pane).toContainText("didn't render");
  const update = db.prepare("UPDATE results SET reasoning_level=?,rubric_json=? WHERE id=?");
  const newer = await reverseRefresh(page, async ({ rows }) => {
    expect(rows[0].rubric?.hasVideo).toBeFalsy();
    update.run("high", JSON.stringify({ battery: "v3.0", agent: {
      video: { bytes: 400 }, toolsUsed: ["render"], trace: "x".repeat(200_000),
    } }), run.id);
  });
  expect(newer[0].rubric.hasVideo).toBeTruthy();
  const summary = await page.evaluate(async id => {
    const full = await api(`/api/results/${id}?view=meta`);
    rememberRow(full);
    const stale = copyMeta({ ...full, rubric: null, reasoning_level: "low", effective_battery: "v2.0" }, latestKnownResult.get(id));
    render();
    return { board: state.results[0], known: latestKnownResult.get(id), stale, traceSize: full.rubric.agent.trace.length };
  }, run.id);
  expect(summary.traceSize).toBe(200_000);
  for (const row of [summary.board, summary.stale, summary.known]) {
    expect(row.meta_version).toBe(newer[0].meta_version);
    expect(row.reasoning_level).toBe("high");
    expect(row.effective_battery).toBe("v3.0");
    expect(row.rubric.hasVideo).toBeTruthy();
    expect(row.rubric.toolsUsed).toEqual(["render"]);
    expect(JSON.stringify(row).length).toBeLessThan(3000);
  }
  await expect(pane.locator("video")).toHaveCount(1);
  const playing = await pane.locator("video").elementHandle();
  update.run("high", '{"battery":"v3.0","agent":{"video":{"bytes":401}}}', run.id);
  await page.evaluate(async () => { await refreshResults(); render(); });
  await expect.poll(() => playing.evaluate(video => video.isConnected)).toBe(false);
  const stale = await srv.req(`/api/results/${run.id}?view=score`, { method: "PATCH", body: JSON.stringify({
    expectedRowGen: run.row_gen, expectedOutputVersion: newer[0].output_version, score: 93,
  }) });
  expect(stale.status).toBe(409);
  expect(stale.json.error).toContain("artifact changed");
  await expect(pane.locator(".thinking-chip")).toHaveText("High");
  db.prepare("UPDATE results SET reasoning_level='medium' WHERE id=?").run(run.id);
  await page.evaluate(async () => { await refreshResults(); render(); });
  await expect(pane.locator(".thinking-chip")).toHaveText("Medium");
  update.run("low", '{"battery":"v3.0"}', run.id);
  await page.evaluate(async () => { await refreshResults(); render(); });
  await expect(pane.locator("video")).toHaveCount(0);
});

test("Overtaken inspector reads retain detailed rubrics and rendered video opens on metadata alone", async ({ page }) => {
  const fullReads = [];
  page.on("request", r => { if (/\/api\/results\/\d+$/.test(r.url())) fullReads.push(r.url()); });
  for (const [testId, rubric] of [
    ["universe-video", { agent: { video: { bytes: 400 } } }],
    ["collab-chat", { agent: { renderError: "renderer diagnostics" } }],
    ["cybersec-2026", { cybersec: { score: 58, diagnostic: "saved details" } }],
  ]) {
    const run = await post("/api/results", { testId, modelId: first.id, benchmarkVersion: "v3.0", output: "{}", rubric, score: 32 });
    await openBoard(page);
    const url = `/api/results/${run.id}`, video = testId === "universe-video";
    const held = await holdJsonResponse(page, "**" + url + (video ? "?view=meta" : ""));
    const open = () => page.evaluate(id => openResultInspector(state.results.find(r => r.id === id)), run.id);
    const opening = open();
    expect(await held.body).toMatchObject({ rubric, score: "32" });
    await srv.req(url + "?view=score", { method: "PATCH", body: '{"score":81}' });
    await page.evaluate(() => refreshResults());
    held.release();
    await opening;
    expect(await page.evaluate(() => state.inspectorResult)).toMatchObject({ rubric, score: "81" });
    if (!video) {
      expect(await page.evaluate(async id => (await detailCache.get(id).promise).rubric, run.id)).toMatchObject(rubric);
      continue;
    }
    await open();
    expect(fullReads).toEqual([]);
    await expect(page.locator("#artifactPanel video")).toHaveCount(1);
    db.prepare("UPDATE results SET rubric_json=? WHERE id=?").run('{"battery":"v3.0","toolsUsed":["render"],"cybersec":{}}', run.id);
    await page.fill("#scoreNotes", "new note");
    await page.click("#saveScore");
    await expect(page.locator("#toast")).toContainText("Score saved");
    await expect(page.locator("#artifactPanel video")).toHaveCount(0);
    expect(await page.evaluate(() => state.inspectorResult.rubric.agent?.video)).toBeUndefined();
    const flags = await page.evaluate(id => latestKnownResult.get(id).rubric, run.id);
    expect(flags).toMatchObject({ battery: "v3.0", toolsUsed: ["render"], hasCybersec: 1 });
    expect(flags.hasVideo).toBeFalsy();
  }
});

for (const battery of ["v3.0", "v2.0"]) test(`A late save reports replacement by a ${battery} run and leaves the old inspector alone`, async ({ page }) => {
  const run = await create("nba-2k", "<html>first</html>");
  await openBoard(page);
  await page.evaluate(() => openResultInspector(state.results[0]));
  const held = await holdJsonResponse(page, `**/api/results/${run.id}?view=score`);
  await page.fill("#scoreRange", "91");
  await page.fill("#scoreNotes", "my grade");
  await page.click("#saveScore");
  expect(await held.body).toMatchObject({ score: "91", row_gen: run.row_gen });
  db.prepare("DELETE FROM results WHERE id=?").run(run.id);
  db.prepare(`INSERT INTO results(id,model_id,test_id,created,benchmark_version,score,notes,scored)
    VALUES(?,?,'nba-2k',?,?,'12','replacement',1)`).run(run.id, second.id, run.created + 1, battery);
  await page.evaluate(() => refreshResults());
  expect(await page.evaluate(() => state.results.map(r => r.score))).toEqual(battery === "v3.0" ? ["12"] : []);
  held.release();
  await page.waitForFunction(() => !savingResultPromises.size);
  await expect(page.locator("#toast")).toContainText("deleted and replaced");
  await expect(page.locator("#scoreRange")).toHaveValue("91");
  await expect(page.locator("#scoreNotes")).toHaveValue("my grade");
});

test("Late cybersec responses cannot replace current data and polling keeps the opened generation", async ({ page }) => {
  const run = await create("cybersec-2026", '{"score":34}');
  await openBoard(page);
  const path = `/api/results/${run.id}/cybersec`;
  const held = await holdJsonResponse(page, "**" + path + "*");
  const delayed = page.evaluate(() => fetchCybersecData(state.results[0]));
  expect(await held.body).toMatchObject({ score: 34, output_version: run.output_version });
  db.prepare("UPDATE result_outputs SET output=? WHERE result_id=?").run('{"score":78}', run.id);
  await page.evaluate(async () => { await refreshResults(); await openResultInspector(state.results[0]); });
  await page.waitForFunction(id => cybersecCache.get(id)?.score === 78, run.id);
  held.release();
  expect(await delayed).toBeNull();
  expect(await page.evaluate(id => cybersecCache.get(id).score, run.id)).toBe(78);
  const poll = page.waitForRequest(req => new URL(req.url()).pathname === path);
  await page.evaluate(() => pollCyberExplainer(document.querySelector("#artifactPanel"), state.inspectorResult));
  expect(new URL((await poll).url()).searchParams.get("row_gen")).toBe(String(run.row_gen));
});
