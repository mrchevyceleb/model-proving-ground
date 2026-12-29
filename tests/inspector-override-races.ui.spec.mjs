import { test, expect } from "@playwright/test";
import { holdJsonResponse, startIsolatedUiServer } from "./ui-server-helper.mjs";

let srv, BASE;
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

test.beforeEach(async () => {
  srv = await startIsolatedUiServer("mpg-override-races-ui-");
  BASE = srv.baseUrl;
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

test.afterEach(async () => {
  if (srv) await srv.stop();
});

test("Score Override waits for a save before editing notes", async ({ page }) => {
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
});

test("A newer refreshed score survives a delayed save and failed metadata lookup", async ({ page }) => {
  await apiJson(`/api/results/${htmlResultId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 41, notes: "base" }) });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("41");

  const patch = await holdJsonResponse(page, `**/api/results/${htmlResultId}?view=score`);
  let failMeta = false;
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
  expect((await patch.body).score).toBe("91");
  await apiJson(`/api/results/${htmlResultId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 97, notes: "ext 97" }) });
  await page.locator("#inspectorHead [data-close]").click();
  await page.locator("#refreshBtn, button:has-text('Refresh')").first().click();
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("97");
  failMeta = true;
  patch.release();
  await page.waitForFunction(id => !savingResultPromises.has(id), htmlResultId);
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("97");
});

test("An older refresh cannot undo a score being saved", async ({ page }) => {
  await apiJson(`/api/results/${htmlResultId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 41, notes: "old note" }) });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("41");

  const list = await holdJsonResponse(page, "**/api/results?version=*");
  const refreshing = page.evaluate(() => refreshAll());
  expect((await list.body).find(row => row.id === htmlResultId).score).toBe("41");
  const patch = await holdJsonResponse(page, `**/api/results/${htmlResultId}?view=score`);
  await page.locator("text=Gorilla vs Turtle").first().click();
  await expect(page.locator("#scoreValue")).toHaveText("41");
  await page.locator("#scoreRange").fill("91");
  await page.locator("#scoreRange").dispatchEvent("input");
  await page.locator("#scoreNotes").fill("fresh 91 note");
  await page.locator("#saveScore").click();
  expect((await patch.body).score).toBe("91");
  list.release();
  await refreshing;
  patch.release();
  await expect(page.locator("#saveScore")).toBeEnabled();
  await expect(page.locator("#scoreValue")).toHaveText("91");
  await expect(page.locator("#scoreNotes")).toHaveValue("fresh 91 note");
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("91");
  await page.locator("#inspectorHead [data-close]").click();
});

test("A refresh of another run survives six consecutive saves", async ({ page }) => {
  await apiJson(`/api/results/${htmlResultId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 41, notes: "" }) });
  await apiJson(`/api/results/${collabRunId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 30, notes: "" }) });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await expect(page.locator("button", { hasText: "Collaboration" })).toContainText("30/100");
  await apiJson(`/api/results/${collabRunId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 97, notes: "" }) });

  const list = await holdJsonResponse(page, "**/api/results?version=*");
  const refreshing = page.evaluate(() => refreshAll());
  expect((await list.body).find(row => row.id === collabRunId).score).toBe("97");
  await page.locator("text=Gorilla vs Turtle").first().click();
  for (const nextScore of [91, 92, 93, 94, 95, 96]) {
    await page.locator("#scoreRange").fill(String(nextScore));
    await page.locator("#scoreRange").dispatchEvent("input");
    await page.locator("#saveScore").click();
    await expect(page.locator("#saveScore")).toBeEnabled();
  }
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("96");
  list.release();
  await refreshing;
  await expect(page.locator("button", { hasText: "Collaboration" })).toContainText("97/100");
  await expect(page.locator(".test-card", { hasText: "Gorilla vs Turtle" })).toContainText("96");
  await page.locator("#inspectorHead [data-close]").click();
});

test("A pending inspector cannot undo a Score Override", async ({ page }) => {
  await apiJson(`/api/results/${collabRunId}?view=score`, { method: "PATCH", body: JSON.stringify({ score: 41, notes: "initial 41" }) });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await expect(page.locator("button", { hasText: "Collaboration" })).toContainText("41/100");

  const detail = await holdJsonResponse(page, `**/api/results/${collabRunId}`);
  const opening = page.evaluate(id => openResultInspector(state.results.find(r => r.id === id)), collabRunId);
  expect((await detail.body).score).toBe("41");

  await page.evaluate(({ modelId }) => openScoreOverride(modelId, "collab-chat"), { modelId });
  await expect(page.locator("#scoreOverrideModal")).toHaveClass(/open/);
  await page.locator("#scoreOverrideScore").fill("91");
  await page.locator("#scoreOverrideScore").dispatchEvent("input");
  await page.locator("#scoreOverrideSave").click();
  await expect(page.locator("#scoreOverrideModal")).not.toHaveClass(/open/);
  await expect(page.locator("button", { hasText: "Collaboration" })).toContainText("91/100");

  detail.release();
  await opening;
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
