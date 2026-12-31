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
  console.log("You are logged in with grok.com.\\nAvailable models:\\n  - claude-opus-4-6\\n  * grok-4.7 (default)\\n  - grok-4.6\\n");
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

test("Grok CLI modal discovers live models, surfaces grok-5 presets, supports custom IDs and xhigh default, and gates V2", async ({ page }) => {
  await page.goto(server.baseUrl);

  // Open Add Model modal and switch to Grok CLI tab
  await page.locator("#addModelBtn").click();
  await expect(page.locator("#catalogModal")).toHaveClass(/open/);
  await page.locator('[data-catalog-source="grok-cli"]').click();

  // Status bar shows version and Ultra login active
  await expect(page.locator("#catalogMeta")).toContainText("grok 2.0.33 [unified]");
  await expect(page.locator("#catalogMeta")).toContainText("Ultra login active");

  // Live grok models come first, followed by grok-5 / grok-5-beta Day-0 presets, then non-grok unified models
  const addIds = await page.locator("#catalogList [data-add-model]").evaluateAll((els) =>
    els.map((el) => el.getAttribute("data-add-model"))
  );
  expect(addIds).toEqual(["grok-4.7", "grok-4.6", "grok-5", "grok-5-beta", "claude-opus-4-6"]);

  // Pin grok-5-beta preset in one click
  await page.locator('#catalogList [data-add-model="grok-5-beta"]').click();
  await expect(page.locator("#catalogModal")).not.toHaveClass(/open/);

  // Workbench shows Grok Build CLI · Ultra, defaults reasoning to xhigh, and allows only valid Grok efforts
  await expect(page.locator(".hero-provider-name")).toHaveText("Grok Build CLI · Ultra");
  await expect(page.locator(".hero-slug")).toHaveText("grok-5-beta");
  const select = page.locator("[data-reasoning-model]");
  await expect(select).toHaveValue("xhigh");
  const effortVals = await select.locator("option").evaluateAll((opts) => opts.map((o) => o.value));
  expect(effortVals).toEqual(["xhigh", "high", "medium", "low"]);
  await expect(page.locator("[data-run-suite]")).toBeEnabled();

  // Changing reasoning effort persists cleanly
  await select.selectOption("high");
  await expect(select).toHaveValue("high");

  // Pin a custom effort-suffixed ID via search/custom entry
  await page.locator("#addModelBtn").click();
  await page.locator('[data-catalog-source="grok-cli"]').click();
  await page.locator("#catalogSearch").fill("grok-5-xhigh-fast");
  await expect(page.locator("#catalogList")).toContainText("CUSTOM ID");
  await page.locator("#addExactBtn").click();
  await expect(page.locator(".hero-slug")).toHaveText("grok-5-xhigh-fast");
  await expect(page.locator("[data-reasoning-model]")).toBeDisabled();
  await expect(page.locator("[data-run-suite]")).toBeEnabled();

  // Switching to V2 disables running the grok-cli model (V2 stays untouched)
  await page.locator('#batteryToggle [data-battery-version="v2.0"]').click();
  await expect(page.locator("[data-run-suite]")).toBeDisabled();
});
