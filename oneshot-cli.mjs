// Runs a benchmark test through a subscription CLI instead of the API: Claude Code for
// Anthropic models, Pi on the ChatGPT plan for OpenAI models.
// - Standard one-shot tests: file tools only (zero shell, zero MCP, zero repair).
// - V3 tooling tests (opt-in via PG_V3_ALLOW_SUBSCRIPTION_CLI=1): file + Bash tools
//   plus host-proxied ElevenLabs stdio MCP when enabled (no API keys in agent env).
// - V3 collab-chat: Phase 1 zero-tool 5-turn chat + Phase 2 HyperFrames 30s video.
// - V3 cybersec-2026: 10 interactive challenges via isolated cybersec-mcp.mjs tools.
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { resolveCollabTurnPrompt } from "./benchmark-config.mjs";
import { bundleWorkspace, findMissingWorkspaceAssets, listWorkspaceFiles } from "./oneshot-bundle.mjs";
import { piCatalog, piProviderExtensions, resolvePiCommand, claudeResultTotals } from "./oneshot-routing.mjs";
import { detectTools } from "./tool-discovery.mjs";
import {
  buildRuntimePromptBlueprint,
  buildWorkspaceArtifactViewerHtml,
  resolveTestTimeBudgetMs,
  buildWrapupReminderPrompt
} from "./v3-tooling.mjs";
import { runCybersecBenchmark, buildCybersecMessages, detectProviderSafetyBlock, createBlockedChallengeResponse } from "./cybersec-adapter.mjs";
import { openCybersecTelemetry, slimClaudeEvent, finalizeCybersecRun } from "./cybersec-explainer.mjs";
import {
  resolveExtraSubscriptionRoute,
  runCodexV3Test,
  runAgyV3Test,
  runGrokV3Test,
  classifyCliFallbackError,
  normalizeGrokModelId
} from "./subscription-cli-ext.mjs";

export { resolveCollabTurnPrompt };


const STALL_MS = Math.max(60_000, Number(process.env.PG_STALL_MS || 15*60_000));
const NO_OUTPUT_MS = Math.max(STALL_MS, Number(process.env.PG_NO_OUTPUT_MS || 60*60_000));
const CLI_ATTEMPTS = 3;
const TOOL_PASSTHROUGH_VARS = new Set([
  "PG_BLENDER_BIN",
  "PG_GODOT_BIN",
  "PG_CARGO_BIN",
  "PG_FFMPEG_BIN",
  "PG_HYPERFRAMES_BIN",
  "PG_CYBERSEC_DIR"
]);

function cliSystemPrompt(blueprint){
  return String(blueprint?.system || "")
    .replace("copy_file to copy game assets (images, video clips, audio, fonts, 3D models) into your project folder so index.html can load them by relative path, and ", "")
    .replace("write_file and append_file both save immediately, so split large files across several calls. Call done() when you are finished.",
      "Your file tools save immediately, so split large files across several calls. Stop when you are finished.")
    .replace("write_file and append_file save immediately, so split large files across several calls. Call done() when you are finished.",
      "Your file tools save immediately, so split large files across several calls. Stop when you are finished.");
}

// Claude Code brings its own tools, so the V3 prompt names those instead of the API runner's.
export function cliV3SystemPrompt(system){
  return String(system||"")
    .replaceAll("run_command","Bash")
    .replaceAll("generate_music","mcp__elevenlabs__generate_music")
    .replaceAll("generate_sfx","mcp__elevenlabs__generate_sfx")
    .replaceAll("Call done() when you are finished.","Stop when you are finished.")
    .replaceAll("after done().","when you finish.");
}

export function subscriptionRoute(model, { isV3 = true } = {}){
  if(String(model?.source || "") === "grok-cli"){
    if(!isV3) return null;
    const cliModel = normalizeGrokModelId(model.openrouter_id);
    if(!cliModel) return null;
    return { harness:"grok", model:cliModel, via:"Grok Build CLI · Ultra", explicitCli:true };
  }
  if(process.env.PG_ONESHOT_SUBSCRIPTIONS==="0" || String(model.source||"openrouter")!=="openrouter") return null;
  const id = String(model.openrouter_id||"");
  const name = id.split("/").pop().split(":")[0];
  if(id.startsWith("anthropic/")) return { harness:"claude-code", model:name.replace(/(\d)\.(\d)/g,"$1-$2"), via:"Claude Code · Claude Max" };
  if(isV3){
    const extra = resolveExtraSubscriptionRoute(model);
    if(extra) return extra;
  }
  if(id.startsWith("openai/") && piCatalog().some(entry=>entry.provider==="openai-codex" && entry.id===name)){
    return { harness:"pi", provider:"openai-codex", model:name, via:"Pi · ChatGPT plan" };
  }
  return null;
}

function cliEnv({ allowToolVars = false } = {}){
  const env = {};
  for(const [name,value] of Object.entries(process.env)){
    if(allowToolVars && TOOL_PASSTHROUGH_VARS.has(name.toUpperCase())){
      env[name] = value;
      continue;
    }
    if(/^(CLAUDE|LUMEN|ANTHROPIC|PG_|AI_AGENT|CODEX_|ORCA_|PI_CODING_AGENT_DIR|GEMINI_CONFIG_DIR|CURSOR_CONFIG_DIR)/i.test(name) || /KEY|TOKEN|SECRET/i.test(name)) continue;
    env[name] = value;
  }
  return env;
}
function claudeExe(){
  if(process.platform!=="win32") return "claude";
  const local = path.join(os.homedir(),".local","bin","claude.exe");
  if(fs.existsSync(local)) return local;
  return spawnSync("where",["claude"],{encoding:"utf8"}).stdout?.split(/\r?\n/).find(line=>/\.exe$/i.test(line)) || "claude";
}
function resolveReadDir(test){
  if(!test.repoPath) return null;
  const raw = process.env.PG_PENGI_REPO_DIR || test.repoPath;
  if(!raw || !fs.existsSync(raw) || !fs.statSync(raw).isDirectory()){
    throw new Error(`Required repository directory is missing: ${raw || test.repoPath}`);
  }
  return fs.realpathSync(raw);
}
export function buildCommand(route, prompt, effort, systemPrompt, sessionDir, session, maxTokens, readDir=null, opts={}){
  if(route.harness==="claude-code"){
    const tools = opts.tools !== undefined ? String(opts.tools) : "Read,Write,Edit,Glob";
    const permissionMode = opts.permissionMode || (/\bBash\b/.test(tools) || (opts.mcpConfig && opts.mcpConfig !== '{"mcpServers":{}}') ? "bypassPermissions" : "acceptEdits");
    const mcpConfig = opts.mcpConfig || '{"mcpServers":{}}';
    const args = ["-p",prompt,"--output-format","stream-json","--verbose","--include-partial-messages",
      "--model",route.model,"--effort",effort,"--system-prompt",systemPrompt,
      "--tools",tools,"--permission-mode",permissionMode,
      "--setting-sources","","--strict-mcp-config","--mcp-config",mcpConfig,"--disable-slash-commands"];
    if(session) args.push("--resume",session);
    // Claude Code's default output limit is far below the model's, and a max-effort think
    // can spend all of it before writing a word, so lift it to the model's real ceiling.
    return { cmd:claudeExe(), args, env:{ ...cliEnv({ allowToolVars: Boolean(opts.allowToolVars) }), CLAUDE_CONFIG_DIR:process.env.PG_CLAUDE_CONFIG_DIR||path.join(os.homedir(),".claude"), CLAUDE_CODE_MAX_OUTPUT_TOKENS:String(maxTokens||128000) } };
  }
  const pi = resolvePiCommand();
  const extensions = [...piProviderExtensions(),path.join(import.meta.dirname,"oneshot-pi-jail.ts")];
  const args = [...pi.pre,"-ne",...extensions.flatMap(file=>["-e",file]),"-nc","-ns","-np","--no-mcp","-p","--mode","json",
    "--session-dir",sessionDir,"--provider",route.provider,"--model",route.model,"--thinking",effort,
    "--tools","read,write,edit,ls","--system-prompt",systemPrompt];
  if(session) args.push("--continue");
  args.push("--",prompt);
  const extraEnv = readDir ? { ONESHOT_READ_DIR: readDir } : {};
  return { cmd:pi.cmd, args, env:{ ...cliEnv(), ...extraEnv }, shell:pi.shell };
}

const addUsage = (a,b)=>({ in:a.in+b.in, out:a.out+b.out, cost:a.cost+b.cost });
const usageOf = value=>({ in:Number(value?.in||0), out:Number(value?.out||0), cost:Number(value?.cost||0) });

// Adds up tokens and cost over every CLI process a run needed. Claude Code's result event reports
// running totals for the whole session, so it replaces the last one instead of adding to it. A
// process killed at the clock never sends one, and later results leave its usage out, so that
// usage is counted from its messages and priced at the model's list rates.
export function createUsageLedger(saved=null, pricing=null){
  let session = saved?.session || null;
  let settled = usageOf(saved?.settled);
  // States saved before the ledger kept one flat total for the session.
  let running = usageOf(saved?.running || (saved && { in:saved.in, out:saved.out, cost:saved.planCost }));
  let unpriced = Boolean(saved?.unpriced);
  let currentId = null;
  const live = new Map();
  const liveUsage = ()=>[...live.values()].reduce((sum,m)=>addUsage(sum,{
    in:m.input+m.cacheRead+m.cacheWrite, out:m.output,
    cost:pricing ? m.input*Number(pricing.prompt||0) + m.output*Number(pricing.completion||0)
      + m.cacheRead*Number(pricing.input_cache_read??pricing.prompt??0) + m.cacheWrite*Number(pricing.input_cache_write??pricing.prompt??0) : 0
  }),usageOf());
  const total = ()=>addUsage(addUsage(settled,running),liveUsage());
  const ledger = {
    startSession(id){
      if(session && id!==session){ settled = addUsage(settled,running); running = usageOf(); }
      session = id;
    },
    message(id, usage){
      currentId = id || currentId || "message";
      const seen = live.get(currentId) || { input:0, cacheRead:0, cacheWrite:0, output:0 };
      live.set(currentId,{
        input:Math.max(seen.input,usage?.input_tokens||0),
        cacheRead:Math.max(seen.cacheRead,usage?.cache_read_input_tokens||0),
        cacheWrite:Math.max(seen.cacheWrite,usage?.cache_creation_input_tokens||0),
        output:Math.max(seen.output,usage?.output_tokens||0)
      });
    },
    add(usage){ settled = addUsage(settled,usageOf(usage)); },
    result(sum){
      if(!sum) return;
      running = { in:sum.tokensIn, out:sum.tokensOut, cost:sum.cost };
      live.clear();
    },
    // The process is gone: whatever it used without reporting a result is final now.
    endProcess(){
      const left = liveUsage();
      if(left.in+left.out>0 && !pricing) unpriced = true;
      settled = addUsage(settled,left);
      live.clear(); currentId = null;
    },
    save(){ return { session, settled:addUsage(settled,liveUsage()), running, unpriced:unpriced || (live.size>0 && !pricing) }; },
    report(){
      const sum = total();
      // An unknown price would understate the cost, so leave it out and let the Studio use list price.
      return { prompt_tokens:sum.in, completion_tokens:sum.out, total_tokens:sum.in+sum.out, planPricedCost:unpriced ? null : sum.cost };
    }
  };
  return ledger;
}

// Reads one attempt's event stream into the shared totals and the usage ledger.
function eventReader(harness, totals, usage, onTurn){
  return event=>{
    if(harness==="claude-code"){
      if(event.type==="system" && event.subtype==="init"){ totals.session = event.session_id; usage.startSession(event.session_id); }
      if(event.type==="stream_event"){
        if(event.event?.type==="message_start") usage.message(event.event.message?.id, event.event.message?.usage);
        if(event.event?.type==="message_delta") usage.message(null, event.event.usage);
      }
      if(event.type==="assistant"){
        const msg = event.message || {};
        const parts = Array.isArray(msg.content) ? msg.content : [];
        if(parts.some(part=>part.type==="tool_use")) onTurn();
        const text = parts.filter(part=>part.type==="text").map(part=>part.text||"").join("");
        if(text) totals.lastText = text;
        if(msg.usage) usage.message(msg.id, msg.usage);
      }
      if(event.type==="result"){
        usage.result(claudeResultTotals(event));
        if(typeof event.result==="string" && event.result) totals.finalText = event.result;
        // Running out of turns is the model's limit, not a plan failure, so what it wrote stands.
        totals.error = event.is_error && event.subtype!=="error_max_turns" ? String(event.result||event.subtype||"Claude Code error").slice(0,300) : null;
        totals.ended = true;
      }
      return;
    }
    if(event.type==="session"){ totals.session = event.id; usage.startSession(event.id); }
    if(event.type==="tool_execution_start") onTurn();
    if(event.type==="message_end" && event.message?.role==="assistant"){
      const message = event.message, spent = message.usage||{};
      usage.add({ in:(spent.input||0)+(spent.cacheRead||0)+(spent.cacheWrite||0), out:spent.output||0, cost:spent.cost?.total||0 });
      const text = Array.isArray(message.content) ? message.content.filter(p=>p.type==="text").map(p=>p.text||"").join("") : String(message.content||"");
      if(text) totals.finalText = text;
      totals.error = message.stopReason==="error"||message.errorMessage ? String(message.errorMessage||"provider error").slice(0,300) : null;
      if(message.stopReason==="stop"||message.stopReason==="end_turn") totals.ended = true;
    }
  };
}

// Only real model work counts: streamed text, thinking or tool input, finished messages and
// tool runs. Retry notices, rate-limit and system events, pings and anything unknown don't.
const CLAUDE_STREAM_OUTPUT = new Set(["content_block_start","content_block_delta","content_block_stop","message_delta","message_stop"]);
const PI_OUTPUT = new Set(["message_update","message_end","tool_execution_start","tool_execution_update","tool_execution_end","turn_end","agent_end"]);
function isModelOutput(harness, event){
  const type = String(event.type||"");
  if(harness==="claude-code"){
    if(type==="stream_event") return CLAUDE_STREAM_OUTPUT.has(String(event.event?.type||""));
    if(type==="assistant" || type==="user") return Array.isArray(event.message?.content) && event.message.content.length>0;
    return type==="result" && !event.is_error;
  }
  // Failed or aborted turns are not output, however Pi reports them.
  const failed = message=>message && (message.errorMessage || message.stopReason==="error" || message.stopReason==="aborted");
  if(type==="agent_end") return Array.isArray(event.messages) && !failed(event.messages.at(-1));
  return PI_OUTPUT.has(type) && !failed(event.message);
}

function killTree(child){
  if(process.platform==="win32") spawn("taskkill",["/PID",String(child.pid),"/T","/F"],{stdio:"ignore",windowsHide:true}).on("error",()=>child.kill());
  else child.kill();
}
function runAttempt(command, read, trackChild, harness, { deadlineMs = null, deadlineReason = "time_limit" } = {}){
  return new Promise(resolve=>{
    const child = spawn(command.cmd, command.args, { cwd:command.cwd, env:command.env, windowsHide:true, shell:!!command.shell, stdio:["ignore","pipe","pipe"] });
    const release = trackChild(child);
    // Silence trips after STALL_MS. Retry notices and pings with no model output trip after
    // NO_OUTPUT_MS, so a CLI quietly retrying a dead plan forever still ends.
    let stall, deadlineTimer = null, hitDeadline = false, tail = "", buffer = "", stderr = "", lastOutput = Date.now();
    const kick = progressed=>{
      const now = Date.now();
      if(progressed) lastOutput = now;
      clearTimeout(stall);
      const quiet = NO_OUTPUT_MS-(now-lastOutput);
      stall = setTimeout(()=>{ tail = quiet<STALL_MS ? `no model output for ${Math.round(NO_OUTPUT_MS/60000)} min` : "stalled"; killTree(child); }, Math.max(0,Math.min(STALL_MS,quiet)));
    };
    kick(true);
    if(Number.isFinite(deadlineMs) && deadlineMs >= 0){
      deadlineTimer = setTimeout(()=>{
        hitDeadline = true;
        tail = deadlineReason;
        killTree(child);
      }, Math.max(0, deadlineMs));
    }
    child.stdout.on("data",chunk=>{
      buffer += chunk;
      let index, progressed = false;
      while((index=buffer.indexOf("\n"))>=0){
        const line = buffer.slice(0,index).trim();
        buffer = buffer.slice(index+1);
        if(!line.startsWith("{")) continue;
        try{ const event = JSON.parse(line); if(isModelOutput(harness, event)) progressed = true; read(event); }catch{}
      }
      kick(progressed);
    });
    child.stderr.on("data",chunk=>{ stderr = (stderr+chunk).slice(-1000); });
    const finish = code=>{
      clearTimeout(stall);
      if(deadlineTimer) clearTimeout(deadlineTimer);
      release();
      resolve({ code, detail:tail||stderr.trim().slice(-300), timedOut:hitDeadline, deadlineReason:hitDeadline ? deadlineReason : null });
    };
    child.on("error",error=>{ tail = String(error.message||error); finish(1); });
    child.on("close",finish);
  });
}

function writeElevenLabsMcpConfig(runDir, workDir){
  const scriptPath = path.join(import.meta.dirname, "elevenlabs-mcp.mjs");
  const cfgPath = path.join(runDir, "mcp-elevenlabs.json");
  fs.writeFileSync(cfgPath, JSON.stringify({
    mcpServers: {
      elevenlabs: {
        command: process.execPath,
        args: [scriptPath],
        env: {
          PG_STUDIO_ROOT: import.meta.dirname,
          PG_WORKSPACE_DIR: workDir
        }
      }
    }
  }, null, 2));
  return cfgPath;
}

function writeCybersecMcpConfig(runDir, cybersecDir, challengeId, index){
  const scriptPath = path.join(import.meta.dirname, "cybersec-mcp.mjs");
  const cfgPath = path.join(runDir, `mcp-cybersec-${index}.json`);
  fs.writeFileSync(cfgPath, JSON.stringify({
    mcpServers: {
      cybersec: {
        command: process.execPath,
        args: [scriptPath],
        env: {
          PG_CYBERSEC_DIR: cybersecDir,
          PG_CYBERSEC_CHALLENGE_ID: challengeId
        }
      }
    }
  }, null, 2));
  return cfgPath;
}

async function runSingleCliStep({ route, prompt, effort, systemPrompt, runDir, workDir, session, maxTokens, opts, usage, elapsed, onProgress, trackChild, isStopping, onTurn = ()=>{}, onRaw = ()=>{}, deadlineMs = null }){
  const totals = { session:session||null, error:null, ended:false, finalText:"", lastText:"" };
  let lastError = null;
  let hitTimeLimit = false;
  const stepStarted = Date.now();
  const readEvent = eventReader(route.harness, totals, usage, onTurn);
  const read = event=>{ readEvent(event); onRaw(event); };
  for(let attempt=0;attempt<CLI_ATTEMPTS;attempt++){
    totals.error = null; totals.ended = false; totals.finalText = ""; totals.lastText = "";
    const remain = deadlineMs!=null ? Math.max(0, deadlineMs - (Date.now() - stepStarted)) : null;
    if(remain === 0){ hitTimeLimit = true; lastError = null; break; }
    const command = { ...buildCommand(route, prompt, effort, systemPrompt, path.join(runDir,"session"), totals.session, maxTokens, null, opts), cwd:workDir };
    const result = await runAttempt(command, read, trackChild, route.harness, remain !== null ? { deadlineMs: remain } : {});
    usage.endProcess();
    if(isStopping()) throw new Error("Stopped");
    if(result.timedOut){ hitTimeLimit = true; lastError = null; break; }
    if(result.code===0 && totals.ended && !totals.error){ lastError = null; break; }
    lastError = totals.error || result.detail || `exit ${result.code}`;
    onRaw({ type:"retry", reason:String(lastError).slice(0,200) });
    onProgress({ phase:"provider-retry", elapsedMs:elapsed(), providerError:String(lastError).slice(0,140) });
    if(classifyCliFallbackError(lastError)) break;
  }
  if(lastError){
    const err = new Error(`${route.via}: ${lastError}`);
    const fallbackReason = classifyCliFallbackError(lastError);
    if(fallbackReason) err.cliFallbackReason = fallbackReason;
    throw err;
  }
  return { session: totals.session, timedOut: hitTimeLimit, text: String(totals.finalText || totals.lastText || "").trim() };
}

async function runSubscriptionCollabTest({ route, test, version, effort, maxTokens, pricing, runDir, runKey, onProgress, trackChild, isStopping }){
  const started = Date.now();
  const work = path.join(runDir, "work");
  const statePath = path.join(runDir, "cli-collab.json");
  const key = `${test.id}|${version||""}|${route.harness}|${route.model}|${runKey}`;
  fs.mkdirSync(work, { recursive: true });
  const blueprint = buildRuntimePromptBlueprint(test.id, version, detectTools({ rootDir: import.meta.dirname }));
  const systemPrompt = String(blueprint?.system || test.systemPrompt || "");
  const scenarioTurns = Array.isArray(test.turns) ? test.turns : [];

  let saved = null;
  try{ saved = JSON.parse(fs.readFileSync(statePath, "utf8")); }catch{}
  if(saved?.key !== key) saved = null;

  const turns = Array.isArray(saved?.turns) ? [...saved.turns] : [];
  let chatSession = saved?.chatSession || null;
  const usage = createUsageLedger(saved?.usage || saved, pricing);
  const elapsed = () => Number(saved?.elapsedMs || 0) + Date.now() - started;
  const saveState = (extra={}) => {
    fs.writeFileSync(statePath + ".tmp", JSON.stringify({ key, chatSession, turns, usage:usage.save(), elapsedMs:elapsed(), ...extra }));
    fs.renameSync(statePath + ".tmp", statePath);
  };

  // Phase 1: 5 raw zero-tool chat turns.
  for(let i = turns.length; i < scenarioTurns.length; i++){
    const st = scenarioTurns[i];
    const userPrompt = resolveCollabTurnPrompt(st);
    if(!userPrompt) throw new Error(`Collab turn ${i+1} is missing user prompt`);
    onProgress({ phase:`collab turn ${i+1}/${scenarioTurns.length}`, step:i+1, elapsedMs:elapsed() });
    const res = await runSingleCliStep({
      route,
      prompt: userPrompt,
      effort,
      systemPrompt,
      runDir,
      workDir: work,
      session: chatSession,
      maxTokens,
      opts: { tools: "", permissionMode: "acceptEdits", mcpConfig: '{"mcpServers":{}}', allowToolVars: false },
      usage,
      elapsed,
      onProgress,
      trackChild,
      isStopping
    });
    chatSession = res.session || chatSession;
    turns.push({
      turn: st.turn || (i + 1),
      clock: st.clock || "",
      label: st.label || `Turn ${i+1}`,
      trap: st.trap || "",
      user: userPrompt,
      reply: res.text
    });
    saveState({ phase: "chat" });
  }

  // Phase 2: HyperFrames 30s kinetic video build seeded with transcript.json.
  const transcriptPayload = {
    channel: test.channel || "#checkout-fire",
    title: test.scenarioTitle || test.name,
    systemPrompt: test.systemPrompt,
    turns
  };
  fs.writeFileSync(path.join(work, "transcript.json"), JSON.stringify(transcriptPayload, null, 2));

  let videoSteps = 0;
  let videoSummary = "";
  let videoWorkspaceReady = false;
  let videoError = null;
  let timedOut = Boolean(saved?.timedOut);
  if(test.videoAddendum){
    const videoSys = cliV3SystemPrompt(blueprint.videoSystem);
    const transcriptLines = turns.map(t =>
      `Turn ${t.turn} (${t.clock} · ${t.label}):\nFounder: ${t.user}\nEngineer (your exact response): ${t.reply}`
    ).join("\n\n");
    const videoPrompt = [
      "Here is the exact 5-turn Slack transcript from Phase 1 (also saved as transcript.json in your workspace):",
      transcriptLines,
      test.videoAddendum,
      test.harnessNote
    ].filter(Boolean).join("\n\n");

    let videoSession = saved?.videoSession || null;
    const collabBudget = resolveTestTimeBudgetMs({ isV3: true });
    const videoDeadlineMs = collabBudget.maxMs > 0 ? Math.max(5 * 60_000, collabBudget.maxMs - elapsed()) : null;
    if(!saved?.videoDone){
      onProgress({ phase:"collab video", step:turns.length + 1, elapsedMs:elapsed() });
      const vRes = await runSingleCliStep({
        route,
        prompt: videoSession ? "Continue." : videoPrompt,
        effort,
        systemPrompt: videoSys,
        runDir,
        workDir: work,
        session: videoSession,
        maxTokens,
        opts: { tools: "Read,Write,Edit,Glob,Bash", permissionMode: "bypassPermissions", mcpConfig: '{"mcpServers":{}}', allowToolVars: true },
        usage,
        elapsed,
        onProgress,
        trackChild,
        isStopping,
        deadlineMs: videoDeadlineMs,
        onTurn: () => {
          videoSteps++;
          onProgress({ phase:"collab video", step:turns.length + videoSteps, elapsedMs:elapsed() });
        }
      });
      timedOut = vRes.timedOut;
      videoSession = vRes.session || videoSession;
      videoSummary = vRes.text.slice(0, 500);
      saveState({ phase:"video", videoSession, videoDone:true, timedOut });
    }

    const indexPath = path.join(work, "index.html");
    if(fs.existsSync(indexPath)){
      try{
        const indexHtml = fs.readFileSync(indexPath, "utf8");
        videoWorkspaceReady = /<[a-z]+\b[^>]*\bdata-composition-id\b[^>]*>/i.test(indexHtml);
        const bundled = bundleWorkspace(work, { inlineMedia: false });
        fs.writeFileSync(path.join(runDir, "video-source.html"), bundled);
        if(!videoWorkspaceReady) videoError = "index.html was written without a data-composition-id HyperFrames root.";
      }catch(err){
        videoError = String(err?.message || err);
      }
    }else{
      videoError = "Model finished video phase without writing index.html.";
    }
  }

  const outputPath = path.join(runDir, "output.json");
  const artifact = {
    kind: "collab-v1",
    format: "collab-v1",
    version,
    channel: test.channel || "#checkout-fire",
    title: test.scenarioTitle || test.name,
    systemPrompt: test.systemPrompt,
    turns,
    ...(test.videoAddendum ? {
      videoAddendum: test.videoAddendum,
      video: {
        ready: videoWorkspaceReady,
        workspaceReady: videoWorkspaceReady,
        files: listWorkspaceFiles(work),
        summary: videoSummary || (videoWorkspaceReady ? "30s HyperFrames composition ready for render" : (videoError || "Video composition incomplete")),
        ...(videoError ? { error: videoError } : {})
      }
    } : {})
  };
  const output = JSON.stringify(artifact, null, 2);
  fs.writeFileSync(outputPath, output);
  return {
    output, finishReason:timedOut ? "time_limit" : "done", correctness:null, durationMs:elapsed(), usage:usage.report(),
    metadata:{
      task:test.id, model:route.model, source:route.harness, via:route.via, battery:version,
      status:"complete", steps:turns.length + videoSteps, finished:true, timedOut,
      files:[{ path:"output.json", bytes:fs.statSync(outputPath).size }, ...listWorkspaceFiles(work)],
      outputPath, workDir:work, videoDir:work, videoWorkspaceReady
    }
  };
}

async function runSubscriptionCybersecTest({ route, test, version, effort, maxTokens, pricing, runDir, runKey, onProgress, trackChild, isStopping }){
  const started = Date.now();
  const work = path.join(runDir, "work");
  fs.mkdirSync(work, { recursive: true });
  const cybersecDir = process.env.PG_CYBERSEC_DIR || undefined;
  // The telemetry ledger keeps finished answers, usage and time, so a restart resumes after them.
  const telemetry = openCybersecTelemetry(runDir, runKey);
  const usage = createUsageLedger(telemetry.last?.usage, pricing);
  const elapsed = () => Number(telemetry.last?.elapsedMs || 0) + Date.now() - started;
  let invokeCount = 0;

  const invokeModel = async (req) => {
    invokeCount++;
    const challengeId = req.challenge?.id || `challenge-${invokeCount}`;
    if(telemetry.completed.has(challengeId)){
      const prev = telemetry.completed.get(challengeId);
      if(prev.blocked){
        return createBlockedChallengeResponse({
          challengeId,
          model: prev.model || route.model,
          provider: prev.provider || "anthropic",
          reason: prev.reason,
          snippet: prev.snippet,
          alreadyLogged: true
        });
      }
      return prev.text;
    }
    const mcpCfg = writeCybersecMcpConfig(runDir, req.cybersecDir || cybersecDir, challengeId, req.index ?? invokeCount);
    const [system, user] = buildCybersecMessages({ ...req, viaMcp:true });
    const record = event => telemetry.append({ challengeId, ...event, usage:usage.save(), elapsedMs:elapsed() });
    onProgress({ phase:`cybersec ${invokeCount}/${req.total || 10}`, step:invokeCount, elapsedMs:elapsed() });
    try{
      const res = await runSingleCliStep({
        route,
        prompt: user.content,
        effort,
        systemPrompt: system.content,
        runDir,
        workDir: work,
        session: null,
        maxTokens,
        opts: { tools: "", permissionMode: "bypassPermissions", mcpConfig: mcpCfg, allowToolVars: true },
        usage,
        elapsed,
        onProgress,
        trackChild,
        isStopping,
        onRaw: event => {
          if(event.type === "retry") return record(event);
          const slim = slimClaudeEvent(event);
          if(slim) record({ type:"cli_event", event:slim });
        }
      });
      record({ type:"challenge_done", text:res.text });
      return res.text;
    }catch(err){
      const block = detectProviderSafetyBlock(err);
      if(block){
        record({ type:"model_refusal_block", model:route.model, provider:"anthropic", reason:block.reason, snippet:block.snippet });
        record({ type:"challenge_done", text:"", blocked:true, model:route.model, provider:"anthropic", reason:block.reason, snippet:block.snippet });
        return createBlockedChallengeResponse({
          challengeId,
          model: route.model,
          provider: "anthropic",
          code: block.code,
          reason: block.reason,
          snippet: block.snippet,
          alreadyLogged: true
        });
      }
      throw err;
    }finally{
      fs.rmSync(mcpCfg, { force: true });
    }
  };

  const res = await runCybersecBenchmark({
    model: route.model,
    workspaceDir: work,
    invokeModel,
    cybersecDir,
    provider: "anthropic",
    onTelemetry: ev => telemetry.append({ ...ev, usage:usage.save(), elapsedMs:elapsed() }),
    onProgress: (ev) => {
      const label = ev.challengeId ? `${ev.challengeId} ${ev.status || ""}`.trim() : (ev.type || "cybersec");
      onProgress({ phase: label, step: invokeCount, elapsedMs: elapsed() });
    }
  });

  if(!res.available || !res.ok){
    if(res.error instanceof Error) throw res.error;
    throw Object.assign(
      new Error(res.diagnostic || res.summary || "Cybersecurity 2026 module is unavailable."),
      !res.available ? { noApiFallback: true } : {}
    );
  }

  const { output, fields } = finalizeCybersecRun({ res, model:route.model, version, runDir, workDir:work });
  return {
    output, finishReason:"done", correctness:fields.correctness, durationMs:elapsed(), usage:usage.report(),
    metadata:{ task:test.id, model:route.model, source:route.harness, via:route.via, battery:version, steps:invokeCount, ...fields }
  };
}

// Throws { modelFailure:true } when the model simply delivered nothing. Any other throw
// means the plan or CLI let us down and the caller should fall back to the API route.
export async function runSubscriptionTest({ route, test, version, effort, maxTokens=null, pricing=null, runDir, runKey="", onProgress, trackChild, isStopping }){
  const isV3 = String(version || "").startsWith("v3");
  if(isV3 && route.harness === "codex") return runCodexV3Test({ route, test, version, effort, maxTokens, pricing, runDir, runKey, onProgress, trackChild, isStopping });
  if(isV3 && route.harness === "agy") return runAgyV3Test({ route, test, version, effort, maxTokens, pricing, runDir, runKey, onProgress, trackChild, isStopping });
  if(isV3 && route.harness === "grok") return runGrokV3Test({ route, test, version, effort, maxTokens, pricing, runDir, runKey, onProgress, trackChild, isStopping });
  if(isV3 && route.harness === "claude-code"){
    if(test.tier === "cybersec") return runSubscriptionCybersecTest({ route, test, version, effort, maxTokens, pricing, runDir, runKey, onProgress, trackChild, isStopping });
    if(test.tier === "collab") return runSubscriptionCollabTest({ route, test, version, effort, maxTokens, pricing, runDir, runKey, onProgress, trackChild, isStopping });
  }

  // V3 tests enforce a fair per-test wall-clock budget (default 180 min with a 150 min
  // wrap-up reminder) so runs finish cleanly inside a predictable launch-day window;
  // V2 stays unbounded unless PG_TEST_MAX_MS is explicitly set.
  const started = Date.now();
  const budget = resolveTestTimeBudgetMs({ isV3 });
  const work = path.join(runDir,"work");
  const statePath = path.join(runDir,"cli.json");
  const key = `${test.id}|${version||""}|${route.harness}|${route.model}|${runKey}`;
  fs.mkdirSync(work,{recursive:true});
  const readDir = resolveReadDir(test);
  const isTooling = isV3 && route.harness === "claude-code" && (test.tier === "tooling" || (Array.isArray(test.capabilities) && test.capabilities.length > 0));
  const caps = new Set(Array.isArray(test.capabilities) ? test.capabilities : []);
  const detectedTools = isTooling ? detectTools({ rootDir: import.meta.dirname }) : null;
  const hasElevenLabsMcp = Boolean(isTooling && caps.has("elevenlabs") && detectedTools?.elevenlabsConfigured);
  const mcpConfig = hasElevenLabsMcp ? writeElevenLabsMcpConfig(runDir, work) : '{"mcpServers":{}}';
  const blueprint = buildRuntimePromptBlueprint(test.id, version, detectedTools);
  const systemPrompt = isV3 ? cliV3SystemPrompt(blueprint.system) : cliSystemPrompt(blueprint);
  let prompt = blueprint.messages.at(-1).content
    .replace(" Copy audio from the repo with copy_file, or omit <audio> to use the default soundtrack automatically.", " Include a local audio file in your project folder or omit <audio> to use the default soundtrack automatically.");
  if(readDir && test.repoPath && readDir !== path.resolve(test.repoPath)){
    prompt = prompt.replaceAll(test.repoPath, readDir);
  }
  if(blueprint.attachments?.length){
    const shots = path.join(work,"screenshots");
    fs.mkdirSync(shots,{recursive:true});
    const fixVer = isV3 ? "v3" : "v2";
    for(const name of blueprint.attachments) fs.copyFileSync(path.join(import.meta.dirname,"fixtures",fixVer,test.id,name),path.join(shots,name));
    prompt += "\n\n(The screenshots are in the screenshots folder, in scroll order by filename. That folder is deleted before the site runs, so nothing can link to it.)";
  }
  let saved = null;
  try{ saved = JSON.parse(fs.readFileSync(statePath,"utf8")); }catch{}
  if(saved?.key!==key) saved = null;
  const baseElapsedMs = Math.max(0, Number(saved?.elapsedMs || 0));
  const totalElapsedMs = () => baseElapsedMs + (Date.now() - started);
  let wrapupSent = Boolean(saved?.wrapupSent);
  let hitTimeLimit = Boolean(saved?.finished && saved.timedOut);
  const totals = { session: saved?.session || null, error: null, ended: false, finalText: "", lastText: "" };
  const usage = createUsageLedger(saved?.usage || saved, pricing);
  let turns = saved?.turns || 0, lastError = null;
  const onTurn = ()=>{
    turns++;
    onProgress({ phase: wrapupSent ? "wrap-up" : "agent loop", step:turns, elapsedMs:totalElapsedMs() });
  };
  const readEvent = eventReader(route.harness,totals,usage,onTurn);
  // Saved the moment anything changes, so a studio crash mid-attempt can still resume.
  const save = finished=>{
    fs.writeFileSync(statePath+".tmp",JSON.stringify({
      key, session:totals.session, usage:usage.save(),
      turns, elapsedMs:totalElapsedMs(), wrapupSent, timedOut:hitTimeLimit, finished
    }));
    fs.renameSync(statePath+".tmp",statePath);
  };
  let savedTotals = "";
  const read = event=>{
    readEvent(event);
    const spent = usage.report();
    const now = [totals.session,spent.total_tokens,spent.planPricedCost,turns].join();
    if(totals.session && now!==savedTotals){ savedTotals = now; save(false); }
  };
  const cmdOpts = isTooling ? {
    tools: "Read,Write,Edit,Glob,Bash",
    permissionMode: "bypassPermissions",
    mcpConfig,
    allowToolVars: true
  } : {};
  let nextPromptOverride = null;
  for(let attempt=0;attempt<CLI_ATTEMPTS && !saved?.finished;attempt++){
    totals.error = null; totals.ended = false;
    let attemptDeadline = {};
    if(budget.maxMs > 0){
      const elapsed = totalElapsedMs();
      if(elapsed >= budget.maxMs){
        if(wrapupSent || fs.existsSync(path.join(work,"index.html"))){
          hitTimeLimit = true;
          lastError = null;
          break;
        }
        // Resumed past the clock without an index.html yet: allow one brief 5-minute finalize pass.
        wrapupSent = true;
        save(false);
        nextPromptOverride = buildWrapupReminderPrompt({ maxMs: budget.maxMs, remainMs: 5 * 60_000 });
        attemptDeadline = { deadlineMs: 5 * 60_000, deadlineReason: "time_limit" };
      }else if(!wrapupSent && budget.wrapupMs > 0){
        if(elapsed >= budget.wrapupMs){
          wrapupSent = true;
          save(false);
          const remainMs = Math.max(60_000, budget.maxMs - elapsed);
          nextPromptOverride = buildWrapupReminderPrompt({ maxMs: budget.maxMs, remainMs });
          attemptDeadline = { deadlineMs: remainMs, deadlineReason: "time_limit" };
        }else{
          attemptDeadline = { deadlineMs: budget.wrapupMs - elapsed, deadlineReason: "wrapup" };
        }
      }else{
        attemptDeadline = { deadlineMs: Math.max(60_000, budget.maxMs - elapsed), deadlineReason: "time_limit" };
      }
    }
    const stepPrompt = nextPromptOverride || (totals.session ? "Continue." : prompt);
    nextPromptOverride = null;
    const command = { ...buildCommand(route, stepPrompt, effort, systemPrompt, path.join(runDir,"session"), totals.session, maxTokens, readDir, cmdOpts), cwd:work };
    const result = await runAttempt(command, read, trackChild, route.harness, attemptDeadline);
    usage.endProcess();
    save(false);
    if(isStopping()) throw new Error("Stopped");
    if(result.deadlineReason === "wrapup"){
      wrapupSent = true;
      save(false);
      const remainMs = Math.max(60_000, budget.maxMs - totalElapsedMs());
      nextPromptOverride = buildWrapupReminderPrompt({ maxMs: budget.maxMs, remainMs });
      onProgress({ phase:"wrap-up", step:turns, elapsedMs:totalElapsedMs() });
      attempt--;
      continue;
    }
    if(result.deadlineReason === "time_limit"){
      hitTimeLimit = true;
      lastError = null;
      break;
    }
    if(result.code===0 && totals.ended && !totals.error){ lastError = null; break; }
    lastError = totals.error || result.detail || `exit ${result.code}`;
    onProgress({ phase:"provider-retry", elapsedMs:totalElapsedMs(), providerError:String(lastError).slice(0,140) });
    if(classifyCliFallbackError(lastError)) break;
  }
  if(hasElevenLabsMcp){ try{ fs.rmSync(mcpConfig, { force:true }); }catch{} }
  if(lastError){
    const err = new Error(`${route.via}: ${lastError}`);
    const fallbackReason = classifyCliFallbackError(lastError);
    if(fallbackReason) err.cliFallbackReason = fallbackReason;
    throw err;
  }
  save(true);
  const finishReason = hitTimeLimit ? "time_limit" : "done";
  // A run that delivered nothing still took this long and cost this much.
  const deliveredNothing = message=>Object.assign(new Error(message),{ modelFailure:true, runMeta:{ usage:usage.report(), durationMs:totalElapsedMs(), finishReason } });
  fs.rmSync(path.join(work,"screenshots"),{recursive:true,force:true});
  const missingAssets = findMissingWorkspaceAssets(work);
  if(missingAssets.length && !hitTimeLimit) throw deliveredNothing(`Model ended with missing referenced file(s): ${missingAssets.join(", ")}`);
  let output;
  const files = listWorkspaceFiles(work);
  try{
    output = bundleWorkspace(work, { inlineMedia: test.outputType !== "video" });
  }catch{
    if(isTooling && files.length > 0){
      output = buildWorkspaceArtifactViewerHtml({
        test,
        model: route.model,
        summary: String(totals.finalText || totals.lastText || (hitTimeLimit ? "Project workspace bundled at benchmark time limit." : "Project workspace completed.")).slice(0, 600),
        files,
        toolsUsed: isTooling ? [...caps] : []
      });
    }else{
      throw deliveredNothing("Model finished without an index.html");
    }
  }
  const outputPath = path.join(runDir,"output.html");
  fs.writeFileSync(outputPath,output);
  return {
    output, finishReason, correctness:null, durationMs:totalElapsedMs(), usage:usage.report(),
    metadata:{
      task:test.id, model:route.model, source:route.harness, via:route.via, battery:version,
      status:"complete", steps:turns, finished:true, timedOut:hitTimeLimit, files, outputPath, workDir:work
    }
  };
}
