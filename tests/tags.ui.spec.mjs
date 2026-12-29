import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-tags-ui-"));
const dbPath = path.join(tmpDir, "results.db");
const port = 18900 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${port}`;
let server;

async function seed(pathname, body) {
  const res = await fetch(`${BASE}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

test.beforeAll(async () => {
  server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, PG_PORT: String(port), PG_DB_PATH: dbPath, PG_NO_OPEN: "1", PG_PAUSE_QUEUE: "1", PG_SUPABASE_SYNC: "0" },
    stdio: "ignore",
  });
  await new Promise((resolve) => setTimeout(resolve, 2000));
  await seed("/api/models", { source: "manual", displayName: "GPT Class Test", provider: "OpenAI", tags: ["closed", "frontier"] });
  await seed("/api/models", { source: "manual", displayName: "Llama Open Test", provider: "Meta", tags: ["open"] });
  await seed("/api/models", { source: "manual", displayName: "Mistral Untagged", provider: "Mistral" });
});

test.afterAll(async () => {
  if (server) server.kill();
  await new Promise((resolve) => setTimeout(resolve, 500));
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test("tag feature: filter chips, tag a model, add/delete custom tag", async ({ page }) => {
  await page.goto(BASE);

  // Default filter chips render with All + 4 built-ins + manage
  await expect(page.locator("#rosterTagFilters")).toBeVisible();
  await expect(page.locator('[data-roster-tag="all"]')).toBeVisible();
  await expect(page.locator('[data-roster-tag="open"]')).toBeVisible();
  await expect(page.locator('[data-roster-tag="closed"]')).toBeVisible();
  await expect(page.locator('[data-roster-tag="frontier"]')).toBeVisible();
  await expect(page.locator('[data-roster-tag="local"]')).toBeVisible();

  // The seeded models are unscored and hidden by the default filter.
  await page.locator("#rosterShowAllBtn").click();
  await expect(page.locator(".model-card")).toHaveCount(3);

  // GPT Class Test shows its tags
  const gptCard = page.locator(".model-card", { hasText: "GPT Class Test" });
  await expect(gptCard.locator('.model-tag[data-tag="closed"]')).toBeVisible();
  await expect(gptCard.locator('.model-tag[data-tag="frontier"]')).toBeVisible();

  // Filter by "open" -> only Llama remains, chip is active
  await page.locator('[data-roster-tag="open"]').click();
  await expect(page.locator(".model-card")).toHaveCount(1);
  await expect(page.locator(".model-card", { hasText: "Llama Open Test" })).toBeVisible();
  await expect(page.locator('[data-roster-tag="open"]')).toHaveClass(/active/);

  // Clear filter
  await page.locator('[data-roster-tag="all"]').click();
  await expect(page.locator(".model-card")).toHaveCount(3);

  // Tag an untagged model via the # editor (actions are hover-gated like compare/delete)
  const mistralCard = page.locator(".model-card", { hasText: "Mistral Untagged" });
  await mistralCard.hover();
  await mistralCard.locator(".model-tag-btn").click();
  await expect(mistralCard.locator(".model-tag-editor")).toHaveClass(/open/);
  await mistralCard.locator('[data-toggle-tag="local"]').click();
  await expect(mistralCard.locator('.model-tag[data-tag="local"]')).toBeVisible();

  // Close editor by clicking elsewhere
  await page.locator(".brand").click();
  await expect(mistralCard.locator(".model-tag-editor")).not.toHaveClass(/open/);

  // Add a custom tag via manage panel
  await page.locator('[data-tag-manage]').click();
  await expect(page.locator("#rosterTagManage")).toHaveClass(/open/);
  await page.locator("#rosterTagAddInput").fill("experimental");
  await page.locator("#rosterTagAddForm button[type='submit']").click();
  await expect(page.locator('[data-roster-tag="experimental"]')).toBeVisible();

  // Delete the custom tag (handle confirm dialog)
  page.once("dialog", (d) => d.accept());
  await page.locator('[data-delete-tag="experimental"]').click();
  await expect(page.locator('[data-roster-tag="experimental"]')).toHaveCount(0);
});
