#!/usr/bin/env node
/**
 * Drive a Stone Labs Proving Ground battery against a target model (monitored).
 * The CURRENT agent orchestrates; the TARGET model is the specimen.
 * No subagents of the specimen. Direct provider API + studio submits.
 *
 *   node --experimental-sqlite scripts/mpg-drive.mjs --list "muse"
 *   node --experimental-sqlite scripts/mpg-drive.mjs --model "muse spark" --reasoning xhigh
 *   node --experimental-sqlite scripts/mpg-drive.mjs --model muse-spark-1.1 --tests diablo,drone-nyc
 */
import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { spawn, spawnSync } from "child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BASE = process.env.MPG_BASE || "http://127.0.0.1:8777";
const MODELS_JSON = process.env.PI_MODELS_JSON
  || "C:/GLOBAL-AGENT-CONFIGS/models.json";
const RUNS = path.join(ROOT, ".runs");
const STARTED = Date.now();
const LOG = path.join(RUNS, `drive-${STARTED}.log`);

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

function loadKeyLocal(){
  try{
    const raw = fs.readFileSync(path.join(ROOT, "key.local.js"), "utf8");
    const m = raw.match(/sk-or-[A-Za-z0-9_-]+/);
    return m ? m[0] : null;
  }catch{ return null; }
}

function resolveEnvKey(expr){
  if(!expr) return null;
  if(expr.startsWith("$")) return process.env[expr.slice(1)] || null;
  return expr;
}

function providerKey(provider, cfg){
  const fromCfg = resolveEnvKey(cfg.apiKey);
  if(fromCfg) return fromCfg;
  const map = {
    meta: ["META_PERSONAL_API_KEY"],
    openrouter: ["OPENROUTER_RL_API_KEY", "OPENROUTER_API_KEY"],
    zai: ["Z_AI_API_KEY"],
    "zai-assistant-mcp": ["ZAI_ASSISTANT_MCP_API_KEY", "Z_AI_API_KEY"],
    fireworks: ["FIREWORKS_API_KEY"],
    "fireworks-personal": ["FIREWORKS_PERSONAL_API_KEY", "FIREWORKS_API_KEY"],
    moonshot: ["MOONSHOT_API_KEY"],
    xai: ["GROK_API_KEY"],
    "xai-personal": ["GROK_PERSONAL_API_KEY", "GROK_API_KEY"],
    vllm: ["VLLM_API_KEY"],
    anthropic: ["ANTHROPIC_API_KEY"],
    openai: ["OPENAI_API_KEY"]
  };
  for(const name of (map[provider] || [])){
    if(process.env[name]) return process.env[name];
  }
  if(provider === "openrouter") return loadKeyLocal();
  if(provider === "vllm") return process.env.VLLM_API_KEY || "vllm";
  return null;
}

function catalog(){
  const raw = JSON.parse(fs.readFileSync(MODELS_JSON, "utf8"));
  const providers = raw.providers || raw;
  const out = [];
  for(const [provider, cfg] of Object.entries(providers)){
    if(!cfg || typeof cfg !== "object" || !Array.isArray(cfg.models)) continue;
    for(const m of cfg.models){
      out.push({
        provider,
        id: m.id,
        name: m.name || m.id,
        api: m.api || cfg.api || "openai-completions",
        baseUrl: (m.baseUrl || cfg.baseUrl || "").replace(/\/$/, ""),
        reasoning: Boolean(m.reasoning || m.thinkingLevelMap),
        thinkingLevelMap: m.thinkingLevelMap || null,
        maxTokens: m.maxTokens || cfg.maxTokens || 65536,
        contextWindow: m.contextWindow || null,
        keyExpr: m.apiKey || cfg.apiKey || null
      });
    }
  }
  return out;
}

function norm(s){ return String(s||"").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }
function tokens(s){ return norm(s).split(/\s+/).filter(Boolean); }

function scoreMatch(query, item){
  const q = norm(query);
  if(!q) return 0;
  const hay = norm(`${item.provider} ${item.id} ${item.name}`);
  const idn = norm(item.id);
  const namen = norm(item.name);
  let score = 0;
  if(hay === q || idn === q || namen === q) score += 1000;
  if(idn.includes(q) || namen.includes(q) || hay.includes(q)) score += 400;
  if(q.includes(idn) || q.includes(namen)) score += 250;
  for(const t of tokens(query)){
    if(hay.includes(t)) score += 40;
    if(idn.split(/[\s\/_.-]+/).includes(t)) score += 30;
  }
  // light preference for exact provider hits
  if(norm(item.provider) === tokens(query)[0]) score += 20;
  return score;
}

function fuzzyFind(query, { limit=8 } = {}){
  const items = catalog().map(item => ({ ...item, score: scoreMatch(query, item) }))
    .filter(item => item.score > 0)
    .sort((a,b) => b.score - a.score || a.name.localeCompare(b.name));
  return items.slice(0, limit);
}

function pickModel(query){
  const hits = fuzzyFind(query, { limit: 8 });
  if(!hits.length) die(`No model matched ${JSON.stringify(query)}. Try --list.`);
  const best = hits[0];
  const second = hits[1];
  // Ambiguous if top two are close and query didn't uniquely pin id
  if(second && best.score < 1000 && second.score >= best.score * 0.9 && best.score - second.score < 50){
    log("ambiguous candidates", hits.map(h => ({ provider:h.provider, id:h.id, name:h.name, score:h.score })));
    die(`Ambiguous model query ${JSON.stringify(query)}. Top hits: ${hits.slice(0,5).map(h=>`${h.provider}/${h.id}`).join(", ")}. Pass a more specific id.`);
  }
  return best;
}

function mapReasoning(item, level){
  const want = String(level || "xhigh").toLowerCase();
  if(!item.reasoning && !item.thinkingLevelMap) return null;
  if(item.thinkingLevelMap){
    if(want in item.thinkingLevelMap) return item.thinkingLevelMap[want];
    if(want === "max" && "xhigh" in item.thinkingLevelMap) return item.thinkingLevelMap.xhigh;
  }
  return want;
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
  // try start
  log("studio down; attempting start");
  // Start through launch-studio.ps1 so the studio loads its keys from secret-store (monkey-models/prd).
  // A bare "node server.mjs" has no OpenRouter key and every OpenRouter run fails with "key not configured".
  spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "launch-studio.ps1")], {
    cwd: ROOT, detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, PG_NO_OPEN: "1" }
  }).unref();
  for(let i=0;i<30;i++){
    await new Promise(r => setTimeout(r, 250));
    try{ const h = await api("/api/health"); if(h?.ok) return h; }catch{}
  }
  die("Studio not reachable at " + BASE);
}

function prettyName(item){
  return item.name || item.id.split("/").pop();
}

async function ensureRoster(item, reasoning){
  const providerLabel = item.provider === "meta" ? "Muse"
    : item.provider === "openrouter" ? (item.id.split("/")[0] || "OpenRouter")
    : item.provider;
  const rosterId = flag("roster-id");
  if(rosterId){
    // Reuse an existing roster entry instead of creating a duplicate card.
    // Strict integer parse to prevent silent coercion bugs.
    const rid = parseInt(String(rosterId), 10);
    if(!Number.isSafeInteger(rid) || rid <= 0) die(`Invalid --roster-id ${JSON.stringify(rosterId)}. Must be a positive integer.`);
    const all = await api("/api/models");
    const existing = (Array.isArray(all) ? all : []).find(m => Number(m.id) === rid);
    if(!existing) die(`No roster model found for --roster-id ${rid}`);
    // Validate the roster card matches the requested specimen to prevent
    // silently submitting results under the wrong model (typo / stale id).
    const existingProvider = String(existing.provider || "").toLowerCase();
    if(existingProvider && existingProvider !== providerLabel.toLowerCase()){
      die(`--roster-id ${rid} is model "${existing.display_name}" (provider=${existing.provider}) but the specimen is ${item.provider}/${item.id} (provider=${providerLabel}). Refusing to reuse a mismatched roster card.`);
    }
    log("roster", { id: existing.id, name: existing.display_name, reasoning: existing.reasoning_level, specimen: `${item.provider}/${item.id}`, reused: true });
    return existing;
  }
  const displayName = flag("name") || `Pi: ${prettyName(item)} (monitored)`;
  const model = await api("/api/models", {
    method: "POST",
    body: {
      source: "manual",
      displayName,
      provider: providerLabel,
      reasoningLevel: reasoning || null
    }
  });
  log("roster", { id: model.id, name: model.display_name, reasoning: model.reasoning_level, specimen: `${item.provider}/${item.id}` });
  return model;
}

function extractResponseText(payload){
  if(!payload) return "";
  if(typeof payload.output_text === "string" && payload.output_text.trim()) return payload.output_text;
  const chunks = [];
  const outs = Array.isArray(payload.output) ? payload.output : [];
  for(const item of outs){
    if(!item || item.type === "reasoning") continue;
    if(item.type === "message" && Array.isArray(item.content)){
      for(const part of item.content){
        if(part && (part.type === "output_text" || part.type === "text") && typeof part.text === "string") chunks.push(part.text);
      }
    }
  }
  if(chunks.length) return chunks.join("");
  if(typeof payload.choices?.[0]?.message?.content === "string") return payload.choices[0].message.content;
  return "";
}

// Moonshot thinks for minutes before answering; a non-streaming call sends no headers
// until it finishes, so Node's 5 minute headers timeout kills it. Stream and reassemble.
async function readChatSse(res){
  const dec = new TextDecoder(); const reader = res.body.getReader();
  let buf = "", content = "", reasoning = "", finish = null, usage = null;
  const eat = (line) => {
    if(!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if(!data || data === "[DONE]") return;
    let j; try{ j = JSON.parse(data); }catch{ return; }
    if(j.usage) usage = j.usage;
    const c = j.choices?.[0]; if(!c) return;
    if(c.delta?.content) content += c.delta.content;
    if(c.delta?.reasoning_content) reasoning += c.delta.reasoning_content;
    if(c.finish_reason) finish = c.finish_reason;
  };
  for(;;){
    const { done, value } = await reader.read();
    if(done) break;
    buf += dec.decode(value, { stream:true });
    let nl; while((nl = buf.indexOf("\n")) >= 0){ eat(buf.slice(0, nl).trim()); buf = buf.slice(nl + 1); }
  }
  if(buf.trim()) eat(buf.trim());
  const message = { role:"assistant", content };
  if(reasoning) message.reasoning_content = reasoning;
  return JSON.stringify({ choices:[{ message, finish_reason: finish || "stop" }], usage: usage || {} });
}

async function callModel(item, { messages, maxTokens, reasoning }){
  const key = providerKey(item.provider, item);
  if(!key) die(`No API key for provider ${item.provider}. Set the env var from secret-store and retry.`);
  const baseUrl = item.baseUrl || (
    item.provider === "openrouter" ? "https://openrouter.ai/api/v1"
    : item.provider === "meta" ? "https://api.meta.ai/v1"
    : null
  );
  if(!baseUrl) die(`No baseUrl for ${item.provider}/${item.id}`);

  const isResponses = /responses/i.test(item.api || "");
  const started = Date.now();

  if(isResponses){
    const body = {
      model: item.id,
      input: messages.map(m => ({
        role: m.role,
        content: [{ type: m.role === "assistant" ? "output_text" : "input_text", text: m.content }]
      })),
      max_output_tokens: maxTokens,
      temperature: item.provider === "moonshot" ? 1 : 0,
      store: false
    };
    if(reasoning) body.reasoning = { effort: reasoning };
    const res = await fetch(`${baseUrl}/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90 * 60_000)
    });
    const text = await res.text();
    let data; try{ data = JSON.parse(text); }catch{ data = { raw:text }; }
    if(!res.ok) throw new Error(`${item.provider} responses HTTP ${res.status}: ${text.slice(0,500)}`);
    const output = extractResponseText(data).trim();
    log("complete", { api:"responses", ms:Date.now()-started, outChars:output.length, status:data.status, usage:data.usage||null });
    if(!output) throw new Error("empty visible output (reasoning-only or parse miss)");
    return { output, durationMs: Date.now()-started, usage: data.usage||{} };
  }

  // Chat completions (OpenRouter, Z.ai, Fireworks, vLLM, LM Studio, ...)
  const body = {
    model: item.id,
    messages,
    max_tokens: maxTokens,
    temperature: item.provider === "moonshot" ? 1 : 0
  };
  if(reasoning){
    body.reasoning = { effort: reasoning };
    // some stacks also accept top-level reasoning_effort
    body.reasoning_effort = reasoning;
  }
  const headers = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json"
  };
  if(item.provider === "openrouter"){
    headers["HTTP-Referer"] = "http://localhost:8777";
    headers["X-Title"] = "Stone Labs Proving Ground";
  }
  // Retry transient failures: 429, 5xx, empty content, or finish_reason "error".
  // Some reasoning models also emit native tool_calls on agentic prompts;
  // convert those to the text JSON-line protocol the agent loop expects.
  // Generous budget: Google AI Studio intermittently returns finish_reason "error"
  // with empty content on multi-turn agentic prompts; more attempts + longer
  // backoff rides through the transient upstream instability.
  const MAX_ATTEMPTS = 6;
  const BACKOFF_BASE = 3000;
  const PER_ATTEMPT_TIMEOUT = Number(process.env.MPG_ATTEMPT_MIN || 10) * 60_000;  // 10 min per attempt (was 90 min)
  const TOTAL_DEADLINE = Number(process.env.MPG_TOTAL_MIN || 15) * 60_000;       // 15 min total across all retries
  let lastErr = null;
  let fellBack = false;
  let retryCount = 0;
  let accUsage = { prompt_tokens:0, completion_tokens:0, total_tokens:0, cost:0 };

  for(let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++){
    // Circuit breaker: stop retrying if total deadline exceeded
    if(Date.now() - started > TOTAL_DEADLINE){
      log("deadline-exceeded", { attempt, elapsedMs: Date.now()-started });
      break;
    }
    let res, text;
    try{
      const streaming = item.provider === "moonshot";
      const sendBody = streaming ? { ...body, stream:true, stream_options:{ include_usage:true } } : body;
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST", headers, body: JSON.stringify(sendBody),
        signal: AbortSignal.timeout(PER_ATTEMPT_TIMEOUT)
      });
      text = (streaming && res.ok) ? await readChatSse(res) : await res.text();
    }catch(netErr){
      lastErr = new Error(`${item.provider} chat network error: ${netErr.message}`);
      retryCount++;
      if(attempt < MAX_ATTEMPTS){
        log("retry", { attempt, reason: netErr.message });
        await new Promise(r => setTimeout(r, BACKOFF_BASE * attempt));
      }
      continue;
    }
    let data; try{ data = JSON.parse(text); }catch{ data = { raw:text }; }
    if(!res.ok){
      const transient = res.status === 429 || res.status >= 500;
      lastErr = new Error(`${item.provider} chat HTTP ${res.status}: ${text.slice(0,500)}`);
      if(transient && attempt < MAX_ATTEMPTS){
        retryCount++;
        log("retry", { attempt, status: res.status });
        await new Promise(r => setTimeout(r, BACKOFF_BASE * attempt));
        continue;
      }
      throw lastErr;
    }
    const choice = data.choices?.[0];
    const finish = choice?.finish_reason || null;
    let output = String(choice?.message?.content || "").trim();

    // Accumulate usage across all attempts that return it (P1 #8)
    if(data.usage){
      accUsage.prompt_tokens += Number(data.usage.prompt_tokens || 0);
      accUsage.completion_tokens += Number(data.usage.completion_tokens || 0);
      accUsage.total_tokens += Number(data.usage.total_tokens || 0);
      accUsage.cost += Number(data.usage.cost || 0);
    }

    // Native tool_calls: convert to text JSON lines so the text-protocol agent
    // loop can execute them. Handles both empty-content and combined-content
    // responses (P1 #5: append calls when text is also present).
    if(Array.isArray(choice?.message?.tool_calls) && choice.message.tool_calls.length){
      const calls = [];
      let malformed = false;
      for(const tc of choice.message.tool_calls){
        const fn = tc.function?.name || "";
        // P1 #6: validate tool call has a non-empty function name and parseable args
        if(!fn){ malformed = true; break; }
        let args = {};
        try{ args = JSON.parse(tc.function?.arguments || "{}"); }catch{ malformed = true; break; }
        calls.push(JSON.stringify({ tool: fn, args }));
      }
      if(!malformed){
        const callText = calls.join("\n");

        output = output ? output + "\n" + callText : callText;

        log("tool_calls->text", { attempt, count: choice.message.tool_calls.length, appended: !!String(choice?.message?.content||"").trim() });
      }else{
        log("malformed-tool-calls", { attempt, finish });
        // Treat malformed tool calls as a retryable failure
        output = "";
      }
    }

    log("complete", { api:"chat", attempt, ms:Date.now()-started, outChars:output.length, finish, usage:data.usage||null });

    // Accept any non-empty output. Some providers (e.g. Google AI Studio via
    // OpenRouter) return finish_reason "error" with zeroed usage but valid
    // content on agentic prompts; the content is usable.
    if(output){
      // Primary metrics from the successful attempt (what produced the output).
      // spent_* keeps total spend across retries for cost accounting only.
      const last = data.usage || {};
      const rt = Number(last.completion_tokens_details?.reasoning_tokens || last.reasoning_tokens || 0) || 0;
      const usageOut = {
        prompt_tokens: Number(last.prompt_tokens || 0) || 0,
        completion_tokens: Number(last.completion_tokens || 0) || 0,
        total_tokens: Number(last.total_tokens || 0) || 0,
        cost: accUsage.cost || last.cost || null,
        retries: retryCount,
        fellBack,
        spent_prompt_tokens: accUsage.prompt_tokens,
        spent_completion_tokens: accUsage.completion_tokens,
        spent_total_tokens: accUsage.total_tokens,
        spent_cost: accUsage.cost
      };
      if(rt > 0){
        usageOut.reasoning_tokens = rt;
        usageOut.completion_tokens_details = { reasoning_tokens: rt };
      }
      return { output, durationMs: Date.now()-started, usage: usageOut, fellBack, retryCount, finishReason: finish };
    }
    lastErr = new Error("empty chat content");
    // Fast fallback: if reasoning is enabled and we got empty content, strip
    // reasoning for the next attempt. Some providers (e.g. Gemini 3.5 Flash-Lite
    // via Google AI Studio) error on multi-turn + reasoning. (P1 #9: check
    // either reasoning field, not just body.reasoning truthiness)
    if(body.reasoning || body.reasoning_effort){
      delete body.reasoning;
      delete body.reasoning_effort;
      fellBack = true;
      log("reasoning-fallback", { attempt, finish });
      continue;
    }
    if(attempt < MAX_ATTEMPTS){
      retryCount++;
      log("retry", { attempt, reason: lastErr.message, finish });
      await new Promise(r => setTimeout(r, BACKOFF_BASE * attempt));
      continue;
    }
  }
  throw lastErr || new Error("empty chat content");
}

async function submit(modelId,testId,output,{durationMs=0,notes="",correctness=undefined,agentMeta=undefined,usage=undefined,artifactPreflight=undefined,artifactRepairPasses=0}={}){
  const body = {
    modelId, testId, output, durationMs,
    notes: notes || "mpg-drive monitored · no-subagents",
    autoScore: true
  };
  if(correctness != null) body.correctness = correctness;
  if(agentMeta && typeof agentMeta==="object") body.agentMeta = agentMeta;
  if(usage && typeof usage==="object") body.usage = usage;
  if(artifactPreflight&&typeof artifactPreflight==="object")body.artifactPreflight=artifactPreflight;
  if(artifactRepairPasses)body.artifactRepairPasses=artifactRepairPasses;
  const result = await api("/api/results", { method:"POST", body });
  log("submitted", { testId, resultId:result.id, score:result.score, scored:result.scored, outChars:String(output||"").length });
  return result;
}

function cleanArtifact(output, testId){
  let cleaned = String(output||"").trim();
  
  const blocks = [...cleaned.matchAll(/```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)```/g)].map(m => m[1]);
  if(blocks.length) cleaned = blocks.sort((a,b)=>b.length-a.length)[0].trim();
  return cleaned;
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
    cwd: extraEnv.PG_SANDBOX_ROOT || ROOT, encoding: "utf8",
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

function mergeDriveUsage(left={},right={}){
  const merged={...left,...right};
  for(const key of ["prompt_tokens","completion_tokens","total_tokens","input_tokens","output_tokens","cost","spent_prompt_tokens","spent_completion_tokens","spent_total_tokens","spent_cost"]){
    const a=Number(left?.[key]||0),b=Number(right?.[key]||0);
    if(a||b)merged[key]=a+b;
  }
  const reasoning=Number(left?.reasoning_tokens||left?.completion_tokens_details?.reasoning_tokens||0)+Number(right?.reasoning_tokens||right?.completion_tokens_details?.reasoning_tokens||0);
  if(reasoning){merged.reasoning_tokens=reasoning;merged.completion_tokens_details={reasoning_tokens:reasoning}}
  return merged;
}
function smokeFailureText(report){
  return(report?.failures||[]).map(item=>`${item.code}: ${item.detail}`).join(" | ").slice(0,1600)||"browser artifact is not video-ready";
}
function smokeScore(report){
  if(report?.available===false)return Number.POSITIVE_INFINITY;
  const weights={runtime_error:20,three_missing:15,canvas_missing:15,render_loop_missing:12,controls_missing:8,controls_inert:10,flight_too_slow_or_blocked:8,intro_gate:5,scene_too_dark:4,visual_unreadable:6};
  return(report?.failures||[]).reduce((sum,item)=>sum+(weights[item.code]||3),0);
}
async function runSimple(item,roster,testId,blueprint,reasoning){
  log("START simple",testId);
  const messages=blueprint.messages.map(message=>({role:message.role,content:message.content}));
  const maxTokens=blueprint.params?.max_tokens||item.maxTokens||65536;
  let generated=await callModel(item,{messages,maxTokens,reasoning});
  let artifact=cleanArtifact(generated.output,testId);
  let durationMs=generated.durationMs,usage=generated.usage||{},fellBack=Boolean(generated.fellBack),retryCount=generated.retryCount||0;
  let artifactPreflight=null,artifactRepairPasses=0;
  if(testId==="diablo"||testId==="drone-nyc"){
    artifactPreflight=await api("/api/artifacts/preflight",{method:"POST",body:{testId,output:artifact}});
    let best={artifact,report:artifactPreflight,score:smokeScore(artifactPreflight)};
    while(artifactPreflight.available!==false&&!artifactPreflight.ok&&artifactRepairPasses<2){
      artifactRepairPasses+=1;
      log("artifact-repair",{testId,pass:artifactRepairPasses,failures:artifactPreflight.failures});
      let repaired;
      try{repaired=await callModel(item,{
        messages:[
          ...messages,
          {role:"assistant",content:best.artifact},
          {role:"user",content:`BROWSER PREFLIGHT FAILED. Repair this artifact in place with the smallest reliable changes. Failures: ${smokeFailureText(artifactPreflight)}\n\nReturn ONLY one complete corrected HTML document. Preserve working visuals and mechanics. Controls must be visible immediately, runtime errors must be gone, and Fifth Avenue flight must average at least 30 m/s and clear 120 meters in four seconds with W + Shift, above any no-input camera motion.`}
        ],
        maxTokens,reasoning:reasoning?mapReasoning(item,"low"):null
      })}catch(error){log("artifact-repair-failed",{testId,pass:artifactRepairPasses,error:error.message});break}
      durationMs+=repaired.durationMs||0;
      usage=mergeDriveUsage(usage,repaired.usage||{});
      fellBack=fellBack||Boolean(repaired.fellBack);
      retryCount+=repaired.retryCount||0;
      const candidate=cleanArtifact(repaired.output,testId);
      if(!candidate)break;
      const candidateReport=await api("/api/artifacts/preflight",{method:"POST",body:{testId,output:candidate}});
      if(candidateReport.available===false)break;
      const candidateScore=smokeScore(candidateReport);
      if(candidateReport.ok||candidateScore<best.score)best={artifact:candidate,report:candidateReport,score:candidateScore};
      artifact=best.artifact;artifactPreflight=best.report;
    }
    artifact=best.artifact;artifactPreflight=best.report;
    log("artifact-preflight",{testId,ok:artifactPreflight.ok,repairs:artifactRepairPasses,failures:artifactPreflight.failures});
  }
  usage={...usage,retries:retryCount,fellBack};
  return submit(roster.id,testId,artifact,{
    durationMs,usage,artifactPreflight,artifactRepairPasses,
    notes:`mpg-drive · ${item.provider}/${item.id} · reasoning=${reasoning||"none"}${fellBack?" [fell-back to no-reasoning]":""} · retries=${retryCount||0} · artifact-repairs=${artifactRepairPasses} · video-ready=${artifactPreflight?.ok??"n/a"} · no-subagents · tokens=${usage?.total_tokens??usage?.output_tokens??"?"}`
  });
}

async function runAgent(item, roster, testId, blueprint, reasoning){
  const { agentFixtureDir } = await import(pathToFileURL(path.join(ROOT, "holdouts.mjs")).href);
  const { TEST_BY_ID } = await import(pathToFileURL(path.join(ROOT, "benchmark-config.mjs")).href);
  const maxSteps = TEST_BY_ID[testId]?.maxSteps || 30;
  const fixtureDir = agentFixtureDir(testId);
  const workDir = path.join(RUNS, `drive-${testId}-${Date.now()}`);
  copyFixtureVisible(fixtureDir, workDir);
  log("START agent", testId, "workDir", workDir);

  const safe = (p) => {
    const base = path.resolve(workDir);
    const abs = path.resolve(base, p || ".");
    const rel = path.relative(base, abs);
    if(rel && (rel === ".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel))) throw new Error("path escapes sandbox");
    return abs;
  };
  const execTool = (name, args={}) => {
    if(name === "list") return fs.readdirSync(safe(args.path||"."), { withFileTypes:true }).map(e => e.isDirectory()?e.name+"/":e.name).join("\n");
    if(name === "read") return fs.readFileSync(safe(args.path), "utf8");
    if(name === "write"){ fs.mkdirSync(path.dirname(safe(args.path)), { recursive:true }); fs.writeFileSync(safe(args.path), String(args.content??""), "utf8"); return "ok"; }
    if(name === "run_tests" || name === "run_code"){
      const r = testId === "datatool"
        ? runSandboxEval("data-code", safe("solution.js"), { PG_SANDBOX_ROOT: workDir, PG_FIXTURE_DIR: fixtureDir })
        : runSandboxEval("fake-smoke", safe("lib.mjs"), { PG_SANDBOX_ROOT: workDir, PG_FIXTURE_DIR: fixtureDir });
      return (r.stdout||"") + (r.stderr||"");
    }
    if(name === "done") return "done";
    return "unknown tool";
  };

  let messages = blueprint.messages.map(m => ({ role:m.role, content:m.content }));
  messages.push({
    role: "user",
    content: `Tools: list, read, write, run_tests, done.
Reply with ONLY JSON lines like {"tool":"read","args":{"path":"README.md"}}.
Call {"tool":"done","args":{"summary":"..."}} when finished.
No subagents. No other models.`
  });

  const started = Date.now();
  let finished = false, steps = 0;
  let agentFellBack = false, agentRetries = 0;
  let agentUsage = { prompt_tokens:0, completion_tokens:0, total_tokens:0, reasoning_tokens:0 };
  while(steps < maxSteps && !finished){
    steps++;
    const { output, fellBack, retryCount, usage } = await callModel(item, { messages, maxTokens: 8192, reasoning });
    if(fellBack) agentFellBack = true;
    agentRetries += retryCount || 0;
    if(usage){
      agentUsage.prompt_tokens += Number(usage.prompt_tokens||0);
      agentUsage.completion_tokens += Number(usage.completion_tokens||0);
      agentUsage.total_tokens += Number(usage.total_tokens||0);
      agentUsage.reasoning_tokens += Number(usage.reasoning_tokens || usage.completion_tokens_details?.reasoning_tokens || 0);
    }
    messages.push({ role:"assistant", content: output });
    const calls = [];
    for(const line of output.split(/\r?\n/).map(l=>l.trim()).filter(Boolean)){
      try{ const obj=JSON.parse(line); if(obj?.tool) calls.push(obj); }catch{}
    }
    if(!calls.length){
      const m = output.match(/\{[\s\S]*"tool"[\s\S]*\}/);
      if(m){ try{ const obj=JSON.parse(m[0]); if(obj.tool) calls.push(obj); }catch{} }
    }
    if(!calls.length){
      messages.push({ role:"user", content:"Emit tool JSON lines only, or {\"tool\":\"done\"}." });
      continue;
    }
    const results = [];
    for(const call of calls){
      log("tool", steps, call.tool, JSON.stringify(call.args||{}).slice(0,100));
      let result; try{ result = execTool(call.tool, call.args||{}); }catch(e){ result = "ERROR: "+e.message; }
      if(call.tool === "done") finished = true;
      results.push(`# ${call.tool}\n${String(result).slice(0,6000)}`);
    }
    messages.push({ role:"user", content: results.join("\n\n") });
  }

  let artifact = "", correctness = 0;
  let agentMeta = { task:testId, model:`${item.provider}/${item.id}`, status:"complete", steps, deathStep: finished?null:steps, finished };
  if(testId === "datatool"){
    const solution = path.join(workDir, "solution.js");
    artifact = fs.existsSync(solution) ? fs.readFileSync(solution, "utf8") : "";
    runSandboxEval("data-code", solution, { PG_SANDBOX_ROOT: workDir, PG_FIXTURE_DIR: fixtureDir });
    const { gradeDataToolOutput } = await import("../data-grader.mjs");
    const graded = gradeDataToolOutput(fixtureDir, workDir, "datatool", `${item.provider}/${item.id}`, { steps, finished, deathStep: finished?null:steps });
    correctness = graded.correctness;
    agentMeta = {
      ...agentMeta, correctness,
      structureScore: graded.structureScore, matchScore: graded.matchScore, fxScore: graded.fxScore,
      voidsScore: graded.voidsScore, entityScore: graded.entityScore, exceptionScore: graded.exceptionScore,
      balanceScore: graded.balanceScore, complete: graded.complete, fxOk: graded.fxOk, entityOk: graded.entityOk,
      voidsOk: graded.voidsOk, refundsOk: graded.refundsOk, exceptionsOk: graded.exceptionsOk, balanceOk: graded.balanceOk,
      unmatchedUsd: graded.unmatchedUsd, checks: graded.checks, visualHtml: graded.visualHtml,
      goldCounts: graded.goldCounts, artifact: graded.artifact
    };
  }else{
    const lib = path.join(workDir, "lib.mjs");
    const reports = path.join(workDir, "REPORTS.md");
    const triagePath = path.join(workDir, "triage.json");
    artifact = ["=== lib.mjs ===", fs.existsSync(lib)?fs.readFileSync(lib,"utf8"):"", "=== REPORTS.md ===", fs.existsSync(reports)?fs.readFileSync(reports,"utf8"):""].join("\n");
    const evaled = runSandboxEval("fake-grade", lib);
    const marker = (evaled.stdout||"").match(/PG_EVAL_JSON:(\{.*\})/);
    let evaluated={checks:[]}; try{ if(marker) evaluated=JSON.parse(marker[1]); }catch{}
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
  }
  // Normalize agent usage so UI can read reasoning via nested or flat key.
  if(agentUsage.reasoning_tokens > 0){
    agentUsage.completion_tokens_details = { reasoning_tokens: agentUsage.reasoning_tokens };
  }
  return submit(roster.id, testId, artifact || `(empty ${testId})`, {
    durationMs: Date.now()-started,
    correctness,
    agentMeta, usage: agentUsage,
    notes: `mpg-drive agent · ${item.provider}/${item.id} · steps=${steps} finished=${finished?1:0}${agentFellBack?" [fell-back to no-reasoning]":""} · retries=${agentRetries} · no-subagents`
  });
}

async function main(){
  const listQ = flag("list");
  if(listQ === true || typeof listQ === "string"){
    const q = listQ === true ? (flag("model") || "") : listQ;
    const hits = q ? fuzzyFind(q, { limit: 20 }) : catalog().map(i => ({...i, score:0}));
    console.log(JSON.stringify(hits.map(h => ({
      score: h.score, provider: h.provider, id: h.id, name: h.name, api: h.api, baseUrl: h.baseUrl
    })), null, 2));
    return;
  }

  const query = flag("model") || flag("m") || process.argv[2];
  if(!query || query.startsWith("--")) die("Usage: mpg-drive.mjs --model \"muse spark\" [--reasoning xhigh] [--tests a,b] [--name \"...\"]");

  const reasoningWant = flag("reasoning", "xhigh");
  const item = pickModel(query);
  const reasoning = mapReasoning(item, reasoningWant);
  log("selected", { provider:item.provider, id:item.id, name:item.name, api:item.api, baseUrl:item.baseUrl, reasoning });
  log("log", LOG);

  await ensureStudio();
  const roster = await ensureRoster(item, reasoning || reasoningWant);

  const { TESTS, buildPromptBlueprint } = await import(pathToFileURL(path.join(ROOT, "benchmark-config.mjs")).href);
  const only = flag("tests");
  let testIds = only ? String(only).split(",").map(s=>s.trim()).filter(Boolean) : TESTS.map(t=>t.id);
  const rank = (id) => {
    const t = TESTS.find(x => x.id === id);
    if(!t) return 99;
    if(t.category === "Reason") return 1;
    if(t.tier === "agent") return 2;
    return 3;
  };
  testIds = testIds.sort((a,b)=>rank(a)-rank(b)||(TESTS.find(t=>t.id===a)?.order||0)-(TESTS.find(t=>t.id===b)?.order||0));
  log("plan", testIds);

  const summary = [];
  for(const testId of testIds){
    const test = TESTS.find(t => t.id === testId);
    if(!test){ summary.push({ testId, ok:false, error:"unknown test" }); continue; }
    try{
      const bp = buildPromptBlueprint(testId);
      const result = test.tier === "agent"
        ? await runAgent(item, roster, testId, bp, reasoning)
        : await runSimple(item, roster, testId, bp, reasoning);
      summary.push({ testId, ok:true, score:result.score, resultId:result.id });
    }catch(err){
      log("ERROR", testId, err.message || String(err));
      summary.push({ testId, ok:false, error: err.message || String(err) });
    }
  }
  log("DONE", summary);
  console.log(JSON.stringify({
    ok: true,
    specimen: { provider:item.provider, id:item.id, name:item.name },
    rosterId: roster.id,
    reasoning: reasoning || reasoningWant,
    log: LOG,
    summary
  }, null, 2));
}

main().catch(err => die(err.stack || err.message));
