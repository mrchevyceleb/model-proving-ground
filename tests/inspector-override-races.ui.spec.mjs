import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-override-races-ui-"));
const dbPath = path.join(tmpDir, "results.db");
const port = 19100 + Math.floor(Math.random() * 350);
const BASE = `http://127.0.0.1:${port}`;
let server;
let modelId;
let htmlResultId;
let collabRunId;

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
    body: JSON.stringify({ source: "manual", displayName: "Override Race Model", provider: "Test" }),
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

  const collabRes = await apiJson("/api/results", {
    method: "POST",
    body: JSON.stringify({
      modelId,
      testId: "collab-chat",
      benchmarkVersion: "v3.0",
      output: JSON.stringify({ kind: "collab-v1", turns: [{ turn: 1, prompt: "p", reply: "Run 1" }] }),
      score: 41,
      notes: "",
    }),
  });
  collabRunId = collabRes.id;
});

test.afterAll(async () => {
  if (server) server.kill();
  await new Promise((resolve) => setTimeout(resolve, 400));
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("Score Override waits for in-flight save, refresh races preserve monotonic versions, and pending inspector cannot undo override", async ({ page }) => {
  // 1. Inspector save held BEFORE persistence -> close -> open Score Override -> release -> notes-only save keeps 91
  await apiJson(`/api/results/${htmlResultId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 41, notes: "" }) });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("41");

  let releasePatch1, patch1Seen = 0;
  const patch1Gate = new Promise((r) => { releasePatch1 = r; });
  await page.route(`**/api/results/${htmlResultId}?view=score`, async (route) => {
    if (route.request().method() === "PATCH" && ++patch1Seen === 1) await patch1Gate;
    await route.continue();
  });
  await page.locator("#scoreRange").fill("91");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.locator("#scoreNotes").fill("draft");
  await page.locator("#saveScore").click();
  await expect.poll(() => patch1Seen).toBe(1);

  await page.locator("#inspectorHead [data-close]").click();
  const gtCard = page.locator(".test-card", { hasText: "Gorilla vs Turtle" }).first();
  await gtCard.hover();
  await gtCard.locator('[data-score-test="gorilla-turtle"]').click();
  releasePatch1();
  await expect(page.locator("#scoreOverrideModal")).toHaveClass(/open/);
  await expect(page.locator("#scoreOverrideValue")).toHaveText("91");
  await expect(page.locator("#scoreOverrideNotes")).toHaveValue("draft");
  await page.locator("#scoreOverrideNotes").fill("override refined");
  await page.locator("#scoreOverrideSave").click();
  await expect.poll(async () => {
    const m = await apiJson(`/api/results/${htmlResultId}?view=meta`);
    return `${m.score}|${m.notes}`;
  }).toBe("91|override refined");
  await page.unroute(`**/api/results/${htmlResultId}?view=score`);

  // 2a. Refresh installs newer score (97) while save (91) is in flight -> newer 97 wins even if ?view=meta fails
  await apiJson(`/api/results/${htmlResultId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 41, notes: "base" }) });
  await page.locator("#refreshBtn, button:has-text('Refresh')").first().click();
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("41");

  let releasePatch2, patch2Seen = 0, failMeta = false;
  const patch2Gate = new Promise((r) => { releasePatch2 = r; });
  await page.route(`**/api/results/${htmlResultId}?view=score`, async (route) => {
    if (route.request().method() === "PATCH" && ++patch2Seen === 1) {
      const resp = await route.fetch();
      const body = await resp.text();
      await patch2Gate;
      await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
      return;
    }
    await route.continue();
  });
  await page.route(`**/api/results/${htmlResultId}?view=meta`, async (route) => {
    if (failMeta) {
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "meta down" }) });
      return;
    }
    await route.continue();
  });
  await page.locator("#scoreRange").fill("91");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.locator("#saveScore").click();
  await expect.poll(async () => (await apiJson(`/api/results/${htmlResultId}?view=meta`)).score).toBe("91");
  await apiJson(`/api/results/${htmlResultId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 97, notes: "ext 97" }) });
  await page.locator("#inspectorHead [data-close]").click();
  await page.locator("#refreshBtn, button:has-text('Refresh')").first().click();
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("97");
  failMeta = true;
  releasePatch2();
  await page.waitForTimeout(250);
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("97");
  await page.unroute(`**/api/results/${htmlResultId}?view=score`);
  await page.unroute(`**/api/results/${htmlResultId}?view=meta`);

  // 2b. Older refresh response lands while save (91) is in flight -> editor & card keep 91, never reset to 41
  await apiJson(`/api/results/${htmlResultId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 41, notes: "old note" }) });
  await page.locator("#refreshBtn, button:has-text('Refresh')").first().click();
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("41");

  let releaseOldList, oldListFetched = false;
  const oldListGate = new Promise((r) => { releaseOldList = r; });
  await page.route("**/api/results?version=*", async (route) => {
    if (!oldListFetched) {
      oldListFetched = true;
      const resp = await route.fetch();
      const body = await resp.text();
      await oldListGate;
      await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
      return;
    }
    await route.continue();
  });
  await page.locator("#refreshBtn, button:has-text('Refresh')").first().click();
  await expect.poll(() => oldListFetched).toBe(true);

  let releasePatch2b;
  const patch2bGate = new Promise((r) => { releasePatch2b = r; });
  await page.route(`**/api/results/${htmlResultId}?view=score`, async (route) => {
    if (route.request().method() === "PATCH") {
      const resp = await route.fetch();
      const body = await resp.text();
      await patch2bGate;
      await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
      return;
    }
    await route.continue();
  });
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("41");
  await page.locator("#scoreRange").fill("91");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.locator("#scoreNotes").fill("fresh 91 note");
  await page.locator("#saveScore").click();
  await expect.poll(async () => (await apiJson(`/api/results/${htmlResultId}?view=meta`)).score).toBe("91");
  releaseOldList();
  await page.waitForTimeout(150);
  releasePatch2b();
  await expect(page.locator("#saveScore")).toBeEnabled();
  await expect(page.locator("#scoreValue")).toHaveText("91");
  await expect(page.locator("#scoreNotes")).toHaveValue("fresh 91 note");
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("91");
  await page.locator("#inspectorHead [data-close]").click();
  await page.unroute("**/api/results?version=*");
  await page.unroute(`**/api/results/${htmlResultId}?view=score`);

  // 3. In-flight refresh carrying newer unrelated run (97) survives 6 consecutive saves (91..96)
  await apiJson(`/api/results/${htmlResultId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 41, notes: "" }) });
  await apiJson(`/api/results/${collabRunId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 30, notes: "" }) });
  await page.locator("#refreshBtn, button:has-text('Refresh')").first().click();
  await expect(page.locator("button", { hasText: "Collaboration" })).toContainText("30/100");
  await apiJson(`/api/results/${collabRunId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 97, notes: "" }) });

  let releaseList1, listCalls = 0;
  const list1Gate = new Promise((r) => { releaseList1 = r; });
  await page.route("**/api/results?version=*", async (route) => {
    listCalls += 1;
    if (listCalls === 1) {
      const resp = await route.fetch();
      const body = await resp.text();
      await list1Gate;
      await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
      return;
    }
    await route.continue();
  });
  await page.locator("#refreshBtn, button:has-text('Refresh')").first().click();
  await expect.poll(() => listCalls).toBe(1);
  await page.locator("text=Gorilla vs Turtle").first().click();
  for (const nextScore of [91, 92, 93, 94, 95, 96]) {
    await page.locator("#scoreRange").fill(String(nextScore));
    await page.locator("#scoreRange").dispatchEvent("input");
    await page.locator("#saveScore").click();
    await expect(page.locator("#saveScore")).toBeEnabled();
  }
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("96");
  releaseList1();
  await expect(page.locator("button", { hasText: "Collaboration" })).toContainText("97/100");
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("96");
  await page.locator("#inspectorHead [data-close]").click();
  await page.unroute("**/api/results?version=*");

  // 4. Pending uncached inspector detail response cannot undo a Score Override (single-tab)
  await apiJson(`/api/results/${collabRunId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 41, notes: "initial 41" }) });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await expect(page.locator("button", { hasText: "Collaboration" })).toContainText("41/100");

  let releaseStaleDetail, detailIntercepted = false;
  const staleDetailGate = new Promise((r) => { releaseStaleDetail = r; });
  await page.route(`**/api/results/${collabRunId}`, async (route) => {
    if (route.request().method() === "GET" && !route.request().url().includes("?") && !detailIntercepted) {
      detailIntercepted = true;
      const resp = await route.fetch();
      const body = await resp.text();
      await staleDetailGate;
      await route.fulfill({ status: resp.status(), headers: resp.headers(), body });
      return;
    }
    await route.continue();
  });

  await page.locator("button", { hasText: "Collaboration" }).first().click();
  await expect.poll(() => detailIntercepted).toBe(true);

  await page.evaluate(({ modelId }) => openScoreOverride(modelId, "collab-chat"), { modelId });
  await expect(page.locator("#scoreOverrideModal")).toHaveClass(/open/);
  await page.locator("#scoreOverrideScore").fill("91");
  await page.locator("#scoreOverrideScore").dispatchEvent("input");
  await page.locator("#scoreOverrideSave").click();
  await expect(page.locator("#scoreOverrideModal")).not.toHaveClass(/open/);
  await expect(page.locator("button", { hasText: "Collaboration" })).toContainText("91/100");

  releaseStaleDetail();
  await page.waitForTimeout(250);
  await expect(page.locator("#inspectorModal")).not.toHaveClass(/open/);
  await expect(page.locator("button", { hasText: "Collaboration" })).toContainText("91/100");

  await page.locator("button", { hasText: "Collaboration" }).first().click();
  await expect(page.locator("#scoreValue")).toHaveText("91");
  await page.locator("#scoreNotes").fill("notes after override");
  await page.locator("#saveScore").click();
  await expect(page.locator("#saveScore")).toBeEnabled();
  await expect(page.locator("#scoreValue")).toHaveText("91");
  await expect(page.locator("button", { hasText: "Collaboration" })).toContainText("91/100");
  await expect.poll(async () => {
    const m = await apiJson(`/api/results/${collabRunId}?view=meta`);
    return `${m.score}|${m.notes}`;
  }).toBe("91|notes after override");
});
