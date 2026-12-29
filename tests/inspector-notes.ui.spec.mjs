import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-inspector-ui-"));
const dbPath = path.join(tmpDir, "results.db");
const port = 19100 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${port}`;
let server;
let modelId;
let htmlResultId;
let textRunIds = [];

async function apiJson(pathname, init) {
  const res = await fetch(`${BASE}${pathname}`, {
    headers: { "content-type": "application/json" },
    ...init,
  });
  return res.json();
}

test.beforeAll(async () => {
  server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, PG_PORT: String(port), PG_DB_PATH: dbPath, PG_NO_OPEN: "1", PG_PAUSE_QUEUE: "1", PG_SUPABASE_SYNC: "0" },
    stdio: "ignore",
  });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  const mod = await apiJson("/api/models", {
    method: "POST",
    body: JSON.stringify({ source: "manual", displayName: "Inspector QA Model", provider: "Test" }),
  });
  modelId = mod.id;

  const htmlRes = await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({
      modelId,
      testId: "gorilla-turtle",
      benchmarkVersion: "v3.0",
      output: "<!doctype html><html><body><button id='ok'>HI</button></body></html>",
      score: 50,
      notes: "",
    }),
  });
  htmlResultId = htmlRes.id;

  // Three collab (non-HTML) runs for cache-rollback and overlapping-history checks
  for (const [idx, score] of [[1, 41], [2, 60], [3, 75]]) {
    const r = await apiJson("/api/results", {
      method: "POST",
      body: JSON.stringify({
        modelId,
        testId: "collab-chat",
        benchmarkVersion: "v3.0",
        output: JSON.stringify({ kind: "collab-v1", turns: [{ turn: 1, prompt: "p", reply: `Run ${idx}` }] }),
        score,
        notes: `run ${idx} note`,
      }),
    });
    textRunIds.push(r.id);
    await new Promise((res) => setTimeout(res, 15));
  }
});

test.afterAll(async () => {
  if (server) server.kill();
  await new Promise((resolve) => setTimeout(resolve, 400));
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("repeated inspector saves preserve other clients' notes and allow clearing", async ({ page }) => {
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect(page.locator("#scoreNotes")).toBeVisible();

  // Single-client: save "A saved", then clear and save again without closing inspector
  await page.locator("#scoreNotes").fill("A saved");
  await page.locator("#saveScore").click();
  await expect.poll(async () => (await apiJson(`/api/results/${htmlResultId}?view=meta`)).notes).toBe("A saved");

  await page.locator("#scoreNotes").fill("");
  await page.locator("#saveScore").click();
  await expect.poll(async () => (await apiJson(`/api/results/${htmlResultId}?view=meta`)).notes).toBe("");

  // Two-client: Tab A saves "A saved", Tab B saves "B newer", Tab A changes score only -> "B newer" survives
  await page.locator("#scoreNotes").fill("A saved");
  await page.locator("#saveScore").click();
  await expect.poll(async () => (await apiJson(`/api/results/${htmlResultId}?view=meta`)).notes).toBe("A saved");

  await apiJson(`/api/results/${htmlResultId}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 55, notes: "B newer" }),
  });

  await page.locator("#scoreRange").fill("88");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.locator("#saveScore").click();

  await expect.poll(async () => {
    const m = await apiJson(`/api/results/${htmlResultId}?view=meta`);
    return `${m.score}|${m.notes}`;
  }).toBe("88|B newer");
  await expect(page.locator("#scoreNotes")).toHaveValue("B newer");

  // 4,000-char boundary: programmatic 4,001-char note reconciles to 4,000 after save so Tab B's newer notes survive
  await expect(page.locator("#scoreNotes")).toHaveAttribute("maxlength", "4000");
  await page.locator("#scoreNotes").evaluate((el, val) => { el.value = val; }, "x".repeat(4001));
  await page.locator("#saveScore").click();
  await expect.poll(async () => (await apiJson(`/api/results/${htmlResultId}?view=meta`)).notes.length).toBe(4000);
  await expect(page.locator("#scoreNotes")).toHaveValue("x".repeat(4000));

  await apiJson(`/api/results/${htmlResultId}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 89, notes: "B after 4000" }),
  });
  await page.locator("#scoreRange").fill("91");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.locator("#saveScore").click();
  await expect.poll(async () => {
    const m = await apiJson(`/api/results/${htmlResultId}?view=meta`);
    return `${m.score}|${m.notes}`;
  }).toBe("91|B after 4000");
  await expect(page.locator("#scoreNotes")).toHaveValue("B after 4000");

  // Newline normalization: CRLF and leading-newline persisted notes never trigger spurious note overwrites
  for (const [label, seedNote, expectedEditorVal, externalNote, nextScore] of [
    ["CRLF", "first\r\nsecond", "first\nsecond", "B after CRLF", "92"],
    ["leading-LF", "\nfirst", "\nfirst", "B after leading LF", "93"],
    ["solo-LF", "\n", "\n", "B after solo LF", "94"],
  ]) {
    await page.locator("#inspectorHead [data-close]").click();
    await apiJson(`/api/results/${htmlResultId}?view=score`, {
      method: "PATCH",
      body: JSON.stringify({ score: 85, notes: seedNote }),
    });
    await page.locator("text=Gorilla vs Turtle").first().click();
    await expect(page.locator("#scoreNotes"), label).toHaveValue(expectedEditorVal);

    await apiJson(`/api/results/${htmlResultId}?view=score`, {
      method: "PATCH",
      body: JSON.stringify({ score: 86, notes: externalNote }),
    });
    await page.locator("#scoreRange").fill(nextScore);
    await page.locator("#scoreRange").dispatchEvent("input");
    await page.locator("#saveScore").click();
    await expect.poll(async () => {
      const m = await apiJson(`/api/results/${htmlResultId}?view=meta`);
      return `${m.score}|${m.notes}`;
    }, { message: label }).toBe(`${nextScore}|${externalNote}`);
    await expect(page.locator("#scoreNotes"), label).toHaveValue(externalNote);
  }
});

test("failed history switch never unlocks an in-flight save", async ({ page }) => {
  const [runOld, , runNew] = textRunIds;
  await apiJson(`/api/results/${runNew}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 75, notes: "" }),
  });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.locator("text=Collaboration").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("75");

  let releaseSave;
  let patchCount = 0;
  const saveGate = new Promise((r) => { releaseSave = r; });
  await page.route(`**/api/results/${runNew}?view=score`, async (route) => {
    if (route.request().method() === "PATCH") {
      patchCount += 1;
      if (patchCount === 1) {
        const resp = await route.fetch();
        const body = await resp.text();
        await saveGate;
        await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
        return;
      }
    }
    await route.continue();
  });
  await page.route(`**/api/results/${runOld}*`, async (route) => {
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
  });

  // Start saving "draft" (server persists it, response held)
  await page.locator("#scoreNotes").fill("draft");
  await page.locator("#saveScore").click();
  await expect(page.locator("#saveScore")).toBeDisabled();
  await expect.poll(() => patchCount).toBe(1);

  // Switch to failing runOld -> must NOT unlock Save while first PATCH is still in flight
  const sel = page.locator("#inspectorHead [data-run-switch]");
  await sel.selectOption(String(runOld));
  await expect(sel).toHaveValue(String(runNew));
  await expect(page.locator("#saveScore")).toBeDisabled();

  // User clears notes mid-flight, first PATCH settles -> Save re-enables with "" preserved, then Save clears server
  await page.locator("#scoreNotes").fill("");
  releaseSave();
  await expect(page.locator("#saveScore")).toBeEnabled();
  await expect(page.locator("#scoreNotes")).toHaveValue("");

  await page.locator("#scoreRange").fill("91");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.locator("#saveScore").click();
  await expect.poll(async () => {
    const m = await apiJson(`/api/results/${runNew}?view=meta`);
    return `${m.score}|${m.notes}`;
  }).toBe("91|");
});

test("cached non-HTML inspector never rolls back refreshed score and recovers from overlapping switch failure", async ({ page }) => {
  const [runOld, runMid, runNew] = textRunIds;
  await apiJson(`/api/results/${runNew}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 75, notes: "" }),
  });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.locator("text=Collaboration").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("75");

  // Close, update newest run to 92 externally WITHOUT clearing detailCache, reopen -> must show 92 (never roll back to 91)
  await page.locator("#inspectorHead [data-close]").click();
  await apiJson(`/api/results/${runNew}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 92, notes: "external 92" }),
  });
  await page.locator("text=Collaboration").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("92");
  await expect(page.locator("#scoreNotes")).toHaveValue("external 92");

  // Pending navigation disables saveScore so user cannot overwrite old run while new run loads
  let releaseMid;
  const midGate = new Promise((r) => { releaseMid = r; });
  await page.route(`**/api/results/${runMid}*`, async (route) => {
    await midGate;
    await route.continue();
  });
  await page.route(`**/api/results/${runOld}*`, async (route) => {
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
  });

  const sel = page.locator("#inspectorHead [data-run-switch]");
  await sel.selectOption(String(runMid));
  await expect(page.locator("#saveScore")).toBeDisabled();
  await sel.selectOption(String(runOld));
  releaseMid();
  await page.waitForTimeout(300);

  // Selector and score panel must both remain on runNew (92), and Save re-enables cleanly
  await expect(sel).toHaveValue(String(runNew));
  await expect(page.locator("#scoreValue")).toHaveText("92");
  await expect(page.locator("#saveScore")).toBeEnabled();
});

test("in-flight inspector metadata catches pre-started list refreshes and multi-refresh overtakes", async ({ page }) => {
  await apiJson(`/api/results/${htmlResultId}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 41, notes: "initial 41" }),
  });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("41");

  // Case 1: Refresh starts BEFORE inspector opens, installs 94 WHILE inspector's older meta (41) is in flight
  let releaseList1, releaseMeta1, releaseMeta2;
  let listCalls = 0, metaCalls = 0;
  const listGate1 = new Promise((r) => { releaseList1 = r; });
  const metaGate1 = new Promise((r) => { releaseMeta1 = r; });
  const metaGate2 = new Promise((r) => { releaseMeta2 = r; });

  await page.route("**/api/results?version=*", async (route) => {
    listCalls += 1;
    if (listCalls === 1) {
      await listGate1;
    }
    await route.continue();
  });
  await page.route(`**/api/results/${htmlResultId}?view=meta`, async (route) => {
    metaCalls += 1;
    if (metaCalls === 1) {
      const resp = await route.fetch();
      const body = await resp.text();
      await metaGate1;
      await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
      return;
    }
    if (metaCalls === 2) {
      const resp = await route.fetch();
      const body = await resp.text();
      await metaGate2;
      await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
      return;
    }
    await route.continue();
  });

  // Start refresh BEFORE opening inspector (hold it before hitting server)
  await page.locator("#refreshBtn, button:has-text('Refresh')").first().click();
  await expect.poll(() => listCalls).toBe(1);

  // Open inspector -> meta #1 fetches 41 from server and pauses
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect.poll(() => metaCalls).toBe(1);

  // External client updates to 94, then pre-started list refresh resolves and installs 94
  await apiJson(`/api/results/${htmlResultId}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 94, notes: "refreshed 94" }),
  });
  releaseList1();
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("94");

  // Release meta #1 (41) -> inspector immediately shows 94 / "refreshed 94" without rolling back
  releaseMeta1();
  await expect(page.locator("#scoreValue")).toHaveText("94");
  await expect(page.locator("#scoreNotes")).toHaveValue("refreshed 94");
  await page.locator("#inspectorHead [data-close]").click();
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("94");

  // Case 2: Second open pauses at meta #2 (94) while a refresh overtakes it with 97
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect.poll(() => metaCalls).toBe(2);
  await apiJson(`/api/results/${htmlResultId}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 97, notes: "refreshed 97" }),
  });
  await page.locator("#refreshBtn, button:has-text('Refresh')").first().click();
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("97");

  releaseMeta2();
  await expect(page.locator("#scoreValue")).toHaveText("97");
  await expect(page.locator("#scoreNotes")).toHaveValue("refreshed 97");
  await page.locator("#inspectorHead [data-close]").click();
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("97");
});
