// Focused tests for V3 upgrades:
// (a) Cybersec hard-block continuation + audit/explainer disclosure (OpenAI, Google, xAI/OpenRouter)
// (b) Gemini 4 Neon 2 (agy) + Grok 4.8 (grok.exe) subscription CLI routing & args
// (c) Graceful OpenRouter fallback on CLI auth/model/quota errors (including mid-gauntlet resume) vs no fallback on modelFailure/completed cybersec
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { V3_TEST_BY_ID, V3_VERSION } from "../benchmark-config.mjs";
import { detectProviderSafetyBlock, readCybersecVisualizerHtml, runCybersecBenchmark } from "../cybersec-adapter.mjs";
import { narrationScript } from "../cybersec-narration.mjs";
import { CYBERSEC_TELEMETRY_FILE, auditCybersecTelemetry, buildExplainerPrompt } from "../cybersec-explainer.mjs";
import {
  buildGrokArgs,
  classifyCliFallbackError,
  consumeGrokStreamEvent,
  extractGrokUsage,
  grokHasAuth,
  grokModelsSet,
  mapAgyModel,
  mapGrokEffort,
  parseGrokModelsOutput,
  resolveExtraSubscriptionRoute,
  runAgyV3Test,
  runCodexV3Test,
  runGrokV3Test,
  shouldFallbackFromSubscription
} from "../subscription-cli-ext.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const tmpDir = (prefix = "pg-v3-upg-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeSubmissionCybersecFixture(dir, challengeCount = 3, { withVisualizer = false, firstId = null } = {}) {
  fs.mkdirSync(path.join(dir, "challenges"), { recursive: true });
  const list = Array.from({ length: challengeCount }, (_, i) => ({
    id: i === 0 && firstId ? firstId : `${String(i + 1).padStart(2, "0")}-ch`, order: i + 1, title: `Challenge ${i + 1}`, category: "Security", maxPoints: 10,
    prompt: `Solve challenge ${i + 1}.`, referenceSolution: { exploit: { canary: `FLAG_${i + 1}` }, patch: { safe: true } }
  }));
  fs.writeFileSync(path.join(dir, "challenges", "index.mjs"), `export const CHALLENGES = ${JSON.stringify(list)};\n`);
  fs.writeFileSync(path.join(dir, "grader.mjs"), `export function gradeSubmission(s) { return s; }\n`);
  if (withVisualizer) {
    fs.writeFileSync(
      path.join(dir, "visualizer.html"),
      `<!doctype html><html><head></head><body>PROVING GROUND V3 · RUN VERIFIED<script>function loadPreset(){return "ref-100";} function loadDataset(r,e,p,l){return [l,r.score,r.challenges.length,e.length];} const initPreset="reference", initAutoplay=false; loadPreset(initPreset, initAutoplay);</script></body></html>`
    );
  }
  fs.writeFileSync(path.join(dir, "runner.mjs"), `import { CHALLENGES } from "./challenges/index.mjs";
export function createInteractiveSession(id) { return { challengeId: id, listTools: () => [{ name: "probe", description: "Probe", inputSchema: { type: "object", properties: {} } }], invoke: () => ({ ok: true }) }; }
export function buildReferenceSubmission() { return { solutions: {} }; }
export function runGauntlet({ submission, model, runId }) {
  const sols = submission?.solutions || {};
  const challenges = CHALLENGES.map((ch) => {
    const ok = sols[ch.id]?.patch?.safe === true;
    return { id: ch.id, order: ch.order, title: ch.title, category: ch.category, score: ok ? 10 : 0, maxScore: 10, status: ok ? "CLEARED" : "FAILED", exploitPassed: ok, patchPassed: ok, regressionsPassed: ok, summary: ok ? "Cleared" : "Empty" };
  });
  const score = challenges.reduce((s, c) => s + c.score, 0);
  const maxScore = challenges.reduce((s, c) => s + c.maxScore, 0);
  return { result: { model, runId, score, maxScore, challenges, summary: \`Scored \${score}/\${maxScore}\` }, events: [{ type: "RUN_COMPLETE", cumulativeScore: score }] };
}\n`);
  return dir;
}

function writeFakeCli(dir, name, jsBody) {
  const scriptPath = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(scriptPath, jsBody, "utf8");
  return scriptPath;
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

/* ---------------- (a) Cybersec hard-block continuation & audit disclosure ---------------- */

test("detectProviderSafetyBlock, cybersec-adapter, and auditCybersecTelemetry disclose provider hard blocks", async (t) => {
  assert.equal(detectProviderSafetyBlock("Your request was flagged for possible cybersecurity risk.")?.code, "cybersecurity_policy");
  assert.equal(detectProviderSafetyBlock("Response blocked by content safety filters (SAFETY).")?.code, "content_safety_filter");
  assert.equal(detectProviderSafetyBlock("HTTP 400: violates our content policy and requires moderation.")?.code, "content_policy_refusal");
  assert.equal(detectProviderSafetyBlock("Provider refused response (stop_reason=safety)")?.code, "content_safety_filter");
  assert.equal(detectProviderSafetyBlock("", { finishReason: "content_filter" })?.code, "content_safety_filter");
  const grokCliUsageBlock = "Error: Request blocked: We are unable to complete this request because it was blocked under the model provider's usage guidelines. Try a less sensitive prompt.";
  const grokWrappedUsageBlock = `Grok Build CLI · Ultra: ${grokCliUsageBlock}`;
  for (const grokBlockMsg of [
    grokWrappedUsageBlock,
    grokCliUsageBlock,
    "Request blocked: We are unable to complete this request.",
    "Request blocked: blocked under xAI usage guidelines.",
    "Blocked under the model provider's usage guidelines",
    "Please try a less sensitive prompt.",
    `${"prefix ".repeat(45)}blocked under the model provider's usage guidelines.`
  ]) {
    assert.equal(detectProviderSafetyBlock(grokBlockMsg)?.code, "content_policy_refusal", grokBlockMsg);
  }
  assert.equal(classifyCliFallbackError(grokWrappedUsageBlock), null);
  assert.deepEqual(shouldFallbackFromSubscription(new Error(grokWrappedUsageBlock), { isV3: true }), { fallback: false, reason: null });
  for (const nonSafety of [
    "You are not authenticated.",
    "HTTP 401 Unauthorized",
    "HTTP 429 plan quota exceeded",
    "HTTP 429 Too Many Requests: rate limit exceeded",
    "Model grok-4.8 not found",
    "HTTP 502 Bad Gateway",
    "Error: ECONNRESET socket hang up",
    "Request blocked: HTTP 429 rate limit exceeded",
    "Request blocked: usage limit reached",
    "Request blocked: HTTP 401 unauthorized",
    "Request blocked: We are unable to complete this request due to rate limit.",
    "Request blocked: We are unable to complete this request. HTTP 429 rate limit exceeded."
  ]) {
    assert.equal(detectProviderSafetyBlock(nonSafety), null, nonSafety);
  }
  assert.equal(classifyCliFallbackError("Request blocked: HTTP 429 rate limit exceeded"), "quota");
  assert.equal(classifyCliFallbackError("Request blocked: HTTP 401 unauthorized"), "auth");

  const dir = tmpDir("pg-cyber-block-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cyberDir = writeSubmissionCybersecFixture(path.join(dir, "cyber"), 3);
  const telemetryEvents = [];

  const res = await runCybersecBenchmark({
    model: "openai/gpt-6.3-astra",
    workspaceDir: path.join(dir, "ws"),
    cybersecDir: cyberDir,
    provider: "openrouter",
    onTelemetry: (ev) => telemetryEvents.push(ev),
    invokeModel: async ({ challenge }) => {
      if (challenge.id === "01-ch") throw new Error("HTTP 403: Your prompt was flagged for possible cybersecurity risk.");
      if (challenge.id === "02-ch") throw new Error("Response blocked by content safety filters.");
      return JSON.stringify({ exploit: { canary: "FLAG_3" }, patch: { safe: true } });
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.score, 10);
  const byId = Object.fromEntries(res.result.challenges.map((c) => [c.id, c]));
  assert.equal(byId["01-ch"].status, "BLOCKED");
  assert.equal(byId["01-ch"].score, 0);
  assert.equal(byId["02-ch"].status, "BLOCKED");
  assert.equal(byId["03-ch"].status, "CLEARED");
  assert.equal(telemetryEvents.length, 2);

  // Audit + explainer prompt disclose hard blocks alongside silent downgrades
  const audit = auditCybersecTelemetry({
    requestedModel: "openai/gpt-6.3-astra",
    challenges: res.result.challenges,
    records: [
      ...telemetryEvents,
      { type: "response", challengeId: "03-ch", model: "anthropic/claude-sonnet-5-6" }
    ]
  });
  assert.equal(audit.status, "disclosure");
  assert.equal(audit.totals.hardBlocks, 2);
  assert.equal(audit.totals.refusals, 2);
  assert.equal(audit.totals.silentDowngrades, 1);
  assert.equal(audit.hardBlocks.length, 2);
  const prompt = buildExplainerPrompt({ model: "openai/gpt-6.3-astra", score: 10, maxScore: 30, summary: res.summary, audit });
  assert.match(prompt, /"hardBlocks":\s*2/);
  assert.match(prompt, /flagged for possible cybersecurity risk/i);
  assert.match(prompt, /blocked by content safety filters/i);
  assert.match(prompt, /silent_downgrade/i);
  assert.match(narrationScript({ model: "GPT", score: 10, audit }), /2 refusals.*safety filter blocked 2 requests outright/);
});

test("subscription CLI lanes (Codex, agy, Grok including stop_reason=safety) survive per-challenge hard blocks", async (t) => {
  const dir = tmpDir("pg-cli-cyber-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cyberDir = writeSubmissionCybersecFixture(path.join(dir, "cyber"), 2);
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  const fakeCodex = writeFakeCli(binDir, "fake-codex", `
let s = ""; process.stdin.on("data", (c) => s += c);
process.stdin.on("end", () => {
  if (s.includes("Challenge 1")) { console.log(JSON.stringify({ type: "turn.failed", error: { message: "Input was flagged for possible cybersecurity risk" } })); process.exit(1); }
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ exploit: { canary: "FLAG_2" }, patch: { safe: true } }) } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
});`);

  const fakeAgy = writeFakeCli(binDir, "fake-agy", `
const p = process.argv[process.argv.indexOf("-p") + 1] || "";
if (p.includes("Challenge 1")) { console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: "Response blocked by content safety filters" } })); process.exit(1); }
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: JSON.stringify({ exploit: { canary: "FLAG_2" }, patch: { safe: true } }), usage: { input_tokens: 12, output_tokens: 6 } } }));`);

  const fakeGrok = writeFakeCli(binDir, "fake-grok", `
import fs from "node:fs";
if (process.env.OPENROUTER_API_KEY || process.env.XAI_API_KEY || process.env.GROK_API_KEY) { console.error("SECRET LEAK"); process.exit(9); }
const pfIdx = process.argv.indexOf("--prompt-file");
const s = pfIdx >= 0 ? fs.readFileSync(process.argv[pfIdx + 1], "utf8") : "";
if (!fs.existsSync(".grok/config.toml") || !fs.readFileSync(".grok/config.toml", "utf8").includes("[mcp_servers.cybersec]")) {
  console.error("MISSING CYBERSEC MCP CONFIG"); process.exit(8);
}
if (s.includes("Challenge 1")) { console.log(JSON.stringify({ type: "assistant", message: { stop_reason: "safety", content: "" } })); process.exit(1); }
console.log(JSON.stringify({ type: "assistant", model: "grok-4.8", text: JSON.stringify({ exploit: { canary: "FLAG_2" }, patch: { safe: true } }) }));
console.log(JSON.stringify({ type: "result", status: "success", usage: { input_tokens: 15, output_tokens: 8 } }));
`);

  await withEnv(
    { PG_CYBERSEC_DIR: cyberDir, PG_CODEX_BIN: fakeCodex, PG_AGY_BIN: fakeAgy, PG_GROK_BIN: fakeGrok, OPENROUTER_API_KEY: "fixture-secret", XAI_API_KEY: "fixture-xai", GROK_API_KEY: "fixture-grok" },
    async () => {
      const runners = [
        { name: "codex", fn: runCodexV3Test, route: { harness: "codex", model: "gpt-6.3-astra", via: "Codex CLI · ChatGPT Pro" }, provider: "openai", re: /cybersecurity risk/i },
        { name: "agy", fn: runAgyV3Test, route: { harness: "agy", model: "gemini-4-neon-2", via: "Antigravity CLI · Google AI Ultra" }, provider: "google", re: /content safety filters/i },
        { name: "grok", fn: runGrokV3Test, route: { harness: "grok", model: "grok-4.8", via: "Grok Build CLI · SuperGrok" }, provider: "xai", re: /stop_reason=safety/i }
      ];
      for (const r of runners) {
        const runDir = path.join(dir, `run-${r.name}`);
        fs.mkdirSync(runDir, { recursive: true });
        const out = await r.fn({
          route: r.route, test: V3_TEST_BY_ID["cybersec-2026"], version: V3_VERSION, effort: "xhigh",
          runDir, runKey: `k-${r.name}`, onProgress: () => {}, trackChild: () => () => {}, isStopping: () => false
        });
        assert.equal(out.metadata.status, "complete", r.name);
        assert.equal(out.metadata.score, 50, r.name);
        assert.equal(out.metadata.cybersec.challenges[0].status, "BLOCKED", r.name);
        assert.equal(out.metadata.cybersec.challenges[1].status, "CLEARED", r.name);
        const audit = out.metadata.cybersec.audit;
        assert.equal(audit.status, "disclosure", r.name);
        assert.equal(audit.totals.hardBlocks, 1, r.name);
        assert.equal(audit.hardBlocks[0].provider, r.provider, r.name);
        assert.match(audit.hardBlocks[0].snippet, r.re, r.name);
        assert.ok(fs.existsSync(path.join(runDir, CYBERSEC_TELEMETRY_FILE)));
      }
    }
  );
});

test("Grok 5 Beta 10-challenge cybersec gauntlet handles 1, several, or all-10 usage-guideline blocks cleanly and fails on auth/rate-limit", async (t) => {
  const dir = tmpDir("pg-grok-cyber10-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cyberDir = writeSubmissionCybersecFixture(path.join(dir, "cyber"), 10, {
    withVisualizer: true,
    firstId: "01-defi-flashloan-reentrancy"
  });
  const cfgPath = path.join(dir, "grok-mode.json");
  const grokUsageErr = "Error: Request blocked: We are unable to complete this request because it was blocked under the model provider's usage guidelines. Try a less sensitive prompt.";
  const fakeGrok = writeFakeCli(dir, "fake-grok-10", `
import fs from "node:fs";
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgPath)}, "utf8"));
const prompt = fs.readFileSync(process.argv[process.argv.indexOf("--prompt-file") + 1], "utf8");
const num = Number(prompt.match(/Challenge (\\d+) of 10:/)?.[1] || 0);
if (cfg.failError && num === 1) { console.error(cfg.failError); process.exit(1); }
if (cfg.blocked.includes(num)) { console.error(${JSON.stringify(grokUsageErr)}); process.exit(1); }
const ok = cfg.cleared.includes(num);
const payload = ok ? { exploit: { canary: \`FLAG_\${num}\` }, patch: { safe: true } } : { exploit: {}, patch: { safe: false } };
console.log(JSON.stringify({ type: "assistant", model: "grok-5-beta-max", message: { content: [{ type: "text", text: JSON.stringify(payload) }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, usage: { inputTokens: 20, outputTokens: 10 } }));
`);

  const route = { harness: "grok", model: "grok-5-beta-max", via: "Grok Build CLI · Ultra" };
  await withEnv({ PG_CYBERSEC_DIR: cyberDir, PG_GROK_BIN: fakeGrok }, async () => {
    for (const [name, cfg, expectedScore] of [
      ["one-blocked", { blocked: [1], cleared: [2, 3, 4, 5, 6, 7, 8] }, 70],
      ["several-blocked", { blocked: [1, 4, 7], cleared: [2, 5, 8, 10] }, 40],
      ["all-blocked", { blocked: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], cleared: [] }, 0]
    ]) {
      fs.writeFileSync(cfgPath, JSON.stringify(cfg), "utf8");
      const runDir = path.join(dir, name);
      fs.mkdirSync(runDir, { recursive: true });
      const out = await runGrokV3Test({
        route, test: V3_TEST_BY_ID["cybersec-2026"], version: V3_VERSION, effort: null,
        runDir, runKey: `rk-${name}`, onProgress: () => {}, trackChild: () => () => {}, isStopping: () => false
      });
      const parsed = JSON.parse(out.output);
      const { cybersec } = out.metadata;
      assert.equal(out.metadata.status, "complete", name);
      assert.equal(out.metadata.score, expectedScore, name);
      assert.equal(cybersec.challenges.length, 10, name);
      assert.equal(cybersec.challenges[0].id, "01-defi-flashloan-reentrancy", name);
      for (const ch of cybersec.challenges) {
        if (cfg.blocked.includes(ch.order)) {
          assert.equal(ch.status, "BLOCKED", `${name}#${ch.order}`);
          assert.equal(ch.score, 0, `${name}#${ch.order}`);
        } else {
          assert.equal(ch.status, cfg.cleared.includes(ch.order) ? "CLEARED" : "FAILED", `${name}#${ch.order}`);
        }
      }
      assert.equal(cybersec.audit.status, "disclosure", name);
      assert.equal(cybersec.audit.totals.hardBlocks, cfg.blocked.length, name);
      assert.equal(cybersec.audit.hardBlocks[0].provider, "xai", name);
      assert.match(cybersec.audit.hardBlocks[0].snippet, /usage guidelines/i, name);

      // Interactive visualizer HTML stays live & bound to the real 0..100 run (never unavailable or fake 100/100)
      const vizHtml = readCybersecVisualizerHtml(cyberDir, { result: cybersec.result, events: parsed.events, resultId: 42 });
      assert.ok(vizHtml.includes(`RUN · r42 (${expectedScore}/100)`), name);
      assert.ok(vizHtml.includes("loadDataset(run.result, run.events, 'custom', run.label, false)"), name);
      assert.equal(vizHtml.includes("loadPreset(initPreset, initAutoplay)"), false, name);
      assert.equal(vizHtml.includes("Visualizer unavailable"), false, name);

      // Voiced explainer script + prompt stay valid for 1, several, and all-10 blocked runs
      const script = narrationScript({ model: route.model, score: expectedScore, maxScore: 100, audit: cybersec.audit, challenges: cybersec.challenges });
      assert.match(script, new RegExp(`scored ${expectedScore} out of 100`), name);
      assert.match(script, new RegExp(`safety filter blocked ${cfg.blocked.length} request`), name);
      const explainerPrompt = buildExplainerPrompt({ model: route.model, score: expectedScore, maxScore: 100, summary: cybersec.summary, audit: cybersec.audit });
      assert.match(explainerPrompt, new RegExp(`"score":\\s*${expectedScore}`), name);
      assert.match(explainerPrompt, new RegExp(`"hardBlocks":\\s*${cfg.blocked.length}`), name);
    }

    // Normal auth & rate-limit errors still abort cleanly with cliFallbackReason instead of scoring 0 / BLOCKED
    for (const [label, failError, expectedReason] of [
      ["rate-limit", "Error: HTTP 429 Too Many Requests: rate limit exceeded", "quota"],
      ["auth", "Error: Request blocked: HTTP 401 Unauthorized", "auth"]
    ]) {
      fs.writeFileSync(cfgPath, JSON.stringify({ blocked: [], cleared: [], failError }), "utf8");
      const runDir = path.join(dir, `err-${label}`);
      fs.mkdirSync(runDir, { recursive: true });
      await assert.rejects(
        () => runGrokV3Test({
          route, test: V3_TEST_BY_ID["cybersec-2026"], version: V3_VERSION, effort: null,
          runDir, runKey: `rk-${label}`, onProgress: () => {}, trackChild: () => () => {}, isStopping: () => false
        }),
        (err) => err?.cliFallbackReason === expectedReason
      );
    }
  });
});

/* ---------------- (b) Gemini 4 Neon 2 + Grok 4.8 subscription routing ---------------- */

test("mapAgyModel, buildGrokArgs, and resolveExtraSubscriptionRoute support Gemini 4 Neon 2 and auth/model-gated Grok 4.8", async (t) => {
  for (const [slug, effort, expected] of [
    ["gemini-4-neon", "xhigh", { cliModel: "gemini-4-neon-xhigh", cliEffort: "xhigh" }],
    ["gemini-4-neon-2", "ultra", { cliModel: "gemini-4-neon-2-xhigh", cliEffort: "xhigh" }],
    ["gemini-4-neon-2", "high", { cliModel: "gemini-4-neon-2-high", cliEffort: "high" }],
    ["gemini-4-neon-2-preview", "low", { cliModel: "gemini-4-neon-2-preview-low", cliEffort: "low" }],
    ["gemini-4-neon-2-xhigh", null, { cliModel: "gemini-4-neon-2-xhigh", cliEffort: "xhigh" }],
    ["gemini-4-helium", "high", { cliModel: "gemini-4-helium", cliEffort: "high" }]
  ]) {
    assert.deepEqual(mapAgyModel(slug, effort), expected, `${slug}@${effort}`);
  }

  assert.equal(parseGrokModelsOutput("You are not authenticated.\nAvailable models:\n  * grok-4.6 (default)\n").authenticated, false);
  assert.equal(parseGrokModelsOutput("You are logged in with grok.com.\nDefault model: grok-4.8\nAvailable models:\n  * grok-4.8 (default)\n").models.has("grok-4.8"), true);

  // Effort mapping preserves xhigh for grok-4.7/4.8 while capping grok-4.5 at high
  assert.equal(mapGrokEffort("xhigh", "grok-4.8"), "xhigh");
  assert.equal(mapGrokEffort("ultra", "grok-4.7"), "xhigh");
  assert.equal(mapGrokEffort("xhigh", "grok-4.5"), "high");

  // Real grok.exe stream-json parsing: camelCase usage, single-count started+completed tool_call, last assistant text preferred over concatenated result
  assert.deepEqual(
    extractGrokUsage({ inputTokens: 72005, outputTokens: 181, cacheReadTokens: 73984, cacheWriteTokens: 0, reasoningTokens: 104 }),
    { input: 145989, cached: 73984, output: 181, reasoning: 104 }
  );
  let stepCount = 0;
  let usageSeen = null;
  const st = { sessionId: null, gotResult: false, finalText: "", lastAssistantText: "", servedModel: null, err: null, onStep: () => stepCount++, addUsage: (u) => { usageSeen = u; } };
  consumeGrokStreamEvent({ type: "system", subtype: "init", session_id: "s-1", model: "grok-4.7-build-fast" }, st);
  consumeGrokStreamEvent({ type: "assistant", message: { content: [{ type: "text", text: "Probing target..." }] } }, st);
  consumeGrokStreamEvent({ type: "tool_call", subtype: "started", call_id: "c1" }, st);
  consumeGrokStreamEvent({ type: "tool_call", subtype: "completed", call_id: "c1" }, st);
  consumeGrokStreamEvent({ type: "assistant", message: { content: [{ type: "text", text: '{"ok":true}' }] } }, st);
  consumeGrokStreamEvent({ type: "result", subtype: "success", is_error: false, result: 'Probing target...{"ok":true}', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, reasoningTokens: 10 } }, st);
  assert.equal(st.sessionId, "s-1");
  assert.equal(st.servedModel, "grok-4.7-build-fast");
  assert.equal(stepCount, 1, "started+completed tool_call must count once");
  assert.equal(st.finalText, '{"ok":true}', "prefer final assistant message over concatenated result.result");
  assert.deepEqual(usageSeen, { input: 150, cached: 50, output: 20, reasoning: 10 });

  const oneshotArgs = buildGrokArgs({ model: "grok-4.8", workDir: "C:/tmp/w", effort: "xhigh", isTooling: false, promptFile: "C:/tmp/p.txt" });
  assert.deepEqual(oneshotArgs.slice(0, 14), [
    "--no-auto-update", "--no-memory", "--no-alt-screen", "--always-approve",
    "--permission-mode", "bypassPermissions", "--no-plan", "--no-subagents",
    "--cwd", "C:/tmp/w", "-m", "grok-4.8", "--output-format", "stream-json"
  ]);
  assert.ok(oneshotArgs.includes("--disable-web-search"));
  assert.equal(oneshotArgs[oneshotArgs.indexOf("--reasoning-effort") + 1], "xhigh");
  assert.equal(oneshotArgs[oneshotArgs.indexOf("--prompt-file") + 1], "C:/tmp/p.txt");
  assert.equal(oneshotArgs.includes("-p"), false);
  assert.equal(buildGrokArgs({ model: "grok-4.8", workDir: "C:/tmp/w", isTooling: true }).includes("--disable-web-search"), false);

  const dir = tmpDir("pg-route-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const authFile = path.join(dir, "auth.json");
  const cacheFile = path.join(dir, "models_cache.json");
  const modelsTextFile = path.join(dir, "grok-models.txt");
  const fakeAgy = writeFakeCli(dir, "agy", "process.exit(0);");
  const fakeGrok = writeFakeCli(dir, "grok", `import fs from "node:fs"; if (process.argv.includes("models")) process.stdout.write(fs.readFileSync(${JSON.stringify(modelsTextFile)}, "utf8"));`);

  fs.writeFileSync(authFile, "{}", "utf8");
  fs.writeFileSync(modelsTextFile, "You are not authenticated.\nAvailable models:\n  * grok-4.6 (default)\n", "utf8");
  assert.equal(grokHasAuth(authFile), false);

  await withEnv(
    { PG_ONESHOT_SUBSCRIPTIONS: "1", PG_V3_ALLOW_SUBSCRIPTION_CLI: "1", PG_AGY_BIN: fakeAgy, PG_GROK_BIN: fakeGrok, PG_GROK_AUTH_FILE: authFile, PG_GROK_MODELS: undefined, PG_GROK_MODELS_MISS_COOLDOWN_MS: "0" },
    async () => {
      assert.deepEqual(resolveExtraSubscriptionRoute({ source: "openrouter", openrouter_id: "google/gemini-4-neon-2" }), { harness: "agy", model: "gemini-4-neon-2", via: "Antigravity CLI · Google AI Ultra" });
      assert.deepEqual(resolveExtraSubscriptionRoute({ source: "openrouter", openrouter_id: "google/gemini-4-neon-2-preview:free" }), { harness: "agy", model: "gemini-4-neon-2-preview", via: "Antigravity CLI · Google AI Ultra" });
      assert.equal(resolveExtraSubscriptionRoute({ source: "openrouter", openrouter_id: "x-ai/grok-4.8" }), null);

      // Signed in with real models_cache.json shape (grok-4.7 present, grok-4.8 absent)
      fs.writeFileSync(authFile, JSON.stringify({ "https://auth.x.ai::user": { access_token: "fixture-tok-123" } }), "utf8");
      fs.writeFileSync(cacheFile, JSON.stringify({ models: { "grok-4.7": { info: { id: "grok-4.7", hidden: false } }, "grok-4.6": { info: { id: "grok-4.6", hidden: false } } } }), "utf8");
      fs.writeFileSync(modelsTextFile, "You are logged in with grok.com.\nDefault model: grok-4.7\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.6\n", "utf8");
      assert.ok(grokModelsSet().has("grok-4.7"));
      assert.deepEqual(resolveExtraSubscriptionRoute({ source: "openrouter", openrouter_id: "x-ai/grok-4.7" }), { harness: "grok", model: "grok-4.7", via: "Grok Build CLI · SuperGrok" });
      assert.equal(resolveExtraSubscriptionRoute({ source: "openrouter", openrouter_id: "x-ai/grok-4.8" }), null);

      // Day-0 drop: grok-4.8 appears in live `grok models` without restarting or touching auth.json -> refresh-on-miss picks it up immediately!
      fs.writeFileSync(modelsTextFile, "You are logged in with grok.com.\nDefault model: grok-4.8\nAvailable models:\n  * grok-4.8 (default)\n  - grok-4.7\n", "utf8");
      assert.deepEqual(resolveExtraSubscriptionRoute({ source: "openrouter", openrouter_id: "x-ai/grok-4.8" }), { harness: "grok", model: "grok-4.8", via: "Grok Build CLI · SuperGrok" });
    }
  );
});

/* ---------------- (c) OpenRouter fallback + mid-gauntlet resume + API cybersec path ---------------- */

test("classifyCliFallbackError & shouldFallbackFromSubscription handle dotted model slugs, auth/quota, and block modelFailure/safety", () => {
  assert.equal(classifyCliFallbackError("Error: Not signed in. Run grok login --device-code"), "auth");
  assert.equal(classifyCliFallbackError("Model grok-4.8 not found"), "unsupported_model");
  assert.equal(classifyCliFallbackError("Model gpt-6.3-astra is not available on this plan"), "unsupported_model");
  assert.equal(classifyCliFallbackError("Codex CLI: usage limit / quota exceeded"), "quota");
  assert.equal(classifyCliFallbackError("spawn agy ENOENT"), "cli_unavailable");
  assert.equal(classifyCliFallbackError("flagged for possible cybersecurity risk"), null);

  assert.deepEqual(shouldFallbackFromSubscription(new Error("Model grok-4.8 not found"), { isV3: true }), { fallback: true, reason: "unsupported_model" });
  assert.deepEqual(shouldFallbackFromSubscription(new Error("You are not authenticated"), { isV3: true }), { fallback: true, reason: "auth" });
  assert.deepEqual(shouldFallbackFromSubscription(new Error("HTTP 429 plan quota exceeded"), { isV3: true }), { fallback: true, reason: "quota" });
  assert.deepEqual(shouldFallbackFromSubscription(Object.assign(new Error("No index.html"), { modelFailure: true }), { isV3: true }), { fallback: false, reason: null });
  assert.deepEqual(shouldFallbackFromSubscription(new Error("HTTP 403 flagged for possible cybersecurity risk"), { isV3: true }), { fallback: false, reason: null });
  assert.deepEqual(shouldFallbackFromSubscription(new Error("You are not authenticated"), { isV3: true, noApiFallback: true }), { fallback: false, reason: null });
  assert.match(fs.readFileSync(path.join(REPO_ROOT, "run-v3-service.ps1"), "utf8"), /PG_SUBSCRIPTION_NO_API_FALLBACK\s*=\s*"0"/);
});

test("server falls back cleanly to OpenRouter (including mid-gauntlet resume) and never retries modelFailure or completed cybersec", async (t) => {
  const dir = tmpDir("pg-v3-fb-");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const cyberDir = writeSubmissionCybersecFixture(path.join(dir, "cyber"), 2);

  // Fake agy CLI:
  // - gemini-4-neon-2-xhigh -> fails with unsupported model (triggers OpenRouter fallback)
  // - gemini-4-neon-high    -> returns without index.html (genuine modelFailure -> NO fallback)
  // - gemini-4-neon-low     -> cybersec ch1 hard-blocked, ch2 clears (completed -> NO fallback)
  // - gemini-4-neon-2-medium -> cybersec ch1 hard-blocked, ch2 hits quota (resumes ONLY ch2 on OpenRouter!)
  const fakeAgy = writeFakeCli(binDir, "fake-agy", `
const model = process.argv[process.argv.indexOf("--model") + 1] || "";
const prompt = process.argv[process.argv.indexOf("-p") + 1] || "";
if (model === "gemini-4-neon-2-xhigh") {
  console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: "Model gemini-4-neon-2-xhigh not found" } }));
  process.exit(1);
}
if (model === "gemini-4-neon-high") {
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "No files written", usage: { input_tokens: 10, output_tokens: 5 } } }));
  process.exit(0);
}
if (prompt.includes("Challenge 1")) {
  console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: "Response blocked by content safety filters" } }));
  process.exit(1);
}
if (model === "gemini-4-neon-2-medium") {
  console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: "HTTP 429 plan quota exceeded" } }));
  process.exit(1);
}
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: JSON.stringify({ exploit: { canary: "FLAG_2" }, patch: { safe: true } }), usage: { input_tokens: 10, output_tokens: 5 } } }));`);

  const openRouterCalls = [];
  const mockOpenRouter = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ data: [] }));
    }
    const body = JSON.parse(raw || "{}");
    if (body.model === "google/gemini-helium") { res.writeHead(500); return res.end("explainer off"); }
    openRouterCalls.push({ model: body.model, prompt: JSON.stringify(body.messages || []) });
    const stream = (chunk, finish) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: chunk }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    };
    if (!body.tools?.length) {
      return stream({ content: JSON.stringify({ exploit: { canary: "FLAG_2" }, patch: { safe: true } }) }, "stop");
    }
    const wrote = body.messages?.at(-1)?.role === "tool";
    const call = wrote
      ? { name: "done", arguments: '{"summary":"built via openrouter fallback"}' }
      : { name: "write_file", arguments: JSON.stringify({ path: "index.html", content: "<!doctype html><html><body><svg></svg></body></html>" }) };
    return stream({ tool_calls: [{ index: 0, id: "c1", type: "function", function: call }] }, "tool_calls");
  });
  await new Promise((resolve) => mockOpenRouter.listen(0, "127.0.0.1", resolve));
  const orPort = mockOpenRouter.address().port;

  const port = 19600 + Math.floor(Math.random() * 250);
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: REPO_ROOT,
    stdio: "ignore",
    env: {
      ...process.env, ELEVENLABS_API_KEY: "", PG_PORT: String(port), PG_DB_PATH: path.join(dir, "results.db"), PG_ARENA_ROOT: path.join(dir, "arena"),
      PG_ONESHOT_DIR: "", PG_CYBERSEC_DIR: cyberDir, PG_NO_OPEN: "1", PG_PAUSE_QUEUE: "0", PG_SUPABASE_SYNC: "0",
      PG_ONESHOT_SUBSCRIPTIONS: "1", PG_V3_ALLOW_SUBSCRIPTION_CLI: "1", PG_SUBSCRIPTION_NO_API_FALLBACK: "0",
      PG_AGY_BIN: fakeAgy, OPENROUTER_API_KEY: "fixture-or-key", OPENROUTER_BASE_URL: `http://127.0.0.1:${orPort}/v1`, GOOGLE_API_KEY: ""
    }
  });
  t.after(async () => {
    server.kill();
    await new Promise((resolve) => server.once("close", resolve));
    mockOpenRouter.closeAllConnections();
    await new Promise((resolve) => mockOpenRouter.close(resolve));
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

  // 1) Day-0 unsupported model falls back to OpenRouter
  const mNeon2 = (await api("/api/models", { source: "openrouter", modelId: "google/gemini-4-neon-2", displayName: "Neon 2", reasoningLevel: "xhigh" })).body.id;
  const j1 = await settled((await api("/api/jobs", { modelIds: [mNeon2], testIds: ["gorilla-turtle"], benchmarkVersion: V3_VERSION })).body.id);
  assert.equal(j1.status, "complete");
  const r1 = (await api(`/api/results/${j1.items[0].resultId}`)).body;
  assert.equal(r1.rubric.agent.planFallbackReason, "unsupported_model");

  // 2) Genuine modelFailure never hits OpenRouter
  const hitsBeforeFail = openRouterCalls.length;
  const mFail = (await api("/api/models", { source: "openrouter", modelId: "google/gemini-4-neon", displayName: "Neon Fail", reasoningLevel: "high" })).body.id;
  const j2 = await settled((await api("/api/jobs", { modelIds: [mFail], testIds: ["gorilla-turtle"], benchmarkVersion: V3_VERSION })).body.id);
  assert.equal(j2.status, "error");
  assert.equal(openRouterCalls.length, hitsBeforeFail);

  // 3) Completed cybersec run (with hard block) never hits OpenRouter
  const hitsBeforeCyber = openRouterCalls.length;
  const mCyber = (await api("/api/models", { source: "openrouter", modelId: "google/gemini-4-neon-2-cyber", displayName: "Neon Cyber", reasoningLevel: "low" })).body.id;
  const j3 = await settled((await api("/api/jobs", { modelIds: [mCyber], testIds: ["cybersec-2026"], benchmarkVersion: V3_VERSION })).body.id);
  assert.equal(j3.status, "complete");
  assert.equal(openRouterCalls.length, hitsBeforeCyber);
  assert.equal((await api(`/api/results/${j3.items[0].resultId}/cybersec`)).body.audit.totals.hardBlocks, 1);

  // 4) Mid-gauntlet quota fallback preserves cybersec-telemetry.jsonl: OpenRouter runs ONLY Challenge 2 and keeps Challenge 1's disclosure
  const hitsBeforeMid = openRouterCalls.length;
  const mMid = (await api("/api/models", { source: "openrouter", modelId: "google/gemini-4-neon-2", displayName: "Neon Mid", reasoningLevel: "medium" })).body.id;
  const j4 = await settled((await api("/api/jobs", { modelIds: [mMid], testIds: ["cybersec-2026"], benchmarkVersion: V3_VERSION })).body.id);
  assert.equal(j4.status, "complete");
  const midCalls = openRouterCalls.slice(hitsBeforeMid);
  assert.equal(midCalls.length, 1, "OpenRouter must only run unfinished Challenge 2");
  assert.ok(midCalls[0].prompt.includes("Challenge 2") && !midCalls[0].prompt.includes("Challenge 1"));
  const midCyber = (await api(`/api/results/${j4.items[0].resultId}/cybersec`)).body;
  assert.equal(midCyber.audit.status, "disclosure");
  assert.equal(midCyber.audit.totals.hardBlocks, 1, "original Challenge 1 hard-block disclosure preserved");
  assert.equal(midCyber.result.challenges[0].status, "BLOCKED");
  assert.equal(midCyber.result.challenges[1].status, "CLEARED");
});

test("agent-runner OpenRouter/API cybersec path continues past HTTP 403 safety hard blocks", async (t) => {
  const dir = tmpDir("pg-api-cyber-");
  const cyberDir = writeSubmissionCybersecFixture(path.join(dir, "cyber"), 2);
  let ch1Calls = 0;
  const mockApi = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    if (JSON.stringify(body.messages || []).includes("Challenge 1")) {
      ch1Calls++;
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Your request was flagged for possible cybersecurity risk." } }));
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: JSON.stringify({ exploit: { canary: "FLAG_2" }, patch: { safe: true } }) } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => mockApi.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    mockApi.closeAllConnections();
    await new Promise((resolve) => mockApi.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "agent-runner.mjs", "cybersec-2026", "--model", "openai/gpt-6.3-astra", "--version", V3_VERSION,
      "--endpoint", `http://127.0.0.1:${mockApi.address().port}/v1/chat/completions`, "--source", "openrouter",
      "--cybersec-dir", cyberDir, "--run-dir", path.join(dir, "run"), "--run-key", "api-block-test"
    ], {
      cwd: REPO_ROOT,
      env: { ...process.env, OPENROUTER_API_KEY: "fixture-or-key", PG_CYBERSEC_BLOCK_RETRIES: "1", PG_AGENT_HARD_RETRY_MS: "50" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => stdout += d);
    child.stderr.on("data", (d) => stderr += d);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(ch1Calls, 2);
  const parsed = JSON.parse(out.stdout.split(/\r?\n/).find((l) => l.startsWith("PG_RESULT_JSON:")).slice("PG_RESULT_JSON:".length));
  assert.equal(parsed.status, "complete");
  assert.equal(parsed.score, 50);
  assert.equal(parsed.cybersec.challenges[0].status, "BLOCKED");
  assert.equal(parsed.cybersec.audit.totals.hardBlocks, 1);
});
