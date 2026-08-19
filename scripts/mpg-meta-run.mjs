#!/usr/bin/env node
/**
 * Monitored Stone Labs Proving Ground run against Meta Muse models.
 * Direct API only. No subagents. Submits into the local studio.
 *
 *   META_PERSONAL_API_KEY=... node --experimental-sqlite scripts/mpg-meta-run.mjs
 *   node --experimental-sqlite scripts/mpg-meta-run.mjs --tests diablo,drone-nyc
 */
import fs from "fs";
import path from "path";
import https from "https";
import { fileURLToPath, pathToFileURL } from "url";
import { spawnSync } from "child_process";
import { Readable } from "stream";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BASE = process.env.MPG_BASE || "http://127.0.0.1:8777";
const META_BASE = process.env.META_API_BASE || "https://api.meta.ai/v1";
const MODEL = process.env.MPG_META_MODEL || "muse-spark-1.1";
const REASONING = process.env.MPG_REASONING || "xhigh";
const KEY = process.env.META_PERSONAL_API_KEY;
const RUNS = path.join(ROOT, ".runs");
const LOG = path.join(RUNS, `meta-run-${Date.now()}.log`);

function log(...args){
  const line = `[${new Date().toISOString()}] ${args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ")}`;
  console.log(line);
  fs.mkdirSync(RUNS, { recursive:true });
  fs.appendFileSync(LOG, line + "\n");
}

function die(msg){ log("FATAL", msg); process.exit(1); }

function flag(name, def=null){
  const i = process.argv.indexOf("--"+name);
  if(i < 0) return def;
  const v = process.argv[i+1];
  if(v == null || v.startsWith("--")) return true;
  return v;
}

async function api(pathname, { method="GET", body=null } = {}){
  const init = { method, headers:{} };
  if(body != null){
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + pathname, init);
  const text = await res.text();
  let data; try{ data = text ? JSON.parse(text) : null; }catch{ data = { raw:text }; }
  if(!res.ok) throw new Error(`${method} ${pathname} ${res.status}: ${data?.error || text}`);
  return data;
}

async function ensureStudio(){
  try{
    const h = await api("/api/health");
    if(h?.ok) return h;
  }catch{}
  die("Studio not reachable at " + BASE + " — start npm start first");
}

async function ensureModel(){
  const forceId = Number(flag("model-id") || flag("roster-id") || 0);
  if(forceId){
    const models = await api("/api/models");
    const found = models.find(m => Number(m.id) === forceId);
    if(!found) die(`roster model id ${forceId} not found`);
    log("model", { id: found.id, name: found.display_name, reasoning: found.reasoning_level, reused: true });
    return found;
  }
  const name = flag("name", "Pi: Muse Spark 1.1 (monitored)");
  const model = await api("/api/models", {
    method: "POST",
    body: {
      source: "manual",
      displayName: name,
      provider: "Muse",
      reasoningLevel: REASONING
    }
  });
  log("model", { id: model.id, name: model.display_name, reasoning: model.reasoning_level });
  return model;
}

function extractResponseText(payload){
  // OpenAI / Meta Responses API shapes vary; prefer visible message text only
  // (never encrypted reasoning blobs).
  if(!payload) return "";
  if(typeof payload.output_text === "string" && payload.output_text.trim()) return payload.output_text;
  const chunks = [];
  const outs = Array.isArray(payload.output) ? payload.output : [];
  for(const item of outs){
    if(!item || item.type === "reasoning") continue;
    if(item.type === "message" && Array.isArray(item.content)){
      for(const part of item.content){
        if(part && (part.type === "output_text" || part.type === "text") && typeof part.text === "string"){
          chunks.push(part.text);
        }
      }
    }
    if(typeof item.text === "string" && item.type !== "reasoning") chunks.push(item.text);
  }
  if(chunks.length) return chunks.join("");
  if(payload.choices?.[0]?.message?.content){
    const c = payload.choices[0].message.content;
    if(typeof c === "string") return c;
  }
  return "";
}

async function readSseResponse(res, { started, attempt } = {}){
  // Stream the Responses API so idle proxies do not kill ~5m non-streaming waits.
  if(!res.body) throw new Error("no response body for stream");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let output = "";
  let usage = {};
  let finish = null;
  let lastPulse = Date.now();
  let eventName = "";

  const handleData = (raw) => {
    const line = String(raw || "").trim();
    if(!line || line === "[DONE]") return;
    let data; try{ data = JSON.parse(line); }catch{ return; }
    const type = data.type || eventName || "";
    // Common OpenAI-compatible Responses stream events
    if(type === "response.output_text.delta" || type === "response.output_text.delta.done"){
      if(typeof data.delta === "string") output += data.delta;
      else if(typeof data.text === "string") output += data.text;
    }else if(type === "response.output_item.delta" && data.delta?.text){
      output += data.delta.text;
    }else if(type === "response.content_part.delta" && data.delta?.text){
      output += data.delta.text;
    }else if(type === "response.completed" || type === "response.done"){
      finish = data.response?.status || "completed";
      if(data.response){
        const full = extractResponseText(data.response).trim();
        if(full.length > output.length) output = full;
        usage = data.response.usage || usage;
      }
      if(data.usage) usage = data.usage;
    }else if(type === "response.incomplete"){
      finish = "incomplete";
      if(data.response){
        const full = extractResponseText(data.response).trim();
        if(full.length > output.length) output = full;
        usage = data.response.usage || usage;
      }
    }else if(type === "error" || data.error){
      throw new Error(`stream error: ${data.error?.message || JSON.stringify(data).slice(0,200)}`);
    }else if(data.choices?.[0]?.delta?.content){
      // chat.completions stream fallback shape
      output += data.choices[0].delta.content;
    }else if(data.choices?.[0]?.message?.content){
      output += data.choices[0].message.content;
    }else if(typeof data.delta === "string"){
      output += data.delta;
    }
  };

  while(true){
    const { done, value } = await reader.read();
    if(done) break;
    buffer += decoder.decode(value, { stream:true });
    // SSE frames separated by blank lines
    let idx;
    while((idx = buffer.indexOf("\n")) >= 0){
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if(line.endsWith("\r")) line = line.slice(0, -1);
      if(!line){ eventName = ""; continue; }
      if(line.startsWith("event:")){ eventName = line.slice(6).trim(); continue; }
      if(line.startsWith("data:")) handleData(line.slice(5).trim());
    }
    if(Date.now() - lastPulse > 30_000){
      lastPulse = Date.now();
      log("meta-stream", { attempt, ms: Date.now()-started, outChars: output.length });
    }
  }
  if(buffer.trim()){
    const line = buffer.trim();
    if(line.startsWith("data:")) handleData(line.slice(5).trim());
    else handleData(line);
  }
  return { output: output.trim(), usage, finish: finish || (output ? "completed" : null) };
}

function metaHttpsPost(urlPath, payload, { timeoutMs=90*60_000 } = {}){
  // Use raw https instead of global fetch/undici. Node's fetch defaults
  // headersTimeout/bodyTimeout to 300_000ms (~5m), which is exactly the wall
  // we hit on long Muse xhigh builds (GridForge).
  const body = JSON.stringify(payload);
  const base = META_BASE.replace(/\/?$/, "/");
  const url = new URL(String(urlPath).replace(/^\//, ""), base);
  return new Promise((resolve, reject) => {
    const req = https.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method: "POST",
      headers: {
        Authorization: `Bearer ${KEY}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "Content-Length": Buffer.byteLength(body)
      },
      // 0 = no inactivity timeout on the socket itself
      timeout: 0,
      servername: url.hostname
    }, (res) => {
      // Lazy web body so error .text() and SSE reader do not double-lock.
      let webBody = null;
      resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode || 0,
        headers: res.headers,
        get body(){
          if(!webBody) webBody = Readable.toWeb(res);
          return webBody;
        },
        async text(){
          if(webBody) throw new Error("body already consumed as stream");
          const chunks=[];
          for await (const c of res) chunks.push(Buffer.isBuffer(c)?c:Buffer.from(c));
          return Buffer.concat(chunks).toString("utf8");
        }
      });
    });
    const killer = setTimeout(() => {
      req.destroy(new Error(`meta https timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    req.on("error", (err) => { clearTimeout(killer); reject(err); });
    req.on("close", () => clearTimeout(killer));
    // Disable Node's default request timeout behavior
    req.setTimeout(0);
    req.write(body);
    req.end();
  });
}

async function metaComplete({ messages, maxTokens=65536, tools=null }){
  if(!KEY) die("META_PERSONAL_API_KEY missing");
  // Prefer Responses API streaming (models.json api=openai-responses).
  const body = {
    model: MODEL,
    input: messages.map(m => ({
      role: m.role,
      // Meta Responses API: assistant turns must use output_text, not input_text.
      content: typeof m.content === "string"
        ? [{ type: m.role === "assistant" ? "output_text" : "input_text", text: m.content }]
        : m.content
    })),
    max_output_tokens: maxTokens,
    temperature: 0,
    reasoning: { effort: REASONING },
    store: false,
    stream: true
  };
  if(tools?.length){
    body.tools = tools;
    body.tool_choice = "auto";
  }

  const started = Date.now();
  const maxAttempts = Math.max(1, Number(process.env.PG_META_RETRIES || 5));
  let lastErr = null;
  for(let attempt=1; attempt<=maxAttempts; attempt++){
    try{
      log("meta-request", { attempt, stream:true, transport:"https", maxTokens, msgs: messages.length });
      let res = await metaHttpsPost("responses", body);

      // Fallback to streaming chat completions if responses path is wrong.
      if(res.status === 404 || res.status === 405){
        log("responses endpoint rejected, trying chat/completions stream");
        const chatBody = {
          model: MODEL,
          messages,
          max_tokens: maxTokens,
          temperature: 0,
          reasoning: { effort: REASONING },
          stream: true
        };
        res = await metaHttpsPost("chat/completions", chatBody);
      }

      if(!res.ok){
        const text = await res.text();
        const err = new Error(`Meta HTTP ${res.status}: ${text.slice(0, 500)}`);
        if(res.status>=500 || res.status===429){
          lastErr = err;
          log("meta-retry", { attempt, status: res.status });
          await new Promise(r => setTimeout(r, 2000 * attempt));
          continue;
        }
        throw err;
      }

      const streamed = await readSseResponse(res, { started, attempt });
      const output = streamed.output;
      if(!output){
        lastErr = new Error("empty visible output (reasoning-only or parse miss)");
        log("meta-retry", { attempt, reason: "empty output", finish: streamed.finish });
        await new Promise(r => setTimeout(r, 2000 * attempt));
        continue;
      }
      log("meta-complete", {
        ms: Date.now() - started,
        attempt,
        stream: true,
        transport: "https",
        outChars: output.length,
        finish: streamed.finish,
        usage: streamed.usage
      });
      return { output, raw: streamed, durationMs: Date.now() - started, usage: streamed.usage || {} };
    }catch(err){
      lastErr = err;
      const msg = err?.message || String(err);
      const transient = /fetch failed|ECONNRESET|ETIMEDOUT|EPIPE|network|socket|aborted|undici|stream error|terminated|timeout|TLS|socket hang up/i.test(msg);
      log("meta-error", { attempt, msg: msg.slice(0,200), transient });
      if(!transient || attempt === maxAttempts) throw err;
      await new Promise(r => setTimeout(r, 3000 * attempt));
    }
  }
  throw lastErr || new Error("metaComplete failed");
}

async function submit(modelId, testId, output, { durationMs=0, notes="", correctness=undefined, agentMeta=undefined } = {}){
  const body = {
    modelId,
    testId,
    output,
    durationMs,
    notes: notes || `mpg-meta-run · ${MODEL} · reasoning=${REASONING} · no-subagents`,
    autoScore: true
  };
  if(correctness != null) body.correctness = correctness;
  // Agent quality is derived from this metadata. Without it, auto-quality collapses to 0.
  if(agentMeta && typeof agentMeta==="object") body.agentMeta = agentMeta;
  const result = await api("/api/results", { method: "POST", body });
  log("submitted", {
    testId,
    resultId: result.id,
    score: result.score,
    correctness: result.correctness,
    quality: result.quality,
    scored: result.scored,
    outChars: String(output||"").length
  });
  return result;
}

function copyFixtureVisible(src, dst){
  fs.mkdirSync(dst, { recursive:true });
  for(const entry of fs.readdirSync(src, { withFileTypes:true })){
    if(entry.name.startsWith("_")) continue;
    const s = path.join(src, entry.name), d = path.join(dst, entry.name);
    if(entry.isDirectory()) copyFixtureVisible(s, d);
    else fs.copyFileSync(s, d);
  }
}

function runSandboxEval(mode, sourcePath, extraEnv={}){
  return spawnSync(process.execPath, [
    "--experimental-vm-modules", "--max-old-space-size=64",
    path.join(ROOT, "sandbox-evaluator.mjs"), mode, sourcePath
  ], {
    cwd: extraEnv.PG_SANDBOX_ROOT || ROOT,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH, Path: process.env.Path, PATHEXT: process.env.PATHEXT,
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC,
      TEMP: process.env.TEMP, TMP: process.env.TMP, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
      PG_AGENT_SANDBOX: "1", NODE_NO_WARNINGS: "1",
      ...extraEnv
    },
    timeout: 30_000
  });
}

async function runSimple(model, testId, blueprint){
  log("START simple", testId, "maxTokens", blueprint.params?.max_tokens || 65536);
  const messages = blueprint.messages.map(m => ({ role: m.role, content: m.content }));
  const { output, durationMs, usage } = await metaComplete({
    messages,
    maxTokens: blueprint.params?.max_tokens || 65536
  });
  if(!output.trim()) throw new Error(`${testId}: empty model output`);
  // Strip markdown fences if the model ignored delivery rules.
  let cleaned = output.trim();
  {
    const blocks = [...cleaned.matchAll(/```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)```/g)].map(m => m[1]);
    if(blocks.length) cleaned = blocks.sort((a,b)=>b.length-a.length)[0].trim();
  }
  return submit(model.id, testId, cleaned, {
    durationMs,
    notes: `mpg-meta-run · ${MODEL} · ${REASONING} · no-subagents · tokens=${usage?.total_tokens ?? "?"}`
  });
}

async function runAgent(model, testId, blueprint){
  const { agentFixtureDir } = await import(pathToFileURL(path.join(ROOT, "holdouts.mjs")).href);
  const { TEST_BY_ID } = await import(pathToFileURL(path.join(ROOT, "benchmark-config.mjs")).href);
  const maxSteps = TEST_BY_ID[testId]?.maxSteps || 30;
  const fixture = agentFixtureDir(testId);
  const workDir = path.join(RUNS, `meta-${testId}-${Date.now()}`);
  copyFixtureVisible(fixture, workDir);
  log("START agent", testId, "workDir", workDir, "maxSteps", maxSteps);

  const tools = [
    {
      type: "function",
      name: "list",
      description: "List files under a relative path in the sandbox",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }
    },
    {
      type: "function",
      name: "read",
      description: "Read a file in the sandbox",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }
    },
    {
      type: "function",
      name: "write",
      description: "Write a file in the sandbox",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] }
    },
    {
      type: "function",
      name: "run_tests",
      description: "Run the fixed sandbox evaluator (alias of run_code for the data task)",
      parameters: { type: "object", properties: {}, additionalProperties: false }
    },
    {
      type: "function",
      name: "done",
      description: "Finish the task",
      parameters: { type: "object", properties: { summary: { type: "string" } } }
    }
  ];

  const safe = (p) => {
    const base = path.resolve(workDir);
    const abs = path.resolve(base, p || ".");
    const rel = path.relative(base, abs);
    if(rel && (rel === ".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel))) throw new Error("path escapes sandbox");
    return abs;
  };

  const execTool = (name, args={}) => {
    if(name === "list"){
      const dir = safe(args.path || ".");
      return fs.readdirSync(dir, { withFileTypes:true }).map(e => (e.isDirectory()?e.name+"/":e.name)).join("\n");
    }
    if(name === "read") return fs.readFileSync(safe(args.path), "utf8");
    if(name === "write"){ fs.mkdirSync(path.dirname(safe(args.path)), { recursive:true }); fs.writeFileSync(safe(args.path), String(args.content??""), "utf8"); return "ok"; }
    if(name === "run_tests" || name === "run_code"){
      if(testId === "datatool"){
        const r = runSandboxEval("data-code", safe("solution.js"), { PG_SANDBOX_ROOT: workDir, PG_FIXTURE_DIR: fixture });
        return (r.stdout||"") + (r.stderr||"");
      }
      const r = runSandboxEval("fake-grade", safe("lib.mjs"), { PG_SANDBOX_ROOT: workDir, PG_FIXTURE_DIR: fixture });
      return (r.stdout||"") + (r.stderr||"");
    }
    if(name === "done") return "done";
    return "unknown tool";
  };

  // Responses API tool loop is awkward; use a simple chat-style multi-turn with text tool protocol as fallback.
  // First try function tools via responses; if model returns plain text, parse a minimal tool DSL.
  let messages = blueprint.messages.map(m => ({ role: m.role, content: m.content }));
  messages.push({
    role: "user",
    content: `You have tools: list, read, write, run_tests, done.
Work only in the sandbox. When using tools, reply with ONLY JSON lines of the form:
{"tool":"read","args":{"path":"README.md"}}
You may emit multiple JSON tool lines, then stop and wait for results.
Call {"tool":"done","args":{"summary":"..."}} when finished.
No subagents. No other models.`
  });

  const started = Date.now();
  let finished = false;
  let steps = 0;
  while(steps < maxSteps && !finished){
    steps++;
    const { output } = await metaComplete({ messages, maxTokens: 8192 });
    messages.push({ role: "assistant", content: output });
    const lines = output.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const calls = [];
    for(const line of lines){
      try{
        const obj = JSON.parse(line);
        if(obj && obj.tool) calls.push(obj);
      }catch{}
    }
    // also accept fenced json arrays
    if(!calls.length){
      const m = output.match(/\{[\s\S]*"tool"[\s\S]*\}/);
      if(m){
        try{
          const obj = JSON.parse(m[0]);
          if(obj.tool) calls.push(obj);
        }catch{}
      }
    }
    if(!calls.length){
      log("agent step", steps, "no tool json; nudging");
      messages.push({ role: "user", content: "Emit tool JSON lines only, or {\"tool\":\"done\"} if finished." });
      continue;
    }
    const results = [];
    for(const call of calls){
      log("agent tool", steps, call.tool, JSON.stringify(call.args||{}).slice(0,120));
      let result;
      try{ result = execTool(call.tool, call.args||{}); }
      catch(e){ result = "ERROR: " + e.message; }
      if(call.tool === "done") finished = true;
      results.push({ tool: call.tool, result: String(result).slice(0, 6000) });
    }
    messages.push({ role: "user", content: results.map(r => `# ${r.tool}\n${r.result}`).join("\n\n") });
  }

  let artifact = "";
  let correctness = 0;
  let agentMeta = { task:testId, model:MODEL, status:"complete", steps, deathStep: finished?null:steps, finished };
  if(testId === "datatool"){
    const solution = path.join(workDir, "solution.js");
    artifact = fs.existsSync(solution) ? fs.readFileSync(solution, "utf8") : "";
    runSandboxEval("data-code", solution, { PG_SANDBOX_ROOT: workDir, PG_FIXTURE_DIR: fixture });
    const { gradeDataToolOutput } = await import("../data-grader.mjs");
    const graded = gradeDataToolOutput(fixture, workDir, "datatool", MODEL, { steps, finished, deathStep: finished?null:steps });
    correctness = graded.correctness;
    agentMeta = {
      ...agentMeta, correctness,
      structureScore: graded.structureScore, matchScore: graded.matchScore, fxScore: graded.fxScore,
      voidsScore: graded.voidsScore, entityScore: graded.entityScore, exceptionScore: graded.exceptionScore,
      balanceScore: graded.balanceScore, complete: graded.complete, fxOk: graded.fxOk, entityOk: graded.entityOk,
      voidsOk: graded.voidsOk, refundsOk: graded.refundsOk, exceptionsOk: graded.exceptionsOk, balanceOk: graded.balanceOk,
      unmatchedUsd: graded.unmatchedUsd, checks: graded.checks, visualHtml: graded.visualHtml, goldCounts: graded.goldCounts
    };
    log("agent grade datatool", { correctness: graded.correctness, steps, finished });
  }else{
    const lib = path.join(workDir, "lib.mjs");
    const reports = path.join(workDir, "REPORTS.md");
    const triagePath = path.join(workDir, "triage.json");
    artifact = [
      "=== lib.mjs ===",
      fs.existsSync(lib) ? fs.readFileSync(lib, "utf8") : "",
      "=== REPORTS.md ===",
      fs.existsSync(reports) ? fs.readFileSync(reports, "utf8") : ""
    ].join("\n");
    const evaled = runSandboxEval("fake-grade", lib);
    const marker = (evaled.stdout||"").match(/PG_EVAL_JSON:(\{.*\})/);
    let evaluated = { checks:[] };
    try{ if(marker) evaluated = JSON.parse(marker[1]); }catch{}
    const checks=(evaluated.checks||[]).map(c=>({ report:c.report, kind:c.kind, pass:Boolean(c.pass), description:c.desc||("check "+c.report) }));
    const total=Math.max(1,checks.length);
    let tp=0, fn=0, tn=0, fp=0;
    for(const check of checks){
      if(check.kind==="real"){ check.pass?tp++:fn++; }
      else { check.pass?tn++:fp++; }
    }
    const correct = tp+tn;
    correctness = Math.round((correct/total)*70);
    let triage=null;
    if(fs.existsSync(triagePath)){
      try{ triage=JSON.parse(fs.readFileSync(triagePath,"utf8")); }catch{}
    }
    agentMeta = { ...agentMeta, correctness, correct, tp, tn, fp, fn, checks, triage, artifact: fs.existsSync(lib)?fs.readFileSync(lib,"utf8"):"" };
    log("agent grade fake-bug", { correct, correctness, tp, tn, fp, fn, steps, finished });
  }

  return submit(model.id, testId, artifact || `(empty agent artifact ${testId})`, {
    durationMs: Date.now() - started,
    correctness,
    agentMeta,
    notes: `mpg-meta-run agent · ${MODEL} · ${REASONING} · steps=${steps} finished=${finished?1:0} · no-subagents`
  });
}

async function main(){
  if(!KEY) die("Set META_PERSONAL_API_KEY in the environment");
  log("log file", LOG);
  log("config", { model: MODEL, reasoning: REASONING, base: BASE, meta: META_BASE });
  await ensureStudio();
  const model = await ensureModel();

  const { TESTS, buildPromptBlueprint } = await import(pathToFileURL(path.join(ROOT, "benchmark-config.mjs")).href);
  const only = flag("tests");
  const testIds = only
    ? String(only).split(",").map(s => s.trim()).filter(Boolean)
    : TESTS.map(t => t.id);

  // Prefer reason/agent first for signal, then builds (user noted small tests land faster).
  // Still run ALL requested; order: reason, agent, build.
  const rank = (id) => {
    const t = TESTS.find(x => x.id === id);
    if(!t) return 99;
    if(t.category === "Reason") return 1;
    if(t.tier === "agent") return 2;
    return 3;
  };
  testIds.sort((a,b) => rank(a) - rank(b) || (TESTS.find(t=>t.id===a)?.order||0) - (TESTS.find(t=>t.id===b)?.order||0));

  log("plan", testIds);
  const summary = [];
  for(const testId of testIds){
    const test = TESTS.find(t => t.id === testId);
    if(!test){ log("skip unknown", testId); continue; }
    try{
      const bp = buildPromptBlueprint(testId);
      let result;
      if(test.tier === "agent") result = await runAgent(model, testId, bp);
      else result = await runSimple(model, testId, bp);
      summary.push({ testId, ok:true, score: result.score, resultId: result.id });
    }catch(err){
      log("ERROR", testId, err.message || String(err));
      summary.push({ testId, ok:false, error: err.message || String(err) });
    }
  }
  log("DONE", summary);
  console.log(JSON.stringify({ ok:true, modelId: model.id, log: LOG, summary }, null, 2));
}

main().catch(err => die(err.stack || err.message));
