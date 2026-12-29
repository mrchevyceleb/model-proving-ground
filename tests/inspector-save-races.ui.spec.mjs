import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-save-races-ui-"));
const dbPath = path.join(tmpDir, "results.db");
const port = 19500 + Math.floor(Math.random() * 400);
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
    body: JSON.stringify({ source: "manual", displayName: "Race QA Model", provider: "Test" }),
  });
  modelId = mod.id;

  const htmlRes = await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({
      modelId,
      testId: "gorilla-turtle",
      benchmarkVersion: "v3.0",
      output: "<!doctype html><html><body><div>HI</div></body></html>",
      score: 41,
      notes: "",
    }),
  });
  htmlResultId = htmlRes.id;

  for (const [idx, score] of [[1, 30], [2, 41]]) {
    const r = await apiJson("/api/results", {
      method: "POST",
      body: JSON.stringify({
        modelId,
        testId: "collab-chat",
        benchmarkVersion: "v3.0",
        output: JSON.stringify({ kind: "collab-v1", turns: [{ turn: 1, prompt: "p", reply: `Run ${idx}` }] }),
        score,
        notes: "",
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

test("reopening or returning during an unpersisted save never rolls back the slider score", async ({ page }) => {
  // 1. HTML run: close and reopen while PATCH is held BEFORE persistence
  await apiJson(`/api/results/${htmlResultId}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 41, notes: "" }),
  });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("41");

  let releaseHtmlPatch;
  let htmlPatchCalls = 0;
  const htmlPatchGate = new Promise((r) => { releaseHtmlPatch = r; });
  await page.route(`**/api/results/${htmlResultId}?view=score`, async (route) => {
    if (route.request().method() === "PATCH") {
      htmlPatchCalls += 1;
      if (htmlPatchCalls === 1) {
        await htmlPatchGate;
      }
    }
    await route.continue();
  });

  await page.locator("#scoreRange").fill("91");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.locator("#scoreNotes").fill("draft");
  await page.locator("#saveScore").click();
  await expect.poll(() => htmlPatchCalls).toBe(1);

  // Close and immediately reopen BEFORE PATCH reaches server (DB still has 41)
  await page.locator("#inspectorHead [data-close]").click();
  await page.locator("text=Gorilla vs Turtle").first().click();
  releaseHtmlPatch();

  await expect(page.locator("#scoreValue")).toHaveText("91");
  await expect(page.locator("#scoreRange")).toHaveValue("91");
  await expect(page.locator("#scoreNotes")).toHaveValue("draft");

  // Edit notes only and save again -> persisted score must remain 91 (never revert to 41)
  await page.locator("#scoreNotes").fill("draft refined");
  await page.locator("#saveScore").click();
  await expect.poll(async () => {
    const m = await apiJson(`/api/results/${htmlResultId}?view=meta`);
    return `${m.score}|${m.notes}`;
  }).toBe("91|draft refined");

  // 2. Non-HTML run: switch away in history and return while PATCH is held BEFORE persistence
  const [runOld, runNew] = textRunIds;
  await apiJson(`/api/results/${runNew}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 41, notes: "" }),
  });
  await page.locator("#inspectorHead [data-close]").click();
  await page.locator("text=Collaboration").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("41");

  let releaseTextPatch;
  let textPatchCalls = 0;
  const textPatchGate = new Promise((r) => { releaseTextPatch = r; });
  await page.route(`**/api/results/${runNew}?view=score`, async (route) => {
    if (route.request().method() === "PATCH") {
      textPatchCalls += 1;
      if (textPatchCalls === 1) {
        await textPatchGate;
      }
    }
    await route.continue();
  });

  await page.locator("#scoreRange").fill("89");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.locator("#scoreNotes").fill("switched draft");
  await page.locator("#saveScore").click();
  await expect.poll(() => textPatchCalls).toBe(1);

  const sel = page.locator("#inspectorHead [data-run-switch]");
  await sel.selectOption(String(runOld));
  await expect(page.locator("#scoreValue")).toHaveText("30");
  await sel.selectOption(String(runNew));
  releaseTextPatch();

  await expect(page.locator("#scoreValue")).toHaveText("89");
  await expect(page.locator("#scoreRange")).toHaveValue("89");
  await expect(page.locator("#scoreNotes")).toHaveValue("switched draft");

  await page.locator("#scoreNotes").fill("switched refined");
  await page.locator("#saveScore").click();
  await expect.poll(async () => {
    const m = await apiJson(`/api/results/${runNew}?view=meta`);
    return `${m.score}|${m.notes}`;
  }).toBe("89|switched refined");
});

test("delayed save response never replaces fresher external metadata after reopen or refresh", async ({ page }) => {
  await apiJson(`/api/results/${htmlResultId}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 41, notes: "initial" }),
  });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("41");

  let releasePatch;
  let patchCalls = 0;
  const patchGate = new Promise((r) => { releasePatch = r; });
  await page.route(`**/api/results/${htmlResultId}?view=score`, async (route) => {
    if (route.request().method() === "PATCH") {
      patchCalls += 1;
      if (patchCalls === 1) {
        // Let server persist 91, then hold the HTTP response in flight
        const resp = await route.fetch();
        const body = await resp.text();
        await patchGate;
        await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
        return;
      }
    }
    await route.continue();
  });

  await page.locator("#scoreRange").fill("91");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.locator("#scoreNotes").fill("older save");
  await page.locator("#saveScore").click();
  await expect.poll(() => patchCalls).toBe(1);
  // Wait until DB actually reflects 91 so the external client writes strictly AFTER our PATCH
  await expect.poll(async () => (await apiJson(`/api/results/${htmlResultId}?view=meta`)).score).toBe("91");

  // External client saves newer 97 + notes while our 91 response is still delayed
  await apiJson(`/api/results/${htmlResultId}?view=score`, {
    method: "PATCH",
    body: JSON.stringify({ score: 97, notes: "external 97" }),
  });

  // Close modal and click Refresh -> card shows 97
  await page.locator("#inspectorHead [data-close]").click();
  await page.locator("#refreshBtn, button:has-text('Refresh')").first().click();
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("97");

  // Release delayed 91 response -> list must stay 97 and reopening must show 97 / "external 97"
  releasePatch();
  await page.waitForTimeout(300);
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("97");

  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("97");
  await expect(page.locator("#scoreNotes")).toHaveValue("external 97");
});
