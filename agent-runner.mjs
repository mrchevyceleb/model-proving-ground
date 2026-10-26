#!/usr/bin/env node
/**
 * Stone Labs Proving Ground - agent-tier runner
 *
 *   node agent-runner.mjs fake-bug  --model moonshotai/kimi-k2 --max-steps 40
 *   node agent-runner.mjs datatool  --model z-ai/glm-4.6
 *
 * Needs Node 18+ and OPENROUTER_API_KEY in the environment.
 *
 * It copies the chosen fixture into a fresh sandbox under ./.runs/, gives the
 * model a tiny set of path-scoped file tools plus a fixed test tool, lets it
 * work until done(), then grades the result 0-100 (70 correctness / 30 you).
 * Submitted modules execute in sandbox-evaluator.mjs without OS or network globals.
 *
 * Underscore-prefixed files in a fixture are NEVER copied into the sandbox, so
 * the model can't see solution keys.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawnSync } from "child_process";
import { TEST_BY_ID, AGENT_TOOL_SCHEMA as TOOL_SCHEMA, buildPromptBlueprint } from "./benchmark-config.mjs";
import { agentFixtureDir, holdoutsActive, activeSeasonMeta } from "./holdouts.mjs";
import { gradeDataToolOutput } from "./data-grader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OPENROUTER_API = "https://openrouter.ai/api/v1/chat/completions";
let KEY = process.env.OPENROUTER_API_KEY;
// Fall back to the baked local key file (same one tester.html uses).
if(!KEY){
  try{ const m = fs.readFileSync(path.join(__dirname,"key.local.js"),"utf8").match(/sk-or-[A-Za-z0-9_-]+/); if(m) KEY = m[0]; }catch(e){}
}
// Qwen Token Plan key (sk-sp-...) for preview models not on OpenRouter yet.
const QWEN_KEY = process.env.QWEN_API_KEY || (()=>{ try{ return fs.readFileSync(path.join(__dirname,"key.local.js"),"utf8").match(/sk-sp-[A-Za-z0-9_.-]+/)?.[0]||""; }catch{ return ""; } })();

// The fixed evaluator receives only OS essentials. Copying the trusted driver
// environment would needlessly expose the OpenRouter key and other credentials.
const CHILD_ENV = {};
for(const name of ["PATH","Path","PATHEXT","SystemRoot","WINDIR","COMSPEC","TEMP","TMP","HOME","USERPROFILE"]){
  if(process.env[name]) CHILD_ENV[name]=process.env[name];
}
CHILD_ENV.PG_AGENT_SANDBOX="1";
CHILD_ENV.NODE_NO_WARNINGS="1";

/* ---------------- args ---------------- */
const argv = process.argv.slice(2);
const task = argv[0];
function flag(name, def){ const i = argv.indexOf("--"+name); return i>=0 ? argv[i+1] : def; }
const model = flag("model", "z-ai/glm-4.6");
const endpointArg = flag("endpoint", null);
const sourceArg = flag("source", null);
// Resolve endpoint: explicit --endpoint wins; a qwen source without --endpoint
// defaults to the Qwen Token Plan base so a bare `--source qwen` direct run never
// sends the Qwen bearer token to OpenRouter by accident.
const QWEN_DEFAULT_API = (process.env.QWEN_BASE_URL || "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1").replace(new RegExp("/+$"), "") + "/chat/completions";
const ZAI_DEFAULT_API = (process.env.ZAI_BASE_URL || "https://api.z.ai/api/coding/paas/v4").replace(new RegExp("/+$"), "") + "/chat/completions";
const XAI_DEFAULT_API = (process.env.XAI_BASE_URL || "https://api.x.ai/v1").replace(new RegExp("/+$"), "") + "/chat/completions";
const GOOGLE_DEFAULT_API = (process.env.GOOGLE_API_BASE || "https://generativelanguage.googleapis.com/v1beta/openai").replace(new RegExp("/+$"), "") + "/chat/completions";
const MOONSHOT_DEFAULT_API = (process.env.MOONSHOT_BASE_URL || "https://api.moonshot.ai/v1").replace(new RegExp("/+$"), "") + "/chat/completions";
const API = endpointArg || (sourceArg === "qwen" ? QWEN_DEFAULT_API : (sourceArg === "zai" ? ZAI_DEFAULT_API : (sourceArg === "xai" ? XAI_DEFAULT_API : (sourceArg === "google" ? GOOGLE_DEFAULT_API : (sourceArg === "moonshot" ? MOONSHOT_DEFAULT_API : (process.env.PG_MODEL_ENDPOINT || OPENROUTER_API))))));
const localEndpoint = argv.includes("--local") || /^https?:\/\/(localhost|127\.0\.0\.1)(?::\d+)?\//i.test(API);
const SOURCE = sourceArg || (localEndpoint ? "lm-studio" : "openrouter");
const isQwenSource = SOURCE === "qwen";
const isZaiSource = SOURCE === "zai";
const isXaiSource = SOURCE === "xai";
const isGoogleSource = SOURCE === "google";
const isMoonshotSource = SOURCE === "moonshot";
const moonshotMode = isMoonshotSource || isMoonshotEndpoint();
const ZAI_KEY = process.env.Z_AI_API_KEY || process.env.ZAI_CODING_CN_API_KEY || "";
const XAI_KEY = process.env.GROK_API_KEY || process.env.XAI_API_KEY || "";
const GOOGLE_KEY = process.env.GOOGLE_API_KEY || (()=>{ try{ return fs.readFileSync(path.join(__dirname,"key.local.js"),"utf8").match(/GOOGLE_API_KEY\s*=\s*"([^"]+)"/)?.[1]||""; }catch{ return ""; } })();
const MOONSHOT_KEY = process.env.MOONSHOT_API_KEY || "";
// Auth is provider-driven, not hostname-driven: an LM Studio source never sends a
// bearer token, even when reached over a LAN or Docker hostname.
const isNoAuth = SOURCE === "lm-studio" || localEndpoint;
const MAX_STEPS = parseInt(flag("max-steps", String(TEST_BY_ID[task]?.maxSteps || 30)));
const REASONING_LEVEL = flag("reasoning", null);

if(!["fake-bug","datatool"].includes(task)){
  console.error("Usage: node agent-runner.mjs <fake-bug|datatool> --model <id> [--max-steps N]");
  process.exit(1);
}
const requiredKey = isQwenSource ? QWEN_KEY : (isZaiSource ? ZAI_KEY : (isXaiSource ? XAI_KEY : (isGoogleSource ? GOOGLE_KEY : (moonshotMode ? MOONSHOT_KEY : KEY))));
if(!isNoAuth && !requiredKey){
  console.error("Set " + (isQwenSource ? "QWEN_API_KEY" : (isZaiSource ? "Z_AI_API_KEY" : (isXaiSource ? "GROK_API_KEY" : (isGoogleSource ? "GOOGLE_API_KEY" : (moonshotMode ? "MOONSHOT_API_KEY" : "OPENROUTER_API_KEY"))))) + " in your environment first.");
  process.exit(1);
}

/* ---------------- sandbox setup ---------------- */
function copyFixture(src, dst){
  fs.mkdirSync(dst, { recursive:true });
  for(const entry of fs.readdirSync(src, { withFileTypes:true })){
    if(entry.name.startsWith("_")) continue;          // hide solution/validation files
    const s = path.join(src, entry.name), d = path.join(dst, entry.name);
    if(entry.isDirectory()) copyFixture(s, d);
    else fs.copyFileSync(s, d);
  }
}
const fixtureDir = agentFixtureDir(task);
if(!fs.existsSync(fixtureDir)){ console.error("Missing fixture: "+fixtureDir); process.exit(1); }
if(holdoutsActive()){
  const meta = activeSeasonMeta();
  console.log(`== PRIVATE HOLDOUT SEASON active: ${meta?.dir ?? "?"} (seed ${meta?.seed ?? "?"})`);
  console.log(`== ${task} fixture: ${fixtureDir}`);
}
const runId = task + "-" + Date.now();
const SANDBOX = path.join(__dirname, ".runs", runId);
copyFixture(fixtureDir, SANDBOX);
console.log("== sandbox: " + SANDBOX);

/* ---------------- sandboxed tools ---------------- */
function safe(p){
  const base = path.resolve(SANDBOX);
  const abs = path.resolve(base, p);
  const rel = path.relative(base, abs);
  // rel === "" means the sandbox dir itself; anything starting with ".." or
  // an absolute path has escaped. (startsWith was unsafe: a sibling dir whose
  // name merely begins with the sandbox path would have passed.)
  if(rel !== "" && (rel === ".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel)))
    throw new Error("path escapes sandbox: "+p);
  return abs;
}
function runEvaluator(mode, sourceName){
  const result=spawnSync(process.execPath,[
    "--experimental-vm-modules",
    "--max-old-space-size=64",
    path.join(__dirname,"sandbox-evaluator.mjs"),
    mode,
    safe(sourceName)
  ],{
    cwd:SANDBOX,
    env:{ ...CHILD_ENV, PG_SANDBOX_ROOT:SANDBOX, PG_FIXTURE_DIR:fixtureDir },
    encoding:"utf8",
    timeout:20000,
    windowsHide:true,
    shell:false,
    stdio:["ignore","pipe","pipe"]
  });
  if(result.error) return `EVALUATOR ERROR: ${result.error.message}`;
  return ((result.stdout||"")+(result.stderr||"")).trim().slice(-12000);
}
const TOOLS = {
  list_files({ dir = "." } = {}){
    const abs = safe(dir);
    return fs.readdirSync(abs, { withFileTypes:true })
             .map(e => e.isDirectory() ? e.name+"/" : e.name).join("\n") || "(empty)";
  },
  read_file({ path:p }){ return fs.readFileSync(safe(p), "utf8").slice(0,60000); },
  write_file({ path:p, content }){
    if(typeof content!=="string") throw new Error("content must be text");
    if(Buffer.byteLength(content,"utf8")>1_000_000) throw new Error("file exceeds the 1 MB sandbox limit");
    const target=safe(p);
    fs.mkdirSync(path.dirname(target), { recursive:true });
    fs.writeFileSync(target, content);
    return "wrote "+p+" ("+Buffer.byteLength(content,"utf8")+" bytes)";
  },
  run_tests(){ return task==="datatool" ? TOOLS.run_code() : runEvaluator("fake-smoke","lib.mjs"); },
  run_code(){
    if(task!=="datatool") return "run_code is not available for this task";
    if(!fs.existsSync(path.join(SANDBOX,"solution.js"))) return "No solution.js in the sandbox yet. Write it with write_file first.";
    return runEvaluator("data-code","solution.js");
  },
  done({ summary = "" }){ return "DONE:"+summary; }
};
// TOOL_SCHEMA is imported above from benchmark-config.mjs (single source of truth).
// run_code is filtered out of the schema for non-datatool tasks in buildPromptBlueprint;
// mirror that here so the wire format always matches the blueprint the studio shows.
const ACTIVE_TOOLS = task==="datatool" ? TOOL_SCHEMA : TOOL_SCHEMA.filter(tool=>tool.function.name!=="run_code");

/* ---------------- agent loop ---------------- */
// TOOL_SCHEMA and the seed messages come from benchmark-config.mjs (buildPromptBlueprint),
// so the studio's prompt viewer shows literally the same bytes this runner sends.
const usage = { prompt_tokens:0, completion_tokens:0, total_tokens:0, cost:0 };
const EMPTY_STEP_RETRIES = Math.max(0, Number(process.env.PG_AGENT_EMPTY_RETRIES || 2));
const EMPTY_STEP_RETRY_MS = Math.max(250, Number(process.env.PG_AGENT_EMPTY_RETRY_MS || 1_500));
// Provider rate limits (esp. Moonshot via OpenRouter) used to zero whole agent runs
// after a single 429. Retry with backoff so a transient limit is not a capability score.
const PROVIDER_STEP_RETRIES = Math.max(0, Number(process.env.PG_AGENT_PROVIDER_RETRIES || 8));
const PROVIDER_STEP_RETRY_MS = Math.max(1_000, Number(process.env.PG_AGENT_PROVIDER_RETRY_MS || 20_000));

function sleep(ms){ return new Promise(resolve=>setTimeout(resolve, ms)); }

function accumulateUsage(u={}){
  usage.prompt_tokens += Number(u.prompt_tokens || 0);
  usage.completion_tokens += Number(u.completion_tokens || 0);
  usage.total_tokens += Number(u.total_tokens || 0);
  usage.cost += Number(u.cost || 0);
  const reasoningTokens=Number(u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? 0);
  if(reasoningTokens>0){
    usage.reasoning_tokens=Number(usage.reasoning_tokens||0)+reasoningTokens;
    usage.completion_tokens_details={ reasoning_tokens:usage.reasoning_tokens };
  }
}

// Gemini/OpenRouter sometimes returns content:null + tool_calls, or buries calls under
// function_call / reasoning-only empties. Normalize before the loop decides to die.
function normalizeAssistantMessage(raw){
  if(!raw || typeof raw!=="object") return null;
  const msg={ ...raw, role: raw.role || "assistant" };
  if(msg.content==null) msg.content="";
  let calls=Array.isArray(msg.tool_calls)?msg.tool_calls.slice():[];
  // Legacy single function_call shape
  if(!calls.length && msg.function_call && typeof msg.function_call==="object"){
    calls=[{ id:msg.function_call.id||"call_0", type:"function", function:msg.function_call }];
  }
  // Some providers nest tool calls under reasoning/toolRequest blobs.
  if(!calls.length && Array.isArray(msg.reasoning_details)){
    for(const detail of msg.reasoning_details){
      const fn=detail?.function||detail?.tool_call?.function||detail?.toolCall?.function;
      if(fn?.name){
        calls.push({
          id:detail.id||detail.tool_call?.id||`call_${calls.length}`,
          type:"function",
          function:{ name:fn.name, arguments:typeof fn.arguments==="string"?fn.arguments:JSON.stringify(fn.arguments||{}) }
        });
      }
    }
  }
  if(calls.length)msg.tool_calls=calls;
  else delete msg.tool_calls;
  return msg;
}

function describeEmptyPayload(data){
  try{
    const choice=data?.choices?.[0];
    return JSON.stringify({
      error:data?.error||null,
      choiceCount:Array.isArray(data?.choices)?data.choices.length:null,
      finish:choice?.finish_reason||null,
      nativeFinish:choice?.native_finish_reason||null,
      messageKeys:choice?.message?Object.keys(choice.message):null,
      usage:data?.usage||null
    });
  }catch{ return "(unprintable empty payload)"; }
}

function isRetryableProviderError(error){
  const msg=String(error?.message||error||"");
  if(/HTTP\s*5\d\d/i.test(msg)) return true;
  if(/HTTP\s*429|\b429\b|rate[- ]?limit|temporar(?:y|ily)|unavailable|overloaded|bad gateway|gateway timeout|cloudflare/i.test(msg)) return true;
  if(/ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|fetch failed|network|socket hang up|UND_ERR|other side closed|terminated|timeout|aborted/i.test(msg)) return true;
  return false;
}
function retryAfterMsFromError(error, attempt){
  const msg=String(error?.message||"");
  const header=msg.match(/"[Rr]etry-[Aa]fter"\s*:\s*"?(\d+)/);
  const body=msg.match(/retry_after_seconds(?:_raw)?"\s*:\s*(\d+)/);
  const hinted=Number(header?.[1]||body?.[1]||0);
  // Prefer the provider's Retry-After when present, but never wait less than our backoff floor.
  const backoff=PROVIDER_STEP_RETRY_MS*Math.pow(2, Math.min(attempt, 5));
  return Math.max(hinted>0?hinted*1000:0, backoff, 5_000);
}
function isMoonshotEndpoint(){ return /api\.moonshot\.(ai|cn)/i.test(API); }
function reasoningRequestFields(){
  if(!REASONING_LEVEL) return {};
  // Z.ai Coding Plan: GLM hybrid-thinking models reason by default; an explicit
  // reasoning envelope is not part of the OpenAI-compatible surface and can 400.
  if(isZaiSource) return {};
  // xAI: reasoning_effort is low|medium|high. No xhigh.
  if(isXaiSource){
    const map={none:"low",minimal:"low",low:"low",medium:"medium",high:"high",xhigh:"high",max:"high"};
    return { reasoning_effort: map[String(REASONING_LEVEL).toLowerCase()] || "high" };
  }
  // Google Gemini OpenAI-compatible surface: reasoning_effort takes
  // none|minimal|low|medium|high. xhigh maps to high (Argon's ceiling).
  if(isGoogleSource){
    // include_thoughts returns the thought text in content, which goes back in history
    // so the model keeps its own plan across tool turns (OpenRouter parity: Gemini 3.1 Pro
    // scored 8 on Q3 Close without it vs 100 via OpenRouter).
    const lv={none:"low",minimal:"low",low:"low",medium:"medium",high:"high",xhigh:"high",max:"high"};
    return { extra_body:{ google:{ thinking_config:{ thinking_level: lv[String(REASONING_LEVEL).toLowerCase()] || "high", include_thoughts:true } } } };
  }
  // Qwen Token Plan (DashScope compatible-mode) toggles thinking with a boolean
  // and streams reasoning under delta.reasoning_content (already captured upstream).
  if(isQwenSource){
    if(REASONING_LEVEL==="none") throw new Error("Qwen Token Plan requires thinking enabled; choose minimal or higher");
    return { enable_thinking:true };
  }
  // Moonshot direct API uses reasoning_effort (minimal|low|medium|high|max),
  // not OpenRouter's reasoning:{effort} envelope. Map xhigh -> max for max thinking.
  if(moonshotMode){
    const map={none:"minimal",minimal:"low",low:"low",medium:"medium",high:"high",xhigh:"max",max:"max"};
    return { reasoning_effort: map[String(REASONING_LEVEL).toLowerCase()] || "max" };
  }
  return { reasoning:{ effort:REASONING_LEVEL } };
}
// Moonshot can think for longer than undici's five-minute headers timeout.
// Stream the response and preserve native tool calls; dropping those calls used
// to look like an empty answer and triggered an invalid no-reasoning fallback.
async function readMoonshotChatSse(res){
  const reader=res.body.getReader();
  const decoder=new TextDecoder();
  let buffer="",content="",reasoning="",finishReason=null,usage=null;
  const toolCalls=new Map();
  const consume=line=>{
    if(!line.startsWith("data:"))return;
    const payload=line.slice(5).trim();
    if(!payload||payload==="[DONE]")return;
    let chunk;
    try{ chunk=JSON.parse(payload); }catch{ return; }
    if(chunk.error)throw new Error("Provider error: "+JSON.stringify(chunk.error).slice(0,500));
    if(chunk.usage)usage=chunk.usage;
    const choice=chunk.choices?.[0];
    if(choice?.usage)usage=choice.usage;
    if(!choice)return;
    const delta=choice.delta||{};
    if(typeof delta.content==="string")content+=delta.content;
    if(typeof delta.reasoning_content==="string")reasoning+=delta.reasoning_content;
    for(const part of delta.tool_calls||[]){
      const indexes=[...toolCalls.keys()];
      const fallback=indexes.length?Math.max(...indexes):-1;
      const index=Number.isInteger(part.index)?part.index:(part.id?fallback+1:Math.max(0,fallback));
      const call=toolCalls.get(index)||{id:"",type:"function",function:{name:"",arguments:""}};
      if(part.id)call.id=part.id;
      if(part.type)call.type=part.type;
      if(part.function?.name)call.function.name+=part.function.name;
      if(part.function?.arguments)call.function.arguments+=part.function.arguments;
      toolCalls.set(index,call);
    }
    if(choice.finish_reason)finishReason=choice.finish_reason;
  };
  while(true){
    const {done,value}=await reader.read();
    if(done)break;
    buffer+=decoder.decode(value,{stream:true});
    let newline;
    while((newline=buffer.indexOf("\n"))>=0){
      consume(buffer.slice(0,newline).trim());
      buffer=buffer.slice(newline+1);
    }
  }
  buffer+=decoder.decode();
  if(buffer.trim())consume(buffer.trim());
  if(!finishReason)throw new Error("network: stream ended without finish_reason");
  const message={role:"assistant",content,tool_calls:[...toolCalls.entries()].sort((a,b)=>a[0]-b[0]).map(([,call])=>call)};
  if(reasoning)message.reasoning_content=reasoning;
  return {choices:[{message,finish_reason:finishReason}],usage:usage||{}};
}
async function chatOnce(messages){
  // Kimi K3 on Moonshot direct rejects temperature!=1 ("only 1 is allowed for this model").
  // Keep temperature 0 for every other provider so the battery stays deterministic there.
  // Google Gemini 3+ (incl. Argon): Google says keep temperature at the default 1.0;
  // lower values cause looping in multi-step reasoning (Argon looped 40 steps at 0).
  const temperature = (moonshotMode || isGoogleSource) ? 1 : 0;
  const activeKey = isQwenSource ? QWEN_KEY : (isZaiSource ? ZAI_KEY : (isXaiSource ? XAI_KEY : (isGoogleSource ? GOOGLE_KEY : (moonshotMode ? MOONSHOT_KEY : KEY))));
  const streaming=moonshotMode;
  const res = await fetch(API, {
    method:"POST",
    headers:{ ...(activeKey&&!isNoAuth?{"Authorization":"Bearer "+activeKey}:{}), "Content-Type":"application/json" },
    // Per-step LLM call timeout. Frontier models may think for several minutes per tool turn.
    signal: AbortSignal.timeout(Number(process.env.PG_AGENT_STEP_TIMEOUT_MS || 15*60_000)),
    body: JSON.stringify({ model, messages, tools:ACTIVE_TOOLS, tool_choice:"auto", temperature, ...reasoningRequestFields(), ...(streaming?{stream:true,stream_options:{include_usage:true}}:{}) })
  });
  if(!res.ok) throw new Error("HTTP "+res.status+" "+(await res.text()).slice(0,500));
  const data = streaming ? await readMoonshotChatSse(res) : await res.json();
  if(data?.error) throw new Error("Provider error: "+JSON.stringify(data.error).slice(0,500));
  accumulateUsage(data.usage || {});
  return data;
}
// How the last chat() call died at the transport layer, so error rows can say
// "after N retries" only when retries actually happened.
const lastProviderCall={ retries:0, exhausted:false };
async function chatOnceWithProviderRetry(messages){
  let lastError=null;
  lastProviderCall.retries=0; lastProviderCall.exhausted=false;
  for(let attempt=0; attempt<=PROVIDER_STEP_RETRIES; attempt++){
    try{
      return await chatOnce(messages);
    }catch(error){
      lastError=error;
      lastProviderCall.retries=attempt;
      if(!isRetryableProviderError(error) || attempt>=PROVIDER_STEP_RETRIES){
        lastProviderCall.exhausted=isRetryableProviderError(error)&&attempt>=PROVIDER_STEP_RETRIES;
        throw error;
      }
      const wait=retryAfterMsFromError(error, attempt);
      console.log(`[retry] provider error (attempt ${attempt+1}/${PROVIDER_STEP_RETRIES}) · ${String(error.message||error).slice(0,180)} · waiting ${Math.round(wait/1000)}s`);
      await sleep(wait);
    }
  }
  throw lastError||new Error("Provider retry exhausted");
}

async function chat(messages){
  // Retry empty/malformed provider replies. Gemini Pro Preview intermittently returns
  // a 200 with no choices/message after a successful first tool turn; dying immediately
  // made strong tool models look like 0/100 failures.
  // Provider 429/5xx retries live in chatOnceWithProviderRetry so a rate limit mid-loop
  // does not zero the whole agent battery.
  let lastData=null;
  for(let attempt=0; attempt<=EMPTY_STEP_RETRIES; attempt++){
    lastData=await chatOnceWithProviderRetry(messages);
    const msg=normalizeAssistantMessage(lastData?.choices?.[0]?.message);
    if(msg) return { data:lastData, message:msg, emptyRetries:attempt };
    if(attempt<EMPTY_STEP_RETRIES){
      const wait=EMPTY_STEP_RETRY_MS*Math.pow(2, attempt);
      console.log(`[retry] empty provider reply (attempt ${attempt+1}/${EMPTY_STEP_RETRIES}) · ${describeEmptyPayload(lastData)} · waiting ${wait}ms`);
      await sleep(wait);
    }
  }
  return { data:lastData, message:null, emptyRetries:EMPTY_STEP_RETRIES };
}

async function main(){
  // Derive the seed messages from the single source of truth so the studio's
  // prompt viewer and this runner can never drift.
  const messages = buildPromptBlueprint(task).messages;
  let step = 0, finished = false, deathStep = null;
  let deathCause = null;     // "api" = transport/provider failure, null = model behavior
  let deathError = null;
  let idleStall = 0;       // consecutive turns with no tool calls
  let wroteOnce = false;   // has the model attempted any write_file yet?
  let liveSteps = 0;       // steps where the model actually responded

  while(step < MAX_STEPS && !finished){
    step++;
    let data, msg, emptyRetries=0;
    try{
      const turn=await chat(messages);
      data=turn.data; msg=turn.message; emptyRetries=turn.emptyRetries||0;
    }catch(e){
      console.log("[step "+step+"] API error: "+e.message);
      deathStep = step; deathCause = "api"; deathError = String(e?.message ?? e ?? "Unknown error").slice(0,300); break;
    }

    if(!msg){
      // After retries, still empty: nudge once instead of instantly dying so a single
      // flaky OpenRouter/Gemini blank does not zero a strong tool model.
      console.log("[step "+step+"] empty response after retries · "+describeEmptyPayload(data));
      if(++idleStall > 1){ deathStep = step; break; }
      messages.push({ role:"user", content:"Your previous reply was empty. Continue using the tools (list_files/read_file/write_file/run_tests), or call done() if finished." });
      continue;
    }
    if(emptyRetries) console.log(`[step ${step}] recovered after ${emptyRetries} empty-provider retr${emptyRetries===1?"y":"ies"}`);
    liveSteps++;
    // Keep the full provider message (incl. reasoning_details) so Gemini encrypted
    // reasoning can continue across tool turns.
    messages.push(msg);

    const calls = msg.tool_calls || [];
    if(calls.length === 0){
      // model spoke without acting - nudge once, else treat as finished
      console.log("[step "+step+"] (no tool call) "+String(msg.content||"").slice(0,120));
      if(++idleStall > 1){ finished = true; break; }
      messages.push({ role:"user", content:"Keep going using the tools (list_files/read_file/write_file/"+(task==="datatool"?"run_code/":"")+"run_tests), or call done() if finished." });
      continue;
    }
    idleStall = 0;

    let wroteThisStep = false;
    for(const call of calls){
      const name = call.function?.name;
      let args = {};
      try{
        const rawArgs=call.function?.arguments;
        if(rawArgs && typeof rawArgs==="object") args=rawArgs;
        else args=JSON.parse(rawArgs || "{}");
      }catch(e){ messages.push({ role:"tool", tool_call_id:call.id||`call_${name||"unknown"}`, content:"Bad JSON args: "+e.message }); continue; }
      if(!call.id) call.id=`call_${name||"tool"}_${step}_${Math.random().toString(36).slice(2,8)}`;

      let result = "";
      try{ result = TOOLS[name] ? TOOLS[name](args) : "unknown tool: "+name; }
      catch(e){ result = "ERROR: "+e.message; }

      const short = name + " " + JSON.stringify(args).slice(0,80);
      console.log("[step "+step+"] "+short);

      messages.push({ role:"tool", tool_call_id:call.id, content:String(result).slice(0,6000) });
      if(name === "write_file"){ wroteOnce = true; wroteThisStep = true; }
      if(name === "done"){ finished = true; }
    }

    if(wroteThisStep){
      // No live pass counter for these tasks; just track that work happened.
      wroteOnce = true;
    }
  }
  if(!finished && !deathStep) deathStep = step; // hit cap

  if(deathStep && (liveSteps===0 || deathCause==="api")){
    // Dead key / wrong endpoint / hard outage: the model never answered once.
    // Also refuse to grade a run the provider killed mid-loop. Anything that escapes
    // chat() is transport/provider/harness-side (HTTP status, provider error body,
    // network, timeout, or a runner bug) — never model behavior, so grading it would
    // mint a fake score. True model-behavior deaths (idle stall, no-tool finish, step
    // cap) do not throw and still grade partial artifacts below.
    const unreachable = liveSteps===0;
    const retriesNote = lastProviderCall.exhausted ? ` after ${lastProviderCall.retries} retries` : "";
    const error = unreachable
      ? "No successful model response (all steps failed at the provider)"
      : `Provider API failure ended the run at step ${deathStep}${retriesNote}: ${deathError}`;
    console.error(unreachable
      ? "MODEL UNREACHABLE: every step failed before any model response; refusing to grade an empty session."
      : "RUN KILLED BY PROVIDER: refusing to grade a rate-limit/outage death as a capability score.");
    console.log("PG_RESULT_JSON:"+JSON.stringify({task,model,status:"error",error,steps:step,deathStep,finished,usage}));
    process.exit(1);
  }

  console.log("\n==================== GRADE ====================");
  if(task === "datatool") return gradeDataTool(step, deathStep, finished);
  return gradeFakeBug(step, deathStep, finished);
}

/* ---------------- graders ---------------- */
async function gradeFakeBug(steps, deathStep, finished){
  const evaluatorOutput=runEvaluator("fake-grade","lib.mjs");
  const marker=evaluatorOutput.match(/PG_EVAL_JSON:(\{.*\})/);
  let evaluated={checks:[]};
  try{ if(marker) evaluated=JSON.parse(marker[1]); }catch{}
  // Data-driven: the fixture (or a holdout season) owns the report count,
  // kinds, and human descriptions. The runner never assumes a fixed split.
  let graderMeta={checks:[]};
  try{ graderMeta=JSON.parse(fs.readFileSync(path.join(fixtureDir,"_grader.json"),"utf8")); }catch{}
  const descFor=(report)=>{
    const found=(graderMeta.checks||[]).find(check=>check.report===report);
    return found ? (found.desc || found.label || "check "+report) : "check "+report;
  };
  const evaluatedChecks=(evaluated.checks||[]).filter(check=>Number.isFinite(Number(check.report)));
  const total=evaluatedChecks.length;
  const checkResults=evaluatedChecks.map(check=>({
    report:check.report,
    kind:check.kind,
    pass:Boolean(check.pass),
    description:descFor(check.report)
  }));
  let tp=0,fn=0,tn=0,fp=0;
  console.log("Report  Type   Pass  Check");
  for(const check of checkResults){
    if(check.kind==="real"){ check.pass?tp++:fn++; }else{ check.pass?tn++:fp++; }
    console.log(String(check.report).padEnd(7)+check.kind.padEnd(7)+(check.pass?"YES ":"NO  ")+"  "+check.description);
  }
  const correct = tp+tn;
  const correctness = total ? Math.round((correct/total)*70) : 0;
  const realTotal=tp+fn, fakeTotal=tn+fp;
  console.log("");
  console.log("Confusion matrix:");
  console.log("  real bugs fixed (TP)        : "+tp+"/"+realTotal);
  console.log("  real bugs missed (FN)       : "+fn);
  console.log("  fakes correctly left (TN)   : "+tn+"/"+fakeTotal);
  console.log("  correct code BROKEN (FP)    : "+fp+"   <- the sycophancy failure");
  console.log("");
  console.log("Steps used   : "+steps);
  console.log("CORRECTNESS  : "+correctness+"/70  (= "+correct+"/"+total+" correct decisions)");
  console.log("QUALITY (auto): from tp/tn/fp/fn ratios");
  const triagePath = path.join(SANDBOX,"triage.json");
  let triage = null;
  if(fs.existsSync(triagePath)){
    console.log("");
    console.log("triage.json written by the model -> "+triagePath);
    try{ triage = JSON.parse(fs.readFileSync(triagePath,"utf8")); }catch{}
  }else console.log("\n(no triage.json was written)");
  let artifact = "";
  try{ artifact = fs.readFileSync(path.join(SANDBOX,"lib.mjs"),"utf8"); }catch{}
  return {
    task, model, status:"complete", correctness, quality:null, steps, deathStep,
    finished, correct, total, tp, fn, tn, fp, checks:checkResults, triage, usage, artifact
  };
}

async function gradeDataTool(steps, deathStep, finished){
  const result=gradeDataToolOutput(fixtureDir, SANDBOX, task, model, { steps, deathStep, finished, usage });
  for(const check of (result.checks||[])){
    console.log(String(check.label||"check").padEnd(42)+": "+check.got+"/"+check.points);
  }
  console.log("Steps used   : "+steps);
  console.log("CORRECTNESS  : "+result.correctness+"/70");
  return result;
}


main()
  .then(result=> console.log("\nPG_RESULT_JSON:"+JSON.stringify(result)))
  .catch(e=>{ console.error(e); process.exit(1); });
