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
});

test("cached non-HTML inspector never rolls back refreshed score and recovers from overlapping switch failure", async ({ page }) => {
  const [runOld, runMid, runNew] = textRunIds;
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.locator("text=Collaboration").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("75");

  // Close, update newest run to 92 externally WITHOUT clearing detailCache, reopen -> must show 92 (never roll back to 75)
  await page.locator("#inspectorHead [data-close]").click();
  await apiJson(`/api/results/${runNew}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 92, notes: "external 92" }),
  });
  await page.locator("text=Collaboration").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("92");
  await expect(page.locator("#scoreNotes")).toHaveValue("external 92");

  // Overlapping history switch: currently on runNew; select runMid (delayed) then runOld (aborted 500)
  await page.route(`**/api/results/${runMid}*`, async (route) => {
    await new Promise((r) => setTimeout(r, 250));
    await route.continue();
  });
  await page.route(`**/api/results/${runOld}*`, async (route) => {
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "boom" }) });
  });

  const sel = page.locator("#inspectorHead [data-run-switch]");
  await sel.selectOption(String(runMid));
  await sel.selectOption(String(runOld));
  await page.waitForTimeout(500);

  // Selector and score panel must both remain on runNew (92), never diverge onto runMid!
  await expect(sel).toHaveValue(String(runNew));
  await expect(page.locator("#scoreValue")).toHaveText("92");
});
