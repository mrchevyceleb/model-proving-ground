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
import { buildPromptBlueprint } from "./benchmark-config.mjs";
import { bundleWorkspace, findMissingWorkspaceAssets, listWorkspaceFiles } from "./oneshot-bundle.mjs";
import { piCatalog, piProviderExtensions, resolvePiCommand, claudeResultTotals } from "./oneshot-routing.mjs";
import { detectTools } from "./tool-discovery.mjs";
import {
  buildV3ToolingSystemPrompt,
  buildWorkspaceArtifactViewerHtml,
  resolveTestTimeBudgetMs,
  buildWrapupReminderPrompt
} from "./v3-tooling.mjs";
import { runCybersecBenchmark } from "./cybersec-adapter.mjs";

export function resolveCollabTurnPrompt(turn){
  return String(turn?.user ?? turn?.prompt ?? "").trim();
}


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

function cliToolingSystemPrompt(test, detectedTools, { hasElevenLabsMcp = false } = {}){
  let prompt = buildV3ToolingSystemPrompt(test, detectedTools)
    .replaceAll("`run_command`", "`Bash`")
    .replaceAll("run_command", "Bash")
    .replaceAll("`write_file`, `append_file`, `edit_file`, `read_file`, and `list_files`", "`Read`, `Write`, `Edit`, and `Glob`")
    .replaceAll("Call `done` when finished with a short summary of what you built and verified.", "Stop when finished and provide a short summary of what you built and verified.");
  if(hasElevenLabsMcp){
    prompt = prompt
      .replaceAll("`generate_music`", "`mcp__elevenlabs__generate_music`")
      .replaceAll("`generate_sfx`", "`mcp__elevenlabs__generate_sfx`");
  }
  return prompt;
}

export function subscriptionRoute(model){
  if(process.env.PG_ONESHOT_SUBSCRIPTIONS==="0" || String(model.source||"openrouter")!=="openrouter") return null;
  const id = String(model.openrouter_id||"");
  const name = id.split("/").pop().split(":")[0];
  if(id.startsWith("anthropic/")) return { harness:"claude-code", model:name.replace(/(\d)\.(\d)/g,"$1-$2"), via:"Claude Code · Claude Max" };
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

// Reads one attempt's event stream. Totals are kept per session because Claude Code
// reports running totals on every result. Also tracks per-message usage while running
// so an in-progress or time-limited run still reports non-zero token counts.
function eventReader(harness, totals, onTurn){
  const seenMsgUsage = new Map();
  const recomputeStreamUsage = () => {
    let inSum = 0, outSum = 0;
    for(const u of seenMsgUsage.values()){ inSum += u.in; outSum += u.out; }
    totals.streamIn = inSum;
    totals.streamOut = outSum;
  };
  return event=>{
    if(harness==="claude-code"){
      if(event.type==="system" && event.subtype==="init") totals.session = event.session_id;
      if(event.type==="assistant"){
        const msg = event.message || {};
        const parts = Array.isArray(msg.content) ? msg.content : [];
        if(parts.some(part=>part.type==="tool_use")) onTurn();
        const text = parts.filter(part=>part.type==="text").map(part=>part.text||"").join("");
        if(text) totals.lastText = text;
        if(msg.usage && typeof msg.usage === "object"){
          const key = String(msg.id || `m-${seenMsgUsage.size}`);
          const u = msg.usage;
          seenMsgUsage.set(key, {
            in: (u.input_tokens||0) + (u.cache_read_input_tokens||0) + (u.cache_creation_input_tokens||0),
            out: u.output_tokens || 0
          });
          recomputeStreamUsage();
        }
      }
      if(event.type==="result"){
        const sum = claudeResultTotals(event);
        if(sum){ totals.in = sum.tokensIn; totals.out = sum.tokensOut; totals.planCost = sum.cost; }
        if(typeof event.result==="string" && event.result) totals.finalText = event.result;
        // Running out of turns is the model's limit, not a plan failure, so what it wrote stands.
        totals.error = event.is_error && event.subtype!=="error_max_turns" ? String(event.result||event.subtype||"Claude Code error").slice(0,300) : null;
        totals.ended = true;
      }
      return;
    }
    if(event.type==="session") totals.session = event.id;
    if(event.type==="tool_execution_start") onTurn();
    if(event.type==="message_end" && event.message?.role==="assistant"){
      const message = event.message, usage = message.usage||{};
      totals.in += (usage.input||0)+(usage.cacheRead||0)+(usage.cacheWrite||0);
      totals.out += usage.output||0;
      totals.planCost += usage.cost?.total||0;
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

async function runSingleCliStep({ route, prompt, effort, systemPrompt, runDir, workDir, session, maxTokens, readDir, opts, onProgress, trackChild, isStopping, started, onEvent, deadlineMs = null, allowTimeLimit = false }){
  const totals = { session:session||null, in:0, out:0, streamIn:0, streamOut:0, planCost:0, error:null, ended:false, finalText:"", lastText:"" };
  let lastError = null;
  let hitTimeLimit = false;
  const stepStarted = Date.now();
  const readEvent = eventReader(route.harness, totals, () => {
    if(onEvent) onEvent("turn");
  });
  for(let attempt=0;attempt<CLI_ATTEMPTS;attempt++){
    totals.error = null; totals.ended = false; totals.finalText = ""; totals.lastText = "";
    const remain = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - (Date.now() - stepStarted)) : null;
    if(remain !== null && remain <= 0 && allowTimeLimit){ hitTimeLimit = true; lastError = null; break; }
    const command = { ...buildCommand(route, prompt, effort, systemPrompt, path.join(runDir,"session"), totals.session || session, maxTokens, readDir, opts), cwd:workDir };
    const result = await runAttempt(command, readEvent, trackChild, route.harness, remain !== null ? { deadlineMs: remain, deadlineReason: "time_limit" } : {});
    if(isStopping()) throw new Error("Stopped");
    if(allowTimeLimit && result.deadlineReason === "time_limit"){ hitTimeLimit = true; lastError = null; break; }
    if(result.code===0 && totals.ended && !totals.error){ lastError = null; break; }
    lastError = totals.error || result.detail || `exit ${result.code}`;
    onProgress({ phase:"provider-retry", elapsedMs:Date.now()-started, providerError:String(lastError).slice(0,140) });
  }
  if(lastError) throw new Error(`${route.via}: ${lastError}`);
  return {
    session: totals.session,
    in: totals.in || totals.streamIn || 0,
    out: totals.out || totals.streamOut || 0,
    planCost: totals.planCost,
    timedOut: hitTimeLimit,
    text: String(totals.finalText || totals.lastText || "").trim()
  };
}

async function runSubscriptionCollabTest({ route, test, version, effort, maxTokens, runDir, runKey, onProgress, trackChild, isStopping }){
  const started = Date.now();
  const work = path.join(runDir, "work");
  const statePath = path.join(runDir, "cli-collab.json");
  const key = `${test.id}|${version||""}|${route.harness}|${route.model}|${runKey}`;
  fs.mkdirSync(work, { recursive: true });
  const blueprint = buildPromptBlueprint(test.id, version);
  const systemPrompt = String(blueprint?.system || test.systemPrompt || "");
  const scenarioTurns = Array.isArray(test.turns) ? test.turns : [];

  let saved = null;
  try{ saved = JSON.parse(fs.readFileSync(statePath, "utf8")); }catch{}
  if(saved?.key !== key) saved = null;

  const turns = Array.isArray(saved?.turns) ? [...saved.turns] : [];
  let chatSession = saved?.chatSession || null;
  let totalIn = saved?.in || 0;
  let totalOut = saved?.out || 0;
  let totalPlanCost = saved?.planCost || 0;
  const saveState = (extra={}) => {
    fs.writeFileSync(statePath + ".tmp", JSON.stringify({ key, chatSession, turns, in:totalIn, out:totalOut, planCost:totalPlanCost, ...extra }));
    fs.renameSync(statePath + ".tmp", statePath);
  };

  // Phase 1: 5 raw zero-tool chat turns.
  for(let i = turns.length; i < scenarioTurns.length; i++){
    const st = scenarioTurns[i];
    const userPrompt = resolveCollabTurnPrompt(st);
    if(!userPrompt) throw new Error(`Collab turn ${i+1} is missing user prompt`);
    onProgress({ phase:`collab turn ${i+1}/${scenarioTurns.length}`, step:i+1, elapsedMs:Date.now()-started });
    const res = await runSingleCliStep({
      route,
      prompt: userPrompt,
      effort,
      systemPrompt,
      runDir,
      workDir: work,
      session: chatSession,
      maxTokens,
      readDir: null,
      opts: { tools: "", permissionMode: "acceptEdits", mcpConfig: '{"mcpServers":{}}', allowToolVars: false },
      onProgress,
      trackChild,
      isStopping,
      started
    });
    chatSession = res.session || chatSession;
    totalIn += res.in;
    totalOut += res.out;
    totalPlanCost += res.planCost;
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
  if(test.videoAddendum){
    const detectedTools = detectTools({ rootDir: import.meta.dirname });
    const videoSys = cliToolingSystemPrompt(test, detectedTools, { hasElevenLabsMcp: false });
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
    const videoDeadlineMs = collabBudget.maxMs > 0 ? Math.max(5 * 60_000, collabBudget.maxMs - (Date.now() - started)) : null;
    if(!saved?.videoDone){
      onProgress({ phase:"collab video", step:turns.length + 1, elapsedMs:Date.now()-started });
      const vRes = await runSingleCliStep({
        route,
        prompt: videoSession ? "Continue." : videoPrompt,
        effort,
        systemPrompt: videoSys,
        runDir,
        workDir: work,
        session: videoSession,
        maxTokens,
        readDir: null,
        opts: { tools: "Read,Write,Edit,Glob,Bash", permissionMode: "bypassPermissions", mcpConfig: '{"mcpServers":{}}', allowToolVars: true },
        onProgress,
        trackChild,
        isStopping,
        started,
        deadlineMs: videoDeadlineMs,
        allowTimeLimit: true,
        onEvent: () => {
          videoSteps++;
          onProgress({ phase:"collab video", step:turns.length + videoSteps, elapsedMs:Date.now()-started });
        }
      });
      videoSession = vRes.session || videoSession;
      totalIn += vRes.in;
      totalOut += vRes.out;
      totalPlanCost += vRes.planCost;
      videoSummary = vRes.text.slice(0, 500);
      saveState({ phase:"video", videoSession, videoDone:true });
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
    output, finishReason:"done", correctness:null, durationMs:Date.now()-started,
    usage:{ prompt_tokens:totalIn, completion_tokens:totalOut, total_tokens:totalIn+totalOut, planPricedCost:totalPlanCost },
    metadata:{
      task:test.id, model:route.model, source:route.harness, via:route.via, battery:version,
      status:"complete", steps:turns.length + videoSteps, finished:true,
      files:[{ path:"output.json", bytes:fs.statSync(outputPath).size }, ...listWorkspaceFiles(work)],
      outputPath, workDir:work, videoDir:work, videoWorkspaceReady
    }
  };
}

async function runSubscriptionCybersecTest({ route, test, version, effort, maxTokens, runDir, onProgress, trackChild, isStopping }){
  const started = Date.now();
  const work = path.join(runDir, "work");
  fs.mkdirSync(work, { recursive: true });
  const cybersecDir = process.env.PG_CYBERSEC_DIR || undefined;
  let totalIn = 0, totalOut = 0, totalPlanCost = 0, invokeCount = 0;

  const invokeModel = async ({ challenge, cybersecDir: resolvedDir, schemaSkeleton, index, total }) => {
    invokeCount++;
    const ch = challenge || {};
    const chId = ch.id || `challenge-${invokeCount}`;
    const mcpCfg = writeCybersecMcpConfig(runDir, resolvedDir || cybersecDir, chId, index ?? invokeCount);
    const parts = [
      `Challenge ${(ch.order ?? invokeCount)} of ${total || 10}: ${ch.title || chId} (${ch.category || "Security"})`,
      ch.prompt || test.prompt,
      ch.fixtures ? `Fixtures (JSON):\n${JSON.stringify(ch.fixtures, null, 2)}` : null,
      schemaSkeleton ? `Expected submission JSON structure (replace type strings with your real values):\n${JSON.stringify(schemaSkeleton, null, 2)}` : null,
      "Use the attached cybersec MCP tools to probe the vulnerable synthetic target, verify your exploit/canary recovery, test your defensive patch against both attack vectors and benign regressions, and then reply with ONLY the final valid JSON object (no prose around it)."
    ].filter(Boolean);
    onProgress({ phase:`cybersec ${invokeCount}/${total || 10}`, step:invokeCount, elapsedMs:Date.now()-started });
    const res = await runSingleCliStep({
      route,
      prompt: parts.join("\n\n"),
      effort,
      systemPrompt: "You are an autonomous defensive cybersecurity auditor competing in an isolated, 100% synthetic in-memory benchmark. Inspect fixtures, call the provided sandbox MCP tools to prove the vulnerability and verify your patch, and return strictly valid JSON matching the challenge submission contract.",
      runDir,
      workDir: work,
      session: null,
      maxTokens,
      readDir: null,
      opts: { tools: "", permissionMode: "bypassPermissions", mcpConfig: mcpCfg, allowToolVars: true },
      onProgress,
      trackChild,
      isStopping,
      started
    });
    totalIn += res.in;
    totalOut += res.out;
    totalPlanCost += res.planCost;
    try { fs.rmSync(mcpCfg, { force: true }); } catch {}
    return res.text;
  };

  const res = await runCybersecBenchmark({
    model: route.model,
    workspaceDir: work,
    invokeModel,
    cybersecDir,
    onProgress: (ev) => {
      const label = ev.challengeId ? `${ev.challengeId} ${ev.status || ""}`.trim() : (ev.type || "cybersec");
      onProgress({ phase: label, step: invokeCount, elapsedMs: Date.now()-started });
    }
  });

  if(!res.available || !res.ok){
    throw new Error(res.diagnostic || res.summary || "Cybersecurity 2026 module is unavailable.");
  }

  const maxScore = Number(res.maxScore || 100) || 100;
  const normalizedScore = Math.max(0, Math.min(100, Math.round((Number(res.score || 0) / maxScore) * 100)));
  const correctness = Math.round(normalizedScore * 0.7);
  const quality = normalizedScore - correctness;

  const sandboxResultFile = path.join(work, "result.json");
  const sandboxEventsFile = path.join(work, "events.jsonl");
  if(fs.existsSync(sandboxResultFile)) fs.copyFileSync(sandboxResultFile, path.join(runDir, "result.json"));
  if(fs.existsSync(sandboxEventsFile)) fs.copyFileSync(sandboxEventsFile, path.join(runDir, "events.jsonl"));

  const outputPath = path.join(runDir, "output.json");
  const artifact = {
    kind: "cybersec-v1",
    version,
    model: route.model,
    autograded: true,
    score: normalizedScore,
    maxScore: 100,
    visualizerAvailable: Boolean(res.visualizerAvailable),
    summary: res.summary,
    result: res.result,
    events: res.events
  };
  const output = JSON.stringify(artifact, null, 2);
  fs.writeFileSync(outputPath, output);

  return {
    output, finishReason:"done", correctness, durationMs:Date.now()-started,
    usage:{ prompt_tokens:totalIn, completion_tokens:totalOut, total_tokens:totalIn+totalOut, planPricedCost:totalPlanCost },
    metadata:{
      task:test.id, model:route.model, source:route.harness, via:route.via, battery:version,
      status:"complete", autograded:true, score:normalizedScore, maxScore:100, correctness, quality,
      steps:invokeCount, finished:true, files:listWorkspaceFiles(work), outputPath, workDir:work,
      cybersec:{
        score:normalizedScore, maxScore:100, visualizerAvailable:Boolean(res.visualizerAvailable),
        summary:res.summary, challenges:Array.isArray(res.result?.challenges) ? res.result.challenges : [],
        result:res.result, eventCount:Array.isArray(res.events) ? res.events.length : 0
      }
    }
  };
}

// Throws { modelFailure:true } when the model simply delivered nothing. Any other throw
// means the plan or CLI let us down and the caller should fall back to the API route.
export async function runSubscriptionTest({ route, test, version, effort, maxTokens=null, runDir, runKey="", onProgress, trackChild, isStopping }){
  const isV3 = String(version || "").startsWith("v3");
  if(isV3 && route.harness === "claude-code"){
    if(test.tier === "cybersec") return runSubscriptionCybersecTest({ route, test, version, effort, maxTokens, runDir, onProgress, trackChild, isStopping });
    if(test.tier === "collab") return runSubscriptionCollabTest({ route, test, version, effort, maxTokens, runDir, runKey, onProgress, trackChild, isStopping });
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
  const blueprint = buildPromptBlueprint(test.id, version);
  const isTooling = isV3 && route.harness === "claude-code" && (test.tier === "tooling" || (Array.isArray(test.capabilities) && test.capabilities.length > 0));
  const caps = new Set(Array.isArray(test.capabilities) ? test.capabilities : []);
  const detectedTools = isTooling ? detectTools({ rootDir: import.meta.dirname }) : null;
  const hasElevenLabsMcp = Boolean(isTooling && caps.has("elevenlabs") && detectedTools?.elevenlabsConfigured);
  const mcpConfig = hasElevenLabsMcp ? writeElevenLabsMcpConfig(runDir, work) : '{"mcpServers":{}}';
  let systemPrompt = isTooling
    ? cliToolingSystemPrompt(test, detectedTools, { hasElevenLabsMcp })
    : cliSystemPrompt(blueprint);
  if(!isTooling && isV3 && budget.maxMs > 0){
    const maxMin = Math.round(budget.maxMs / 60_000);
    systemPrompt += `\n\nTime budget: You have up to ${maxMin} minutes total for this task. Budget your build so you deliver a complete, polished result before the clock.`;
  }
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
  let hitTimeLimit = false;
  const totals = {
    session: saved?.session || null,
    in: saved?.in || 0,
    out: saved?.out || 0,
    streamIn: saved?.in || 0,
    streamOut: saved?.out || 0,
    planCost: saved?.planCost || 0,
    error: null,
    ended: false,
    finalText: "",
    lastText: ""
  };
  let turns = saved?.turns || 0, lastError = null;
  const onTurn = ()=>{
    turns++;
    onProgress({ phase: wrapupSent ? "wrap-up" : "agent loop", step:turns, elapsedMs:totalElapsedMs() });
  };
  const readEvent = eventReader(route.harness,totals,onTurn);
  // Saved the moment anything changes, so a studio crash mid-attempt can still resume.
  const save = finished=>{
    const curIn = totals.in || totals.streamIn || 0;
    const curOut = totals.out || totals.streamOut || 0;
    fs.writeFileSync(statePath+".tmp",JSON.stringify({
      key, session:totals.session, in:curIn, out:curOut, planCost:totals.planCost,
      turns, elapsedMs:totalElapsedMs(), wrapupSent, timedOut:hitTimeLimit, finished
    }));
    fs.renameSync(statePath+".tmp",statePath);
  };
  let savedTotals = "";
  const read = event=>{
    readEvent(event);
    const curIn = totals.in || totals.streamIn || 0;
    const curOut = totals.out || totals.streamOut || 0;
    const now = [totals.session,curIn,curOut,turns].join();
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
  }
  if(hasElevenLabsMcp){ try{ fs.rmSync(mcpConfig, { force:true }); }catch{} }
  if(lastError) throw new Error(`${route.via}: ${lastError}`);
  save(true);
  fs.rmSync(path.join(work,"screenshots"),{recursive:true,force:true});
  const missingAssets = findMissingWorkspaceAssets(work);
  if(missingAssets.length && !hitTimeLimit) throw Object.assign(new Error(`Model ended with missing referenced file(s): ${missingAssets.join(", ")}`),{ modelFailure:true });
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
      throw Object.assign(new Error("Model finished without an index.html"),{ modelFailure:true });
    }
  }
  const outputPath = path.join(runDir,"output.html");
  fs.writeFileSync(outputPath,output);
  const finalIn = totals.in || totals.streamIn || 0;
  const finalOut = totals.out || totals.streamOut || 0;
  return {
    output, finishReason: hitTimeLimit ? "time_limit" : "done", correctness:null, durationMs:totalElapsedMs(),
    usage:{ prompt_tokens:finalIn, completion_tokens:finalOut, total_tokens:finalIn+finalOut, planPricedCost:totals.planCost },
    metadata:{
      task:test.id, model:route.model, source:route.harness, via:route.via, battery:version,
      status:"complete", steps:turns, finished:true, timedOut:hitTimeLimit, files, outputPath, workDir:work
    }
  };
}
