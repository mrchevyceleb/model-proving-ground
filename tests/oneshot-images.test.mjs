import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  compressImagePreview,
  prepareInlineImage,
  inlineImageBytes,
  pruneInlineImages,
  isPayloadTooLargeError
} from "../oneshot-images.mjs";
import { findMissingWorkspaceAssets } from "../oneshot-bundle.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// Valid 1x1 RGB PNG (67 bytes) so unit and runner tests never rely on external repo fixtures.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function createTempRepoWithPngs(tempDir, count = 2, minBytes = 0) {
  const repoDir = path.join(tempDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const pad = minBytes > TINY_PNG.length ? Buffer.alloc(minBytes - TINY_PNG.length, 0) : Buffer.alloc(0);
  for (let i = 1; i <= count; i++) {
    fs.writeFileSync(path.join(repoDir, `shot${i}.png`), Buffer.concat([TINY_PNG, pad]));
  }
  return repoDir;
}

function runRunner(args, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(process.execPath, [path.join(REPO_ROOT, "agent-runner.mjs"), ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      const m = stdout.match(/PG_RESULT_JSON:(\{[\s\S]*\})\s*$/m);
      let result = null;
      if (m) {
        try { result = JSON.parse(m[1]); } catch {}
      }
      resolve({ code, stdout, stderr, result, elapsedMs: Date.now() - start });
    });
  });
}

test("prepareInlineImage keeps small images raw, compresses oversized images, and enforces fallbacks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-img-unit-"));
  try {
    const smallPath = path.join(dir, "small.png");
    fs.writeFileSync(smallPath, TINY_PNG);
    const small = prepareInlineImage(smallPath, ".png", "image/png", TINY_PNG.length, { targetBytes: 500 });
    assert.equal(small.skipped, false);
    assert.equal(small.compressed, false);
    assert.equal(small.mime, "image/png");
    assert.ok(small.dataUrl.startsWith("data:image/png;base64,"));

    const bigPath = path.join(dir, "big.png");
    const bigBuf = Buffer.alloc(1200, 0x41);
    fs.writeFileSync(bigPath, bigBuf);
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const compressed = prepareInlineImage(bigPath, ".png", "image/png", bigBuf.length, {
      targetBytes: 500,
      transcode: () => fakeJpg
    });
    assert.equal(compressed.skipped, false);
    assert.equal(compressed.compressed, true);
    assert.equal(compressed.mime, "image/jpeg");
    assert.equal(compressed.bytes, 1200);
    assert.equal(compressed.previewBytes, fakeJpg.length);

    const noFfmpegBelowCap = prepareInlineImage(bigPath, ".png", "image/png", bigBuf.length, {
      targetBytes: 500,
      readLimit: 2000,
      transcode: () => null
    });
    assert.equal(noFfmpegBelowCap.compressed, false);
    assert.equal(noFfmpegBelowCap.mime, "image/png");

    const tooLargeWhenUntranscoded = prepareInlineImage(bigPath, ".png", "image/png", 5000, {
      targetBytes: 500,
      readLimit: 4000,
      sourceLimit: 10_000,
      transcode: () => null
    });
    assert.equal(tooLargeWhenUntranscoded.skipped, true);
    assert.equal(tooLargeWhenUntranscoded.reason, "read_limit");

    const tooHuge = prepareInlineImage(bigPath, ".png", "image/png", 25_000_000, { sourceLimit: 20_000_000 });
    assert.equal(tooHuge.skipped, true);
    assert.equal(tooHuge.reason, "source_limit");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("compressImagePreview emits a JPEG smaller than a large input PNG when ffmpeg is installed", (t) => {
  const probe = spawnSync("ffmpeg", ["-version"], { windowsHide: true, stdio: "ignore" });
  if (probe.error?.code === "ENOENT" || probe.status !== 0) {
    t.skip("ffmpeg not available in PATH");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-ffmpeg-unit-"));
  try {
    const srcPng = path.join(dir, "noise.png");
    const gen = spawnSync(
      "ffmpeg",
      ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1600x900:duration=1", "-frames:v", "1", srcPng],
      { windowsHide: true, stdio: "ignore" }
    );
    assert.equal(gen.status, 0);
    const origBytes = fs.statSync(srcPng).size;
    const jpg = compressImagePreview(srcPng);
    assert.ok(jpg && jpg.length > 0, "expected compressed JPEG buffer");
    assert.equal(jpg[0], 0xff);
    assert.equal(jpg[1], 0xd8);
    assert.ok(jpg.length < origBytes, `expected ${jpg.length} < ${origBytes}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneInlineImages evicts oldest read_file images before prompt seeds and leaves reasoning intact", () => {
  const messages = [
    { role: "system", content: "sys" },
    {
      role: "user",
      content: [
        { type: "text", text: "task" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64," + "S".repeat(200) } }
      ]
    },
    { role: "assistant", content: "", reasoning_details: [{ type: "reasoning.encrypted", data: "keep" }] },
    {
      role: "user",
      content: [
        { type: "text", text: "Attached image(s) from read_file for visual inspection:" },
        { type: "text", text: "docs/old.png" },
        { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(200) } },
        { type: "text", text: "docs/new.png" },
        { type: "image_url", image_url: { url: "data:image/png;base64," + "B".repeat(200) } }
      ]
    }
  ];
  assert.ok(inlineImageBytes(messages) > 600);
  const firstPrune = pruneInlineImages(messages, 480);
  assert.equal(firstPrune.dropped, 1);
  assert.equal(messages[3].content[2].type, "text");
  assert.match(messages[3].content[2].text, /docs\/old\.png/);
  assert.equal(messages[3].content[4].type, "image_url");
  assert.equal(messages[1].content[1].type, "image_url");
  assert.deepEqual(messages[2].reasoning_details, [{ type: "reasoning.encrypted", data: "keep" }]);

  // Next prune drops new.png before prompt seed attachment.
  const secondPrune = pruneInlineImages(messages, 260);
  assert.equal(secondPrune.dropped, 1);
  assert.equal(messages[3].content[4].type, "text");
  assert.equal(messages[1].content[1].type, "image_url");
});

test("isPayloadTooLargeError matches HTTP 413 and OpenRouter image limit without matching token length errors", () => {
  assert.equal(isPayloadTooLargeError(new Error('HTTP 413 {"error":{"message":"Downloaded image content cannot exceed 30MB","code":413}}')), true);
  assert.equal(isPayloadTooLargeError(new Error("Request entity too large")), true);
  assert.equal(isPayloadTooLargeError(new Error("HTTP 400 This model's maximum context length is 128000 tokens")), false);
});

test("agent-runner recovers from HTTP 413 by pruning older images on the primary route without jumping to fallback", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-runner-413-"));
  const repoDir = createTempRepoWithPngs(dir, 2);
  let primaryCalls = 0;
  let fallbackCalls = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      if (req.url === "/fallback") {
        fallbackCalls++;
        res.writeHead(402, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: 402, message: "Prepayment depleted" } }));
        return;
      }
      primaryCalls++;
      const images = [];
      for (const m of body.messages || []) {
        if (Array.isArray(m.content)) {
          for (const p of m.content) if (p.type === "image_url") images.push(p);
        }
      }
      const streamCall = (callObj) => {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: callObj.id, type: "function", function: callObj.fn }] } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
        res.end("data: [DONE]\n\n");
      };
      if (primaryCalls === 1) {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [
          { index: 0, id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "shot1.png" }) } },
          { index: 1, id: "c2", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "shot2.png" }) } }
        ] } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      // Simulate OpenRouter rejecting 2+ attached images with HTTP 413 on attempt 2.
      if (images.length >= 2) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Downloaded image content cannot exceed 30MB", code: 413 } }));
        return;
      }
      if (images.length === 1 && body.messages.at(-1)?.role === "user") {
        streamCall({
          id: "c3",
          fn: { name: "write_file", arguments: JSON.stringify({ path: "index.html", content: "<!DOCTYPE html><html><body>Trailer OK</body></html>" }) }
        });
        return;
      }
      streamCall({ id: "c4", fn: { name: "done", arguments: JSON.stringify({ summary: "ok" }) } });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  try {
    const out = await runRunner([
      "pengi-trailer",
      "--model", "google/gemini-4-neon",
      "--endpoint", `http://127.0.0.1:${addr.port}/primary`,
      "--source", "lm-studio",
      "--fallback-endpoint", `http://127.0.0.1:${addr.port}/fallback`,
      "--fallback-source", "google",
      "--fallback-model", "gemini-4-neon",
      "--read-dir", repoDir,
      "--run-dir", path.join(dir, "run"),
      "--max-steps", "5"
    ]);
    assert.equal(out.code, 0, out.stdout + out.stderr);
    assert.equal(out.result?.status, "complete");
    assert.equal(out.result?.finished, true);
    assert.equal(out.result?.routeSwitched, false);
    assert.equal(fallbackCalls, 0, "must prune images and retry primary instead of hitting fallback");
    assert.ok(primaryCalls >= 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-runner fails fast on 402 fallback and preserves primary error context", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-runner-402-"));
  const repoDir = createTempRepoWithPngs(dir, 1);
  const server = createServer((req, res) => {
    if (req.url === "/fallback") {
      res.writeHead(402, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: 402, message: "Your prepayment credits are depleted" } }));
      return;
    }
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: 400, message: "Primary model schema error" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  try {
    const out = await runRunner([
      "pengi-trailer",
      "--model", "google/gemini-4-neon",
      "--endpoint", `http://127.0.0.1:${addr.port}/primary`,
      "--source", "lm-studio",
      "--fallback-endpoint", `http://127.0.0.1:${addr.port}/fallback`,
      "--fallback-source", "google",
      "--fallback-model", "gemini-4-neon",
      "--read-dir", repoDir,
      "--run-dir", path.join(dir, "run"),
      "--max-steps", "3"
    ]);
    assert.equal(out.code, 1);
    assert.ok(out.elapsedMs < 15_000, `expected fail-fast (<15s), took ${out.elapsedMs}ms`);
    assert.equal(out.result?.status, "error");
    assert.match(out.stdout, /HTTP 402/);
    assert.match(out.stdout, /Primary model schema error/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-runner refuses to mark an API-killed partial build complete even when index.html was already written", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-runner-partial-"));
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    if (calls === 1) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "index.html", content: "<!DOCTYPE html><html><script src='js/missing.js'></script></html>" }) } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(402, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: 402, message: "Prepayment depleted mid-build" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  try {
    const out = await runRunner([
      "comic-studio",
      "--model", "google/gemini-4-neon",
      "--endpoint", `http://127.0.0.1:${addr.port}/primary`,
      "--source", "lm-studio",
      "--run-dir", path.join(dir, "run"),
      "--max-steps", "5"
    ]);
    assert.equal(out.code, 1);
    assert.equal(out.result?.status, "error");
    assert.equal(out.result?.finished, false);
    assert.match(out.stdout, /Prepayment depleted mid-build/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("findMissingWorkspaceAssets catches missing local scripts and stylesheets while ignoring external or json blocks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-missing-assets-"));
  try {
    fs.mkdirSync(path.join(dir, "js"), { recursive: true });
    fs.writeFileSync(path.join(dir, "js", "ok.js"), "console.log(1);");
    fs.writeFileSync(path.join(dir, "index.html"), [
      "<!DOCTYPE html><html><head>",
      "<link rel='stylesheet' href='https://cdn.example/x.css'>",
      "<link rel='stylesheet' href='styles.css'>",
      "<script type='application/json' src='data.json'></script>",
      "<script src='js/ok.js?v=1'></script>",
      "<script type='module' src='./js/missing.js'></script>",
      "</head><body></body></html>"
    ].join("\n"));
    assert.deepEqual(findMissingWorkspaceAssets(dir), ["./js/missing.js", "styles.css"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-runner refuses status complete even after done() if referenced script files are missing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-runner-missing-"));
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const fn = calls === 1
      ? { name: "write_file", arguments: JSON.stringify({ path: "index.html", content: "<!DOCTYPE html><html><script src='js/missing.js'></script></html>" }) }
      : { name: "done", arguments: JSON.stringify({ summary: "finished" }) };
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c" + calls, type: "function", function: fn }] } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  try {
    const out = await runRunner([
      "comic-studio",
      "--model", "google/gemini-4-neon",
      "--endpoint", `http://127.0.0.1:${addr.port}/primary`,
      "--source", "lm-studio",
      "--run-dir", path.join(dir, "run"),
      "--max-steps", "5"
    ]);
    assert.equal(out.code, 1);
    assert.equal(out.result?.status, "error");
    assert.equal(out.result?.finished, false);
    assert.match(out.stdout, /js\/missing\.js/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-runner retries SSE 502 Provider returned error on primary without switching to fallback", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-runner-sse502-"));
  let primaryCalls = 0;
  let fallbackCalls = 0;
  const server = createServer((req, res) => {
    if (req.url === "/fallback") {
      fallbackCalls++;
      res.writeHead(402, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: 402, message: "Depleted" } }));
      return;
    }
    primaryCalls++;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    if (primaryCalls === 1) {
      res.write(`data: ${JSON.stringify({ error: { message: "Provider returned error", code: 502 } })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    const fn = primaryCalls === 2
      ? { name: "write_file", arguments: JSON.stringify({ path: "index.html", content: "<!DOCTYPE html><html><body>OK</body></html>" }) }
      : { name: "done", arguments: JSON.stringify({ summary: "ok" }) };
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c" + primaryCalls, type: "function", function: fn }] } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  try {
    const out = await runRunner([
      "comic-studio",
      "--model", "google/gemini-4-neon",
      "--endpoint", `http://127.0.0.1:${addr.port}/primary`,
      "--source", "lm-studio",
      "--fallback-endpoint", `http://127.0.0.1:${addr.port}/fallback`,
      "--fallback-source", "google",
      "--fallback-model", "gemini-4-neon",
      "--run-dir", path.join(dir, "run"),
      "--max-steps", "5"
    ]);
    assert.equal(out.code, 0, out.stdout + out.stderr);
    assert.equal(out.result?.status, "complete");
    assert.equal(fallbackCalls, 0);
    assert.equal(out.result?.routeSwitched, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
