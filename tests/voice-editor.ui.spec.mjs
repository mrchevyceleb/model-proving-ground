import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { V3_TEST_BY_ID } from "../benchmark-config.mjs";
import { startIsolatedUiServer } from "./ui-server-helper.mjs";

test.use({ ignoreHTTPSErrors: true, launchOptions: { args: [
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--host-resolver-rules=MAP studio.example.test 127.0.0.1"
] } });

// Generate a one-use test certificate in memory.
function httpsServer() {
  const pem = execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "-", "-subj", "/CN=studio.example.test"],
    { stdio: ["ignore", "pipe", "pipe"] });
  return https.createServer({ key: pem, cert: pem });
}

// Forward TLS or IPv6 to Studio's IPv4 listener with the browser's original Host.
async function playbackProxy(port, remote) {
  const proxy = remote ? httpsServer() : http.createServer();
  proxy.on("request", (req, res) => {
    const upstream = http.request({ host: "127.0.0.1", port, path: req.url, method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", error => res.destroy(error));
    req.pipe(upstream);
  });
  await new Promise((resolve, reject) => proxy.once("error", reject).listen(remote ? 0 : port, remote ? "127.0.0.1" : "::1", resolve));
  return proxy;
}

for (const remote of [false, true]) test(`Voice Editor capture and downloads in Studio and full tab (${remote ? "remote HTTPS" : "loopback"})`, async ({ page, context }) => {
  const srv = await startIsolatedUiServer("pg-voice-");
  const post = async (route, body) => (await srv.req(route, { method: "POST", body: JSON.stringify(body) })).json;
  let proxy;
  try {
    proxy = await playbackProxy(srv.port, remote);
    const base = remote ? `https://studio.example.test:${proxy.address().port}` : srv.base;
    const voiceRequests = [];
    if (remote) context.on("request", req => { if (/voice-.*\.localhost/.test(req.url())) voiceRequests.push(req.url()); });
    const { id: modelId } = await post("/api/models", { source: "manual", displayName: "Playback" });
    const save = (testId, output) => post("/api/results", { modelId, testId, output, benchmarkVersion: "v3.0" });
    const tesla = await save("tesla-app", "<html>Historical Tesla</html>");
    const past = await (await page.goto(`${base}/api/results/${tesla.id}/play`)).text();
    expect(past).toContain("Historical Tesla");
    expect(past).not.toMatch(/allow-same-origin|microphone|allow-downloads|allow-forms/);
    const card = page.locator('[data-test-id="voice-editor"]');
    for (const format of ["stored", "workspace"]) {
      const bar = '<form onsubmit="event.preventDefault(); this.querySelector(\'output\').value=this.cmd.value"><input name="cmd"><output></output></form>';
      const run = await save("voice-editor", `<html><body>stored${bar}</body></html>`);
      if (!remote && format === "stored") {
        for (const host of ["localhost", "[::1]"]) {
          await page.goto(`http://${host}:${srv.port}/api/results/${run.id}/play`);
          const editor = page.frameLocator("#artifact");
          await expect(editor.locator("body")).toHaveText(format);
          const submitted = page.waitForEvent("framenavigated", frame => frame.url().endsWith("?cmd="));
          await editor.locator("form").evaluate(form => form.submit());
          await submitted;
          await expect(editor.locator("body")).toHaveText(format);
        }
      }
      if (format === "workspace") {
        const work = path.join(srv.tmpDir, "arena", "v3", "r" + run.id, "work");
        fs.mkdirSync(path.join(work, "models"), { recursive: true });
        fs.writeFileSync(path.join(work, "index.html"), `<body>${bar}<script type="module" src="app.js"></script>`);
        fs.writeFileSync(path.join(work, "app.js"), 'new Worker("worker.js").onmessage=e=>document.body.prepend(e.data)');
        fs.writeFileSync(path.join(work, "worker.js"), `
          (async () => {
            await WebAssembly.compileStreaming(fetch("decoder.wasm"));
            postMessage(await (await fetch("models/tokens.txt")).text());
          })();`);
        fs.writeFileSync(path.join(work, "decoder.wasm"), Buffer.from("0061736d01000000", "hex"));
        fs.writeFileSync(path.join(work, "clip.mp4"), "0123456789");
        fs.writeFileSync(path.join(work, "models", "tokens.txt"), format);
      }
      await page.goto(base);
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
        const frame = host === page ? page.frameLocator("#artifactFrame") : player;
        const body = (remote ? frame : frame.frameLocator("#artifact")).locator("body");
        await expect(body).toHaveText(format);
        if (remote) {
          expect(await body.evaluate(() => location.href)).toBe(`${base}/api/results/${run.id}/work-play/index.html?row_gen=${run.row_gen}`);
          expect(await body.evaluate(() => crossOriginIsolated && typeof SharedArrayBuffer === "function")).toBe(true);
        }
        if (format === "workspace") {
          expect(await body.evaluate(async () => {
            const res = await fetch("clip.mp4", { headers: { Range: "bytes=2-5" } });
            return [res.status, res.headers.get("content-range"), await res.text()];
          })).toEqual([206, "bytes 2-5/10", "2345"]);
        }
        const command = body.locator("input");
        await command.fill("trim start");
        await command.press("Enter");
        await expect(body.locator("output")).toHaveText("trim start");
        const headers = await body.evaluate(async () => Object.fromEntries((await fetch(location.href, { method: "HEAD" })).headers));
        expect(headers["permissions-policy"]).toBe("microphone=(self), camera=()");
        const csp = headers["content-security-policy"];
        expect(csp).toContain("form-action 'self'");
        const source = remote ? `${new URL(base).host}/api/results/${run.id}/work-play/` : "'self'";
        expect(csp).toContain(`connect-src ${source} blob: data:;`);
        if (remote) {
          expect(csp).toContain("frame-ancestors 'self'");
          expect(JSON.stringify(headers)).not.toContain(".localhost");
        }
        const capture = await body.evaluate(async () => {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const state = stream.getAudioTracks()[0].readyState;
          stream.getTracks().forEach(track => track.stop());
          return [window.origin, state, typeof (window.SpeechRecognition || window.webkitSpeechRecognition), window.frameElement];
        });
        expect(capture).toEqual([remote ? base : `http://voice-${run.id}-${run.row_gen}.localhost:${srv.port}`, "live", "function", null]);
        if (remote) {
          expect(await body.evaluate(async () => {
            const blocked = new Promise(resolve => addEventListener("securitypolicyviolation", e => resolve(e.effectiveDirective), { once: true }));
            return fetch("/api/health").then(res => res.status, () => blocked);
          })).toBe("connect-src");
        } else {
          expect(await body.evaluate(async () => (await fetch("/api/health")).status)).toBe(404);
        }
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
        if (remote) {
          expect(await body.evaluate(() => new Promise(resolve => {
            addEventListener("securitypolicyviolation", e => resolve(e.effectiveDirective), { once: true });
            const form = document.body.appendChild(document.createElement("form"));
            form.method = "post";
            form.action = "/api/health";
            form.submit();
          }))).toBe("form-action");
        }
      }
      await player.close();
    }
    expect(voiceRequests).toEqual([]);
  } finally {
    proxy?.close();
    proxy?.closeAllConnections();
    await srv.stop();
  }
});
