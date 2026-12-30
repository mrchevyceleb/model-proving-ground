import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { V3_TEST_BY_ID } from "../benchmark-config.mjs";
import { startIsolatedUiServer } from "./ui-server-helper.mjs";

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

test("Voice Editor delegates capture and downloads in Studio and full-tab playback for both formats", async ({ page }) => {
  const srv = await startIsolatedUiServer("pg-voice-");
  const post = async (route, body) => (await srv.req(route, { method: "POST", body: JSON.stringify(body) })).json;
  try {
    const { id: modelId } = await post("/api/models", { source: "manual", displayName: "Playback" });
    const save = (testId, output) => post("/api/results", { modelId, testId, output, benchmarkVersion: "v3.0" });
    const tesla = await save("tesla-app", "<html>Historical Tesla</html>");
    const past = await srv.req(`/api/results/${tesla.id}/play`);
    expect(past.text).toContain("Historical Tesla");
    expect(past.text).not.toMatch(/allow-same-origin|microphone|allow-downloads|allow-forms/);
    const card = page.locator('[data-test-id="voice-editor"]');
    for (const format of ["stored", "workspace"]) {
      const bar = '<form onsubmit="event.preventDefault(); this.querySelector(\'output\').value=this.cmd.value"><input name="cmd"><output></output></form>';
      const run = await save("voice-editor", `<html><body>stored${bar}</body></html>`);
      if (format === "workspace") {
        const work = path.join(srv.tmpDir, "arena", "v3", "r" + run.id, "work");
        fs.mkdirSync(path.join(work, "models"), { recursive: true });
        fs.writeFileSync(path.join(work, "index.html"), `<body>${bar}<script type="module" src="app.js"></script>`);
        fs.writeFileSync(path.join(work, "app.js"), 'document.body.prepend(await (await fetch("models/tokens.txt")).text())');
        fs.writeFileSync(path.join(work, "models", "tokens.txt"), format);
      }
      await page.goto(srv.base);
      await expect(page.locator(".test-card").nth(4)).toHaveAttribute("data-test-id", "voice-editor");
      if (format === "stored") {
        await card.hover();
        await card.locator(".test-prompt").click();
        await expect(page.locator("#promptBody")).toContainText(V3_TEST_BY_ID["voice-editor"].prompt);
        await page.locator("#promptHead [data-close]").click();
        await page.locator('[data-retired-test="tesla-app"]').click();
        await expect(page.locator("#rerunTest")).toHaveCount(0);
        await page.locator('[data-inspector-tab="raw"]').click();
        await expect(page.locator("#artifactPanel")).toContainText("Historical Tesla");
        await page.locator("#inspectorHead [data-close]").click();
      }
      await card.click();
      await page.locator("#playCtaPreview").click();
      const popup = page.waitForEvent("popup");
      await page.locator("#openArtifactTab").click();
      const player = await popup;
      for (const host of [page, player]) {
        const wrapper = host === page ? page.frameLocator("#artifactFrame") : player;
        const body = wrapper.frameLocator("#artifact").locator("body");
        await expect(body).toHaveText(format);
        const command = body.locator("input");
        await command.fill("trim start");
        await command.press("Enter");
        await expect(body.locator("output")).toHaveText("trim start");
        const csp = await body.evaluate(async () => (await fetch(location.href, { method: "HEAD" })).headers.get("content-security-policy"));
        expect(csp).toContain("form-action 'self'");
        expect(csp).toContain("connect-src 'self' blob: data:");
        const capture = await body.evaluate(async () => {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const state = stream.getAudioTracks()[0].readyState;
          stream.getTracks().forEach(track => track.stop());
          return [window.origin, state, typeof (window.SpeechRecognition || window.webkitSpeechRecognition),
            window.frameElement, (await fetch("/api/health")).status];
        });
        expect(capture).toEqual([`http://voice-${run.id}-${run.row_gen}.localhost:${srv.port}`, "live", "function", null, 404]);
        const download = host.waitForEvent("download");
        await body.evaluate(async () => {
          const canvas = document.createElement("canvas");
          const recorder = new MediaRecorder(canvas.captureStream(), { mimeType: "video/webm" });
          const video = new Promise(resolve => recorder.ondataavailable = e => resolve(e.data));
          recorder.start();
          canvas.getContext("2d").fillRect(0, 0, 64, 64);
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          recorder.stop();
          const link = document.createElement("a");
          link.download = "cut.webm";
          link.href = URL.createObjectURL(await video);
          link.click();
        });
        const file = await download;
        expect(file.suggestedFilename()).toBe("cut.webm");
        expect(fs.readFileSync(await file.path()).readUInt32BE(0)).toBe(0x1a45dfa3); // WebM container
      }
      await player.close();
    }
  } finally {
    await srv.stop();
  }
});
