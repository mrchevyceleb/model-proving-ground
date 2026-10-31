// Runs a one-shot test through a subscription CLI instead of the API: Claude Code for
// Anthropic models, Pi on the ChatGPT plan for OpenAI models. The rules stay the same as
// agent-runner.mjs: the system prompt is replaced, and the only tools are file tools.
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { buildPromptBlueprint, ONESHOT_SYSTEM_PROMPT } from "./benchmark-config.mjs";
import { bundleWorkspace, listWorkspaceFiles } from "./oneshot-bundle.mjs";
import { piCatalog, piProviderExtensions, resolvePiCommand } from "./arena/router.mjs";
import { claudeResultTotals } from "./arena/core.mjs";

const STALL_MS = Math.max(60_000, Number(process.env.PG_STALL_MS || 15*60_000));
const BACKSTOP_MS = Number(process.env.PG_BACKSTOP_MS || 4*60*60_000);
const CLI_ATTEMPTS = 3;
const SYSTEM_PROMPT = ONESHOT_SYSTEM_PROMPT
  .replace("write_file and append_file both save immediately, so split large files across several calls. Call done() when you are finished.",
    "Your file tools save immediately, so split large files across several calls. Stop when you are finished.");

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

function cliEnv(){
  const env = {};
  for(const [name,value] of Object.entries(process.env)){
    if(/^(CLAUDE|LUMEN|ANTHROPIC|PG_|AI_AGENT|CODEX_|ORCA_)/i.test(name) || /KEY|TOKEN|SECRET/i.test(name)) continue;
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
function buildCommand(route, prompt, effort, test, sessionDir, session){
  if(route.harness==="claude-code"){
    const args = ["-p",prompt,"--output-format","stream-json","--verbose","--include-partial-messages",
      "--model",route.model,"--effort",effort,"--system-prompt",SYSTEM_PROMPT,"--max-turns",String(test.maxSteps),
      "--tools","Read,Write,Edit,Glob","--permission-mode","acceptEdits",
      "--setting-sources","project,local","--strict-mcp-config","--disable-slash-commands"];
    if(session) args.push("--resume",session);
    return { cmd:claudeExe(), args, env:{ ...cliEnv(), CLAUDE_CONFIG_DIR:path.join(os.homedir(),".claude") } };
  }
  const pi = resolvePiCommand();
  const extensions = [...piProviderExtensions(),path.join(import.meta.dirname,"oneshot-pi-jail.ts")];
  const args = [...pi.pre,"-ne",...extensions.flatMap(file=>["-e",file]),"-nc","-ns","-np","--no-mcp","-p","--mode","json",
    "--session-dir",sessionDir,"--provider",route.provider,"--model",route.model,"--thinking",effort,
    "--tools","read,write,edit,ls","--system-prompt",SYSTEM_PROMPT];
  if(session) args.push("--continue");
  args.push("--",prompt);
  return { cmd:pi.cmd, args, env:cliEnv(), shell:pi.shell };
}

// Reads one attempt's event stream. Totals are kept per session because Claude Code
// reports running totals on every result.
function eventReader(harness, totals, onTurn){
  return event=>{
    if(harness==="claude-code"){
      if(event.type==="system" && event.subtype==="init") totals.session = event.session_id;
      if(event.type==="assistant" && event.message?.content?.some(part=>part.type==="tool_use")) onTurn();
      if(event.type==="result"){
        const sum = claudeResultTotals(event);
        if(sum){ totals.in = sum.tokensIn; totals.out = sum.tokensOut; totals.planCost = sum.cost; }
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
      totals.error = message.stopReason==="error"||message.errorMessage ? String(message.errorMessage||"provider error").slice(0,300) : null;
      if(message.stopReason==="stop"||message.stopReason==="end_turn") totals.ended = true;
    }
  };
}

function killTree(child){
  if(process.platform==="win32") spawn("taskkill",["/PID",String(child.pid),"/T","/F"],{stdio:"ignore",windowsHide:true}).on("error",()=>child.kill());
  else child.kill();
}
function runAttempt(command, read, trackChild, deadline){
  return new Promise(resolve=>{
    const child = spawn(command.cmd, command.args, { cwd:command.cwd, env:command.env, windowsHide:true, shell:!!command.shell, stdio:["ignore","pipe","pipe"] });
    const release = trackChild(child);
    let stall, tail = "", buffer = "", stderr = "";
    const kick = ()=>{ clearTimeout(stall); stall = setTimeout(()=>{ tail = "stalled"; killTree(child); }, STALL_MS); };
    kick();
    const backstop = setTimeout(()=>{ tail = "hit the 4-hour backstop"; killTree(child); }, Math.max(0,deadline-Date.now()));
    child.stdout.on("data",chunk=>{
      kick();
      buffer += chunk;
      let index;
      while((index=buffer.indexOf("\n"))>=0){
        const line = buffer.slice(0,index).trim();
        buffer = buffer.slice(index+1);
        if(!line.startsWith("{")) continue;
        try{ read(JSON.parse(line)); }catch{}
      }
    });
    child.stderr.on("data",chunk=>{ stderr = (stderr+chunk).slice(-1000); });
    const finish = code=>{ clearTimeout(stall); clearTimeout(backstop); release(); resolve({ code, detail:tail||stderr.trim().slice(-300) }); };
    child.on("error",error=>{ tail = String(error.message||error); finish(1); });
    child.on("close",finish);
  });
}

// Throws { modelFailure:true } when the model simply delivered nothing. Any other throw
// means the plan or CLI let us down and the caller should fall back to the API route.
export async function runSubscriptionTest({ route, test, effort, runDir, runKey="", onProgress, trackChild, isStopping }){
  const started = Date.now(), deadline = started+BACKSTOP_MS;
  const work = path.join(runDir,"work");
  const statePath = path.join(runDir,"cli.json");
  const key = `${test.id}|${route.harness}|${route.model}|${runKey}`;
  fs.mkdirSync(work,{recursive:true});
  const blueprint = buildPromptBlueprint(test.id);
  let prompt = blueprint.messages.at(-1).content;
  if(blueprint.attachments?.length){
    const shots = path.join(work,"screenshots");
    fs.mkdirSync(shots,{recursive:true});
    for(const name of blueprint.attachments) fs.copyFileSync(path.join(import.meta.dirname,"fixtures","v3",test.id,name),path.join(shots,name));
    prompt += "\n\n(The screenshots are in the screenshots folder, in scroll order by filename. That folder is deleted before the site runs, so nothing can link to it.)";
  }
  let saved = null;
  try{ saved = JSON.parse(fs.readFileSync(statePath,"utf8")); }catch{}
  if(saved?.key!==key) saved = null;
  const totals = { session:saved?.session||null, in:saved?.in||0, out:saved?.out||0, planCost:saved?.planCost||0, error:null, ended:false };
  let turns = saved?.turns||0, lastError = null, overBudget = false, stopChild = ()=>{};
  const onTurn = ()=>{
    turns++;
    onProgress({ phase:"agent loop", step:turns, maxSteps:test.maxSteps, elapsedMs:Date.now()-started });
    if(turns>test.maxSteps){ overBudget = true; stopChild(); }
  };
  const readEvent = eventReader(route.harness,totals,onTurn);
  // Saved the moment anything changes, so a studio crash mid-attempt can still resume.
  const save = finished=>{
    fs.writeFileSync(statePath+".tmp",JSON.stringify({ key, session:totals.session, in:totals.in, out:totals.out, planCost:totals.planCost, turns, finished }));
    fs.renameSync(statePath+".tmp",statePath);
  };
  let savedTotals = "";
  const read = event=>{
    readEvent(event);
    const now = [totals.session,totals.in,totals.out,turns].join();
    if(totals.session && now!==savedTotals){ savedTotals = now; save(false); }
  };
  const track = child=>{ stopChild = ()=>killTree(child); return trackChild(child); };
  for(let attempt=0;attempt<CLI_ATTEMPTS && !saved?.finished && !overBudget;attempt++){
    totals.error = null; totals.ended = false;
    const command = { ...buildCommand(route, totals.session?"Continue.":prompt, effort, test, path.join(runDir,"session"), totals.session), cwd:work };
    const result = await runAttempt(command, read, track, deadline);
    if(isStopping()) throw new Error("Stopped");
    if(overBudget || (result.code===0 && totals.ended && !totals.error)){ lastError = null; break; }
    lastError = totals.error || result.detail || `exit ${result.code}`;
    onProgress({ phase:"provider-retry", elapsedMs:Date.now()-started, providerError:String(lastError).slice(0,140) });
    if(Date.now()>=deadline) break;
  }
  if(lastError) throw new Error(`${route.via}: ${lastError}`);
  save(true);
  fs.rmSync(path.join(work,"screenshots"),{recursive:true,force:true});
  let output;
  try{ output = bundleWorkspace(work); }
  catch{ throw Object.assign(new Error("Model finished without an index.html"),{ modelFailure:true }); }
  const outputPath = path.join(runDir,"output.html");
  fs.writeFileSync(outputPath,output);
  return {
    output, finishReason:"done", correctness:null, durationMs:Date.now()-started,
    usage:{ prompt_tokens:totals.in, completion_tokens:totals.out, total_tokens:totals.in+totals.out, planPricedCost:totals.planCost },
    metadata:{ task:test.id, model:route.model, source:route.harness, via:route.via, status:"complete", steps:turns, finished:true, files:listWorkspaceFiles(work), outputPath, workDir:work }
  };
}
