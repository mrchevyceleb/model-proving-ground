import { test, expect } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startIsolatedUiServer } from "./ui-server-helper.mjs";

let server;
let binDir;

test.beforeAll(async () => {
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-grok-ui-bin-"));
  const fakeGrok = path.join(binDir, "fake-grok.mjs");
  fs.writeFileSync(
    fakeGrok,
    `
import fs from "node:fs";
import path from "node:path";
if (process.env.XAI_API_KEY || process.env.GROK_API_KEY) { console.error("KEY LEAK"); process.exit(9); }
if (process.argv.includes("--version")) { console.log("grok 2.0.33 [unified]"); process.exit(0); }
if (process.argv.includes("models")) {
  console.log("You are logged in with grok.com.\\nAvailable models:\\n  - claude-opus-4-6\\n  * grok-4.7 (default)\\n  - grok-4.5\\n");
  process.exit(0);
}
fs.writeFileSync(path.join(process.cwd(), "index.html"), "<!doctype html><html><body><h1>Grok UI Run</h1></body></html>");
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, duration_ms: 300, result: "Done", usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 4 } }));
`,
    "utf8"
  );
  server = await startIsolatedUiServer("mpg-grok-ui-", {
    PG_GROK_BIN: fakeGrok,
    PG_PAUSE_QUEUE: "0",
    OPENROUTER_API_KEY: "",
    XAI_API_KEY: "should-never-reach-grok",
    GROK_API_KEY: "should-never-reach-grok"
  });
});

test.afterAll(async () => {
  await server?.stop();
  if (binDir) fs.rmSync(binDir, { recursive: true, force: true });
});

test("Grok CLI catalog, honest efforts across reload, non-destructive re-entry, and V2 clarity", async ({ page }) => {
  await page.goto(server.baseUrl);

  // Open Add Model modal and switch to Grok CLI tab
  await page.locator("#addModelBtn").click();
  await expect(page.locator("#catalogModal")).toHaveClass(/open/);
  await page.locator('[data-catalog-source="grok-cli"]').click();

  await expect(page.locator("#catalogMeta")).toContainText("grok 2.0.33 [unified]");
  await expect(page.locator("#catalogMeta")).toContainText("Ultra login active");

  // Live grok models first (grok-4.5 shows high, never xhigh), then Day-0 presets, then other unified models
  const addIds = await page.locator("#catalogList [data-add-model]").evaluateAll((els) =>
    els.map((el) => el.getAttribute("data-add-model"))
  );
  expect(addIds).toEqual(["grok-4.7", "grok-4.5", "grok-5", "grok-5-beta", "claude-opus-4-6"]);
  const grok45Row = page.locator("#catalogList .catalog-row", { hasText: "grok-4.5" });
  await expect(grok45Row).toContainText("Ultra CLI · high");
  await expect(grok45Row).not.toContainText("xhigh");

  // Pin grok-4.5: workbench effort picker must cap at high (never advertise xhigh)
  await page.locator('#catalogList [data-add-model="grok-4.5"]').click();
  await expect(page.locator(".hero-slug")).toHaveText("grok-4.5");
  const select45 = page.locator("[data-reasoning-model]");
  await expect(select45).toHaveValue("high");
  expect(await select45.locator("option").evaluateAll((opts) => opts.map((o) => o.value))).toEqual(["high", "medium", "low"]);

  // Pin grok-5-beta preset, change effort to high, add a custom tag, then verify persistence across reload
  await page.locator("#addModelBtn").click();
  await page.locator('[data-catalog-source="grok-cli"]').click();
  await page.locator('#catalogList [data-add-model="grok-5-beta"]').click();
  await expect(page.locator(".hero-provider-name")).toHaveText("Grok Build CLI · Ultra");
  await expect(page.locator(".hero-slug")).toHaveText("grok-5-beta");
  const select = page.locator("[data-reasoning-model]");
  await expect(select).toHaveValue("xhigh");
  expect(await select.locator("option").evaluateAll((opts) => opts.map((o) => o.value))).toEqual(["xhigh", "high", "medium", "low"]);
  await expect(page.locator("[data-run-suite]")).toBeEnabled();

  await select.selectOption("high");
  await expect(select).toHaveValue("high");
  const betaId = await select.getAttribute("data-reasoning-model");
  await page.evaluate(async (id) => {
    await fetch(`/api/models/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tags: ["frontier", "keeper"] })
    });
  }, betaId);

  // Full browser reload keeps both effort choice and honest capped options
  await page.reload();
  await expect(page.locator(".hero-slug")).toHaveText("grok-5-beta");
  await expect(page.locator("[data-reasoning-model]")).toHaveValue("high");

  // Re-entering an already-pinned exact Grok ID selects it without overwriting effort or tags
  await page.locator("#addModelBtn").click();
  await page.locator('[data-catalog-source="grok-cli"]').click();
  await page.locator("#catalogSearch").fill("grok-5-beta");
  await page.locator("#addExactBtn").click();
  await expect(page.locator("#catalogModal")).not.toHaveClass(/open/);
  await expect(page.locator(".hero-slug")).toHaveText("grok-5-beta");
  await expect(page.locator("[data-reasoning-model]")).toHaveValue("high");
  const afterModels = await page.evaluate(() => fetch("/api/models").then((r) => r.json()));
  const betaRow = afterModels.find((m) => m.openrouter_id === "grok-cli/grok-5-beta");
  expect(betaRow.reasoning_level).toBe("high");
  expect(betaRow.tags).toEqual(["frontier", "keeper"]);

  // Pin a custom effort-suffixed ID via search/custom entry
  await page.locator("#addModelBtn").click();
  await page.locator('[data-catalog-source="grok-cli"]').click();
  await page.locator("#catalogSearch").fill("grok-5-xhigh-fast");
  await expect(page.locator("#catalogList")).toContainText("CUSTOM ID");
  await page.locator("#addExactBtn").click();
  await expect(page.locator(".hero-slug")).toHaveText("grok-5-xhigh-fast");
  await expect(page.locator("[data-reasoning-model]")).toBeDisabled();

  // Switching to V2 disables running and clearly shows V3-only notice in Add Model
  await page.locator('#batteryToggle [data-battery-version="v2.0"]').click();
  await expect(page.locator("[data-run-suite]")).toBeDisabled();
  await page.locator("#addModelBtn").click();
  const grokTab = page.locator('[data-catalog-source="grok-cli"]');
  await expect(grokTab).toContainText("V3 only");
  await grokTab.click();
  await expect(page.locator("#catalogDescription")).toContainText("Proving Ground V3");
  await expect(page.locator("#catalogMeta")).toContainText("run on Proving Ground V3 only");
});
