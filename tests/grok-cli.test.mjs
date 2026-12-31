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
  buildGrokArgs,
  classifyCliFallbackError,
  cleanGrokEnv,
  consumeGrokStreamEvent,
  discoverGrokCatalog,
  grokExe,
  hasGrokEffortSuffix,
  mapGrokEffort,
  normalizeGrokModelId,
  parseGrokModelsOutput,
  runGrokV3Test,
  setupGrokWorkspaceConfig
} from "../subscription-cli-ext.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const tmpDir = (prefix = "pg-grok-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeExec(filePath, content = "#!/bin/sh\necho ok\n") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

async function withEnv(overrides, fn) {
  const saved = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return await fn(); }
  finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("grokExe discovers PG_GROK_BIN, PATH, ~/.local/bin/grok, ~/.grok/bin/grok, and Windows %USERPROFILE%\\.grok\\bin\\grok.exe", (t) => {
  const dir = tmpDir("pg-grok-bin-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const overrideBin = makeExec(path.join(dir, "custom", "grok.mjs"), "process.exit(0);\n");
  assert.equal(grokExe({ env: { PG_GROK_BIN: overrideBin, PATH: "" }, homeDir: dir }), overrideBin);
  assert.equal(grokExe({ env: { PG_GROK_BIN: "", PATH: path.join(dir, "custom") }, homeDir: dir }), null);

  const pathDir = path.join(dir, "path-bin");
  const onPath = makeExec(path.join(pathDir, "grok"));
  assert.equal(grokExe({ env: { PATH: pathDir }, platform: "linux", homeDir: dir }), onPath);

  const homeA = path.join(dir, "home-a");
  const localBin = makeExec(path.join(homeA, ".local", "bin", "grok"));
  assert.equal(grokExe({ env: { PATH: "" }, platform: "linux", homeDir: homeA }), localBin);

  const homeB = path.join(dir, "home-b");
  const grokBin = makeExec(path.join(homeB, ".grok", "bin", "grok"));
  assert.equal(grokExe({ env: { PATH: "" }, platform: "darwin", homeDir: homeB }), grokBin);

  const homeWin = path.join(dir, "home-win");
  const winBin = makeExec(path.join(homeWin, ".grok", "bin", "grok.exe"), "MZ");
  assert.equal(grokExe({ env: { PATH: "", USERPROFILE: homeWin }, platform: "win32", homeDir: dir }), winBin);
  const winPathDir = path.join(dir, "win-path");
  const winOnPath = makeExec(path.join(winPathDir, "grok.exe"), "MZ");
  assert.equal(grokExe({ env: { Path: winPathDir, USERPROFILE: homeWin }, platform: "win32", homeDir: dir }), winOnPath);
});

test("cleanGrokEnv always strips XAI_API_KEY and GROK_API_KEY and isolates compat on benchmark runs", async () => {
  await withEnv(
    { XAI_API_KEY: "xai-secret", GROK_API_KEY: "grok-secret", OPENROUTER_API_KEY: "or-secret", ELEVENLABS_API_KEY: "el-secret" },
    () => {
      const discoveryEnv = cleanGrokEnv({ extra: { XAI_API_KEY: "sneak", grok_api_key: "sneak2" } });
      assert.equal(discoveryEnv.XAI_API_KEY, undefined);
      assert.equal(discoveryEnv.GROK_API_KEY, undefined);
      assert.equal(discoveryEnv.grok_api_key, undefined);
      assert.equal(discoveryEnv.OPENROUTER_API_KEY, undefined);
      assert.equal(discoveryEnv.ELEVENLABS_API_KEY, undefined);

      const runEnv = cleanGrokEnv({ allowToolVars: true, isolateCompat: true });
      assert.equal(runEnv.XAI_API_KEY, undefined);
      assert.equal(runEnv.GROK_API_KEY, undefined);
      assert.equal(runEnv.GROK_CLAUDE_HOOKS_ENABLED, "false");
      assert.equal(runEnv.GROK_CLAUDE_MCPS_ENABLED, "false");
      assert.equal(runEnv.GROK_CURSOR_RULES_ENABLED, "false");
      assert.equal(runEnv.GROK_WORKFLOWS, "0");
    }
  );
});

test("mapGrokEffort, hasGrokEffortSuffix, and buildGrokArgs enforce valid efforts, xhigh default, and suffix omission", () => {
  assert.equal(normalizeGrokModelId("grok-cli/grok-5-beta"), "grok-5-beta");
  assert.equal(normalizeGrokModelId("x-ai/grok-5"), "grok-5");

  for (const suffixed of ["grok-5-low", "grok-5-medium", "grok-5-high", "grok-5-xhigh", "grok-5-max", "grok-5-xhigh-fast", "grok-4.7-high-fast"]) {
    assert.equal(hasGrokEffortSuffix(suffixed), true, suffixed);
    assert.equal(mapGrokEffort("xhigh", suffixed), null, suffixed);
    const args = buildGrokArgs({ model: suffixed, workDir: "/tmp/w", effort: "xhigh", promptFile: "/tmp/p.txt" });
    assert.equal(args.includes("--reasoning-effort"), false, `must omit --reasoning-effort for ${suffixed}`);
  }

  for (const unsuffixed of ["grok-5", "grok-5-beta", "grok-4.7", "grok-4.7-fast"]) {
    assert.equal(hasGrokEffortSuffix(unsuffixed), false, unsuffixed);
    assert.equal(mapGrokEffort(undefined, unsuffixed), "xhigh", unsuffixed);
    assert.equal(mapGrokEffort("max", unsuffixed), "xhigh", unsuffixed);
    assert.equal(mapGrokEffort("ultra", unsuffixed), "xhigh", unsuffixed);
    assert.equal(mapGrokEffort("high", unsuffixed), "high", unsuffixed);
    assert.equal(mapGrokEffort("medium", unsuffixed), "medium", unsuffixed);
    assert.equal(mapGrokEffort("low", unsuffixed), "low", unsuffixed);
  }

  const args = buildGrokArgs({ model: "grok-5-beta", workDir: "/tmp/work", effort: "max", isTooling: true, promptFile: "/tmp/prompt.txt" });
  for (const flag of ["--no-auto-update", "--no-memory", "--no-alt-screen", "--always-approve"]) {
    assert.ok(args.includes(flag), `missing ${flag}`);
  }
  assert.equal(args[args.indexOf("--permission-mode") + 1], "bypassPermissions");
  assert.equal(args[args.indexOf("--cwd") + 1], "/tmp/work");
  assert.equal(args[args.indexOf("-m") + 1], "grok-5-beta");
  assert.equal(args[args.indexOf("--reasoning-effort") + 1], "xhigh");
  assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(args[args.indexOf("--prompt-file") + 1], "/tmp/prompt.txt");
  assert.equal(args.includes("-p"), false);
});

test("parseGrokModelsOutput, discoverGrokCatalog, and stream-json error parsing handle grok-5 and unified model lists", async (t) => {
  const sample = [
    "You are logged in with grok.com.",
    "Available models:",
    "  - claude-opus-4-6",
    "  - grok-4.6",
    "  * grok-4.7 (default)",
    "  - gpt-5.4"
  ].join("\n");
  const parsed = parseGrokModelsOutput(sample);
  assert.equal(parsed.authenticated, true);
  assert.equal(parsed.defaultModel, "grok-4.7");
  assert.deepEqual(parsed.orderedModels.map((m) => m.id), ["grok-4.7", "grok-4.6", "claude-opus-4-6", "gpt-5.4"]);

  // Clear error parsing for unavailable day-0 models
  assert.equal(classifyCliFallbackError("Cannot use this model: grok-5 is not enabled on your plan"), "unsupported_model");
  const st = { sessionId: null, gotResult: false, finalText: "", lastAssistantText: "", servedModel: null, reasoningChars: 0, err: null };
  assert.equal(consumeGrokStreamEvent({ type: "thinking", subtype: "delta", text: "Checking model..." }, st), true);
  assert.equal(st.reasoningChars, "Checking model...".length);
  assert.equal(consumeGrokStreamEvent({ type: "error", message: "Cannot use this model: grok-5 is not enabled yet" }, st), false);
  assert.match(st.err, /Cannot use this model: grok-5/);

  // Live discovery strips XAI_API_KEY/GROK_API_KEY, prioritizes grok*, and surfaces grok-5 / grok-5-beta Day-0 presets
  const dir = tmpDir("pg-grok-disc-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeGrok = path.join(dir, "fake-grok.mjs");
  fs.writeFileSync(fakeGrok, `
if (process.env.XAI_API_KEY || process.env.GROK_API_KEY) { console.error("API KEY LEAK"); process.exit(9); }
if (process.argv.includes("--version")) { console.log("grok 2.0.33 [unified]"); process.exit(0); }
if (process.argv.includes("models")) { console.log(${JSON.stringify(sample)}); process.exit(0); }
`, "utf8");

  await withEnv(
    { PG_GROK_BIN: fakeGrok, PG_GROK_MODELS: undefined, XAI_API_KEY: "xai-leak", GROK_API_KEY: "grok-leak" },
    () => {
      const cat = discoverGrokCatalog({ refresh: true });
      assert.equal(cat.available, true);
      assert.equal(cat.authenticated, true);
      assert.equal(cat.version, "grok 2.0.33 [unified]");
      assert.equal(cat.defaultModel, "grok-4.7");
      assert.equal(cat.defaultEffort, "xhigh");
      assert.deepEqual(cat.models.map((m) => m.cliModel), ["grok-4.7", "grok-4.6", "grok-5", "grok-5-beta", "claude-opus-4-6", "gpt-5.4"]);
      assert.equal(cat.models[0].discovered, true);
      assert.equal(cat.models[2].preset, true);
      assert.equal(cat.models[2].discovered, false);
      assert.equal(cat.models[2].defaultEffort, "xhigh");
    }
  );
});

test("workspace .grok/config.toml wires ElevenLabs MCP without leaking secrets and is excluded from bundles/zips", async (t) => {
  const dir = tmpDir("pg-grok-mcp-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workDir = path.join(dir, "run", "work");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, "index.html"), "<!doctype html><html><body>ok</body></html>");

  const cleanup = setupGrokWorkspaceConfig(workDir, {
    mcpServers: {
      elevenlabs: {
        command: process.execPath,
        args: [path.join(REPO_ROOT, "elevenlabs-mcp.mjs")],
        env: { PG_STUDIO_ROOT: REPO_ROOT, PG_WORKSPACE_DIR: workDir }
      }
    }
  });
  const toml = fs.readFileSync(path.join(workDir, ".grok", "config.toml"), "utf8");
  assert.match(toml, /\[mcp_servers\.elevenlabs\]/);
  assert.match(toml, /enabled = true/);
  assert.match(toml, /\[mcp_servers\.elevenlabs\.env\]/);
  assert.equal(listWorkspaceFiles(workDir).some((f) => f.path.includes(".grok")), false);
  assert.equal(collectWorkspaceZipFiles(path.join(dir, "run")).files.some((f) => f.rel.includes(".grok")), false);
  cleanup();
  assert.equal(fs.existsSync(path.join(workDir, ".grok")), false);

  // End-to-end tooling run with ElevenLabs verifies .grok/config.toml exists during spawn and is cleaned up after
  const fakeGrok = path.join(dir, "fake-grok.mjs");
  const seenPath = path.join(dir, "seen.json");
  fs.writeFileSync(fakeGrok, `
import fs from "node:fs";
import path from "node:path";
if (process.env.XAI_API_KEY || process.env.GROK_API_KEY || process.env.ELEVENLABS_API_KEY) { process.exit(9); }
const cfgPath = path.join(process.cwd(), ".grok", "config.toml");
const toml = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
const pf = process.argv[process.argv.indexOf("--prompt-file") + 1];
fs.writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify({ argv: process.argv.slice(2), hasToml: Boolean(toml), toml, hasPrompt: fs.existsSync(pf) }));
fs.writeFileSync(path.join(process.cwd(), "index.html"), "<!doctype html><html><body><h1>NBA 2K Grok</h1></body></html>");
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-tool", model: "grok-5" }));
console.log(JSON.stringify({ type: "thinking", subtype: "delta", text: "Designing court..." }));
console.log(JSON.stringify({ type: "thinking", subtype: "completed" }));
console.log(JSON.stringify({ type: "tool_call", subtype: "started", call_id: "tc1" }));
console.log(JSON.stringify({ type: "tool_call", subtype: "completed", call_id: "tc1" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Built NBA 2K clone." }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, duration_ms: 1234, result: "Built NBA 2K clone.", usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 10, reasoningTokens: 25 } }));
`, "utf8");

  const runDir = path.join(dir, "nba-run");
  fs.mkdirSync(runDir, { recursive: true });
  await withEnv(
    { PG_GROK_BIN: fakeGrok, ELEVENLABS_API_KEY: "fixture-el-key", XAI_API_KEY: "fixture-xai", GROK_API_KEY: "fixture-grok" },
    async () => {
      const out = await runGrokV3Test({
        route: { harness: "grok", model: "grok-5", via: "Grok Build CLI · Ultra" },
        test: V3_TEST_BY_ID["nba-2k"],
        version: V3_VERSION,
        effort: "xhigh",
        runDir,
        runKey: "rk-1",
        onProgress: () => {},
        trackChild: () => () => {},
        isStopping: () => false
      });
      assert.equal(out.metadata.status, "complete");
      assert.equal(out.metadata.steps, 1);
      assert.equal(out.usage.prompt_tokens, 130);
      assert.equal(out.usage.cached_tokens, 20);
      assert.equal(out.usage.completion_tokens, 50);
      assert.equal(out.usage.reasoning_tokens, 25);
      const seen = JSON.parse(fs.readFileSync(seenPath, "utf8"));
      assert.equal(seen.hasToml, true);
      assert.match(seen.toml, /\[mcp_servers\.elevenlabs\]/);
      assert.equal(seen.toml.includes("fixture-el-key"), false, "never write raw ELEVENLABS_API_KEY into .grok/config.toml");
      assert.equal(seen.hasPrompt, true);
      assert.equal(fs.existsSync(path.join(runDir, "work", ".grok")), false, ".grok cleaned up after run");
      assert.equal(fs.existsSync(path.join(runDir, "grok-prompt.txt")), false, "prompt file cleaned up after run");
    }
  );
});

test("Studio server runs grok-cli models with zero API keys, surfaces unavailable-model errors, and leaves V2 untouched", async (t) => {
  const dir = tmpDir("pg-grok-srv-");
  const fakeGrok = path.join(dir, "fake-grok.mjs");
  fs.writeFileSync(fakeGrok, `
import fs from "node:fs";
import path from "node:path";
if (process.env.XAI_API_KEY || process.env.GROK_API_KEY) { console.error("API KEY LEAK"); process.exit(9); }
if (process.argv.includes("--version")) { console.log("grok 2.0.33 [unified]"); process.exit(0); }
if (process.argv.includes("models")) {
  console.log("You are logged in with grok.com.\\nAvailable models:\\n  * grok-4.7 (default)\\n  - grok-5-beta\\n");
  process.exit(0);
}
const model = process.argv[process.argv.indexOf("-m") + 1] || "";
const hasEffortFlag = process.argv.includes("--reasoning-effort");
const effortVal = hasEffortFlag ? process.argv[process.argv.indexOf("--reasoning-effort") + 1] : null;
if (model === "grok-5") {
  console.log(JSON.stringify({ type: "error", message: "Cannot use this model: grok-5 is not enabled for your account yet" }));
  process.exit(1);
}
fs.writeFileSync(path.join(process.cwd(), "index.html"), \`<!doctype html><html><body><h1>\${model}|\${effortVal ?? "omitted"}</h1></body></html>\`);
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, duration_ms: 420, result: "Done", usage: { inputTokens: 40, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 5 } }));
`, "utf8");

  const port = 19850 + Math.floor(Math.random() * 140);
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: REPO_ROOT,
    stdio: "ignore",
    env: {
      ...process.env,
      PG_PORT: String(port),
      PG_DB_PATH: path.join(dir, "results.db"),
      PG_ARENA_ROOT: path.join(dir, "arena"),
      PG_ONESHOT_DIR: "",
      PG_NO_OPEN: "1",
      PG_PAUSE_QUEUE: "0",
      PG_SUPABASE_SYNC: "0",
      PG_V3_ALLOW_SUBSCRIPTION_CLI: "0",
      PG_GROK_BIN: fakeGrok,
      OPENROUTER_API_KEY: "",
      XAI_API_KEY: "should-never-reach-grok",
      GROK_API_KEY: "should-never-reach-grok"
    }
  });
  t.after(async () => {
    server.kill();
    await new Promise((resolve) => server.once("close", resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const until = async (fn, label, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 60))) {
      const v = await fn();
      if (v) return v;
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  await until(() => fetch(`${base}/api/health`).then((r) => r.ok, () => false), "server health");
  const api = async (p, body) => {
    const r = await fetch(base + p, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
    return { status: r.status, body: await r.json() };
  };
  const settled = (id) => until(async () => {
    const { body } = await api(`/api/jobs/${id}`);
    return ["complete", "error"].includes(body.status) && body;
  }, `job ${id}`);

  // 1) Live discovery endpoint exposes grok-4.7, grok-5-beta (discovered), and grok-5 (preset)
  const cat = (await api("/api/grok-catalog?fresh=1")).body;
  assert.equal(cat.available, true);
  assert.equal(cat.authenticated, true);
  assert.equal(cat.models.find((m) => m.cliModel === "grok-5-beta")?.discovered, true);
  assert.equal(cat.models.find((m) => m.cliModel === "grok-5")?.preset, true);

  // 2) Pin grok-5-beta (defaults to xhigh), grok-5-xhigh (effort omitted), and grok-5 (unavailable error check)
  const mBeta = (await api("/api/models", { source: "grok-cli", modelId: "grok-5-beta" })).body;
  assert.equal(mBeta.openrouter_id, "grok-cli/grok-5-beta");
  assert.equal(mBeta.reasoning_level, "xhigh");
  assert.equal(subscriptionRoute(mBeta, { isV3: false }), null, "V2 must not route grok-cli");

  const mSuffixed = (await api("/api/models", { source: "grok-cli", modelId: "grok-5-xhigh" })).body;
  assert.equal(mSuffixed.reasoning_level, null);

  const mGrok5 = (await api("/api/models", { source: "grok-cli", modelId: "grok-5", reasoningLevel: "max" })).body;
  assert.equal(mGrok5.reasoning_level, "xhigh", "max normalizes to xhigh");

  // 3) V2 job rejects grok-cli cleanly
  const v2Reject = await api("/api/jobs", { modelIds: [mBeta.id], testIds: ["drone-nyc"], benchmarkVersion: V2_VERSION });
  assert.equal(v2Reject.status, 400);

  // 4) V3 oneshot runs succeed with zero API keys and correct --reasoning-effort behavior
  const jBeta = await settled((await api("/api/jobs", { modelIds: [mBeta.id], testIds: ["gorilla-turtle"], benchmarkVersion: V3_VERSION })).body.id);
  assert.equal(jBeta.status, "complete");
  const rBeta = (await api(`/api/results/${jBeta.items[0].resultId}`)).body;
  assert.match(rBeta.output, /grok-5-beta\|xhigh/);

  const jSuffixed = await settled((await api("/api/jobs", { modelIds: [mSuffixed.id], testIds: ["banana-coffee"], benchmarkVersion: V3_VERSION })).body.id);
  assert.equal(jSuffixed.status, "complete");
  const rSuffixed = (await api(`/api/results/${jSuffixed.items[0].resultId}`)).body;
  assert.match(rSuffixed.output, /grok-5-xhigh\|omitted/);

  // 5) Unavailable grok-5 surfaces exact Grok CLI error clearly (no OpenRouter fallback)
  const jErr = await settled((await api("/api/jobs", { modelIds: [mGrok5.id], testIds: ["drone-nyc"], benchmarkVersion: V3_VERSION })).body.id);
  assert.equal(jErr.status, "error");
  assert.match(jErr.items[0].error, /Cannot use this model: grok-5/);
});
