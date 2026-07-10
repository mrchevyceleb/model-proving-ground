// Model Proving Ground local benchmark server.
// Node 22+ with --experimental-sqlite. No dependencies and no build step.
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { exec, spawn } from "child_process";
import { randomUUID } from "crypto";
import { DatabaseSync } from "node:sqlite";
import { BENCHMARK_VERSION, TESTS, TEST_BY_ID, publicBenchmarkConfig } from "./benchmark-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PG_PORT || 8777);
const DB_PATH = process.env.PG_DB_PATH || path.join(__dirname, "results.db");
const PAUSE_QUEUE = process.env.PG_PAUSE_QUEUE === "1";
const OPENROUTER_API = "https://openrouter.ai/api/v1";
const COLORS = ["#8b7cff", "#42d7c8", "#ffb65c", "#ff7890", "#72b7ff", "#6bdc8b", "#f4d35e"];

function loadKey(){
  if(process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY.trim();
  try{
    const local = fs.readFileSync(path.join(__dirname, "key.local.js"), "utf8");
    return local.match(/sk-or-[A-Za-z0-9_-]+/)?.[0] || "";
  }catch{ return ""; }
}
const OPENROUTER_KEY = loadKey();

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
db.exec(`CREATE TABLE IF NOT EXISTS results(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model TEXT, test TEXT, score TEXT, corr TEXT, qual TEXT,
  date TEXT, notes TEXT, type TEXT, output TEXT, created INTEGER
)`);
db.exec(`CREATE TABLE IF NOT EXISTS models(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  openrouter_id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  provider TEXT,
  color TEXT NOT NULL,
  created INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0
)`);

const RESULT_COLUMNS = {
  test_id:"TEXT", model_id:"INTEGER", status:"TEXT DEFAULT 'complete'",
  correctness:"INTEGER", quality:"INTEGER", scored:"INTEGER NOT NULL DEFAULT 0",
  duration_ms:"INTEGER", error:"TEXT", finish_reason:"TEXT", usage_json:"TEXT",
  rubric_json:"TEXT", batch_id:"TEXT", started:"INTEGER", completed:"INTEGER",
  benchmark_version:"TEXT"
};
const currentColumns=new Set(db.prepare("PRAGMA table_info(results)").all().map(row=>row.name));
for(const[name,type]of Object.entries(RESULT_COLUMNS)){
  if(!currentColumns.has(name)) db.exec(`ALTER TABLE results ADD COLUMN ${name} ${type}`);
}
db.exec(`CREATE TABLE IF NOT EXISTS jobs(
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  created INTEGER NOT NULL,
  started INTEGER,
  completed INTEGER,
  total INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  current_json TEXT,
  error TEXT
)`);
db.exec(`CREATE TABLE IF NOT EXISTS job_items(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  result_id INTEGER NOT NULL UNIQUE REFERENCES results(id) ON DELETE CASCADE,
  model_id INTEGER NOT NULL,
  test_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  started INTEGER,
  completed INTEGER
)`);

function legacySlug(value){
  const slug=String(value||"model").toLowerCase().replace(/[^a-z0-9_.-]+/g,"-").replace(/^-+|-+$/g,"").slice(0,55)||"model";
  let hash=0;for(const char of String(value||"")) hash=(hash*31+char.charCodeAt(0))>>>0;
  return `${slug}-${hash.toString(36)}`;
}
function migrateLegacyResults(){
  const aliases=new Map(TESTS.flatMap(test=>[[test.name,test.id],[test.shortName,test.id]]));
  for(const[name,id]of Object.entries({
    "Halo clone":"halo","XCOM clone":"xcom","3D-printable model":"print3d",
    "Reasoning trap (riddle)":"riddle","Twisted hard problem":"hardproblem",
    "Long tool loop":"tool-loop","Fake-bug triage":"fake-bug"
  })) aliases.set(name,id);
  const rows=db.prepare("SELECT * FROM results WHERE model_id IS NULL OR test_id IS NULL").all();
  if(!rows.length) return;
  db.exec("BEGIN IMMEDIATE");
  try{
    for(const row of rows){
      let modelId=row.model_id;
      const legacyName=String(row.model||"Unknown model").trim()||"Unknown model";
      if(modelId==null){
        const looksLikeId=/^[A-Za-z0-9_.:-]+\/[A-Za-z0-9_.:-]+$/.test(legacyName);
        const openrouterId=looksLikeId?legacyName:`legacy/${legacySlug(legacyName)}`;
        let model=db.prepare("SELECT * FROM models WHERE openrouter_id=? OR display_name=? ORDER BY id LIMIT 1").get(openrouterId,legacyName);
        if(!model){
          const count=Number(db.prepare("SELECT COUNT(*) AS count FROM models").get().count);
          const displayName=looksLikeId?legacyName.split("/").at(-1):legacyName;
          const provider=looksLikeId?legacyName.split("/")[0]:"legacy";
          const info=db.prepare("INSERT INTO models(openrouter_id,display_name,provider,color,created,sort_order) VALUES(?,?,?,?,?,?)")
            .run(openrouterId,displayName,provider,COLORS[count%COLORS.length],Number(row.created||Date.now()),count);
          modelId=Number(info.lastInsertRowid);
        }else modelId=Number(model.id);
      }
      const testId=row.test_id||aliases.get(String(row.test||""))||null;
      const hasScore=[row.score,row.corr,row.qual].some(value=>value!=null&&String(value).trim()!=="");
      const correctness=Number.isFinite(Number.parseFloat(row.corr))?Math.max(0,Math.min(70,Math.round(Number.parseFloat(row.corr)))):null;
      const quality=Number.isFinite(Number.parseFloat(row.qual))?Math.max(0,Math.min(30,Math.round(Number.parseFloat(row.qual)))):null;
      db.prepare(`UPDATE results SET model_id=?,test_id=?,correctness=COALESCE(correctness,?),quality=COALESCE(quality,?),
        scored=CASE WHEN scored=1 OR ? THEN 1 ELSE 0 END,status=COALESCE(status,'complete'),benchmark_version=COALESCE(benchmark_version,'legacy') WHERE id=?`)
        .run(modelId,testId,correctness,quality,hasScore?1:0,row.id);
    }
    db.exec("COMMIT");
  }catch(error){ db.exec("ROLLBACK");throw error; }
}
migrateLegacyResults();
db.exec("CREATE INDEX IF NOT EXISTS idx_results_model_test ON results(model_id,test_id,created DESC)");
db.exec("CREATE INDEX IF NOT EXISTS idx_results_batch ON results(batch_id)");
db.exec("CREATE INDEX IF NOT EXISTS idx_job_items_job_position ON job_items(job_id,position)");

// A crash may leave the currently claimed item marked running. Requeue it so
// the exact model/test resumes on the next launch instead of disappearing.
db.exec("BEGIN IMMEDIATE");
try{
  db.prepare("UPDATE job_items SET status='queued',error='Resuming after server restart',started=NULL WHERE status='running'").run();
  db.prepare("UPDATE results SET status='queued',error=NULL,started=NULL WHERE id IN (SELECT result_id FROM job_items WHERE status='queued')").run();
  db.prepare("UPDATE jobs SET status='queued',started=NULL,current_json=NULL,error=NULL WHERE status IN ('running','queued','cancelling') AND EXISTS (SELECT 1 FROM job_items WHERE job_items.job_id=jobs.id AND job_items.status='queued')").run();
  db.prepare("UPDATE results SET status='interrupted',error=COALESCE(error,'Run has no durable queue record') WHERE status IN ('queued','running') AND id NOT IN (SELECT result_id FROM job_items)").run();
  db.exec("COMMIT");
}catch(error){ db.exec("ROLLBACK");throw error; }

function sendJson(res, code, data){
  const body = JSON.stringify(data);
  res.writeHead(code, {
    "Content-Type":"application/json; charset=utf-8",
    "Content-Length":Buffer.byteLength(body),
    "Cache-Control":"no-store"
  });
  res.end(body);
}
function sendText(res, code, text, type="text/plain; charset=utf-8"){
  res.writeHead(code, { "Content-Type":type, "Content-Length":Buffer.byteLength(text) });
  res.end(text);
}
function readBody(req, maxBytes=1_000_000){
  return new Promise((resolve, reject)=>{
    let body="", size=0;
    req.on("data", chunk=>{
      size += chunk.length;
      if(size > maxBytes){ reject(new Error("request body too large")); req.destroy(); return; }
      body += chunk;
    });
    req.on("end", ()=>{
      try{ resolve(body ? JSON.parse(body) : {}); }
      catch{ reject(new Error("invalid JSON body")); }
    });
    req.on("error", reject);
  });
}
function routeMatch(pathname, pattern){ return pathname.match(pattern); }
function clampInt(value, min, max){
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.round(number))) : null;
}
function dateStamp(timestamp=Date.now()){
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,"0")}-${String(date.getDate()).padStart(2,"0")}`;
}
function parseJson(value, fallback=null){ try{ return value ? JSON.parse(value) : fallback; }catch{ return fallback; } }
function publicResult(row, includeOutput=false){
  if(!row) return null;
  const result = {
    ...row,
    has_output: Boolean(row.output),
    usage: parseJson(row.usage_json, {}),
    rubric: parseJson(row.rubric_json, null)
  };
  delete result.usage_json;
  delete result.rubric_json;
  if(!includeOutput) delete result.output;
  return result;
}
function getModel(id){ return db.prepare("SELECT * FROM models WHERE id=? AND archived=0").get(Number(id)); }

let catalogCache = { at:0, models:[] };
async function fetchCatalog(){
  if(Date.now()-catalogCache.at < 5*60_000 && catalogCache.models.length) return catalogCache.models;
  const headers = OPENROUTER_KEY ? { Authorization:`Bearer ${OPENROUTER_KEY}` } : {};
  const response = await fetch(`${OPENROUTER_API}/models`, { headers, signal:AbortSignal.timeout(30_000) });
  if(!response.ok) throw new Error(`OpenRouter catalog HTTP ${response.status}`);
  const payload = await response.json();
  const safePrice = value=>{
    const price=Number(value);
    return Number.isFinite(price) && price>=0 ? price : null;
  };
  const models = (payload.data || []).map(model=>({
    id:model.id,
    name:model.name || model.id,
    provider:model.id?.split("/")[0] || "",
    contextLength:model.context_length || null,
    promptPrice:safePrice(model.pricing?.prompt),
    completionPrice:safePrice(model.pricing?.completion),
    supportedParameters:model.supported_parameters || [],
    agentReady:(model.supported_parameters || []).includes("tools"),
    architecture:model.architecture?.modality || "text->text"
  })).filter(model=>model.id && model.architecture.endsWith("->text")).sort((a,b)=>a.name.localeCompare(b.name));
  catalogCache = { at:Date.now(), models };
  return models;
}

const jobs=new Map();
const jobQueue=[];
const activeControllers=new Set();
const activeAgentChildren=new Set();
let queueRunning=false;
let shuttingDown=false;

function publicJob(job){
  return{
    id:job.id,status:job.status,created:job.created,started:job.started||null,completed:job.completed||null,
    total:job.items.length,done:job.done,failed:job.failed,current:job.current,error:job.error||null,
    items:job.items.map(item=>({
      resultId:item.resultId,modelId:item.model.id,model:item.model.display_name,testId:item.test.id,
      test:item.test.name,status:item.status,error:item.error||null
    }))
  };
}
function updateResultStatus(id,fields){
  const entries=Object.entries(fields).filter(([,value])=>value!==undefined);
  if(!entries.length)return;
  db.prepare(`UPDATE results SET ${entries.map(([name])=>`${name}=?`).join(",")} WHERE id=?`)
    .run(...entries.map(([,value])=>value),id);
}
function persistJob(job){
  db.prepare(`UPDATE jobs SET status=?,started=?,completed=?,total=?,done=?,failed=?,current_json=?,error=? WHERE id=?`)
    .run(job.status,job.started,job.completed,job.items.length,job.done,job.failed,job.current?JSON.stringify(job.current):null,job.error||null,job.id);
}
function persistItem(job,item){
  db.prepare("UPDATE job_items SET status=?,error=?,started=?,completed=? WHERE job_id=? AND result_id=?")
    .run(item.status,item.error||null,item.started||null,item.completed||null,job.id,item.resultId);
}
function loadPersistedJob(id){
  const row=db.prepare("SELECT * FROM jobs WHERE id=?").get(id);
  if(!row)return null;
  const itemRows=db.prepare(`SELECT ji.*,m.openrouter_id,m.display_name,m.provider,m.color,m.created AS model_created,m.sort_order,m.archived
    FROM job_items ji JOIN models m ON m.id=ji.model_id WHERE ji.job_id=? ORDER BY ji.position`).all(id);
  const items=[];
  for(const itemRow of itemRows){
    const test=TEST_BY_ID[itemRow.test_id];
    if(!test)continue;
    items.push({
      resultId:Number(itemRow.result_id),
      model:{ id:Number(itemRow.model_id),openrouter_id:itemRow.openrouter_id,display_name:itemRow.display_name,provider:itemRow.provider,color:itemRow.color,created:itemRow.model_created,sort_order:itemRow.sort_order,archived:itemRow.archived },
      test,status:itemRow.status,error:itemRow.error||null,started:itemRow.started||null,completed:itemRow.completed||null
    });
  }
  return{
    id:row.id,status:row.status,created:Number(row.created),started:row.started||null,completed:row.completed||null,
    done:Number(row.done||0),failed:Number(row.failed||0),current:parseJson(row.current_json,null),error:row.error||null,
    cancelRequested:row.status==="cancelling",items
  };
}
function createPersistedJob(models,tests){
  const id=randomUUID(),created=Date.now(),items=[];
  db.exec("BEGIN IMMEDIATE");
  try{
    const total=models.length*tests.length;
    db.prepare("INSERT INTO jobs(id,status,created,total,done,failed) VALUES(?,?,?,?,0,0)").run(id,"queued",created,total);
    let position=0;
    for(const model of models){
      for(const test of tests){
        const info=db.prepare(`INSERT INTO results(
          model,test,score,corr,qual,date,notes,type,output,created,
          test_id,model_id,status,correctness,quality,scored,batch_id,benchmark_version
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          model.display_name,test.name,"","","",dateStamp(created),"",test.outputType,"",created,
          test.id,model.id,"queued",null,null,0,id,BENCHMARK_VERSION
        );
        const resultId=Number(info.lastInsertRowid);
        db.prepare("INSERT INTO job_items(job_id,result_id,model_id,test_id,position,status) VALUES(?,?,?,?,?,'queued')")
          .run(id,resultId,model.id,test.id,position++);
        items.push({ model,test,resultId,status:"queued",error:null,started:null,completed:null });
      }
    }
    db.exec("COMMIT");
  }catch(error){db.exec("ROLLBACK");throw error;}
  return{id,status:"queued",created,started:null,completed:null,done:0,failed:0,current:null,error:null,cancelRequested:false,items};
}

for(const row of db.prepare("SELECT id FROM jobs WHERE status='queued' ORDER BY created,id").all()){
  const job=loadPersistedJob(row.id);
  if(job){jobs.set(job.id,job);jobQueue.push(job);}
}

async function runSimpleTest(model, test, onProgress){
  const started=Date.now();
  const controller=new AbortController();
  activeControllers.add(controller);
  try{
    const response=await fetch(`${OPENROUTER_API}/chat/completions`,{
      method:"POST",
      headers:{ Authorization:`Bearer ${OPENROUTER_KEY}`, "Content-Type":"application/json" },
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20*60_000)]),
      body:JSON.stringify({
        model:model.openrouter_id,
        messages:[{ role:"user", content:test.prompt }],
        temperature:0,
        max_tokens:test.maxTokens,
        stream:true,
        stream_options:{ include_usage:true }
      })
    });
    if(!response.ok){
      const detail=(await response.text()).slice(0,1000);
      throw new Error(`OpenRouter HTTP ${response.status}: ${detail}`);
    }
    const reader=response.body.getReader();
    const decoder=new TextDecoder();
    let buffer="",output="",reasoningChars=0,finishReason=null,usage={};
    const processLine=line=>{
      const trimmed=line.trim();
      if(!trimmed.startsWith("data:")) return;
      const payload=trimmed.slice(5).trim();
      if(!payload||payload==="[DONE]") return;
      let event;
      try{ event=JSON.parse(payload); }catch{ return; }
      if(event.error) throw new Error(event.error.message||JSON.stringify(event.error));
      const choice=event.choices?.[0];
      const content=choice?.delta?.content;
      if(typeof content==="string") output+=content;
      else if(Array.isArray(content)) output+=content.map(part=>part?.text||"").join("");
      const reasoning=choice?.delta?.reasoning;
      if(typeof reasoning==="string") reasoningChars+=reasoning.length;
      if(choice?.finish_reason) finishReason=choice.finish_reason;
      if(event.usage) usage=event.usage;
    };
    for(;;){
      const{done,value}=await reader.read();
      if(done) break;
      buffer+=decoder.decode(value,{stream:true});
      let newline;
      while((newline=buffer.indexOf("\n"))>=0){
        processLine(buffer.slice(0,newline));
        buffer=buffer.slice(newline+1);
      }
      onProgress({ phase:"generating", chars:output.length, reasoningChars, elapsedMs:Date.now()-started });
    }
    if(buffer.trim()) processLine(buffer);
    if(!output.trim()){
      const error=new Error(`Model returned no output (finish=${finishReason||"unknown"}, reasoningChars=${reasoningChars})`);
      error.runMeta={ finishReason,usage,durationMs:Date.now()-started,reasoningChars };
      throw error;
    }
    return{ output,finishReason,usage,durationMs:Date.now()-started };
  }finally{
    activeControllers.delete(controller);
  }
}

function agentChildEnv(){
  const env={};
  for(const key of ["PATH","Path","PATHEXT","SystemRoot","SYSTEMROOT","WINDIR","COMSPEC","TEMP","TMP","HOME","USERPROFILE","LANG","LC_ALL","NODE_NO_WARNINGS"]){
    if(process.env[key]!=null)env[key]=process.env[key];
  }
  env.OPENROUTER_API_KEY=OPENROUTER_KEY;
  return env;
}
function runAgentTest(model, test, onProgress){
  return new Promise((resolve, reject)=>{
    const started=Date.now();
    const args=[path.join(__dirname,"agent-runner.mjs"), test.id, "--model", model.openrouter_id, "--max-steps", String(test.maxSteps)];
    const child=spawn(process.execPath,args,{
      cwd:__dirname,
      env:agentChildEnv(),
      windowsHide:true,
      stdio:["ignore","pipe","pipe"]
    });
    activeAgentChildren.add(child);
    let output="", stderr="", settled=false;
    const timeout=setTimeout(()=>{
      if(settled) return;
      child.kill();
      activeAgentChildren.delete(child);
      settled=true;
      reject(new Error(`Agent test timed out after 25 minutes`));
    },25*60_000);
    const consume=(chunk,isError=false)=>{
      const text=chunk.toString();
      if(isError) stderr=(stderr+text).slice(-200_000);
      output=(output+text).slice(-1_500_000);
      const progress=[...text.matchAll(/progress:\s*(\d+)\/(\d+)/g)].at(-1);
      const step=[...output.matchAll(/\[step\s+(\d+)\]/g)].at(-1);
      onProgress({
        phase:"agent loop",
        step:step ? Number(step[1]) : 0,
        maxSteps:test.maxSteps,
        pass:progress ? Number(progress[1]) : null,
        total:progress ? Number(progress[2]) : null,
        elapsedMs:Date.now()-started
      });
    };
    child.stdout.on("data",chunk=>consume(chunk));
    child.stderr.on("data",chunk=>consume(chunk,true));
    child.on("error",error=>{
      if(settled) return;
      settled=true; clearTimeout(timeout); activeAgentChildren.delete(child); reject(error);
    });
    child.on("close",code=>{
      activeAgentChildren.delete(child);
      if(settled) return;
      settled=true; clearTimeout(timeout);
      const match=[...output.matchAll(/PG_RESULT_JSON:(\{.*\})\s*$/gm)].at(-1);
      if(code!==0 || !match){
        reject(new Error(`Agent runner exited ${code}. ${(stderr || output).slice(-1000)}`));
        return;
      }
      let result;
      try{ result=JSON.parse(match[1]); }catch(error){ reject(new Error(`Could not parse agent result: ${error.message}`)); return; }
      resolve({
        output:output.replace(/\nPG_RESULT_JSON:.*\s*$/s,"").trim(),
        finishReason:result.finished ? "done" : "step_limit",
        usage:result.usage || {},
        durationMs:Date.now()-started,
        correctness:Number(result.correctness || 0),
        metadata:result
      });
    });
  });
}

const TERMINAL_ITEM_STATUSES=new Set(["complete","error","cancelled"]);
function refreshJobCounts(job){
  job.done=job.items.filter(item=>TERMINAL_ITEM_STATUSES.has(item.status)).length;
  job.failed=job.items.filter(item=>item.status==="error").length;
}
function finalizeCancellation(job){
  const now=Date.now();
  for(const item of job.items){
    if(!TERMINAL_ITEM_STATUSES.has(item.status)){
      item.status="cancelled";item.error="Cancelled by user";item.completed=now;
      persistItem(job,item);
      updateResultStatus(item.resultId,{status:"cancelled",error:item.error,completed:now});
    }
  }
  refreshJobCounts(job);
  job.current=null;job.status="cancelled";job.completed=now;
  persistJob(job);
}
function requestJobCancellation(job){
  if(["complete","error","cancelled"].includes(job.status))return;
  const wasRunning=job.status==="running";
  job.cancelRequested=true;job.status="cancelling";persistJob(job);
  if(wasRunning){
    for(const controller of activeControllers)controller.abort();
    for(const child of activeAgentChildren)child.kill();
  }else finalizeCancellation(job);
}
async function processJob(job){
  if(job.cancelRequested||job.status==="cancelled"){finalizeCancellation(job);return;}
  job.status="running";job.started=job.started||Date.now();job.completed=null;job.error=null;
  refreshJobCounts(job);persistJob(job);
  for(const item of job.items){
    if(TERMINAL_ITEM_STATUSES.has(item.status))continue;
    if(job.cancelRequested)break;
    item.status="running";item.error=null;item.started=Date.now();item.completed=null;
    job.current={model:item.model.display_name,test:item.test.name,testId:item.test.id,phase:"starting",elapsedMs:0};
    persistItem(job,item);persistJob(job);
    updateResultStatus(item.resultId,{status:"running",started:item.started,completed:null,error:null});
    let lastProgressWrite=0;
    try{
      const onProgress=progress=>{
        job.current={...job.current,...progress};
        if(Date.now()-lastProgressWrite>1000){persistJob(job);lastProgressWrite=Date.now();}
      };
      const result=item.test.tier==="agent"
        ?await runAgentTest(item.model,item.test,onProgress)
        :await runSimpleTest(item.model,item.test,onProgress);
      const correctness=Number.isFinite(result.correctness)?result.correctness:null;
      item.status="complete";item.completed=Date.now();
      updateResultStatus(item.resultId,{
        status:"complete",output:result.output,correctness,corr:correctness==null?"":String(correctness),
        quality:null,qual:"",score:"",scored:0,duration_ms:result.durationMs,
        finish_reason:result.finishReason||"stop",usage_json:JSON.stringify(result.usage||{}),
        rubric_json:result.metadata?JSON.stringify({agent:result.metadata}):null,completed:item.completed,error:null
      });
    }catch(error){
      item.completed=Date.now();
      if(shuttingDown){
        item.status="queued";item.error="Resuming after server restart";item.started=null;item.completed=null;
        updateResultStatus(item.resultId,{status:"queued",error:null,started:null,completed:null});
      }else{
        item.error=job.cancelRequested?"Cancelled by user":error.message;
        item.status=job.cancelRequested?"cancelled":"error";
        const runMeta=error.runMeta||{};
        updateResultStatus(item.resultId,{
          status:item.status,error:item.error,duration_ms:runMeta.durationMs||Date.now()-item.started,
          finish_reason:runMeta.finishReason||null,usage_json:runMeta.usage?JSON.stringify(runMeta.usage):null,
          rubric_json:runMeta.reasoningChars?JSON.stringify({reasoningChars:runMeta.reasoningChars}):null,completed:item.completed
        });
      }
    }
    persistItem(job,item);refreshJobCounts(job);persistJob(job);
    if(shuttingDown)break;
  }
  if(shuttingDown){job.current=null;job.status="queued";job.started=null;persistJob(job);return;}
  if(job.cancelRequested){finalizeCancellation(job);return;}
  job.current=null;refreshJobCounts(job);
  job.status=job.failed===job.items.length?"error":"complete";job.completed=Date.now();
  persistJob(job);
}
async function processQueue(){
  if(queueRunning||PAUSE_QUEUE)return;
  queueRunning=true;
  while(jobQueue.length){
    const job=jobQueue.shift();
    try{await processJob(job);}
    catch(error){job.status="error";job.error=error.message;job.completed=Date.now();persistJob(job);}
  }
  queueRunning=false;
}

async function handleApi(req,res,url){
  const pathname=url.pathname;
  try{
    if(req.method==="GET" && pathname==="/api/health"){
      return sendJson(res,200,{ ok:true, keyConfigured:Boolean(OPENROUTER_KEY), queueRunning, queuedJobs:jobQueue.length, version:BENCHMARK_VERSION });
    }
    if(req.method==="GET" && pathname==="/api/config"){
      return sendJson(res,200,{ ...publicBenchmarkConfig(), keyConfigured:Boolean(OPENROUTER_KEY) });
    }
    if(req.method==="GET" && pathname==="/api/catalog"){
      const models=await fetchCatalog();
      return sendJson(res,200,{ models, fetchedAt:catalogCache.at });
    }
    if(req.method==="GET" && pathname==="/api/models"){
      const rows=db.prepare(`SELECT m.*,
        (SELECT COUNT(*) FROM results r WHERE r.model_id=m.id) AS run_count,
        (SELECT COUNT(*) FROM results r WHERE r.model_id=m.id AND r.status='complete') AS complete_count
        FROM models m WHERE m.archived=0 ORDER BY m.sort_order,m.created,m.id`).all();
      return sendJson(res,200,rows);
    }
    if(req.method==="POST" && pathname==="/api/models"){
      const body=await readBody(req);
      const openrouterId=String(body.openrouterId || "").trim();
      if(!/^[A-Za-z0-9_.:-]+\/[A-Za-z0-9_.:-]+$/.test(openrouterId)) return sendJson(res,400,{ error:"Enter a valid OpenRouter model id" });
      const existing=db.prepare("SELECT * FROM models WHERE openrouter_id=?").get(openrouterId);
      const displayName=String(body.displayName || openrouterId.split("/").at(-1)).trim().slice(0,100);
      const provider=String(body.provider || openrouterId.split("/")[0]).trim().slice(0,60);
      const color=String(body.color || COLORS[db.prepare("SELECT COUNT(*) AS count FROM models").get().count % COLORS.length]);
      if(existing){
        db.prepare("UPDATE models SET archived=0,display_name=?,provider=?,color=? WHERE id=?").run(displayName,provider,color,existing.id);
        return sendJson(res,200,db.prepare("SELECT * FROM models WHERE id=?").get(existing.id));
      }
      const next=db.prepare("SELECT COALESCE(MAX(sort_order),-1)+1 AS value FROM models").get().value;
      const info=db.prepare("INSERT INTO models(openrouter_id,display_name,provider,color,created,sort_order) VALUES(?,?,?,?,?,?)")
        .run(openrouterId,displayName,provider,color,Date.now(),next);
      return sendJson(res,201,db.prepare("SELECT * FROM models WHERE id=?").get(Number(info.lastInsertRowid)));
    }
    let match=routeMatch(pathname,/^\/api\/models\/(\d+)$/);
    if(match && req.method==="PATCH"){
      const body=await readBody(req);
      const model=getModel(match[1]);
      if(!model) return sendJson(res,404,{ error:"model not found" });
      const updates=[]; const values=[];
      if(body.displayName!=null){ updates.push("display_name=?"); values.push(String(body.displayName).trim().slice(0,100)); }
      if(body.color!=null){ updates.push("color=?"); values.push(String(body.color).slice(0,20)); }
      if(body.sortOrder!=null){ updates.push("sort_order=?"); values.push(clampInt(body.sortOrder,0,10000)); }
      if(updates.length) db.prepare(`UPDATE models SET ${updates.join(",")} WHERE id=?`).run(...values,model.id);
      return sendJson(res,200,db.prepare("SELECT * FROM models WHERE id=?").get(model.id));
    }
    if(match && req.method==="DELETE"){
      const model=getModel(match[1]);
      if(!model) return sendJson(res,404,{ error:"model not found" });
      db.prepare("UPDATE models SET archived=1 WHERE id=?").run(model.id);
      return sendJson(res,200,{ ok:true });
    }
    if(req.method==="GET" && pathname==="/api/results"){
      const filters=[]; const values=[];
      if(url.searchParams.get("modelId")){ filters.push("model_id=?"); values.push(Number(url.searchParams.get("modelId"))); }
      if(url.searchParams.get("testId")){ filters.push("test_id=?"); values.push(url.searchParams.get("testId")); }
      const limit=clampInt(url.searchParams.get("limit") || 1000,1,5000);
      const rows=db.prepare(`SELECT * FROM results ${filters.length?"WHERE "+filters.join(" AND "):""} ORDER BY created DESC,id DESC LIMIT ?`).all(...values,limit);
      return sendJson(res,200,rows.map(row=>publicResult(row)));
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)$/);
    if(match && req.method==="GET"){
      const row=db.prepare("SELECT * FROM results WHERE id=?").get(Number(match[1]));
      if(!row) return sendJson(res,404,{ error:"result not found" });
      return sendJson(res,200,publicResult(row,true));
    }
    if(match && req.method==="PATCH"){
      const body=await readBody(req);
      const row=db.prepare("SELECT * FROM results WHERE id=?").get(Number(match[1]));
      if(!row) return sendJson(res,404,{ error:"result not found" });
      const correctness=clampInt(body.correctness,0,70);
      const quality=clampInt(body.quality,0,30);
      if(correctness==null || quality==null) return sendJson(res,400,{ error:"Correctness and quality scores are required" });
      const notes=String(body.notes || "").slice(0,4000);
      const existingRubric=parseJson(row.rubric_json,{}) || {};
      const submittedRubric=body.rubric && typeof body.rubric==="object" ? body.rubric : {};
      const rubric={ ...existingRubric, ...submittedRubric };
      db.prepare(`UPDATE results SET correctness=?,quality=?,score=?,corr=?,qual=?,notes=?,rubric_json=?,scored=1 WHERE id=?`)
        .run(correctness,quality,String(correctness+quality),String(correctness),String(quality),notes,JSON.stringify(rubric),Number(match[1]));
      return sendJson(res,200,publicResult(db.prepare("SELECT * FROM results WHERE id=?").get(Number(match[1]))));
    }
    if(match && req.method==="DELETE"){
      db.prepare("DELETE FROM results WHERE id=?").run(Number(match[1]));
      return sendJson(res,200,{ ok:true });
    }
    if(req.method==="POST" && pathname==="/api/jobs"){
      if(!OPENROUTER_KEY) return sendJson(res,503,{ error:"OpenRouter key is not configured" });
      const body=await readBody(req);
      const modelIds=Array.isArray(body.modelIds) ? [...new Set(body.modelIds.map(Number))] : [Number(body.modelId)];
      const models=modelIds.map(getModel).filter(Boolean);
      if(!models.length || models.length!==modelIds.length) return sendJson(res,400,{ error:"Select a valid model" });
      const requested=Array.isArray(body.testIds) && body.testIds.length ? [...new Set(body.testIds)] : TESTS.map(test=>test.id);
      const tests=requested.map(id=>TEST_BY_ID[id]).filter(Boolean);
      if(!tests.length || tests.length!==requested.length) return sendJson(res,400,{ error:"Select valid benchmark tests" });
      const job=createPersistedJob(models,tests);
      jobs.set(job.id,job);jobQueue.push(job);processQueue();
      return sendJson(res,202,publicJob(job));
    }
    match=routeMatch(pathname,/^\/api\/jobs\/([0-9a-f-]+)\/cancel$/i);
    if(match&&req.method==="POST"){
      const job=jobs.get(match[1])||loadPersistedJob(match[1]);
      if(!job)return sendJson(res,404,{error:"job not found"});
      jobs.set(job.id,job);requestJobCancellation(job);
      return sendJson(res,200,publicJob(job));
    }
    match=routeMatch(pathname,/^\/api\/jobs\/([0-9a-f-]+)$/i);
    if(match&&req.method==="GET"){
      const job=jobs.get(match[1])||loadPersistedJob(match[1]);
      if(!job)return sendJson(res,404,{error:"job not found"});
      jobs.set(job.id,job);
      return sendJson(res,200,publicJob(job));
    }
    if(req.method==="GET"&&pathname==="/api/jobs"){
      const rows=db.prepare("SELECT id FROM jobs ORDER BY created DESC,id DESC LIMIT 20").all();
      const recent=rows.map(row=>jobs.get(row.id)||loadPersistedJob(row.id)).filter(Boolean);
      for(const job of recent)jobs.set(job.id,job);
      return sendJson(res,200,recent.map(publicJob));
    }
    return sendJson(res,404,{ error:"API route not found" });
  }catch(error){
    console.error(`[api] ${req.method} ${pathname}:`,error);
    if(!res.headersSent) return sendJson(res,error.message==="invalid JSON body"?400:500,{ error:error.message });
    res.end();
  }
}

const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,"http://localhost");
  if(url.pathname.startsWith("/api/")) return handleApi(req,res,url);
  if(req.method!=="GET" && req.method!=="HEAD") return sendText(res,405,"method not allowed");
  if(url.pathname!=="/" && url.pathname!=="/tester.html") return sendText(res,404,"404");
  fs.readFile(path.join(__dirname,"tester.html"),(error,data)=>{
    if(error) return sendText(res,500,"tester.html not found");
    res.writeHead(200,{
      "Content-Type":"text/html; charset=utf-8",
      "Cache-Control":"no-cache",
      "X-Content-Type-Options":"nosniff",
      "Referrer-Policy":"no-referrer",
      "X-Frame-Options":"SAMEORIGIN"
    });
    if(req.method==="HEAD") res.end(); else res.end(data);
  });
});

server.listen(PORT,"127.0.0.1",()=>{
  const address=server.address();
  const actualPort=typeof address==="object" ? address.port : PORT;
  console.log("\n  MODEL PROVING GROUND · BENCHMARK STUDIO");
  console.log(`  Open:       http://localhost:${actualPort}`);
  console.log(`  Results DB: ${DB_PATH}`);
  console.log(`  OpenRouter: ${OPENROUTER_KEY ? "ready" : "key missing"}`);
  console.log("  (close this window to stop the server)\n");
  if(jobQueue.length)console.log(`  Resuming ${jobQueue.length} durable benchmark job(s).\n`);
  processQueue();
  if(process.platform==="win32"&&!process.env.PG_NO_OPEN)exec(`start "" "http://localhost:${actualPort}"`);
});

function shutdown(){
  if(shuttingDown)return;
  shuttingDown=true;
  for(const controller of activeControllers)controller.abort();
  for(const child of activeAgentChildren)child.kill();
  try{
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE job_items SET status='queued',error='Resuming after server restart',started=NULL,completed=NULL WHERE status='running'").run();
    db.prepare("UPDATE results SET status='queued',error=NULL,started=NULL,completed=NULL WHERE id IN (SELECT result_id FROM job_items WHERE status='queued')").run();
    db.prepare("UPDATE jobs SET status='queued',started=NULL,current_json=NULL,error=NULL WHERE status IN ('running','cancelling')").run();
    db.exec("COMMIT");
  }catch{try{db.exec("ROLLBACK");}catch{}}
  server.close(()=>setTimeout(()=>{try{db.close();}catch{}process.exit(0);},250));
  setTimeout(()=>process.exit(0),2500).unref();
}
process.on("SIGINT",shutdown);
process.on("SIGTERM",shutdown);
