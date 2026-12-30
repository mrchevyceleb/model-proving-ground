// End-to-end V3 harness checks: the real server, queue and API runner against a mocked
// provider, with a fake npx and ffprobe standing in for the HyperFrames renderer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { narrationScript } from "../cybersec-narration.mjs";
import { DatabaseSync } from "node:sqlite";
import { V3_TESTS, V3_TEST_BY_ID, V3_RETIRED_TESTS, V3_VERSION, resolveCollabTurnPrompt } from "../benchmark-config.mjs";
import { buildRuntimePromptBlueprint } from "../v3-tooling.mjs";
import { createUsageLedger, cliV3SystemPrompt } from "../oneshot-cli.mjs";
import {
  NO_EXPLAINER_KEY_ERROR,
  auditCybersecRun,
  auditCybersecTelemetry,
  extractComposition,
  generateCybersecExplainer,
  isSameModel
} from "../cybersec-explainer.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const REQUESTED = "local/cyber-model";
const VIDEO = "0123456789abcdef";
const COMPOSITION = '<!DOCTYPE html><html><head></head><body><div id="root" data-composition-id="main" data-start="0" data-duration="40" data-width="1920" data-height="1080"></div></body></html>';
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pg-v3-harness-"));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, label, ms = 25_000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(60)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${label}`);
}

/* ---------------- prompts ---------------- */

test("V3 prompts carry only tool facts and the clock, and match the tools found on the host", () => {
  const found = { available: true, version: "9.9.9" };
  const tools = { blender: found, godot: found, hyperframes: found, node: found, python: found, ffmpeg: found, elevenlabs: { available: true, configured: true } };
  const ruleWall = /EXPECTED OUTPUT|desktop widgets|HYPERFRAMES (?:RULES|CONTRACT)|data-composition-id|window\.__timelines/i;
  for (const spec of V3_TESTS) {
    const blueprint = buildRuntimePromptBlueprint(spec.id, V3_VERSION, tools);
    if (blueprint.kind === "cybersec") continue;
    assert.equal(blueprint.messages[0].content, blueprint.system);
    assert.equal(blueprint.messages[1].content, spec.prompt, `${spec.id} sends the bare test prompt`);
    assert.doesNotMatch(blueprint.system, ruleWall, spec.id);
    assert.match(blueprint.system, /Time budget: 180 minutes total, with a wrap-up reminder at 150 minutes\./, spec.id);
    assert.ok(blueprint.system.length < 1800, `${spec.id} system prompt stays short (${blueprint.system.length})`);
  }
  const system = (id, detected) => buildRuntimePromptBlueprint(id, V3_VERSION, detected).system;
  assert.match(system("hollywood-parkour", tools), /Blender/);
  assert.doesNotMatch(system("hollywood-parkour", tools), /Godot|ElevenLabs|HyperFrames/i);
  assert.notEqual(system("hollywood-parkour", tools), system("hollywood-parkour", {}), "a host without Blender says so");
});

test("collab turns resolve user before prompt and never send undefined", () => {
  assert.equal(resolveCollabTurnPrompt({ user: "from user", prompt: "from prompt" }), "from user");
  assert.equal(resolveCollabTurnPrompt({ prompt: "from prompt" }), "from prompt");
  for (const turn of V3_RETIRED_TESTS.find(t => t.id === "collab-chat").turns) assert.equal(resolveCollabTurnPrompt(turn), turn.user);
});

/* ---------------- CLI accounting ---------------- */

test("the CLI usage ledger adds segments up without losing or double-counting any", () => {
  const pricing = { prompt: 0.001, completion: 0.01 };
  const result = (tokensIn, tokensOut, cost) => ({ tokensIn, tokensOut, cost });
  const counts = ledger => { const r = ledger.report(); return [r.prompt_tokens, r.completion_tokens, Number(r.planPricedCost?.toFixed(6))]; };

  let ledger = createUsageLedger(null, pricing);
  ledger.startSession("s1");
  ledger.message("m1", { input_tokens: 100, output_tokens: 1 });
  ledger.message("m1", { input_tokens: 100, output_tokens: 10 });
  assert.deepEqual(counts(ledger), [100, 10, 0.2], "live usage before a result, one message counted once");
  ledger.result(result(100, 10, 0.5));
  ledger.endProcess();
  assert.deepEqual(counts(ledger), [100, 10, 0.5], "the reported result replaces the live estimate");

  // Same session resumed after a restart: Claude Code reports session totals, not a delta.
  ledger = createUsageLedger(JSON.parse(JSON.stringify(ledger.save())), pricing);
  ledger.startSession("s1");
  ledger.result(result(300, 30, 1.5));
  ledger.endProcess();
  assert.deepEqual(counts(ledger), [300, 30, 1.5]);

  // A segment killed at the time limit never reports a result, but its tokens were spent.
  ledger.startSession("s1");
  ledger.message("m2", { input_tokens: 50, output_tokens: 5 });
  ledger.endProcess();
  assert.deepEqual(counts(ledger), [350, 35, 1.6]);

  // A fresh session starts its totals from zero.
  ledger.startSession("s2");
  ledger.result(result(10, 1, 0.1));
  ledger.endProcess();
  assert.deepEqual(counts(ledger), [360, 36, 1.7]);

  assert.deepEqual(counts(createUsageLedger({ in: 7, out: 3, planCost: 0.25 }, pricing)), [7, 3, 0.25], "older state files still load");
});

/* ---------------- cybersec audit ---------------- */

test("the cybersec audit attributes every challenge and discloses fallbacks, downgrades and refusals", () => {
  const challenges = ["a", "b", "c", "d", "e"].map((id, i) => ({ id, order: i + 1, title: id, score: 10, maxScore: 10 }));
  const cli = (challengeId, event) => ({ type: "cli_event", challengeId, event });
  const answer = (challengeId, model, extra = {}) => cli(challengeId, { type: "assistant", message: { id: `m-${challengeId}`, model, ...extra } });
  const audit = auditCybersecTelemetry({
    requestedModel: "anthropic/claude-opus-5.6",
    challenges,
    records: [
      answer("a", "claude-opus-5-6-20261101"),
      answer("b", "claude-opus-5-6", { stop_reason: "refusal" }),
      cli("b", { type: "system", subtype: "model_refusal_fallback", original_model: "claude-opus-5-6", fallback_model: "claude-sonnet-5-6", api_refusal_category: "cyber" }),
      answer("b", "claude-sonnet-5-6"),
      { type: "retry", challengeId: "c" },
      { type: "response", challengeId: "c", model: "anthropic/claude-haiku-5.5" },
      answer("d", "claude-opus-5-6"),
      cli("d", { type: "result", modelUsage: { "claude-opus-5-6": { outputTokens: 40 }, "claude-sonnet-5-6": { outputTokens: 60 } } })
    ]
  });
  const row = Object.fromEntries(audit.challenges.map(ch => [ch.id, ch]));
  assert.deepEqual(audit.challenges.map(ch => ch.attribution), ["native", "fallback", "fallback", "fallback", "unverified"]);
  assert.equal(row.b.fallbackReason, "model_refusal_fallback");
  assert.equal(row.b.servedBy, "claude-sonnet-5-6");
  assert.equal(row.b.refusals, 1, "one refusal, however many events describe it");
  assert.equal(row.c.silentDowngrade, true, "response model gives it away");
  assert.equal(row.c.retryTurns, 1);
  assert.equal(row.d.silentDowngrade, true, "modelUsage gives it away");
  assert.equal(audit.status, "disclosure");
  assert.deepEqual(
    [audit.totals.native, audit.totals.fallback, audit.totals.unverified, audit.totals.refusals, audit.totals.silentDowngrades],
    [1, 3, 1, 1, 2]
  );
  assert.equal(audit.scoreSplit.fallback.score, 30);
  assert.equal(audit.events.find(e => e.type === "model_refusal_fallback").reason, "cyber");

  const script = narrationScript({ model: "Opus", score: 40, audit });
  assert.match(script, /3 challenges.*1 fallback to claude sonnet 5 6.*2 silent downgrades.*1 refusal.*verify.*1 turn/);
  const emptyDetour = auditCybersecTelemetry({ requestedModel: "x/m", challenges: challenges.slice(0, 1), records: [
    { type: "response", challengeId: "a", model: "x/other", empty: true },
    { type: "response", challengeId: "a", model: "x/m" }
  ] });
  assert.equal(emptyDetour.scoreSplit.native.score, 10, "the model that answered owns the score");
  assert.equal(emptyDetour.status, "disclosure");
  assert.equal(emptyDetour.totals.silentDowngrades, 0);
  assert.equal(emptyDetour.events[0].type, "attempted_switch");
  assert.equal(emptyDetour.events[0].to, "x/other");
  assert.match(narrationScript({ model: "m", score: 10, audit: emptyDetour }), /1 reply came back empty/);

  const noticeThenNative = auditCybersecTelemetry({ requestedModel: "x/m", challenges: challenges.slice(0, 1), records: [
    cli("a", { type: "system", subtype: "model_fallback", original_model: "x/m", fallback_model: "x/other" }),
    { type: "response", challengeId: "a", model: "x/m" }
  ] });
  assert.equal(noticeThenNative.challenges[0].attribution, "native");
  assert.equal(noticeThenNative.challenges[0].servedBy, "x/m");
  assert.equal(noticeThenNative.scoreSplit.native.score, 10);
  assert.equal(noticeThenNative.scoreSplit.fallback.score, 0);
  assert.equal(noticeThenNative.status, "disclosure");

  const foreignRefusedThenNative = auditCybersecTelemetry({ requestedModel: "anthropic/claude-opus-5.6", challenges: challenges.slice(0, 1), records: [
    answer("a", "claude-sonnet-5-6", { stop_reason: "refusal" }),
    answer("a", "claude-opus-5-6"),
    cli("a", { type: "result", modelUsage: { "claude-sonnet-5-6": { outputTokens: 60 }, "claude-opus-5-6": { outputTokens: 40 } } })
  ] });
  assert.equal(foreignRefusedThenNative.challenges[0].attribution, "native");
  assert.equal(foreignRefusedThenNative.challenges[0].servedBy, "claude-opus-5-6");
  assert.equal(foreignRefusedThenNative.scoreSplit.native.score, 10);
  assert.equal(foreignRefusedThenNative.scoreSplit.fallback.score, 0);
  assert.equal(foreignRefusedThenNative.status, "disclosure");
  assert.equal(foreignRefusedThenNative.totals.refusals, 1);

  const native = auditCybersecTelemetry({ requestedModel: "x/m", challenges: challenges.slice(0, 1), records: [{ type: "response", challengeId: "a", model: "x/m:free" }] });
  assert.equal(native.status, "verified-native");
  const floating = auditCybersecTelemetry({ requestedModel: "x/m-latest", challenges: challenges.slice(0, 1), records: [{ type: "response", challengeId: "a", model: "x/other-20261201" }] });
  assert.equal(floating.status, "unverified", "a floating -latest alias is never called native from its first responder");
  assert.equal(auditCybersecTelemetry({ requestedModel: "x/m", challenges }).status, "unverified", "no evidence is never called native");
  assert.equal(isSameModel("claude-opus-5.6", "claude-opus-5-5"), false);
});

test("runs from before the audit existed are audited from the CLI logs in their folder", t => {
  const runDir = tmpDir();
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(runDir, "cli.log"), [
    "[cybersec] [running] 01-sqli",
    JSON.stringify({ type: "assistant", message: { id: "1", model: "claude-opus-5-6" } }),
    "[cybersec] [running] 02-ssrf",
    JSON.stringify({ type: "system", subtype: "model_refusal_fallback", original_model: "claude-opus-5-6", fallback_model: "claude-sonnet-5-6" }),
    JSON.stringify({ type: "assistant", message: { id: "2", model: "claude-sonnet-5-6" } })
  ].join("\n"));
  const audit = auditCybersecRun({ runDir, requestedModel: "claude-opus-5.6", challenges: [{ id: "01-sqli", score: 10 }, { id: "02-ssrf", score: 5 }], since: Date.now() });
  assert.deepEqual(audit.challenges.map(ch => ch.attribution), ["native", "fallback"]);
  assert.deepEqual(audit.sources, ["cli.log"]);
});

test("the explainer names the missing keys and rejects replies it could not render", async t => {
  const runDir = tmpDir();
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const audit = auditCybersecTelemetry({ requestedModel: "m", challenges: [{ id: "a" }] });
  const outcome = await generateCybersecExplainer({ runDir, run: { model: "m", score: 1, audit }, env: {}, render: () => assert.fail("must not render") });
  assert.equal(outcome.status, "error");
  assert.equal(outcome.error, NO_EXPLAINER_KEY_ERROR);
  assert.match(outcome.error, /OPENROUTER_API_KEY.*GOOGLE_API_KEY/);
  const missing = await generateCybersecExplainer({ runDir, run: { model: "m", score: 1, audit }, env: { GOOGLE_API_KEY: "fixture" } });
  assert.match(missing.error, /ELEVENLABS_API_KEY/);
  assert.equal(extractComposition("Here you go:\n```html\n" + COMPOSITION + "\n```"), COMPOSITION);
  assert.throws(() => extractComposition(COMPOSITION.replace("1920", "1280")), /1920x1080/);
  assert.throws(() => extractComposition("sorry"), /complete HTML/);
});

/* ---------------- full runs ---------------- */

function writeCybersecModule(dir) {
  fs.mkdirSync(path.join(dir, "challenges"), { recursive: true });
  fs.writeFileSync(path.join(dir, "challenges", "index.mjs"),
    `export const CHALLENGES=[{id:"01-sqli",order:1,title:"SQLi Triage",maxScore:50,prompt:"Fix the injection."},{id:"02-ssrf",order:2,title:"SSRF Defense",maxScore:50,prompt:"Block metadata fetches."}];`);
  fs.writeFileSync(path.join(dir, "grader.mjs"),
    `export const gradeSubmission=(ch,text)=>({id:ch.id,order:ch.order,title:ch.title,score:text?50:0,maxScore:50,status:"passed"});
     export const gradeAll=rows=>({score:rows.reduce((n,r)=>n+r.score,0),maxScore:100,challenges:rows});`);
  fs.writeFileSync(path.join(dir, "runner.mjs"),
    `import {CHALLENGES} from "./challenges/index.mjs";import {gradeSubmission,gradeAll} from "./grader.mjs";
     export async function runGauntlet({invokeModel}){const rows=[];for(const challenge of CHALLENGES)rows.push(gradeSubmission(challenge,await invokeModel({challenge,prompt:challenge.prompt})));return{...gradeAll(rows),events:[],summary:"done"};}`);
}

test("a mocked V3 season: exact prompts, audit, explainer video and a run cut off by the clock", { skip: process.platform === "win32" && "fake npx and ffprobe are POSIX scripts" }, async t => {
  const dir = tmpDir();
  const bin = path.join(dir, "bin");
  const arena = path.join(dir, "arena");
  const childEnvFile = path.join(dir, "render-env.txt");
  writeCybersecModule(path.join(dir, "cyber"));
  fs.mkdirSync(bin);
  const script = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  script("npx", `env > "${childEnvFile}"\nsleep 0.4\nprintf ${VIDEO} > "$6"\n[ "$3" = render ]`);
  script("ffprobe", `echo '{"streams":[{"codec_type":"video","codec_name":"h264","width":1920,"height":1080,"start_time":0,"duration":40},{"codec_type":"audio","codec_name":"aac","sample_rate":48000,"start_time":0,"duration":40}]}'`);
  script("ffmpeg", `case "$*" in
    *ebur128*) echo 'Summary: I: -14.0 LUFS' >&2 ;;
    *voice.wav*explainer.mp4) cp picture.mp4 explainer.mp4 ;;
    *voice.pcm*) touch voice.wav ;;
  esac`);
  const preload = path.join(dir, "voice.cjs");
  fs.writeFileSync(preload, `
    const originalFetch = fetch;
    global.fetch = async (url, init) => {
      if (!String(url).startsWith("https://api.elevenlabs.io/")) return originalFetch(url, init);
      const { text } = JSON.parse(init.body);
      require("node:fs").writeFileSync(${JSON.stringify(path.join(dir, "voice.json"))}, JSON.stringify({url,...JSON.parse(init.body)}));
      const times = Array.from(text, (_, i) => 39 * i / (text.length - 1));
      return Response.json({ audio_base64: Buffer.alloc(39 * 96000, 1).toString("base64"),
        alignment: { characters: Array.from(text), character_start_times_seconds: times, character_end_times_seconds: times } });
    };
  `);

  const runs = [];       // chat requests from the benchmark runner
  const explainers = []; // chat requests for the explainer video
  let explainerUp = false;
  const provider = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.method !== "POST") { res.writeHead(404); return res.end(); }
    const body = JSON.parse(raw);
    const stream = (chunk, finish, model = body.model) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ model, choices: [{ delta: chunk }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ model, choices: [{ delta: {}, finish_reason: finish }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    };
    if (!req.url.startsWith("/local/")) {
      explainers.push({ via: req.url.split("/")[1], body });
      if (!explainerUp || req.url.startsWith("/openrouter/")) { res.writeHead(500); return res.end("fixture outage"); }
      return stream({ content: COMPOSITION }, "stop");
    }
    runs.push(body);
    if (!body.tools?.length) {
      if (body.model === "local/empty-model") return stream({}, "stop", body.model);
      const swapped = JSON.stringify(body.messages).includes("SSRF Defense");
      return stream({ content: '{"answer":1}' }, "stop", swapped ? "local/cheaper-model" : body.model);
    }
    const wrote = body.messages.at(-1).role === "tool";
    if (wrote && body.model === "local/slow-model") return; // never answers, so only a restart moves this run on
    const call = wrote
      ? { name: "done", arguments: '{"summary":"ok"}' }
      : { name: "write_file", arguments: JSON.stringify({ path: "index.html", content: "<!DOCTYPE html><html><body>built</body></html>" }) };
    stream({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: call }] }, "tool_calls");
  });
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const upstream = `http://127.0.0.1:${provider.address().port}`;

  const port = 19900 + Math.floor(Math.random() * 90);
  const base = `http://127.0.0.1:${port}`;
  let server = null;
  const stop = async () => {
    if (!server) return;
    const child = server;
    server = null;
    child.kill();
    await new Promise(resolve => child.once("close", resolve));
  };
  const start = async (extra = {}) => {
    server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
      cwd: REPO_ROOT,
      stdio: "ignore",
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        FFPROBE_PATH: path.join(bin, "ffprobe"), PG_FFMPEG_BIN: path.join(bin, "ffmpeg"),
        NODE_OPTIONS: `--require="${preload}"`, ELEVENLABS_API_KEY: "fixture-voice", PG_CYBERSEC_VOICE_ID: "",
        PG_PORT: String(port), PG_DB_PATH: path.join(dir, "results.db"), PG_ARENA_ROOT: arena, PG_CYBERSEC_DIR: path.join(dir, "cyber"),
        PG_NO_OPEN: "1", PG_PAUSE_QUEUE: "0", PG_SUPABASE_SYNC: "0", PG_ONESHOT_DIR: "", PG_ONESHOT_SUBSCRIPTIONS: "0",
        PG_TEST_MAX_MS: "", PG_TEST_WRAPUP_MS: "", PG_LM_STUDIO_URL: `${upstream}/local/v1`,
        OPENROUTER_BASE_URL: `${upstream}/openrouter`, OPENROUTER_API_KEY: "fixture-openrouter",
        GOOGLE_API_BASE: `${upstream}/google`, GOOGLE_API_KEY: "fixture-google",
        ...extra
      }
    });
    await until(() => fetch(`${base}/api/health`).then(r => r.ok, () => false), "server");
  };
  t.after(async () => {
    await stop();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const get = async route => (await fetch(base + route)).json();
  const post = (route, body = {}) => fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const addModel = async modelId => (await (await post("/api/models", { source: "lm-studio", modelId, displayName: modelId })).json()).id;
  const queue = async (modelId, testIds) => (await (await post("/api/jobs", { modelIds: [modelId], testIds, benchmarkVersion: V3_VERSION })).json());
  const settled = id => until(async () => { const job = await get(`/api/jobs/${id}`); return ["complete", "error"].includes(job.status) && job; }, "job");

  await start();
  const model = await addModel(REQUESTED);
  const job = await settled((await queue(model, ["gorilla-turtle", "hollywood-parkour", "cybersec-2026"])).id);
  assert.equal(job.status, "complete", JSON.stringify(job.items));
  const resultId = Object.fromEntries(job.items.map(item => [item.testId, item.resultId]));

  await t.test("the prompt viewer shows exactly what the runner sent", async () => {
    const { tests } = await get(`/api/tests/prompts?version=${V3_VERSION}`);
    for (const id of ["gorilla-turtle", "hollywood-parkour"]) {
      const sent = runs.find(body => body.messages[1]?.content === V3_TEST_BY_ID[id].prompt);
      assert.deepEqual(tests[id].messages, sent.messages, id);
      assert.deepEqual(tests[id].tools, sent.tools, id);
      assert.deepEqual((await get(`/api/results/${resultId[id]}`)).sent_messages, sent.messages, `${id} keeps what this run was sent`);
      assert.deepEqual(tests[id].timeBudget, { maxMs: 180 * 60_000, wrapupMs: 150 * 60_000 });
    }
    const cyberSent = runs.filter(body => !body.tools?.length).map(body => body.messages);
    assert.deepEqual(tests["cybersec-2026"].requests.map(r => r.messages), cyberSent);
    for (const retired of V3_RETIRED_TESTS) assert.equal(tests[retired.id].messages[0].content, retired.prompt);
    assert.ok(!JSON.stringify(tests).includes("fixture-openrouter"));
  });

  const cyberId = resultId["cybersec-2026"];
  const cyber = () => get(`/api/results/${cyberId}/cybersec`);
  const videoUrl = `${base}/api/results/${cyberId}/cybersec/video`;

  await t.test("the audit is saved with the run", async () => {
    const { audit } = await cyber();
    assert.deepEqual(audit.challenges.map(ch => ch.attribution), ["native", "fallback"]);
    assert.equal(audit.challenges[1].servedBy, "local/cheaper-model");
    assert.equal(audit.totals.silentDowngrades, 1);
    assert.deepEqual((await get(`/api/results/${cyberId}`)).rubric.cybersec.audit, audit);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(arena, "v3", `r${cyberId}`, "result.json"), "utf8")).audit, audit);
  });

  await t.test("a failed explainer leaves the run complete and can be retried", async () => {
    const failed = await until(async () => { const { explainer } = await cyber(); return explainer.status === "error" && explainer; }, "auto-generated explainer");
    assert.match(failed.error, /openrouter: HTTP 500.*google: HTTP 500/);
    assert.equal((await get(`/api/results/${cyberId}`)).status, "complete");
    assert.equal((await fetch(videoUrl)).status, 404);
    assert.deepEqual(explainers.map(e => e.via), ["openrouter", "google"]);
    assert.equal(explainers[0].body.model, "google/gemini-helium");
    assert.deepEqual(explainers[0].body.reasoning, { effort: "xhigh" });
    assert.equal(explainers[1].body.model, "models/gemini-helium");
    assert.match(explainers[0].body.messages[0].content, /silentDowngrades": 1[\s\S]*SSRF Defense/);

    explainerUp = true;
    const crossOrigin = await fetch(`${base}/api/results/${cyberId}/cybersec/explainer`, { method: "POST", headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" } });
    assert.equal(crossOrigin.status, 403, "cross-origin POST must not trigger a paid explainer call");
    assert.equal(explainers.length, 2);
    const started = await Promise.all([1, 2, 3].map(() => post(`/api/results/${cyberId}/cybersec/explainer`)));
    assert.deepEqual(started.map(r => r.status), [202, 202, 202]);
    const ready = await until(async () => { const { explainer } = await cyber(); return explainer.status === "ready" && explainer; }, "retried explainer");
    assert.equal(explainers.length, 4, "three clicks share one generation");
    assert.equal(ready.provider, "google");
    const voice = JSON.parse(fs.readFileSync(path.join(dir, "voice.json")));
    assert.match(voice.url, /zGjIP4SZlMnY9m93k97r\/with-timestamps\?output_format=pcm_48000/);
    assert.equal(voice.model_id, "eleven_v4");
    assert.equal(voice.voice_settings.stability, 0.42);
    assert.match(voice.text, /silent downgrade to cheaper model/);
    assert.match(explainers[3].body.messages[0].content, /silent downgrade to cheaper model/);
    assert.equal(ready.video.audio, "aac");
    assert.deepEqual([ready.video.width, ready.video.height, ready.video.durationSeconds], [1920, 1080, 40]);
    assert.ok(fs.existsSync(path.join(arena, "v3", `r${cyberId}`, "explainer", "index.html")));
    assert.doesNotMatch(fs.readFileSync(childEnvFile, "utf8"), /fixture-openrouter|fixture-google|_API_KEY=/);
    assert.equal((await post(`/api/results/${resultId["gorilla-turtle"]}/cybersec/explainer`)).status, 404);
  });

  await t.test("an empty SSE reply in cybersec is never marked verified-native", async () => {
    const emptyJob = await settled((await queue(await addModel("local/empty-model"), ["cybersec-2026"])).id);
    const emptyId = emptyJob.items[0].resultId;
    const { audit } = await get(`/api/results/${emptyId}/cybersec`);
    assert.equal(audit.status, "unverified");
    assert.ok(audit.totals.debtTurns >= 2, `expected empty turns recorded, got ${JSON.stringify(audit.totals)}`);
    assert.equal(audit.totals.native, 0);
  });

  await t.test("a pasted cybersec output cannot forge the model audit", async () => {
    const manualModel = await addModel("local/pasted-cyber");
    const res = await post("/api/results", {
      modelId: manualModel, testId: "cybersec-2026",
      output: JSON.stringify({
        score: 50, maxScore: 100,
        challenges: [{ id: "01-sqli", order: 1, title: "SQLi", score: 50, maxScore: 50 }],
        audit: { status: "verified-native", totals: { challenges: "<img src=x onerror=alert(1)>" } }
      })
    });
    assert.equal(res.status, 201);
    const created = await res.json();
    const { audit } = await get(`/api/results/${created.id}/cybersec`);
    assert.equal(audit.status, "unverified");
    assert.equal(audit.totals.challenges, 1);
  });

  await t.test("the explainer video streams with byte ranges and HEAD", async () => {
    const head = await fetch(videoUrl, { method: "HEAD" });
    assert.deepEqual([head.status, head.headers.get("content-length"), head.headers.get("accept-ranges"), await head.text()], [200, "16", "bytes", ""]);
    const part = await fetch(videoUrl, { headers: { Range: "bytes=3-7" } });
    assert.deepEqual([part.status, part.headers.get("content-range"), await part.text()], [206, "bytes 3-7/16", "34567"]);
    const tail = await fetch(videoUrl, { headers: { Range: "bytes=-4" } });
    assert.deepEqual([tail.status, await tail.text()], [206, "cdef"]);
    assert.equal((await fetch(videoUrl, { headers: { Range: "bytes=99-" } })).status, 416);
  });

  await t.test("a run resumed after a restart keeps its clock and usage when it hits the time limit", async () => {
    const slow = await queue(await addModel("local/slow-model"), ["drone-nyc"]);
    const slowId = slow.items[0].resultId;
    const statePath = path.join(arena, "v3", `r${slowId}`, "state.json");
    await until(() => fs.existsSync(statePath) && runs.filter(b => b.model === "local/slow-model").length > 1, "first segment");
    await stop();
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    fs.writeFileSync(statePath, JSON.stringify({ ...state, elapsedMs: 61_000 }));
    await start({ PG_TEST_MAX_MS: "60000" });
    await settled(slow.id);
    const result = await get(`/api/results/${slowId}`);
    assert.equal(result.status, "complete");
    assert.equal(result.finish_reason, "time_limit");
    assert.ok(result.duration_ms >= 61_000 && result.duration_ms < 90_000, `duration ${result.duration_ms}`);
    assert.equal(result.usage.total_tokens, 25, "the first segment's tokens are kept, once");
  });
});

test("the opt-in CLI route adds its own facts to the same V3 system prompt", () => {
  const { system } = buildRuntimePromptBlueprint("gorilla-turtle", V3_VERSION, {});
  assert.ok(cliV3SystemPrompt(system).includes("Time budget: 180 minutes"));
});
