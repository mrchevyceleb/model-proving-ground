import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-ui-test-"));
const dbPath = path.join(tmpDir, "results.db");
const port = 18777 + Math.floor(Math.random() * 500);
let server;

test.beforeAll(async () => {
  server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, PG_PORT: String(port), PG_DB_PATH: dbPath, PG_NO_OPEN: "1", PG_PAUSE_QUEUE: "1" },
    stdio: "ignore",
  });
  await new Promise((resolve) => setTimeout(resolve, 2000));
});

test.afterAll(async () => {
  if (server) server.kill();
  await new Promise((resolve) => setTimeout(resolve, 500));
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("export menu and import button exist", async ({ page }) => {
  await page.goto(`http://127.0.0.1:${port}`);
  await page.waitForSelector("#exportBtn", { timeout: 10000 });
  await expect(page.locator("#exportBtn")).toBeVisible();
  await expect(page.locator("#importBtn")).toBeVisible();
  await expect(page.locator("#exportMenu")).toBeHidden();
  await page.click("#exportBtn");
  await expect(page.locator("#exportMenu")).toBeVisible();
  await expect(page.locator("#exportCsv")).toBeVisible();
  await expect(page.locator("#exportJson")).toBeVisible();
  await page.click("body");
  await expect(page.locator("#exportMenu")).toBeHidden();
});

test("json backup downloads and imports", async ({ page }) => {
  await page.goto(`http://127.0.0.1:${port}`);
  await page.waitForSelector("#exportBtn", { timeout: 10000 });
  await page.click("#exportBtn");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.click("#exportJson"),
  ]);
  const downloadPath = await download.path();
  expect(fs.existsSync(downloadPath)).toBe(true);
  const backup = JSON.parse(fs.readFileSync(downloadPath, "utf8"));
  expect(backup).toHaveProperty("version");
  expect(backup).toHaveProperty("models");
  expect(backup).toHaveProperty("results");

  // Test import by mocking the file picker with a minimal backup
  const minimalBackup = {
    version: "season-3.0",
    models: [{ id: 1, openrouter_id: "manual/test-import", display_name: "Imported", provider: "Test", color: "#8b7cff", created: Date.now(), sort_order: 0, archived: 0, source: "manual" }],
    results: [{ id: 1, model: "Imported", test: "Halo Arena", score: "70", corr: "50", qual: "20", date: "2026-07-18", notes: "", type: "html", output: "<html>import</html>", created: Date.now(), test_id: "halo", model_id: 1, status: "complete", correctness: 50, quality: 20, scored: 1, duration_ms: null, error: null, finish_reason: null, usage_json: null, rubric_json: null, batch_id: null, started: Date.now(), completed: Date.now(), benchmark_version: "season-3.0", source: "manual", run_index: 1, run_total: 1, reasoning_level: null }]
  };
  const backupFile = path.join(tmpDir, "import.json");
  fs.writeFileSync(backupFile, JSON.stringify(minimalBackup));

  page.on("dialog", async (dialog) => {
    await dialog.accept();
  });

  await page.setInputFiles("#importFile", backupFile);
  // The imported model has only legacy scores, so show all models.
  await page.locator("#rosterShowAllBtn").click();
  await page.waitForSelector(".model-card", { timeout: 10000 });
  const modelText = await page.locator(".model-card").first().textContent();
  expect(modelText).toContain("Imported");
});
