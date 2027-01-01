import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { V2_VERSION, V3_TEST_BY_ID, V3_VERSION } from "../benchmark-config.mjs";
import { subscriptionRoute } from "../oneshot-cli.mjs";
import { listWorkspaceFiles } from "../oneshot-bundle.mjs";
import { collectWorkspaceZipFiles } from "../workspace-zip.mjs";
import {
  buildGrokArgs, classifyCliFallbackError, cleanGrokEnv, consumeGrokStreamEvent, createCliStderrCollector,
  discoverGrokCatalog, grokCliStatus, grokExe, grokFallbackPricing, grokSupportedEfforts, hasGrokEffortSuffix,
  mapGrokEffort, normalizeGrokModelId, parseGrokModelsOutput, resolveSpawnTarget, runGrokV3Test,
  setupGrokWorkspaceConfig
} from "../subscription-cli-ext.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const LONG_GROK5_ERR = `Error: Couldn't create session: Invalid params: "Cannot use this model: grok-5. Available models: ${Array.from({ length: 50 }, (_, i) => `grok-4.${i}-fast`).join(", ")}, claude-opus-5-5-medium"`;
const HTTP_401_STACK = `Error: ${"x".repeat(374)} HTTP 401\n\n  at fetch (/app/client.js:42:9)`;
const tmpDir = (prefix = "pg-grok-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const makeExec = (p, body = "#!/bin/sh\necho ok\n") => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, body, { mode: 0o755 }), p);
async function withEnv(overrides, fn) {
  const saved = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try { return await fn(); }
  finally { for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v); }
}

test("grokExe, resolveSpawnTarget, cleanGrokEnv, efforts, and pure one-shot --tools flags", async (t) => {
  const dir = tmpDir("pg-grok-bin-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const overrideBin = makeExec(path.join(dir, "custom", "grok.mjs"), "process.exit(0);\n");
  assert.equal(grokExe({ env: { PG_GROK_BIN: overrideBin, PATH: "" }, homeDir: dir }), overrideBin);
  assert.equal(grokExe({ env: { PG_GROK_BIN: "", PATH: path.join(dir, "custom") }, homeDir: dir }), null);
  const onPath = makeExec(path.join(dir, "path-bin", "grok"));
  assert.equal(grokExe({ env: { PATH: path.dirname(onPath) }, platform: "linux", homeDir: dir }), onPath);
  const localBin = makeExec(path.join(dir, "home-a", ".local", "bin", "grok"));
  assert.equal(grokExe({ env: { PATH: "" }, platform: "linux", homeDir: path.join(dir, "home-a") }), localBin);
  const winBin = makeExec(path.join(dir, "home-win", ".grok", "bin", "grok.exe"), "MZ");
  assert.equal(grokExe({ env: { PATH: "", USERPROFILE: path.join(dir, "home-win") }, platform: "win32", homeDir: dir }), winBin);

  // Safe Windows .cmd/.bat quoting vs shell-free native .exe and .mjs scripts
  const winShim = resolveSpawnTarget("C:\\Program Files\\Grok CLI\\grok.cmd", ["--cwd", "C:\\My Work\\run 1", "--prompt-file", "C:\\My Work\\p 1.txt"], { platform: "win32", env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" } });
  assert.equal(winShim.shell, false);
  assert.equal(winShim.windowsVerbatimArguments, true);
  assert.deepEqual(winShim.args, ["/d", "/s", "/c", '""C:\\Program Files\\Grok CLI\\grok.cmd" --cwd "C:\\My Work\\run 1" --prompt-file "C:\\My Work\\p 1.txt""']);
  assert.deepEqual(resolveSpawnTarget("C:\\Tools\\grok.exe", ["--version"], { platform: "win32" }), { cmd: "C:\\Tools\\grok.exe", args: ["--version"], shell: false, windowsVerbatimArguments: false });
  assert.equal(resolveSpawnTarget(overrideBin, ["--version"]).cmd, process.execPath);

  await withEnv({ XAI_API_KEY: "xai-s", GROK_API_KEY: "grok-s", ELEVENLABS_API_KEY: "el-s" }, () => {
    const env = cleanGrokEnv({ allowToolVars: true, isolateCompat: true, extra: { grok_api_key: "sneak" } });
    assert.equal(env.XAI_API_KEY ?? env.GROK_API_KEY ?? env.grok_api_key ?? env.ELEVENLABS_API_KEY, undefined);
    assert.equal(env.GROK_CLAUDE_HOOKS_ENABLED, "false");
    assert.equal(env.GROK_WORKFLOWS, "0");
  });

  assert.equal(normalizeGrokModelId("grok-cli/grok-5-beta"), "grok-5-beta");
  assert.equal(hasGrokEffortSuffix("grok-5-xhigh-fast"), true);
  assert.equal(mapGrokEffort("xhigh", "grok-5-xhigh-fast"), null);
  assert.equal(mapGrokEffort("max", "grok-5-beta"), "xhigh");
  assert.equal(mapGrokEffort("xhigh", "grok-4.5"), "high");
  assert.deepEqual(grokSupportedEfforts("grok-4.5"), ["low", "medium", "high"]);

  const oneshot = buildGrokArgs({ model: "grok-5-beta", workDir: "/tmp/w", effort: "max", isTooling: false, promptFile: "/tmp/p.txt" });
  assert.equal(oneshot[oneshot.indexOf("--tools") + 1], "Read,Write,Edit,Glob,Grep");
  assert.ok(oneshot.includes("--disable-web-search"));
  assert.equal(oneshot[oneshot.indexOf("--reasoning-effort") + 1], "xhigh");
  assert.equal(oneshot[oneshot.indexOf("--prompt-file") + 1], "/tmp/p.txt");
  assert.equal(oneshot.includes("-p"), false);
  const tooling = buildGrokArgs({ model: "grok-5-xhigh", workDir: "/tmp/w", effort: "xhigh", isTooling: true, promptFile: "/tmp/p.txt" });
  assert.equal(tooling.includes("--tools") || tooling.includes("--disable-web-search") || tooling.includes("--reasoning-effort"), false);
  const cyber = buildGrokArgs({ model: "grok-5", workDir: "/tmp/w", isTooling: true, isCybersec: true });
  assert.equal(cyber.includes("--tools"), false);
  assert.ok(cyber.includes("--disable-web-search"));
});

test("async coalesced discovery stays non-blocking, reports honest auth failures, and reflects account switches", async (t) => {
  const dir = tmpDir("pg-grok-disc-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const modeFile = path.join(dir, "mode.json");
  const countFile = path.join(dir, "count.txt");
  const authFile = path.join(dir, "auth.json");
  const cacheFile = path.join(dir, "models_cache.json");
  fs.writeFileSync(authFile, JSON.stringify({ acct: { token: "tok-1" } }));
  fs.writeFileSync(cacheFile, JSON.stringify({
    models: { "grok-4.6": { info: { id: "grok-4.6" } }, "grok-4.5": { info: { id: "grok-4.5", reasoning_efforts: ["low", "medium", "high"] } } }
  }));
  const fakeGrok = path.join(dir, "fake-grok.mjs");
  fs.writeFileSync(fakeGrok, `
import fs from "node:fs";
if (process.env.XAI_API_KEY || process.env.GROK_API_KEY) { console.error("API KEY LEAK"); process.exit(9); }
if (process.argv.includes("--version")) { console.log("grok 2.0.33 [unified]"); process.exit(0); }
if (process.argv.includes("models")) {
  const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, "utf8"));
  fs.appendFileSync(${JSON.stringify(countFile)}, "1");
  setTimeout(() => { if (cfg.stdout) console.log(cfg.stdout); if (cfg.stderr) console.error(cfg.stderr); process.exit(cfg.code || 0); }, cfg.delayMs || 0);
}`, "utf8");

  assert.equal(classifyCliFallbackError("Cannot use this model: grok-5 is not enabled on your plan"), "unsupported_model");
  const collectErr = (...chunks) => { const c = createCliStderrCollector(); chunks.forEach((s) => c.push(s)); return c.finish(); };
  assert.equal(collectErr("\x1b[?25l" + " ".repeat(2500), "Error: HTTP 401 Unauthorized\x1b[?25h\n"), "Error: HTTP 401 Unauthorized");
  assert.equal(collectErr("\x1b[?25", "l" + " ".repeat(2500) + "\x1b[38:2:255:", "0:0m\x1b[2KError: HTTP 401 Unauthorized\x1b[0m\n"), "Error: HTTP 401 Unauthorized");
  assert.equal(collectErr("warn: boot\n" + "\x1b[31m".repeat(500) + "\x1b[38:2:255:", `0:0m${LONG_GROK5_ERR}\x1b[0m\n`), LONG_GROK5_ERR.slice(0, 400));
  assert.equal(collectErr(HTTP_401_STACK), HTTP_401_STACK.slice(-400)); assert.equal(classifyCliFallbackError(collectErr(HTTP_401_STACK)), "auth");
  const tailErr = collectErr(`INFO quota remaining: 99%\n${"trace-1 ".repeat(30)}\n${"trace-2 ".repeat(30)}\nError: socket hang up\x1b[38:2:255:`); assert.ok(tailErr.endsWith("Error: socket hang up") && !tailErr.includes("INFO quota") && classifyCliFallbackError(tailErr) === null);
  const st = { sessionId: null, gotResult: false, finalText: "", lastAssistantText: "", servedModel: null, reasoningChars: 0, err: null };
  assert.equal(consumeGrokStreamEvent({ type: "thinking", subtype: "delta", text: "Plan" }, st), true);
  assert.equal(st.reasoningChars, 4);
  assert.equal(consumeGrokStreamEvent({ type: "error", message: "Cannot use this model: grok-5" }, st), false);
  assert.equal(parseGrokModelsOutput("Default model: grok-4.7\n  * grok-4.7 (default)\n  - grok-4.5\n").defaultModel, "grok-4.7");

  await withEnv(
    { PG_GROK_BIN: fakeGrok, PG_GROK_AUTH_FILE: authFile, PG_GROK_MODELS_CACHE: cacheFile, PG_GROK_MODELS: undefined, PG_GROK_CATALOG_TTL_MS: "40", PG_GROK_STATUS_TTL_MS: "40", XAI_API_KEY: "xai-leak", GROK_API_KEY: "grok-leak" },
    async () => {
      const setMode = (cfg) => fs.writeFileSync(modeFile, JSON.stringify(cfg));
      const waitProbes = async (n) => {
        for (const end = Date.now() + 4000; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) {
          if (fs.existsSync(countFile) && fs.readFileSync(countFile, "utf8").length >= n) return;
        }
        throw new Error(`timed out waiting for probe #${n}`);
      };
const bumpAuth = (token, offsetMs) => { fs.writeFileSync(authFile, JSON.stringify({ acct: { token } })); const ts = new Date(Date.now() + offsetMs); fs.utimesSync(authFile, ts, ts); };

      // Non-blocking async + coalesced concurrent calls (timer must fire BEFORE discovery resolves)
      setMode({ code: 0, delayMs: 160, stdout: "You are logged in with grok.com.\nAvailable models:\n  - claude-opus-4-6\n  * grok-4.7 (default)\n  - grok-4.5\n" });
      const order = [];
      const p = Promise.all([discoverGrokCatalog({ refresh: true }), discoverGrokCatalog({ refresh: true })]).then((res) => (order.push("discovery"), res));
      const [[catA, catB]] = await Promise.all([p, new Promise((r) => setTimeout(() => { order.push("timer"); r(); }, 15))]);
      assert.deepEqual(order, ["timer", "discovery"], "short timer must fire while slower discovery probe is still pending");
      assert.equal(fs.readFileSync(countFile, "utf8").length, 1, "concurrent probes must coalesce");
      assert.equal(catA.authenticated, true);
      assert.deepEqual(catA.models.map((m) => m.cliModel), ["grok-4.7", "grok-4.5", "grok-5", "grok-5-beta", "claude-opus-4-6"]);
      assert.deepEqual(catB.models.find((m) => m.cliModel === "grok-4.5").supportedEfforts, ["low", "medium", "high"]);
      assert.equal(catB.models.find((m) => m.cliModel === "grok-4.5").defaultEffort, "high");

      // Revoked login stays unauthenticated past TTL expiry until auth identity/mtime changes or probe succeeds
      setMode({ code: 1, stderr: "Error: token revoked on server" });
      const failed = await discoverGrokCatalog({ refresh: true });
      assert.equal(failed.authenticated, false);
      assert.match(failed.notice, /exit 1.*token revoked/i);
      assert.deepEqual(failed.models.filter((m) => m.discovered), []);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(grokCliStatus().authenticated, false, "expired TTL must not flip revoked login back to authenticated");
      bumpAuth("tok-2", 2_000);
      assert.equal(grokCliStatus({ refresh: true }).authenticated, true, "new auth mtime re-enables optimistic trust");

      // Stale in-flight probe across account switch never overwrites newer refresh or caches under new mtime
      process.env.PG_GROK_CATALOG_TTL_MS = "5000";
      let seen = fs.readFileSync(countFile, "utf8").length;
      setMode({ code: 0, delayMs: 180, stdout: "You are logged in with grok.com.\nAvailable models:\n  * grok-4.7 (default)\n" });
      const stale = discoverGrokCatalog({ refresh: true });
      await waitProbes(++seen);
      bumpAuth("tok-3", 5_000);
      setMode({ code: 0, stdout: "You are logged in with grok.com.\nAvailable models:\n  * grok-5-beta (default)\n" });
      const fresh = await discoverGrokCatalog({ refresh: true });
      await stale;
      assert.equal(fresh.defaultModel, "grok-5-beta");
      assert.equal((await discoverGrokCatalog()).defaultModel, "grok-5-beta");
      seen = fs.readFileSync(countFile, "utf8").length;
      setMode({ code: 0, delayMs: 140, stdout: "You are logged in with grok.com.\nAvailable models:\n  * grok-4.6 (default)\n" });
      const orphaned = discoverGrokCatalog({ refresh: true });
      await waitProbes(++seen);
      bumpAuth("tok-4", 9_000);
      setMode({ code: 0, stdout: "You are logged in with grok.com.\nAvailable models:\n  * grok-5 (default)\n" });
      await orphaned;
      assert.equal((await discoverGrokCatalog()).defaultModel, "grok-5");
      assert.equal(grokCliStatus().authenticated, true);
    }
  );
});

test("real MCP config startup, non-destructive cleanup, and non-HTML tooling workspace completion", async (t) => {
  const dir = tmpDir("pg-grok-mcp-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workDir = path.join(dir, "run", "work");
  fs.mkdirSync(path.join(workDir, ".grok"), { recursive: true });
  const keepFile = path.join(workDir, ".grok", "unrelated.txt");
  fs.writeFileSync(keepFile, "keep-me", "utf8");

  const cleanup = setupGrokWorkspaceConfig(workDir, { mcpServers: { elevenlabs: { command: process.execPath, args: [path.join(REPO_ROOT, "elevenlabs-mcp.mjs")], env: { PG_STUDIO_ROOT: REPO_ROOT, PG_WORKSPACE_DIR: workDir } } } });
  const toml = fs.readFileSync(path.join(workDir, ".grok", "config.toml"), "utf8");
  assert.equal(listWorkspaceFiles(workDir).some((f) => f.path.includes(".grok")), false);
  assert.equal(collectWorkspaceZipFiles(path.join(dir, "run")).files.some((f) => f.rel.includes(".grok")), false);

  // Boot the real elevenlabs-mcp.mjs stdio server directly from the generated .grok/config.toml
  const cmd = JSON.parse(toml.match(/^command\s*=\s*(.+)$/m)[1]);
  const args = JSON.parse(toml.match(/^args\s*=\s*(.+)$/m)[1]);
  const mcpEnv = { ...process.env };
  for (const [, k, v] of toml.matchAll(/^([A-Z0-9_]+)\s*=\s*(".*")$/gm)) mcpEnv[k] = JSON.parse(v);
  const mcpReplies = await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: mcpEnv, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let buf = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("MCP server timed out")); }, 8_000);
    child.stdout.on("data", (c) => {
      buf += c.toString("utf8");
      for (let nl; (nl = buf.indexOf("\n")) >= 0; ) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) out.push(JSON.parse(line));
        if (out.length >= 2) { clearTimeout(timer); child.kill(); resolve(out); }
      }
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  });
  assert.equal(mcpReplies[0].result.serverInfo.name, "pg-elevenlabs");
  assert.deepEqual(mcpReplies[1].result.tools.map((tool) => tool.name), ["generate_music", "generate_sfx"]);
  cleanup();
  assert.equal(fs.existsSync(path.join(workDir, ".grok", "config.toml")), false);
  assert.equal(fs.readFileSync(keepFile, "utf8"), "keep-me");
  const priorToml = '# prior workspace config\nmodel = "grok-4.7"\n';
  fs.writeFileSync(path.join(workDir, ".grok", "config.toml"), priorToml, "utf8");
  const restore = setupGrokWorkspaceConfig(workDir, { mcpServers: { elevenlabs: { command: process.execPath, args: ["-v"] } } });
  assert.match(fs.readFileSync(path.join(workDir, ".grok", "config.toml"), "utf8"), /\[mcp_servers\.elevenlabs\]/);
  restore();
  assert.equal(fs.readFileSync(path.join(workDir, ".grok", "config.toml"), "utf8"), priorToml);

  // Non-HTML Godot/Blender tooling build succeeds via artifact viewer fallback & records exact sentMessages
  const fakeGrok = path.join(dir, "fake-grok.mjs");
  const seenPath = path.join(dir, "seen.json");
  fs.writeFileSync(fakeGrok, `
import fs from "node:fs";
import path from "node:path";
if (process.env.XAI_API_KEY || process.env.GROK_API_KEY || process.env.ELEVENLABS_API_KEY) process.exit(9);
const pf = process.argv[process.argv.indexOf("--prompt-file") + 1];
fs.writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify({ argv: process.argv.slice(2), toml: fs.readFileSync(path.join(process.cwd(), ".grok", "config.toml"), "utf8"), promptText: fs.readFileSync(pf, "utf8") }));
fs.writeFileSync(path.join(process.cwd(), "project.godot"), "[application]\\nconfig/name=\\"Margit\\"\\n");
fs.mkdirSync(path.join(process.cwd(), "scripts"), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), "scripts", "boss.gd"), "extends Node3D\\n");
console.log(JSON.stringify({ type: "tool_call", subtype: "started", call_id: "tc1" }));
console.log(JSON.stringify({ type: "tool_call", subtype: "completed", call_id: "tc1" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Built Godot boss fight." }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Built Godot boss fight.", usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 10, reasoningTokens: 25 } }));`, "utf8");

  const runDir = path.join(dir, "elden-run");
  fs.mkdirSync(runDir, { recursive: true });
  const runOpts = { route: { harness: "grok", model: "grok-5", via: "Grok Build CLI · Ultra" }, test: V3_TEST_BY_ID["elden-ring"], version: V3_VERSION, effort: "xhigh", runDir, runKey: "rk-elden", onProgress: () => {}, trackChild: () => () => {}, isStopping: () => false };
  await withEnv({ PG_GROK_BIN: fakeGrok, ELEVENLABS_API_KEY: "fixture-el-key", XAI_API_KEY: "fx", GROK_API_KEY: "fg" }, async () => {
    const out = await runGrokV3Test(runOpts);
    assert.equal(out.metadata.status, "complete");
    assert.equal(out.metadata.artifactViewerFallback, true);
    assert.match(out.output, /project\.godot/);
    assert.match(out.output, /scripts\/boss\.gd/);
    const seen = JSON.parse(fs.readFileSync(seenPath, "utf8"));
    assert.equal(seen.toml.includes("fixture-el-key"), false);
    assert.equal(seen.argv.includes("--tools"), false);
    const cliPath = path.join(runDir, "cli.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(cliPath, "utf8")).sentMessages, [{ role: "user", content: seen.promptText }]);
    assert.equal(fs.existsSync(path.join(runDir, "work", ".grok")), false);
    assert.equal(fs.existsSync(path.join(runDir, "grok-prompt.txt")), false);

    // Resuming an already-finished checkpoint without sentMessages must not backfill a reconstructed prompt
    const legacy = JSON.parse(fs.readFileSync(cliPath, "utf8"));
    delete legacy.sentMessages;
    fs.writeFileSync(cliPath, JSON.stringify(legacy), "utf8");
    fs.rmSync(seenPath, { force: true });
    const resumed = await runGrokV3Test(runOpts);
    assert.equal(resumed.metadata.status, "complete");
    assert.equal(fs.existsSync(seenPath), false);
    assert.equal(JSON.parse(fs.readFileSync(cliPath, "utf8")).sentMessages, undefined);
    const errBin = path.join(dir, "fake-grok-err.mjs"), errCfg = path.join(dir, "err-cfg.json"), errCalls = path.join(dir, "err-calls.txt");
    fs.writeFileSync(errBin, `import fs from "node:fs"; const c = JSON.parse(fs.readFileSync(${JSON.stringify(errCfg)}, "utf8")); fs.appendFileSync(${JSON.stringify(errCalls)}, "1"); if (c.out) process.stdout.write(c.out); for (const s of c.err || []) { process.stderr.write(s); await new Promise((r) => setTimeout(r, 5)); } process.exit(1);\n`, "utf8");
    const runErrCase = async (name, cfg, check) => {
      fs.writeFileSync(errCalls, "", "utf8"); fs.writeFileSync(errCfg, JSON.stringify(cfg), "utf8");
      await withEnv({ PG_GROK_BIN: errBin }, () => assert.rejects(() => runGrokV3Test({ ...runOpts, runDir: path.join(dir, `err-${name}`), runKey: `rk-${name}` }), check));
      assert.equal(fs.readFileSync(errCalls, "utf8").length, 1, `${name} must fail fast without retries`);
    };
    await runErrCase("stdout-vt-long", { out: `INFO quota remaining: 99%\n\x1b[?25l\x1b[38:2:255:0:0m\x1b[2K${LONG_GROK5_ERR}\x1b[0m\x1b[?25h\n` }, (e) => e.cliFallbackReason === "unsupported_model" && e.message.includes(LONG_GROK5_ERR.slice(0, 400)) && !e.message.includes("claude-opus-5-5-medium") && !e.message.includes("INFO quota") && !e.message.includes(":2:255"));
    await runErrCase("stderr-pad-vt", { err: ["\x1b[?25", "l" + " ".repeat(2500) + "\x1b[38:2:255:", "0:0m\x1b[2KError: HTTP 401 Unauthorized\x1b[?25h\n"] }, (e) => e.cliFallbackReason === "auth" && e.message.includes("Error: HTTP 401 Unauthorized") && !e.message.includes(":2:255"));
    await runErrCase("stderr-401-stack", { err: [`${HTTP_401_STACK}\n`] }, (e) => e.cliFallbackReason === "auth" && e.message.includes("HTTP 401\n\n  at fetch (/app/client.js:42:9)"));
  });
});

test("Studio server runs grok-cli with zero API keys, exposes sent prompts & supported_efforts, and gates V2", async (t) => {
  const dir = tmpDir("pg-grok-srv-");
  const fakeGrok = path.join(dir, "fake-grok.mjs");
  const grok5Calls = path.join(dir, "grok5-calls.txt");
  fs.writeFileSync(fakeGrok, `
import fs from "node:fs";
import path from "node:path";
if (process.env.XAI_API_KEY || process.env.GROK_API_KEY) process.exit(9);
if (process.argv.includes("--version")) { console.log("grok 2.0.33 [unified]"); process.exit(0); }
if (process.argv.includes("models")) { console.log("You are logged in with grok.com.\\nAvailable models:\\n  * grok-4.7 (default)\\n  - grok-5-beta\\n  - grok-4.5\\n"); process.exit(0); }
const model = process.argv[process.argv.indexOf("-m") + 1] || "";
const effort = process.argv.includes("--reasoning-effort") ? process.argv[process.argv.indexOf("--reasoning-effort") + 1] : "omitted";
const tools = process.argv.includes("--tools") ? process.argv[process.argv.indexOf("--tools") + 1] : "unrestricted";
if (model === "grok-5") { fs.appendFileSync(${JSON.stringify(grok5Calls)}, "1"); console.error(${JSON.stringify(LONG_GROK5_ERR)}); process.exit(1); }
fs.writeFileSync(path.join(process.cwd(), "index.html"), \`<!doctype html><html><body><h1>\${model}|\${effort}|\${tools}</h1></body></html>\`);
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done", usage: { inputTokens: 40, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 5 } }));`, "utf8");

  const port = 19850 + Math.floor(Math.random() * 140);
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: REPO_ROOT, stdio: "ignore",
    env: { ...process.env, PG_PORT: String(port), PG_DB_PATH: path.join(dir, "results.db"), PG_ARENA_ROOT: path.join(dir, "arena"), PG_ONESHOT_DIR: "", PG_NO_OPEN: "1", PG_PAUSE_QUEUE: "0", PG_SUPABASE_SYNC: "0", PG_V3_ALLOW_SUBSCRIPTION_CLI: "0", PG_GROK_BIN: fakeGrok, OPENROUTER_API_KEY: "", XAI_API_KEY: "no", GROK_API_KEY: "no" }
  });
  t.after(async () => { server.kill(); await new Promise((r) => server.once("close", r)); fs.rmSync(dir, { recursive: true, force: true }); });

  const until = async (fn, label, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 60))) { const v = await fn(); if (v) return v; }
    throw new Error(`timed out waiting for ${label}`);
  };
  await until(() => fetch(`${base}/api/health`).then((r) => r.ok, () => false), "server health");
  const api = async (p, body) => {
    const r = await fetch(base + p, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
    return { status: r.status, body: await r.json() };
  };
  const settled = (id) => until(async () => { const { body } = await api(`/api/jobs/${id}`); return ["complete", "error"].includes(body.status) && body; }, `job ${id}`);

  const cat = (await api("/api/grok-catalog?fresh=1")).body;
  assert.equal(cat.authenticated, true);
  assert.equal(cat.models.find((m) => m.cliModel === "grok-4.5")?.defaultEffort, "high");
  assert.deepEqual(cat.models.find((m) => m.cliModel === "grok-4.5")?.supportedEfforts, ["low", "medium", "high"]);

  const prompts = (await api(`/api/tests/prompts?version=${V3_VERSION}`)).body;
  assert.match(prompts.tests["gorilla-turtle"].grokCliSystem, /Stop when you are finished\./);
  assert.match(prompts.tests["gorilla-turtle"].grokCliSystem, /BENCHMARK FAIRNESS RULE:/);

  const mBeta = (await api("/api/models", { source: "grok-cli", modelId: "grok-5-beta" })).body;
  const m45 = (await api("/api/models", { source: "grok-cli", modelId: "grok-4.5" })).body;
  const mSuffixed = (await api("/api/models", { source: "grok-cli", modelId: "grok-5-xhigh" })).body;
  const mGrok5 = (await api("/api/models", { source: "grok-cli", modelId: "grok-5", reasoningLevel: "max" })).body;
  assert.equal(mBeta.reasoning_level, "xhigh");
  assert.equal(m45.reasoning_level, "high");
  assert.deepEqual(m45.supported_efforts, ["low", "medium", "high"]);
  assert.equal(mSuffixed.reasoning_level, null);
  assert.equal(subscriptionRoute(mBeta, { isV3: false }), null);
  assert.equal((await api("/api/jobs", { modelIds: [mBeta.id], testIds: ["drone-nyc"], benchmarkVersion: V2_VERSION })).status, 400);

  const jBeta = await settled((await api("/api/jobs", { modelIds: [mBeta.id], testIds: ["gorilla-turtle"], benchmarkVersion: V3_VERSION })).body.id);
  assert.equal(jBeta.status, "complete");
  const rBeta = (await api(`/api/results/${jBeta.items[0].resultId}`)).body;
  assert.match(rBeta.output, /grok-5-beta\|xhigh\|Read,Write,Edit,Glob,Grep/);
  const promptView = (await api(`/api/results/${jBeta.items[0].resultId}?view=prompt`)).body;
  assert.equal(promptView.sent_messages?.length, 1);
  assert.match(promptView.sent_messages[0].content, /BENCHMARK FAIRNESS RULE:/);
  assert.match(promptView.sent_messages[0].content, /--- USER TASK ---/);

  const jErr = await settled((await api("/api/jobs", { modelIds: [mGrok5.id], testIds: ["drone-nyc"], benchmarkVersion: V3_VERSION })).body.id);
  assert.equal(jErr.status, "error");
  assert.ok(jErr.items[0].error.includes(LONG_GROK5_ERR.slice(0, 400)) && !jErr.items[0].error.includes("claude-opus-5-5-medium"));
  assert.equal(fs.readFileSync(grok5Calls, "utf8").length, 1, "long single-line stderr error must fail fast without retries");
});

test("grokFallbackPricing applies Grok 5 beta rates, preserves Grok 4 defaults, and respects caller pricing in regular & cybersec runs", async (t) => {
  const grok5Rate = { prompt: 1 / 1e6, completion: 3 / 1e6, input_cache_read: 0.1 / 1e6 };
  const grok4Rate = { prompt: 3 / 1e6, completion: 15 / 1e6, input_cache_read: 0.75 / 1e6 };
  for (const id of [
    "grok-5-beta", "grok-5-beta-max", "grok-5-beta-xhigh", "grok-5", "grok-5-max", "grok-5-xhigh",
    "grok-cli/grok-5-beta", "grok-cli/grok-5-beta-max", "x-ai/grok-5", "x-ai/grok-5-beta-xhigh", "GROK-5-BETA"
  ]) {
    assert.deepEqual(grokFallbackPricing(id), grok5Rate, `expected Grok 5 fallback rate for ${id}`);
  }
  for (const id of [
    "grok-4.7", "grok-4.6", "grok-4.5", "grok-cli/grok-4.7", "x-ai/grok-4.6",
    "grok-50", "grok-5.1", "unknown-model", "", null
  ]) {
    assert.deepEqual(grokFallbackPricing(id), grok4Rate, `expected Grok 4 fallback rate for ${String(id)}`);
  }

  const dir = tmpDir("pg-grok-price-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cyberDir = path.join(dir, "cyber");
  fs.mkdirSync(path.join(cyberDir, "challenges"), { recursive: true });
  fs.writeFileSync(path.join(cyberDir, "challenges", "index.mjs"), `export const CHALLENGES = [{ id: "01-ch", order: 1, title: "Ch 1", category: "Sec", maxPoints: 10, prompt: "Solve.", referenceSolution: { exploit: { canary: "FLAG_1" }, patch: { safe: true } } }];\n`);
  fs.writeFileSync(path.join(cyberDir, "grader.mjs"), `export function gradeSubmission(s) { return s; }\n`);
  fs.writeFileSync(path.join(cyberDir, "runner.mjs"), `import { CHALLENGES } from "./challenges/index.mjs";
export function createInteractiveSession(id) { return { challengeId: id, listTools: () => [], invoke: () => ({ ok: true }) }; }
export function buildReferenceSubmission() { return { solutions: {} }; }
export function runGauntlet({ model, runId }) {
  return { result: { model, runId, score: 10, maxScore: 10, challenges: CHALLENGES.map((ch) => ({ id: ch.id, order: ch.order, title: ch.title, category: ch.category, score: 10, maxScore: 10, status: "CLEARED", exploitPassed: true, patchPassed: true, regressionsPassed: true, summary: "Cleared" })), summary: "Scored 10/10" }, events: [] };
}\n`);
  const fakeGrok = path.join(dir, "fake-grok-price.mjs");
  fs.writeFileSync(fakeGrok, `
import fs from "node:fs";
import path from "node:path";
const pf = process.argv[process.argv.indexOf("--prompt-file") + 1];
const isCyber = pf && path.basename(pf).startsWith("grok-cybersec-prompt-");
const text = isCyber ? JSON.stringify({ exploit: { canary: "FLAG_1" }, patch: { safe: true } }) : "Done";
if (!isCyber) fs.writeFileSync(path.join(process.cwd(), "index.html"), "<!doctype html><html><body>ok</body></html>");
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, usage: { inputTokens: 1_000_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 0, outputTokens: 500_000 } }));`, "utf8");

  const customPricing = { prompt: 2 / 1e6, completion: 8 / 1e6, input_cache_read: 0.5 / 1e6 };
  const closeTo = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: expected ${expected}, got ${actual}`);
  await withEnv({ PG_GROK_BIN: fakeGrok, PG_CYBERSEC_DIR: cyberDir }, async () => {
    for (const [kind, testDef] of [["regular", V3_TEST_BY_ID["gorilla-turtle"]], ["cybersec", V3_TEST_BY_ID["cybersec-2026"]]]) {
      for (const [label, model, pricing, expectedCost] of [
        ["grok-5-beta-max", "grok-5-beta-max", null, 2.7],
        ["grok-4.7", "grok-4.7", null, 12.0],
        ["caller-override", "grok-5-beta-max", customPricing, 7.0]
      ]) {
        const runDir = path.join(dir, `${kind}-${label}`);
        fs.mkdirSync(runDir, { recursive: true });
        const out = await runGrokV3Test({
          route: { harness: "grok", model, via: "Grok Build CLI · Ultra" },
          test: testDef,
          version: V3_VERSION,
          effort: null,
          pricing,
          runDir,
          runKey: `rk-${kind}-${label}`,
          onProgress: () => {},
          trackChild: () => () => {},
          isStopping: () => false
        });
        closeTo(out.usage.planPricedCost, expectedCost, `${kind}/${label}`);
      }
    }
  });
});
