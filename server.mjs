// Stone Labs Proving Ground local benchmark server.
// Node 22+ with --experimental-sqlite. No dependencies and no build step.
import http from "http";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";
import { exec, spawn } from "child_process";
import { createHash, randomUUID } from "crypto";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { BENCHMARK_VERSION, TESTS, TEST_BY_ID, publicBenchmarkConfig, buildPromptBlueprint, defaultRuns, REASONING_RETRY_NUDGE, truncationContinueNudge } from "./benchmark-config.mjs";
import { gradeRiddle, gradeTwisted, finalizeAutoScore } from "./reasoning-grader.mjs";
import { getHoldoutPrompt, getReasoningParams, holdoutsActive, activeSeasonMeta } from "./holdouts.mjs";
import { initSupabaseSync } from "./supabase-sync.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PG_PORT || 8777);
const PAUSE_QUEUE = process.env.PG_PAUSE_QUEUE === "1";

// Results live in the repo-local results.db. Supabase (supabase-sync.mjs) is the
// shared brain across machines: multi-writer per-row last-write-wins sync. Pull on
// boot + interval, push changed rows + tombstones. PG_DB_PATH isolates a DB and
// disables sync (override with PG_SYNC_FORCE=1 for multi-instance tests).
const LOCAL_DB_PATH = path.join(__dirname, "results.db");
const CHECKPOINT_EVERY_MS = Math.max(15_000, Number(process.env.PG_DB_CHECKPOINT_MS || 60_000));
const INSTANCE_ID = randomUUID();
const HOST_NAME = os.hostname() || "unknown-host";

const DB_PATH = process.env.PG_DB_PATH ? path.resolve(process.env.PG_DB_PATH) : LOCAL_DB_PATH;
// Cross-machine single-writer coordination is handled by the Supabase lock
// There is no local file lock and no global writer lock; Supabase coordinates peers.
// How many independent jobs may run at once. Items inside one job still run sequentially.
// Override with PG_JOB_CONCURRENCY. Floor 1, cap 6 so we do not melt OpenRouter quotas.
const JOB_CONCURRENCY = Math.max(1, Math.min(6, Number(process.env.PG_JOB_CONCURRENCY || 3)));
const OPENROUTER_API = "https://openrouter.ai/api/v1";
const LM_STUDIO_API = (process.env.PG_LM_STUDIO_URL || "http://127.0.0.1:1234/v1").replace(/\/+$/, "");
const COLORS = ["#8b7cff", "#42d7c8", "#ffb65c", "#ff7890", "#72b7ff", "#6bdc8b", "#f4d35e"];
// Frontier / full-thinking models can reason for a long time before any code streams.
// GLM 5.2 Halo/TARDIS both died on the old 20-minute wall mid-run. Keep these large.
// Override with PG_SIMPLE_TIMEOUT_MS / PG_AGENT_TIMEOUT_MS (milliseconds) if needed.
const SIMPLE_COMPLETION_TIMEOUT_MS = Number(process.env.PG_SIMPLE_TIMEOUT_MS || 90*60_000);
const AGENT_TEST_TIMEOUT_MS = Number(process.env.PG_AGENT_TIMEOUT_MS || 60*60_000);
// Frontier XHIGH builds often die on OpenRouter stream-drop / 5xx with 0 output.
// Retry the whole completion a few times before failing the test.
const PROVIDER_RETRY_LIMIT = Math.max(0, Number(process.env.PG_PROVIDER_RETRIES || 2));
const PROVIDER_RETRY_BASE_MS = Math.max(250, Number(process.env.PG_PROVIDER_RETRY_MS || 2_000));

function loadKey(){
  if(process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY.trim();
  try{
    const local = fs.readFileSync(path.join(__dirname, "key.local.js"), "utf8");
    return local.match(/sk-or-[A-Za-z0-9_-]+/)?.[0] || "";
  }catch{ return ""; }
}

// Key ferry: on a second machine the complete key.local.js arrives via the
// synced GLOBAL-AGENT-CONFIGS folder. Import it when the repo copy is missing
// or predates the Supabase sync entries, so start.bat is the only step needed.
try{
  const sharedKey = process.platform === "win32"
    ? "C:\\GLOBAL-AGENT-CONFIGS\\model-proving-ground\\key.local.js"
    : path.join(os.homedir(), "GLOBAL-AGENT-CONFIGS", "model-proving-ground", "key.local.js");
  const localKey = path.join(__dirname, "key.local.js");
  const current = fs.existsSync(localKey) ? fs.readFileSync(localKey, "utf8") : "";
  if(!current.includes("PG_SUPABASE_URL") && fs.existsSync(sharedKey)){
    fs.copyFileSync(sharedKey, localKey);
    console.log("  Imported key.local.js from the synced GLOBAL-AGENT-CONFIGS folder.");
  }
}catch{}
const OPENROUTER_KEY = loadKey();

// Qwen Token Plan (OpenAI-compatible). Used for preview models not yet on OpenRouter
// (e.g. qwen3.8-max-preview). Override region/base with QWEN_BASE_URL.
const QWEN_API_BASE = (process.env.QWEN_BASE_URL || "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1").replace(new RegExp("/+$"), "");
function loadQwenKey(){
  if(process.env.QWEN_API_KEY) return process.env.QWEN_API_KEY.trim();
  try{
    const local = fs.readFileSync(path.join(__dirname, "key.local.js"), "utf8");
    return local.match(/sk-sp-[A-Za-z0-9_.-]+/)?.[0] || "";
  }catch{ return ""; }
}
const QWEN_KEY = loadQwenKey();

// Table-driven provider resolver. Adding a non-OpenRouter source is one entry.
//   label   - shown in error messages
//   base    - API root (no trailing chat/completions)
//   key     - bearer token; "" means no Authorization header (local servers)
//   usage   - send stream_options.include_usage
//   thinking- "openrouter" (reasoning:{effort}) | "qwen" (enable_thinking) | null
function providerFor(source){
  const s = String(source || "openrouter");
  if(s === "lm-studio") return { id:"lm-studio", label:"LM Studio", base:LM_STUDIO_API, key:"", usage:false, thinking:null };
  if(s === "qwen")      return { id:"qwen", label:"Qwen Token Plan", base:QWEN_API_BASE, key:QWEN_KEY, usage:true, thinking:"qwen" };
  return { id:"openrouter", label:"OpenRouter", base:OPENROUTER_API, key:OPENROUTER_KEY, usage:true, thinking:"openrouter" };
}

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;");

function checkpointDb(mode="PASSIVE"){
  try{
    // Fold the WAL back into results.db. TRUNCATE on shutdown; PASSIVE/FULL while live.
    db.exec(`PRAGMA wal_checkpoint(${mode});`);
    return true;
  }catch(error){
    console.warn("  wal_checkpoint failed:", error.message || error);
    return false;
  }
}

const checkpointTimer = setInterval(()=>{
  checkpointDb("PASSIVE");
}, CHECKPOINT_EVERY_MS);
checkpointTimer.unref?.();
// Initial collapse so a previous crash's WAL is folded before the DB is used.
checkpointDb("TRUNCATE");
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
const modelColumns=new Set(db.prepare("PRAGMA table_info(models)").all().map(row=>row.name));
if(!modelColumns.has("source")) db.exec("ALTER TABLE models ADD COLUMN source TEXT NOT NULL DEFAULT 'openrouter'");
if(!modelColumns.has("reasoning_level")) db.exec("ALTER TABLE models ADD COLUMN reasoning_level TEXT");
if(!modelColumns.has("tags_json")) db.exec("ALTER TABLE models ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");

// Roster tag vocabulary. Built-ins seed once; custom tags can be added/deleted from the UI.
const DEFAULT_MODEL_TAGS=["open","closed","frontier","local"];
db.exec(`CREATE TABLE IF NOT EXISTS studio_meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`);
if(!db.prepare("SELECT 1 FROM studio_meta WHERE key='model_tags'").get()){
  db.prepare("INSERT INTO studio_meta(key,value) VALUES('model_tags',?)").run(JSON.stringify(DEFAULT_MODEL_TAGS));
}
function parseTagList(raw){
  try{
    const parsed=typeof raw==="string"?JSON.parse(raw||"[]"):raw;
    if(!Array.isArray(parsed)) return [];
    return normalizeTags(parsed);
  }catch{ return []; }
}
function normalizeTagName(value){
  return String(value||"").trim().toLowerCase().replace(/[^a-z0-9_-]+/g,"-").replace(/^-+|-+$/g,"").slice(0,24);
}
function normalizeTags(values){
  const out=[];
  const seen=new Set();
  for(const value of Array.isArray(values)?values:[]){
    const tag=normalizeTagName(value);
    if(!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if(out.length>=48) break;
  }
  return out;
}
function getTagVocabulary(){
  const row=db.prepare("SELECT value FROM studio_meta WHERE key='model_tags'").get();
  // No row yet -> first boot before seeding. Otherwise honor the stored value,
  // even if the user intentionally emptied the vocabulary.
  return row ? parseTagList(row.value) : [...DEFAULT_MODEL_TAGS];
}
function setTagVocabulary(tags){
  const next=normalizeTags(tags);
  db.prepare("INSERT INTO studio_meta(key,value) VALUES('model_tags',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify(next));
  return next;
}
function ensureTagsInVocabulary(tags){
  const current=getTagVocabulary();
  const seen=new Set(current);
  let changed=false;
  for(const tag of tags){
    if(seen.has(tag)) continue;
    current.push(tag);
    seen.add(tag);
    changed=true;
  }
  return changed?setTagVocabulary(current):current;
}
function serializeModel(row){
  if(!row) return row;
  const { tags_json, ...rest } = row;
  return { ...rest, tags:parseTagList(tags_json) };
}

const RESULT_COLUMNS = {
  test_id:"TEXT", model_id:"INTEGER", status:"TEXT DEFAULT 'complete'",
  correctness:"INTEGER", quality:"INTEGER", scored:"INTEGER NOT NULL DEFAULT 0",
  duration_ms:"INTEGER", error:"TEXT", finish_reason:"TEXT", usage_json:"TEXT",
  rubric_json:"TEXT", batch_id:"TEXT", started:"INTEGER", completed:"INTEGER",
  benchmark_version:"TEXT", source:"TEXT NOT NULL DEFAULT 'auto'",
  run_index:"INTEGER NOT NULL DEFAULT 1", run_total:"INTEGER NOT NULL DEFAULT 1",
  // Snapshot of the model reasoning effort used for THIS run so later model
  // setting changes cannot rewrite history in the UI.
  reasoning_level:"TEXT"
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
// Regrade every completed Reason result with the current deterministic grader so
// Season 1 carry-forward rows are comparable to new Season 2 runs. Tool-loop rows
// also regrade when the progress-over-baseline formula version advances.
const REASON_GRADER_VERSION="season-2-reason-v2";
const TOOL_LOOP_GRADER_VERSION="tool-loop-baseline-v1";
function backfillAutoScores(){
  const rows=db.prepare(`SELECT id,test_id,output,correctness,quality,scored,rubric_json,status
    FROM results WHERE status='complete' AND (
      (test_id IN ('riddle','hardproblem') AND output IS NOT NULL AND output!='')
      OR (test_id IN ('tool-loop','fake-bug') AND (scored=0 OR test_id='tool-loop'))
    )`).all();
  if(!rows.length) return 0;
  let updated=0;
  db.exec("BEGIN IMMEDIATE");
  try{
    for(const row of rows){
      const test=TEST_BY_ID[row.test_id];
      if(!test) continue;
      let correctness=Number.isFinite(Number(row.correctness))?Number(row.correctness):null;
      let checks=null;
      let metadata=null;
      const rubric=parseJson(row.rubric_json,{})||{};
      if(test.grader && row.output){
        // Idempotent: skip rows already stamped with the current grader version.
        if(rubric.graderVersion===REASON_GRADER_VERSION && row.scored) continue;
        const graded=gradeReasoningOutput(test, row.output);
        if(graded){
          correctness=graded.correctness;
          checks=graded.checks;
          rubric.reasoning=graded;
          rubric.graderVersion=REASON_GRADER_VERSION;
        }
      }
      if(test.tier==="agent"){
        metadata=rubric.agent||null;
        if(row.test_id==="tool-loop"){
          // Re-run only when the baseline formula is missing or outdated.
          if(rubric.toolLoopGraderVersion===TOOL_LOOP_GRADER_VERSION && row.scored && metadata) continue;
        }else if(row.scored){
          continue;
        }
        if(!Number.isFinite(correctness) && metadata && Number.isFinite(Number(metadata.correctness))){
          correctness=Number(metadata.correctness);
        }
      }
      const auto=buildAutoScore(test,{ correctness, checks, metadata });
      if(!auto) continue;
      rubric.autoQuality=auto.autoQuality;
      if(row.test_id==="tool-loop"){
        rubric.toolLoopGraderVersion=TOOL_LOOP_GRADER_VERSION;
        if(metadata && typeof metadata==="object"){
          metadata={ ...metadata, correctness:auto.correctness };
          rubric.agent=metadata;
        }
      }
      db.prepare(`UPDATE results SET correctness=?,corr=?,quality=?,qual=?,score=?,scored=1,rubric_json=?,benchmark_version=CASE WHEN test_id IN ('riddle','hardproblem') THEN ? ELSE benchmark_version END WHERE id=?`)
        .run(auto.correctness,String(auto.correctness),auto.quality,String(auto.quality),String(auto.score),JSON.stringify(rubric),BENCHMARK_VERSION,row.id);
      updated++;
    }
    db.exec("COMMIT");
  }catch(error){ db.exec("ROLLBACK"); throw error; }
  return updated;
}
db.exec("CREATE INDEX IF NOT EXISTS idx_results_model_test ON results(model_id,test_id,created DESC)");
db.exec("CREATE INDEX IF NOT EXISTS idx_results_batch ON results(batch_id)");
db.exec("CREATE INDEX IF NOT EXISTS idx_job_items_job_position ON job_items(job_id,position)");

// Supabase shared state: acquire the remote single-writer lock, then merge the
// canonical remote rows into this local DB before any queue recovery runs.
// Disabled automatically for explicit PG_DB_PATH runs (tests, side DBs).
const sync = await initSupabaseSync({
  db,
  rootDir: __dirname,
  instanceId: INSTANCE_ID,
  host: HOST_NAME,
  enabled: process.env.PG_SYNC_FORCE === "1" || !process.env.PG_DB_PATH
});
if(sync.enabled){
  try{
    const pulled = await sync.pull();
    const merged = Object.values(pulled).reduce((a,b)=>a+b,0);
    if(merged) console.log(`  Supabase sync: merged ${merged} shared row(s) into the local DB.`);
    sync.start();
  }catch(error){
    // Network hiccup at boot: continue local-only rather than blocking the studio.
    console.warn("  Supabase sync unavailable at boot (continuing local-only):", error.message || error);
  }
}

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
function safeDownloadPart(value,fallback="artifact"){
  return String(value||"").replace(/[^a-z0-9_.-]+/gi,"-").replace(/^-+|-+$/g,"").slice(0,120)||fallback;
}
function clampInt(value, min, max){
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.round(number))) : null;
}
function dateStamp(timestamp=Date.now()){
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,"0")}-${String(date.getDate()).padStart(2,"0")}`;
}
function cleanOpenScadOutput(raw){
  let value=String(raw||"").trim();
  const tagged=[...value.matchAll(/```(?:openscad|scad)\s*\n([\s\S]*?)```/gi)].map(match=>match[1]);
  const blocks=[...value.matchAll(/```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)```/g)].map(match=>match[1]);
  const candidates=tagged.length?tagged:blocks;
  if(candidates.length)value=candidates.sort((a,b)=>b.length-a.length)[0].trim();
  else value=value.replace(/^```[a-zA-Z0-9_-]*\s*\n?/,'').replace(/\n?```\s*$/,'').trim();
  return value;
}
function cleanHtmlArtifact(raw){
  let value=String(raw||"").trim();
  const tagged=[...value.matchAll(/```(?:html)?\s*\n([\s\S]*?)```/gi)].map(match=>match[1]);
  if(tagged.length)value=tagged.sort((a,b)=>b.length-a.length)[0].trim();
  else value=value.replace(/^```[a-zA-Z0-9_-]*\s*\n?/,'').replace(/\n?```\s*$/,'').trim();
  const lower=value.toLowerCase();
  let start=lower.indexOf("<!doctype");
  if(start<0)start=lower.indexOf("<html");
  const end=lower.lastIndexOf("</html>");
  if(start>=0&&end>start)value=value.slice(start,end+7);
  return value.trim();
}
// Same policy as tester.html injectSandbox: Three.js CDN scripts only, no network APIs.
const ARTIFACT_CSP="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: https://cdn.jsdelivr.net; worker-src blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";
// Diagnostic hook (keep literally in sync with `hook` in tester.html injectSandbox).
// On the standalone /play page it also renders a visible THREE \u2713/\u2717 status pill.
const ARTIFACT_DIAG_HOOK=`<script id="__pg_hook">(function(){var SELF=(window.top===window.self);function sink(t,m){var s=String(m);try{parent.postMessage({__pgArtifactError:true,type:t,msg:s},'*')}catch(e){}try{console.warn('[artifact]['+t+'] '+s)}catch(e){}}function threeStatus(ok,extra){if(!SELF)return;var d=document.getElementById('__pg_diag');if(!d){d=document.createElement('div');d.id='__pg_diag';d.style.cssText='position:fixed;top:12px;right:12px;z-index:2147483647;max-width:72vw;font:12px/1.4 system-ui,sans-serif;padding:9px 12px;border-radius:8px;pointer-events:none;white-space:pre-wrap;box-shadow:0 6px 24px rgba(0,0,0,.5)';(document.body||document.documentElement).appendChild(d);}if(ok){d.style.background='rgba(10,30,18,.95)';d.style.color='#9fffb6';d.style.border='1px solid rgba(120,255,160,.5)';d.textContent='THREE \u2713 loaded '+(extra||'');setTimeout(function(){if(d){d.style.transition='opacity .8s';d.style.opacity='0';setTimeout(function(){if(d&&d.parentNode)d.parentNode.removeChild(d)},900)}},3500);}else{d.style.background='rgba(30,12,16,.96)';d.style.color='#ffb4b4';d.style.border='1px solid rgba(255,120,120,.55)';d.textContent='THREE \u2717 '+(extra||'');}}window.addEventListener('error',function(e){var tg=e.target;if(tg&&tg.nodeType===1&&tg.tagName==='SCRIPT'&&tg.src){sink('script','External script failed to load: '+tg.src);return}sink('error',(e.message||'error')+' line '+(e.lineno||'?'))},true);window.addEventListener('unhandledrejection',function(e){sink('promise',(e.reason&&(e.reason.message||e.reason))||String(e.reason))});window.addEventListener('securitypolicyviolation',function(e){sink('csp','CSP '+e.violatedDirective+' blocked '+(e.blockedURI||'a resource')+(e.lineNumber?(' (line '+e.lineNumber+')'):''))});var ce=console.error;console.error=function(){sink('console',Array.prototype.join.call(arguments,' '));if(ce)return ce.apply(console,arguments)};window.addEventListener('load',function(){var tag=null,sc=document.scripts||[];for(var i=0;i<sc.length;i++){var u=(sc[i].src||'').toLowerCase();if(u.indexOf('three')>-1&&u.indexOf('.js')>-1){tag=sc[i].src;break}}if(!tag)return;if(typeof window.THREE==='undefined'){sink('threejs','THREE did not load. '+tag+' was blocked (ad/privacy blocker or CSP) or the network request failed; window.THREE is undefined.');threeStatus(false,'did not load. The Three.js script was blocked (ad/privacy blocker or CSP) or the request failed. Disable blockers for localhost and reload.')}else{threeStatus(true,'(r'+(window.THREE.REVISION||'?')+')')}});})();<\/script>`;
function playableHtmlDocument(raw){
  let html=cleanHtmlArtifact(raw);
  if(!html){
    const error=new Error("This result has no HTML artifact to play");
    error.status=409;
    throw error;
  }
  const cspMeta=`<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`;
  const banner=`<div id="__pg_play_banner" style="position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;background:rgba(16,16,20,.92);color:#f2efe8;border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:8px 14px;font:12px/1.2 system-ui,sans-serif;pointer-events:none;opacity:.92">Playing generated artifact · click the page to capture mouse</div><script>setTimeout(function(){var b=document.getElementById('__pg_play_banner');if(b)b.remove()},4500)<\/script>`;
  if(/<head[^>]*>/i.test(html))html=html.replace(/<head[^>]*>/i,match=>match+cspMeta+ARTIFACT_DIAG_HOOK);
  else if(/<html[^>]*>/i.test(html))html=html.replace(/<html[^>]*>/i,match=>match+`<head>${cspMeta}${ARTIFACT_DIAG_HOOK}</head>`);
  else html=`<!DOCTYPE html><html><head>${cspMeta}${ARTIFACT_DIAG_HOOK}<meta charset="utf-8"></head><body>${html}</body></html>`;
  if(/<body[^>]*>/i.test(html))html=html.replace(/<body[^>]*>/i,match=>match+banner);
  else html+=banner;
  return html;
}
// Self-containment guard for STL export. The old version collected EVERY identifier and
// matched bare words, so English prose like "bottom surface" / "I use" in a model text
// falsely threw "surface file operation is blocked". Now we only flag real OpenSCAD
// syntax: call-form file readers (surface/import/import_dxf/import_stl/dxf_dim/dxf_cross
// immediately followed by "(") and the include/use angle-bracket statements. Comment-,
// string- and whitespace-aware so import/**/("x") or a split surface call are still caught,
// while plain dictionary words are not. Special chars come from charCodeAt to keep this
// heredoc/edit-safe.
function findFirstFileOperation(code){
  const CALL=new Set(["surface","import","import_dxf","import_stl","dxf_dim","dxf_cross"]);
  const ANGLE=new Set(["include","use"]);
  const NL=String.fromCharCode(10),CR=String.fromCharCode(13),TAB=String.fromCharCode(9),BS=String.fromCharCode(92),DQ=String.fromCharCode(34);
  const source=String(code||""),len=source.length;
  const isSpace=chr=>chr===" "||chr===TAB||chr===NL||chr===CR;
  const skipNoise=start=>{let i=start;while(i<len){const c=source[i],d=source[i+1];if(isSpace(c)){i++;continue}if(c==="/"&&d==="/"){i+=2;while(i<len&&source[i]!==NL)i++;continue}if(c==="/"&&d==="*"){i+=2;while(i<len&&!(source[i]==="*"&&source[i+1]==="/"))i++;i+=2;continue}break}return i};
  let i=0;
  while(i<len){
    const c=source[i],d=source[i+1];
    if(c==="/"&&d==="/"){i+=2;while(i<len&&source[i]!==NL)i++;continue}
    if(c==="/"&&d==="*"){i+=2;while(i<len&&!(source[i]==="*"&&source[i+1]==="/"))i++;i+=2;continue}
    if(c===DQ){i++;while(i<len){if(source[i]===BS){i+=2;continue}if(source[i]===DQ){i++;break}i++}continue}
    if(isSpace(c)){i++;continue}
    if(/[A-Za-z_]/.test(c)){
      const start=i;i++;while(i<len&&/[A-Za-z0-9_]/.test(source[i]))i++;
      const name=source.slice(start,i).toLowerCase();
      const j=skipNoise(i);const sig=j<len?source[j]:"";
      if(CALL.has(name)&&sig==="(")return name;
      if(ANGLE.has(name)&&sig==="<")return name;
      continue;
    }
    i++;
  }
  return null;
}
function assertSelfContainedOpenScad(code){
  const blocked=findFirstFileOperation(code);
  if(blocked){const error=new Error(`STL export only supports self-contained OpenSCAD. The ${blocked} file operation is blocked.`);error.status=400;throw error}
}
function openScadExecutable(){
  if(process.env.OPENSCAD_PATH?.trim()) return process.env.OPENSCAD_PATH.trim();
  const candidates=process.platform==="win32"?[
    path.join(process.env.ProgramFiles||"C:\\Program Files","OpenSCAD","openscad.exe"),
    path.join(process.env["ProgramFiles(x86)"]||"C:\\Program Files (x86)","OpenSCAD","openscad.exe"),
    "openscad.exe"
  ]:process.platform==="darwin"?["/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD","openscad"]:["openscad"];
  return candidates.find(candidate=>!candidate.includes(path.sep)||fs.existsSync(candidate))||candidates[0];
}
function openScadEnv(cwd){
  const env={};
  for(const key of ["PATH","Path","PATHEXT","SystemRoot","SYSTEMROOT","WINDIR","COMSPEC","TEMP","TMP","HOME","USERPROFILE","LANG","LC_ALL"]){
    if(process.env[key]!=null)env[key]=process.env[key];
  }
  env.OPENSCADPATH=cwd;
  env.QT_QPA_PLATFORM="offscreen";
  return env;
}
const activeOpenScadChildren=new Set();
async function terminateProcessTree(child){
  if(!child?.pid)return;
  if(process.platform==="win32"){
    await new Promise(resolve=>{
      const killer=spawn("taskkill",["/PID",String(child.pid),"/T","/F"],{stdio:"ignore",windowsHide:true});
      killer.on("error",resolve);killer.on("close",resolve);
    });
  }else{
    try{process.kill(-child.pid,"SIGTERM")}catch{try{child.kill("SIGTERM")}catch{}}
    await new Promise(resolve=>setTimeout(resolve,750));
    if(child.exitCode==null&&child.signalCode==null){try{process.kill(-child.pid,"SIGKILL")}catch{try{child.kill("SIGKILL")}catch{}}}
  }
}
function runOpenScad(executable,args,cwd){
  return new Promise((resolve,reject)=>{
    let child;
    try{child=spawn(executable,args,{cwd,env:openScadEnv(cwd),stdio:["ignore","ignore","pipe"],windowsHide:true,detached:process.platform!=="win32"});}
    catch(error){reject(error);return}
    activeOpenScadChildren.add(child);
    let stderr="",timedOut=false,settled=false,forceTimer;
    const finish=(error,result)=>{if(settled)return;settled=true;clearTimeout(timer);clearTimeout(forceTimer);activeOpenScadChildren.delete(child);if(error)reject(error);else resolve(result)};
    const timer=setTimeout(async()=>{
      timedOut=true;await terminateProcessTree(child);
      forceTimer=setTimeout(()=>finish(new Error("OpenSCAD conversion timed out after 90 seconds")),5000);
    },90_000);
    child.stderr.on("data",chunk=>{stderr=(stderr+chunk.toString()).slice(-32_768)});
    child.on("error",error=>finish(error));
    child.on("close",(code,signal)=>timedOut?finish(new Error("OpenSCAD conversion timed out after 90 seconds")):finish(null,{code,signal,stderr}));
  });
}
async function convertOpenScadToStl(source){
  const code=cleanOpenScadOutput(source);
  if(!code) throw new Error("This result has no OpenSCAD output to convert");
  if(Buffer.byteLength(code,"utf8")>2_000_000) throw new Error("OpenSCAD output is too large to convert");
  assertSelfContainedOpenScad(code);
  const directory=fs.mkdtempSync(path.join(tmpdir(),"model-proving-ground-stl-"));
  const inputPath=path.join(directory,"model.scad"),outputPath=path.join(directory,"model.stl");
  try{
    fs.writeFileSync(inputPath,code,"utf8");
    const run=await runOpenScad(openScadExecutable(),["-o",outputPath,inputPath],directory);
    if(run.code!==0){
      const stderr=run.stderr.trim();
      const parseFailure=/parser error|syntax error|can't parse file/i.test(stderr);
      const renderError=new Error(parseFailure
        ?"OpenSCAD could not render this model: the model output is not valid OpenSCAD (the model usually emitted prose or planning text instead of printable code), so there is no STL to export."
        :`OpenSCAD could not render this model${stderr?`: ${stderr.slice(-800)}`:""}`);
      renderError.status=parseFailure?422:500;
      throw renderError;
    }
    const stat=fs.statSync(outputPath);
    if(!stat.size) throw new Error("OpenSCAD produced an empty STL");
    if(stat.size>25_000_000) throw new Error("OpenSCAD produced an STL larger than the 25 MB export limit");
    return fs.readFileSync(outputPath);
  }finally{try{fs.rmSync(directory,{recursive:true,force:true,maxRetries:3,retryDelay:100})}catch{}}
}
const stlCache=new Map(),stlConversions=new Map();
let pendingStlConversions=0,stlConversionTail=Promise.resolve();
function cachedStl(source){
  const key=createHash("sha256").update(String(source||"")).digest("hex");
  if(stlCache.has(key))return Promise.resolve(stlCache.get(key));
  if(stlConversions.has(key))return stlConversions.get(key);
  if(pendingStlConversions>=8){const error=new Error("STL exporter is busy. Try again in a moment.");error.status=429;throw error}
  pendingStlConversions++;
  const conversion=stlConversionTail.catch(()=>{}).then(()=>convertOpenScadToStl(source)).then(stl=>{
    stlCache.set(key,stl);while(stlCache.size>8)stlCache.delete(stlCache.keys().next().value);return stl;
  }).finally(()=>{pendingStlConversions--;stlConversions.delete(key)});
  stlConversionTail=conversion;stlConversions.set(key,conversion);return conversion;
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
let localCatalogCache = { at:0, models:[] };
// Official vendor list prices in $/1M tokens (input/output). OpenRouter often
// publishes exclusive promos or multi-provider undercuts (e.g. GPT-5.6 Luna/Terra
// at 50% off, Kimi K2.7 Code under Moonshot list, GLM-5.2 under Z.ai list). The
// studio shows vendor list so specimen value comparisons match the model cards.
// Keys are OpenRouter ids where possible; aliases cover manual/qwen specimens.
const LIST_PRICE_PER_M = Object.freeze({
  // OpenAI GPT-5.6 (post July 30 2026 list)
  "openai/gpt-5.6-luna": { prompt:0.20, completion:1.20 },
  "openai/gpt-5.6-luna-pro": { prompt:0.20, completion:1.20 },
  "openai/gpt-5.6-terra": { prompt:2.00, completion:12.00 },
  "openai/gpt-5.6-terra-pro": { prompt:2.00, completion:12.00 },
  "openai/gpt-5.6-sol": { prompt:5.00, completion:30.00 },
  "openai/gpt-5.6-sol-pro": { prompt:5.00, completion:30.00 },
  // Anthropic (current list / Sonnet 5 intro through Aug 31 2026)
  "anthropic/claude-fable-5": { prompt:10.00, completion:50.00 },
  "anthropic/claude-opus-5": { prompt:5.00, completion:25.00 },
  "anthropic/claude-opus-4.8": { prompt:5.00, completion:25.00 },
  "anthropic/claude-sonnet-5": { prompt:2.00, completion:10.00 },
  // Google Gemini
  "google/gemini-3.6-flash": { prompt:1.50, completion:7.50 },
  "google/gemini-3.5-flash": { prompt:1.50, completion:9.00 },
  "google/gemini-3.5-flash-lite": { prompt:0.30, completion:2.50 },
  "google/gemini-3.1-pro-preview": { prompt:2.00, completion:12.00 },
  "google/gemini-3-flash-preview": { prompt:0.50, completion:3.00 },
  // xAI
  "x-ai/grok-4.5": { prompt:2.00, completion:6.00 },
  // Moonshot Kimi (platform.kimi.ai list)
  "moonshotai/kimi-k3": { prompt:3.00, completion:15.00 },
  "moonshotai/kimi-k2.7-code": { prompt:0.95, completion:4.00 },
  // Z.ai / Zhipu first-party list
  "z-ai/glm-5.2": { prompt:1.40, completion:4.40 },
  // Alibaba Qwen Model Studio list (Max list; Plus standard)
  "qwen/qwen3.7-max": { prompt:2.50, completion:7.50 },
  "qwen/qwen3.7-plus": { prompt:0.40, completion:1.20 },
  "qwen3.8-max-preview": { prompt:2.50, completion:7.50 },
  // MiniMax published rate (matches current OpenRouter)
  "minimax/minimax-m3": { prompt:0.30, completion:1.20 }
});
// Map manual/qwen specimen openrouter_ids onto a list-price key.
function listPriceKeyFor(id){
  const raw=String(id||"").trim();
  if(!raw) return null;
  if(LIST_PRICE_PER_M[raw]) return raw;
  if(raw.startsWith("manual/gemini-3.6-flash")) return "google/gemini-3.6-flash";
  if(raw.startsWith("manual/gemini-3.5-flash-lite")) return "google/gemini-3.5-flash-lite";
  if(raw.startsWith("manual/gemini-3.5-flash")) return "google/gemini-3.5-flash";
  if(raw.startsWith("manual/gemini-3.1-pro")) return "google/gemini-3.1-pro-preview";
  if(raw==="qwen3.8-max-preview" || raw.startsWith("qwen/qwen3.8-max")) return "qwen3.8-max-preview";
  return null;
}
function listPriceFor(id){
  const key=listPriceKeyFor(id);
  return key ? LIST_PRICE_PER_M[key] : null;
}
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
  const models = (payload.data || []).map(model=>{
    const list=listPriceFor(model.id);
    const promptPrice=list ? list.prompt/1e6 : safePrice(model.pricing?.prompt);
    const completionPrice=list ? list.completion/1e6 : safePrice(model.pricing?.completion);
    return {
      id:model.id,
      name:model.name || model.id,
      provider:model.id?.split("/")[0] || "",
      contextLength:model.context_length || null,
      promptPrice,
      completionPrice,
      priceSource:list ? "list" : "openrouter",
      supportedParameters:model.supported_parameters || [],
      agentReady:(model.supported_parameters || []).includes("tools"),
      architecture:model.architecture?.modality || "text->text"
    };
  }).filter(model=>model.id && model.architecture.endsWith("->text")).sort((a,b)=>a.name.localeCompare(b.name));
  catalogCache = { at:Date.now(), models };
  return models;
}
async function fetchLocalCatalog(){
  if(Date.now()-localCatalogCache.at < 15_000 && localCatalogCache.models.length) return localCatalogCache.models;
  let response;
  try{
    response=await fetch(`${LM_STUDIO_API}/models`, { signal:AbortSignal.timeout(5_000) });
  }catch{
    throw new Error(`LM Studio is not reachable at ${LM_STUDIO_API}. Start LM Studio's local server, then try again.`);
  }
  if(!response.ok) throw new Error(`LM Studio model catalog HTTP ${response.status}`);
  const payload=await response.json();
  const models=(payload.data||[]).map(model=>({
    id:String(model.id||""),name:model.name||model.id,provider:"LM Studio",source:"lm-studio",
    contextLength:model.context_length||null,promptPrice:null,completionPrice:null,
    supportedParameters:model.supported_parameters||[],agentReady:false,architecture:"text->text"
  })).filter(model=>model.id).sort((a,b)=>a.name.localeCompare(b.name));
  localCatalogCache={at:Date.now(),models};
  return models;
}

const jobs=new Map();
const jobQueue=[];
// Controllers / agent children are scoped per job so Cancel only kills that job.
const jobControllers=new Map(); // jobId -> Set<AbortController>
const jobAgentChildren=new Map(); // jobId -> Set<ChildProcess>
let activeJobCount=0;
let shuttingDown=false;

function trackController(jobId, controller){
  if(!jobControllers.has(jobId)) jobControllers.set(jobId, new Set());
  jobControllers.get(jobId).add(controller);
}
function untrackController(jobId, controller){
  const set=jobControllers.get(jobId);
  if(!set) return;
  set.delete(controller);
  if(!set.size) jobControllers.delete(jobId);
}
function trackAgentChild(jobId, child){
  if(!jobAgentChildren.has(jobId)) jobAgentChildren.set(jobId, new Set());
  jobAgentChildren.get(jobId).add(child);
}
function untrackAgentChild(jobId, child){
  const set=jobAgentChildren.get(jobId);
  if(!set) return;
  set.delete(child);
  if(!set.size) jobAgentChildren.delete(jobId);
}
function abortJobResources(jobId){
  const controllers=jobControllers.get(jobId);
  if(controllers) for(const controller of controllers) controller.abort();
  const children=jobAgentChildren.get(jobId);
  if(children) for(const child of children) child.kill();
  jobControllers.delete(jobId);
  jobAgentChildren.delete(jobId);
}
function abortAllJobResources(){
  for(const jobId of [...jobControllers.keys(), ...jobAgentChildren.keys()]) abortJobResources(jobId);
}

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
  const itemRows=db.prepare(`SELECT ji.*,m.openrouter_id,m.display_name,m.provider,m.source,m.color,m.created AS model_created,m.sort_order,m.archived,m.reasoning_level AS model_reasoning_level,r.reasoning_level AS result_reasoning_level
    FROM job_items ji
    JOIN models m ON m.id=ji.model_id
    JOIN results r ON r.id=ji.result_id
    WHERE ji.job_id=? ORDER BY ji.position`).all(id);
  const items=[];
  for(const itemRow of itemRows){
    const test=TEST_BY_ID[itemRow.test_id];
    if(!test)continue;
    // Prefer the snapshotted result effort so a one-off "rerun at high" survives restarts.
    const reasoningLevel=itemRow.result_reasoning_level||itemRow.model_reasoning_level||null;
    items.push({
      resultId:Number(itemRow.result_id),
      model:{ id:Number(itemRow.model_id),openrouter_id:itemRow.openrouter_id,display_name:itemRow.display_name,provider:itemRow.provider,source:itemRow.source||"openrouter",color:itemRow.color,created:itemRow.model_created,sort_order:itemRow.sort_order,archived:itemRow.archived,reasoning_level:reasoningLevel },
      test,status:itemRow.status,error:itemRow.error||null,started:itemRow.started||null,completed:itemRow.completed||null
    });
  }
  return{
    id:row.id,status:row.status,created:Number(row.created),started:row.started||null,completed:row.completed||null,
    done:Number(row.done||0),failed:Number(row.failed||0),current:parseJson(row.current_json,null),error:row.error||null,
    cancelRequested:row.status==="cancelling",items
  };
}
const VALID_REASONING_LEVELS=new Set(["none","minimal","low","medium","high","xhigh"]);
function normalizeReasoningLevel(level){
  if(level==null||level==="") return null;
  const value=String(level).trim().toLowerCase();
  return VALID_REASONING_LEVELS.has(value)?value:null;
}
function createPersistedJob(models,tests,runsPerBuild=1,reasoningOverride=undefined){
  const id=randomUUID(),created=Date.now(),items=[];
  const buildK=Math.max(1,Math.min(Number(runsPerBuild)||1,5));
  // undefined = use each model's current setting. null/valid string = pin this job to that effort.
  const forcedReasoning=reasoningOverride===undefined?undefined:normalizeReasoningLevel(reasoningOverride);
  db.exec("BEGIN IMMEDIATE");
  try{
    let total=0;
    for(const test of tests) total += (test.category==="Build"?buildK:1);
    total *= models.length;
    db.prepare("INSERT INTO jobs(id,status,created,total,done,failed) VALUES(?,?,?,?,0,0)").run(id,"queued",created,total);
    let position=0;
    for(const model of models){
      const reasoningLevel=forcedReasoning!==undefined?forcedReasoning:(model.reasoning_level||null);
      const runModel={ ...model, reasoning_level:reasoningLevel };
      for(const test of tests){
        const k=test.category==="Build"?buildK:1;
        for(let runIndex=1; runIndex<=k; runIndex++){
          const info=db.prepare(`INSERT INTO results(
            model,test,score,corr,qual,date,notes,type,output,created,
            test_id,model_id,status,correctness,quality,scored,batch_id,benchmark_version,run_index,run_total,reasoning_level
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
            model.display_name,test.name,"","","",dateStamp(created),"",test.outputType,"",created,
            test.id,model.id,"queued",null,null,0,id,BENCHMARK_VERSION,runIndex,k,reasoningLevel
          );
          const resultId=Number(info.lastInsertRowid);
          db.prepare("INSERT INTO job_items(job_id,result_id,model_id,test_id,position,status) VALUES(?,?,?,?,?,'queued')")
            .run(id,resultId,model.id,test.id,position++);
          items.push({ model:runModel,test,resultId,runIndex,runTotal:k,status:"queued",error:null,started:null,completed:null });
        }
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

function expandedCompletionBudget(testMaxTokens, usage={}, currentMaxTokens){
  const used=Number(usage.completion_tokens||currentMaxTokens||testMaxTokens)||testMaxTokens;
  const reasoningTok=Number(usage.completion_tokens_details?.reasoning_tokens||0);
  // Never lower thinking. Only grow the shared completion budget so full reasoning still has room to finish the answer.
  const needed=Math.max(currentMaxTokens*2, used+Math.max(testMaxTokens,16_000), reasoningTok+testMaxTokens);
  return Math.min(Math.max(needed, currentMaxTokens+1), 131_072);
}

function reasoningTokenCount(usage={}, reasoningChars=0){
  return Math.max(Number(usage.completion_tokens_details?.reasoning_tokens||0), Number(reasoningChars||0));
}
function burnedBudgetOnReasoning(finishReason, usage={}, reasoningChars=0){
  // Some providers stream reasoning deltas; others only report reasoning_tokens in usage.
  return finishReason==="length" && reasoningTokenCount(usage, reasoningChars)>0;
}
function extractDeltaText(value){
  if(typeof value==="string") return value;
  if(Array.isArray(value)) return value.map(part=>part?.text||"").join("");
  return "";
}
// Some reasoning models stream the entire completion under delta.reasoning and leave
// delta.content empty. Prefer content, but salvage a graded deliverable from reasoning
// when content is empty so full-thinking runs are not discarded.
function salvageOutputFromReasoning(reasoningText, test){
  const text=String(reasoningText||"").trim();
  if(!text) return "";
  if(test.outputType==="html"){
    const fenced=[...text.matchAll(/```(?:html)?\s*\n([\s\S]*?)```/gi)].map(match=>match[1].trim());
    const best=fenced.sort((a,b)=>b.length-a.length)[0]||"";
    if(best && /<html|<!doctype html/i.test(best)) return best;
    const doc=text.match(/<!DOCTYPE html[\s\S]*<\/html>/i)||text.match(/<html[\s\S]*<\/html>/i);
    if(doc) return doc[0].trim();
    return best;
  }
  if(test.outputType==="openscad"){
    const cleaned=cleanOpenScadOutput(text);
    if(cleaned && /(?:module\s+|function\s+|cube\s*\(|cylinder\s*\(|difference\s*\(|union\s*\(|linear_extrude\s*\()/i.test(cleaned)) return cleaned;
    return "";
  }
  // Text / reason tests: only a finished writeup is salvageable. A length-truncated
  // thinking dump is not a graded answer.
  return "";
}
function finalizeSimpleOutput(content, reasoningText, test, finishReason=null){
  if(String(content||"").trim()) return { output:content, salvagedFromReasoning:false };
  if(test.outputType==="text"){
    const writeup=String(reasoningText||"").trim();
    if(writeup && finishReason && finishReason!=="length"){
      return { output:writeup, salvagedFromReasoning:true };
    }
    return { output:"", salvagedFromReasoning:false };
  }
  const salvaged=salvageOutputFromReasoning(reasoningText, test);
  if(salvaged.trim()) return { output:salvaged, salvagedFromReasoning:true };
  return { output:"", salvagedFromReasoning:false };
}

async function streamSimpleCompletion(model, test, { maxTokens, messages }, onProgress, started, parentSignal){
  const prov=providerFor(model.source);
  if(prov.id!=="lm-studio"&&!prov.key) throw new Error(`${prov.label} key is not configured`);
  const endpoint=`${prov.base}/chat/completions`;
  const reasoningLevel=model.reasoning_level||null;
  const headers={ "Content-Type":"application/json" };
  if(prov.key) headers.Authorization=`Bearer ${prov.key}`;
  const body={
    model:model.openrouter_id,
    messages,
    temperature:0,
    max_tokens:maxTokens,
    stream:true,
    ...(prov.usage?{stream_options:{ include_usage:true }}:{}),
  };
  if(reasoningLevel){
    if(prov.thinking==="openrouter") body.reasoning={effort:reasoningLevel};
    else if(prov.thinking==="qwen"){
      if(reasoningLevel==="none") throw new Error(`${prov.label} requires thinking enabled; choose minimal or higher`);
      body.enable_thinking=true;
    }
  }
  const response=await fetch(endpoint,{
    method:"POST",
    headers,
    signal:AbortSignal.any([parentSignal,AbortSignal.timeout(SIMPLE_COMPLETION_TIMEOUT_MS)]),
    body:JSON.stringify(body)
  });
  if(!response.ok){
    const detail=(await response.text()).slice(0,1000);
    throw new Error(`${prov.label} HTTP ${response.status}: ${detail}`);
  }
  const reader=response.body.getReader();
  const decoder=new TextDecoder();
  let buffer="",output="",reasoningText="",finishReason=null,usage={};
  const processLine=line=>{
    const trimmed=line.trim();
    if(!trimmed.startsWith("data:")) return;
    const payload=trimmed.slice(5).trim();
    if(!payload||payload==="[DONE]") return;
    let event;
    try{ event=JSON.parse(payload); }catch{ return; }
    if(event.error) throw new Error(event.error.message||JSON.stringify(event.error));
    const choice=event.choices?.[0];
    output+=extractDeltaText(choice?.delta?.content);
    // OpenRouter reasoning models may stream thinking under several field names.
    const reasoning=choice?.delta?.reasoning ?? choice?.delta?.reasoning_content ?? choice?.delta?.reasoning_text;
    reasoningText+=extractDeltaText(reasoning);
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
    onProgress({ phase:"generating", chars:output.length, reasoningChars:reasoningText.length, elapsedMs:Date.now()-started, maxTokens });
  }
  if(buffer.trim()) processLine(buffer);
  const finalized=finalizeSimpleOutput(output, reasoningText, test, finishReason);
  return{
    output:finalized.output,
    finishReason,
    usage,
    reasoningChars:reasoningText.length,
    maxTokens,
    salvagedFromReasoning:finalized.salvagedFromReasoning
  };
}

function artifactLooksTruncated(output, test, finishReason=null){
  const text=String(output||"").trim();
  if(!text) return false;
  if(test.outputType==="html"){
    const hasClose=/<\/html>/i.test(text);
    const openScript=(text.match(/<script\b/gi)||[]).length;
    const closeScript=(text.match(/<\/script>/gi)||[]).length;
    if(finishReason==="length" && !hasClose) return true;
    if(!hasClose && text.length>200) return true;
    if(openScript>closeScript) return true;
    if(finishReason==="length" && /[,\(\{\[=.]\s*$/.test(text)) return true;
    return false;
  }
  if(test.outputType==="openscad"){
    const opens=(text.match(/\{/g)||[]).length;
    const closes=(text.match(/\}/g)||[]).length;
    if(finishReason==="length") return true;
    if(opens>closes) return true;
    if(/[,\(\{\[=]\s*$/.test(text)) return true;
    return false;
  }
  if(test.outputType==="text" && finishReason==="length"){
    // Any length-ceiling stop on a reason writeup is worth one continue. XHIGH models
    // often die mid-equation (e.g. "$D = \\frac{") after correct modeling.
    if(text.length<48) return true;
    if(/[,:;=+\-*/^_\\({\[|]\s*$/.test(text)) return true;
    if(/\\frac\s*\{?\s*$/i.test(text) || /\\[a-zA-Z]+\s*\{?\s*$/.test(text)) return true;
    if(/\b(the|a|an|to|of|and|or|with|total|distance|answer|equals|is)\s*$/i.test(text)) return true;
    if(!/\b(FINAL\s*:|final answer|boxed)\b/i.test(text) && text.length>200) return true;
    return true;
  }
  return false;
}
function stitchContinuation(partial, continuation, test){
  const head=String(partial||"");
  let tail=String(continuation||"").trim();
  if(!tail) return head;
  if(!head) return tail;
  tail=tail.replace(/^```[a-zA-Z0-9_-]*\s*\n?/,"").replace(/\n?```\s*$/,"");
  // If the model restarts and returns a complete artifact, prefer that complete file.
  if(test.outputType==="html"){
    const restarted=cleanHtmlArtifact(tail);
    if(restarted && /<\/html>/i.test(restarted) && restarted.length>=Math.min(head.length,800)) return restarted;
  }
  if(test.outputType==="openscad"){
    const restarted=cleanOpenScadOutput(tail);
    if(restarted && restarted.length>=Math.min(head.length,400)){
      const opens=(restarted.match(/\{/g)||[]).length;
      const closes=(restarted.match(/\}/g)||[]).length;
      if(closes>=opens) return restarted;
    }
  }
  if(test.outputType==="text"){
    // Prefer a restarted full writeup that already contains a final answer.
    if(/\b(FINAL\s*:|final answer|\\boxed)\b/i.test(tail) && tail.length>=Math.min(head.length,400)) return tail;
  }
  // Overlap stitch so a repeated tail does not duplicate.
  const maxOverlap=Math.min(500, head.length, tail.length);
  for(let n=maxOverlap;n>=12;n-=1){
    if(head.slice(-n)===tail.slice(0,n)) return head+tail.slice(n);
  }
  // Math continue often resumes mid-token; join without a space when the head is open.
  if(test.outputType==="text" && /[=+\-*/{(\\]\s*$/.test(head) && !/^\s/.test(tail)) return head+tail;
  return head+(/\s$/.test(head)||/^\s/.test(tail)?"":" ")+tail;
}
function mergeUsage(a={}, b={}){
  const keys=["prompt_tokens","completion_tokens","total_tokens","cost"];
  const out={ ...b, ...a };
  for(const key of keys){
    const left=Number(a[key]||0), right=Number(b[key]||0);
    if(left||right) out[key]=left+right;
  }
  const leftReason=Number(a.completion_tokens_details?.reasoning_tokens||0);
  const rightReason=Number(b.completion_tokens_details?.reasoning_tokens||0);
  if(leftReason||rightReason){
    out.completion_tokens_details={
      ...(b.completion_tokens_details||{}),
      ...(a.completion_tokens_details||{}),
      reasoning_tokens:leftReason+rightReason
    };
  }
  return out;
}

function isAbortError(error){
  if(!error) return false;
  if(error.name==="AbortError") return true;
  const msg=String(error.message||"");
  return /aborted|AbortError|cancelled by user/i.test(msg);
}
function isRetryableProviderError(error){
  if(!error || isAbortError(error)) return false;
  if(error.retryableProvider) return true;
  const msg=String(error.message||error);
  if(/HTTP\s*5\d\d/i.test(msg)) return true;
  if(/Internal Server Error/i.test(msg)) return true;
  if(/Stream ended before a terminal/i.test(msg)) return true;
  if(/Empty stream with no terminal finish/i.test(msg)) return true;
  if(/ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|fetch failed|network|socket hang up|UND_ERR|other side closed/i.test(msg)) return true;
  if(/rate limit|\b429\b|temporar(?:y|ily)|unavailable|bad gateway|gateway timeout|cloudflare|overloaded/i.test(msg)) return true;
  return false;
}
function sleep(ms, signal){
  return new Promise((resolve,reject)=>{
    if(signal?.aborted){
      const error=new Error("Aborted"); error.name="AbortError"; reject(error); return;
    }
    const timer=setTimeout(()=>{
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort=()=>{
      clearTimeout(timer);
      const error=new Error("Aborted"); error.name="AbortError"; reject(error);
    };
    signal?.addEventListener("abort", onAbort, { once:true });
  });
}

async function runSimpleTest(model, test, onProgress, jobId=null){
  const started=Date.now();
  // One parent controller covers every attempt so Cancel still works between retries.
  const controller=new AbortController();
  if(jobId) trackController(jobId, controller);
  const baseMessages = (() => {
    const holdoutPrompt = getHoldoutPrompt(test.id);
    return holdoutPrompt ? [{ role:"user", content:holdoutPrompt }] : buildPromptBlueprint(test.id).messages;
  })();
  const nudge=REASONING_RETRY_NUDGE[test.category]||REASONING_RETRY_NUDGE.Build;
  const maxProviderAttempts=1+PROVIDER_RETRY_LIMIT;
  const providerErrors=[];
  let providerAttempt=0;

  try{
    // Outer loop: recover from OpenRouter stream-drop / 5xx / empty terminal-less streams.
    // Inner loop (below): reasoning-budget expansion + truncation continue. Never lower effort.
    while(providerAttempt<maxProviderAttempts){
      providerAttempt+=1;
      let maxTokens=test.maxTokens;
      let attempt=0;
      let last={ output:"",finishReason:null,usage:{},reasoningChars:0,maxTokens,salvagedFromReasoning:false };
      let continuedFromTruncation=false;
      try{
        while(attempt<2){
          attempt+=1;
          const messages=attempt===1
            ? baseMessages
            : [...baseMessages, { role:"user", content:nudge }];
          onProgress({
            phase:providerAttempt>1
              ? `provider retry ${providerAttempt-1}/${PROVIDER_RETRY_LIMIT}`
              : (attempt===1?"generating":"retrying after reasoning budget"),
            chars:0,reasoningChars:last.reasoningChars||0,elapsedMs:Date.now()-started,maxTokens,attempt,
            providerAttempt
          });
          last=await streamSimpleCompletion(model, test, { maxTokens, messages }, onProgress, started, controller.signal);
          if(last.output.trim()) break;
          if(burnedBudgetOnReasoning(last.finishReason, last.usage, last.reasoningChars) && attempt<2){
            maxTokens=expandedCompletionBudget(test.maxTokens, last.usage, maxTokens);
            continue;
          }
          break;
        }

        // One continue pass for token-ceiling truncations mid-artifact. Still full thinking.
        if(last.output.trim() && artifactLooksTruncated(last.output, test, last.finishReason)){
          continuedFromTruncation=true;
          const contMax=Math.min(Math.max(test.maxTokens, 32_768), 131_072);
          onProgress({
            phase:"continuing truncated artifact",
            chars:last.output.length,
            reasoningChars:last.reasoningChars||0,
            elapsedMs:Date.now()-started,
            maxTokens:contMax,
            attempt,
            providerAttempt
          });
          const cont=await streamSimpleCompletion(model, test, {
            maxTokens:contMax,
            messages:[
              ...baseMessages,
              { role:"assistant", content:last.output },
              { role:"user", content:truncationContinueNudge(test.outputType, last.output.slice(-1200)) }
            ]
          }, onProgress, started, controller.signal);
          last={
            output:stitchContinuation(last.output, cont.output, test),
            finishReason:cont.finishReason||last.finishReason,
            usage:mergeUsage(last.usage, cont.usage),
            reasoningChars:(last.reasoningChars||0)+(cont.reasoningChars||0),
            maxTokens:contMax,
            salvagedFromReasoning:Boolean(last.salvagedFromReasoning||cont.salvagedFromReasoning)
          };
        }

        if(last.output.trim()){
          return{
            output:last.output,
            finishReason:last.finishReason,
            usage:last.usage,
            durationMs:Date.now()-started,
            reasoningChars:last.reasoningChars,
            attempts:attempt,
            maxTokens:last.maxTokens||maxTokens,
            salvagedFromReasoning:Boolean(last.salvagedFromReasoning),
            continuedFromTruncation,
            providerRetries:providerAttempt-1,
            providerErrors:providerErrors.length?providerErrors.slice():undefined
          };
        }

        const burned=burnedBudgetOnReasoning(last.finishReason, last.usage, last.reasoningChars);
        // Empty stream with no finish is the classic OpenRouter XHIGH death mode for big builds.
        // Treat it as retryable so Halo/Sales get another full shot at the same effort.
        if(!burned && !last.finishReason){
          const error=new Error(`Empty stream with no terminal finish (reasoningChars=${last.reasoningChars}, providerAttempt=${providerAttempt})`);
          error.retryableProvider=true;
          error.runMeta={ finishReason:null,usage:last.usage,durationMs:Date.now()-started,reasoningChars:last.reasoningChars,attempts:attempt,maxTokens:last.maxTokens,providerAttempt };
          throw error;
        }
        const reason=burned
          ? `Model burned its token budget on reasoning and returned no answer (finish=length, reasoningChars=${last.reasoningChars}, reasoningTokens=${reasoningTokenCount(last.usage,last.reasoningChars)}, max_tokens=${last.maxTokens}, attempts=${attempt})`
          : `Model returned no output (finish=${last.finishReason||"unknown"}, reasoningChars=${last.reasoningChars}, attempts=${attempt})`;
        const error=new Error(reason);
        error.runMeta={ finishReason:last.finishReason,usage:last.usage,durationMs:Date.now()-started,reasoningChars:last.reasoningChars,attempts:attempt,maxTokens:last.maxTokens,providerAttempt };
        throw error;
      }catch(error){
        if(isAbortError(error) || !isRetryableProviderError(error) || providerAttempt>=maxProviderAttempts){
          if(providerErrors.length){
            error.message=`${error.message} (after ${providerErrors.length} provider retr${providerErrors.length===1?"y":"ies"}: ${providerErrors.join(" | ")})`;
          }
          error.runMeta={
            ...(error.runMeta||{}),
            durationMs:Date.now()-started,
            providerAttempts:providerAttempt,
            providerErrors:providerErrors.length?providerErrors.slice():undefined
          };
          throw error;
        }
        providerErrors.push(String(error.message||error).slice(0,240));
        const backoff=PROVIDER_RETRY_BASE_MS*providerAttempt;
        onProgress({
          phase:`waiting to retry provider failure (${providerAttempt}/${PROVIDER_RETRY_LIMIT})`,
          chars:0,
          reasoningChars:last.reasoningChars||0,
          elapsedMs:Date.now()-started,
          maxTokens,
          attempt,
          providerAttempt,
          providerError:String(error.message||error).slice(0,160)
        });
        await sleep(backoff, controller.signal);
      }
    }
    // Unreachable: loop either returns or throws.
    throw new Error("Provider retry loop exhausted");
  }finally{
    if(jobId) untrackController(jobId, controller);
  }
}

function agentChildEnv(source){
  const env={};
  for(const key of ["PATH","Path","PATHEXT","SystemRoot","SYSTEMROOT","WINDIR","COMSPEC","TEMP","TMP","HOME","USERPROFILE","LANG","LC_ALL","NODE_NO_WARNINGS"]){
    if(process.env[key]!=null)env[key]=process.env[key];
  }
  const prov=providerFor(source);
  // Only expose the credential the selected provider needs, so an LM Studio child
  // never receives the Qwen or OpenRouter key.
  if(prov.id==="openrouter") env.OPENROUTER_API_KEY=OPENROUTER_KEY;
  else if(prov.id==="qwen"){ env.QWEN_API_KEY=QWEN_KEY; env.QWEN_BASE_URL=QWEN_API_BASE; }
  return env;
}
function runAgentTest(model, test, onProgress, jobId=null){
  return new Promise((resolve, reject)=>{
    const started=Date.now();
    const prov=providerFor(model.source);
    const endpoint=`${prov.base}/chat/completions`;
    const args=[path.join(__dirname,"agent-runner.mjs"), test.id, "--model", model.openrouter_id, "--endpoint", endpoint, "--source", prov.id, "--max-steps", String(test.maxSteps), ...(model.reasoning_level?["--reasoning",model.reasoning_level]:[])];
    const child=spawn(process.execPath,args,{
      cwd:__dirname,
      env:agentChildEnv(model.source),
      windowsHide:true,
      stdio:["ignore","pipe","pipe"]
    });
    if(jobId) trackAgentChild(jobId, child);
    let output="", stderr="", settled=false;
    const release=()=>{ if(jobId) untrackAgentChild(jobId, child); };
    const timeout=setTimeout(()=>{
      if(settled) return;
      child.kill();
      release();
      settled=true;
      reject(new Error(`Agent test timed out after ${Math.round(AGENT_TEST_TIMEOUT_MS/60000)} minutes`));
    },AGENT_TEST_TIMEOUT_MS);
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
      settled=true; clearTimeout(timeout); release(); reject(error);
    });
    child.on("close",code=>{
      release();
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

function gradeReasoningOutput(test, output){
  // Auto-grade the two Reason tests. Returns {correctness, checks} or null.
  try{
    if(test.grader==="riddle"){
      const g=gradeRiddle(output, getReasoningParams("riddle"));
      return { correctness:g.correctness, checks:g.checks };
    }
    if(test.grader==="twisted"){
      const g=gradeTwisted(output, getReasoningParams("hardproblem"));
      return { correctness:g.correctness, checks:g.checks };
    }
  }catch(error){ console.error("reasoning grader error:", error.message); }
  return null;
}
// Reason + Agent tests are fully auto-scored (correctness 0-70 + quality 0-30).
const AUTO_SCORE_TEST_IDS=new Set(["riddle","hardproblem","tool-loop","fake-bug"]);
function buildAutoScore(test, { correctness=null, checks=null, metadata=null }={}){
  if(!AUTO_SCORE_TEST_IDS.has(test.id) || !Number.isFinite(Number(correctness))) return null;
  return finalizeAutoScore({ testId:test.id, correctness, checks, metadata });
}
try{
  const backfilled=backfillAutoScores();
  if(backfilled) console.log(`  Auto-scored ${backfilled} pending Reason/Agent result(s).`);
}catch(error){ console.error("auto-score backfill failed:", error.message); }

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
    // Only kill THIS job's in-flight work. Sibling parallel jobs keep running.
    abortJobResources(job.id);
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
        ?await runAgentTest(item.model,item.test,onProgress,job.id)
        :await runSimpleTest(item.model,item.test,onProgress,job.id);
      // Reason + Agent tests are fully auto-scored (correctness + quality).
      const reasoningGrade=item.test.grader && result.output ? gradeReasoningOutput(item.test, result.output) : null;
      let correctness=Number.isFinite(result.correctness)?result.correctness:(reasoningGrade?reasoningGrade.correctness:null);
      const autoScore=buildAutoScore(item.test,{
        correctness,
        checks:reasoningGrade?.checks||null,
        metadata:result.metadata||null
      });
      if(autoScore) correctness=autoScore.correctness;
      item.status="complete";item.completed=Date.now();
      const runRubric=result.metadata?{agent:{...result.metadata, ...(Number.isFinite(correctness)?{correctness}:{})}}:{};
      if(reasoningGrade){
        runRubric.reasoning=reasoningGrade;
        runRubric.graderVersion=REASON_GRADER_VERSION;
      }
      if(autoScore) runRubric.autoQuality=autoScore.autoQuality;
      if(item.test.id==="tool-loop") runRubric.toolLoopGraderVersion=TOOL_LOOP_GRADER_VERSION;
      if(result.reasoningChars) runRubric.reasoningChars=result.reasoningChars;
      if(result.attempts>1) runRubric.attempts=result.attempts;
      if(result.maxTokens) runRubric.maxTokens=result.maxTokens;
      if(result.salvagedFromReasoning) runRubric.salvagedFromReasoning=true;
      if(result.continuedFromTruncation) runRubric.continuedFromTruncation=true;
      if(result.providerRetries) runRubric.providerRetries=result.providerRetries;
      if(result.providerErrors?.length) runRubric.providerErrors=result.providerErrors;
      updateResultStatus(item.resultId,{
        status:"complete",output:result.output,correctness,corr:correctness==null?"":String(correctness),
        quality:autoScore?autoScore.quality:null,
        qual:autoScore?String(autoScore.quality):"",
        score:autoScore?String(autoScore.score):"",
        scored:autoScore?1:0,
        duration_ms:result.durationMs,
        finish_reason:result.finishReason||"stop",usage_json:JSON.stringify(result.usage||{}),
        rubric_json:Object.keys(runRubric).length?JSON.stringify(runRubric):null,completed:item.completed,error:null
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
        const errRubric={};
        if(runMeta.reasoningChars) errRubric.reasoningChars=runMeta.reasoningChars;
        if(runMeta.attempts) errRubric.attempts=runMeta.attempts;
        if(runMeta.maxTokens) errRubric.maxTokens=runMeta.maxTokens;
        if(runMeta.providerAttempts) errRubric.providerAttempts=runMeta.providerAttempts;
        if(runMeta.providerErrors?.length) errRubric.providerErrors=runMeta.providerErrors;
        updateResultStatus(item.resultId,{
          status:item.status,error:item.error,duration_ms:runMeta.durationMs||Date.now()-item.started,
          finish_reason:runMeta.finishReason||null,usage_json:runMeta.usage?JSON.stringify(runMeta.usage):null,
          rubric_json:Object.keys(errRubric).length?JSON.stringify(errRubric):null,completed:item.completed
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
function processQueue(){
  if(PAUSE_QUEUE)return;
  // JS is single-threaded: this while only yields after scheduling promises, so
  // concurrent processQueue callers cannot double-claim the same job.
  while(jobQueue.length && activeJobCount < JOB_CONCURRENCY){
    const job=jobQueue.shift();
    if(!job) break;
    activeJobCount++;
    // Fire and forget: each job runs independently up to JOB_CONCURRENCY.
    Promise.resolve()
      .then(()=>processJob(job))
      .catch(error=>{
        job.status="error";
        job.error=error.message;
        job.completed=Date.now();
        persistJob(job);
      })
      .finally(()=>{
        activeJobCount=Math.max(0, activeJobCount-1);
        abortJobResources(job.id);
        // Free slot: pull any jobs that arrived while we were full.
        processQueue();
      });
  }
}

async function handleApi(req,res,url){
  const pathname=url.pathname;
  try{
    if(req.method==="GET" && pathname==="/api/health"){
      return sendJson(res,200,{
        ok:true,
        keyConfigured:Boolean(OPENROUTER_KEY),
        queueRunning:activeJobCount>0,
        activeJobs:activeJobCount,
        jobConcurrency:JOB_CONCURRENCY,
        queuedJobs:jobQueue.length,
        version:BENCHMARK_VERSION,
        holdout: holdoutsActive() ? activeSeasonMeta() : null,
        dbPath:DB_PATH,
        dbShared: path.resolve(DB_PATH) !== path.resolve(LOCAL_DB_PATH),
        sync: sync.enabled ? sync.status() : { enabled:false }
      });
    }
    if(req.method==="GET" && pathname==="/api/config"){
      return sendJson(res,200,{ ...publicBenchmarkConfig(), keyConfigured:Boolean(OPENROUTER_KEY), holdout: holdoutsActive() ? activeSeasonMeta() : null });
    }
    if(req.method==="GET" && pathname==="/api/tests/prompts"){
      // Operator-only (loopback server). Returns the EXACT messages + params the
      // LLM receives for each test, rebuilt from the same source of truth the
      // simple runner (server) and agent runner (agent-runner.mjs) use. When a
      // private holdout season is active, the reasoning prompts are overridden
      // here too so the viewer shows the literal bytes actually sent.
      const blueprints = {};
      for(const test of TESTS){
        const bp = buildPromptBlueprint(test.id);
        const holdoutPrompt = getHoldoutPrompt(test.id);
        if(holdoutPrompt && bp.kind==="simple") bp.messages = [{ role:"user", content:holdoutPrompt }];
        blueprints[test.id] = bp;
      }
      return sendJson(res,200,{ version:BENCHMARK_VERSION, tests:blueprints, holdout: holdoutsActive() ? activeSeasonMeta() : null });
    }
    if(req.method==="GET" && pathname==="/api/catalog"){
      const models=await fetchCatalog();
      return sendJson(res,200,{ models, fetchedAt:catalogCache.at, source:"openrouter" });
    }
    if(req.method==="GET" && pathname==="/api/local-catalog"){
      const models=await fetchLocalCatalog();
      return sendJson(res,200,{ models, fetchedAt:localCatalogCache.at, source:"lm-studio", endpoint:LM_STUDIO_API });
    }
    if(req.method==="GET" && pathname==="/api/export"){
      const models=db.prepare("SELECT * FROM models ORDER BY sort_order, created, id").all();
      const results=db.prepare("SELECT * FROM results ORDER BY created, id").all();
      return sendJson(res,200,{ version:BENCHMARK_VERSION, exportedAt:Date.now(), models, results });
    }
    if(req.method==="POST" && pathname==="/api/import"){
      const body=await readBody(req,50_000_000);
      const data=body.data;
      const mode=body.mode==="replace"?"replace":"merge";
      if(!data || typeof data!=="object" || !Array.isArray(data.models) || !Array.isArray(data.results)){
        return sendJson(res,400,{ error:"Invalid backup format. Expected { models: [], results: [] }" });
      }
      db.exec("BEGIN IMMEDIATE");
      try{
        if(mode==="replace"){
          db.prepare("DELETE FROM job_items").run();
          db.prepare("DELETE FROM results").run();
          db.prepare("DELETE FROM jobs").run();
          db.prepare("DELETE FROM models").run();
          db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('models','results','job_items','jobs')").run();
        }
        const idMap=new Map(); // old model id -> current model id
        let modelCount=0;
        for(const m of data.models){
          const openrouterId=String(m.openrouter_id||"").trim();
          const source=["lm-studio","manual"].includes(m.source)?m.source:"openrouter";
          if(!openrouterId) continue;
          modelCount++;
          const existing=db.prepare("SELECT * FROM models WHERE openrouter_id=? AND source=?").get(openrouterId,source);
          const importedTags=normalizeTags(m.tags??parseTagList(m.tags_json));
          if(importedTags.length) ensureTagsInVocabulary(importedTags);
          const tagsJson=JSON.stringify(importedTags);
          if(existing){
            db.prepare("UPDATE models SET display_name=?, provider=?, color=?, sort_order=?, archived=?, reasoning_level=?, tags_json=? WHERE id=?")
              .run(
                String(m.display_name||existing.display_name).slice(0,100),
                String(m.provider||existing.provider||"").slice(0,60),
                String(m.color||existing.color||COLORS[0]),
                Number(m.sort_order??existing.sort_order??0),
                Number(m.archived??existing.archived??0),
                m.reasoning_level||existing.reasoning_level||null,
                tagsJson,
                existing.id
              );
            idMap.set(Number(m.id),existing.id);
          }else{
            const color=String(m.color||COLORS[db.prepare("SELECT COUNT(*) AS count FROM models").get().count%COLORS.length]);
            if(mode==="replace"){
              db.prepare("INSERT INTO models(id, openrouter_id, display_name, provider, color, created, sort_order, archived, source, reasoning_level, tags_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
                .run(Number(m.id)||0, openrouterId, String(m.display_name||"").slice(0,100), String(m.provider||"").slice(0,60), color, Number(m.created||Date.now()), Number(m.sort_order||0), Number(m.archived||0), source, m.reasoning_level||null, tagsJson);
              idMap.set(Number(m.id), Number(m.id));
            }else{
              const info=db.prepare("INSERT INTO models(openrouter_id, display_name, provider, color, created, sort_order, archived, source, reasoning_level, tags_json) VALUES(?,?,?,?,?,?,?,?,?,?)")
                .run(openrouterId, String(m.display_name||"").slice(0,100), String(m.provider||"").slice(0,60), color, Number(m.created||Date.now()), Number(m.sort_order||0), Number(m.archived||0), source, m.reasoning_level||null, tagsJson);
              idMap.set(Number(m.id), Number(info.lastInsertRowid));
            }
          }
        }
        let imported=0, skipped=0;
        const resultColumns=["id","model","test","score","corr","qual","date","notes","type","output","created","test_id","model_id","status","correctness","quality","scored","duration_ms","error","finish_reason","usage_json","rubric_json","batch_id","started","completed","benchmark_version","source","run_index","run_total","reasoning_level"];
        for(const r of data.results){
          const modelId=idMap.get(Number(r.model_id));
          if(!modelId){ skipped++; continue; }
          const displayName=db.prepare("SELECT display_name FROM models WHERE id=?").get(modelId).display_name;
          const values=[
            String(displayName||r.model||""), String(r.test||""), String(r.score||""), String(r.corr||""), String(r.qual||""), String(r.date||""), String(r.notes||""), String(r.type||""), String(r.output||""), Number(r.created||Date.now()), String(r.test_id||""), modelId, String(r.status||"complete"), Number(r.correctness??null), Number(r.quality??null), Number(r.scored??0), Number(r.duration_ms??null), String(r.error||null), String(r.finish_reason||null), String(r.usage_json||null), String(r.rubric_json||null), String(r.batch_id||null), Number(r.started??null), Number(r.completed??null), String(r.benchmark_version||BENCHMARK_VERSION), String(r.source||"auto"), Number(r.run_index??1), Number(r.run_total??1), String(r.reasoning_level||null)
          ];
          if(mode==="replace"){
            db.prepare(`INSERT INTO results(${resultColumns.join(",")}) VALUES(${new Array(resultColumns.length).fill("?").join(",")})`)
              .run(Number(r.id)||0, ...values);
            imported++;
          }else{
            const existingResult=db.prepare("SELECT 1 FROM results WHERE model_id=? AND test_id=? AND created=?").get(modelId,values[10],values[9]);
            if(existingResult){ skipped++; continue; }
            db.prepare(`INSERT INTO results(${resultColumns.slice(1).join(",")}) VALUES(${new Array(resultColumns.length-1).fill("?").join(",")})`)
              .run(...values);
            imported++;
          }
        }
        if(mode==="replace"){
          const maxModelId=db.prepare("SELECT COALESCE(MAX(id),0) AS max FROM models").get().max;
          const maxResultId=db.prepare("SELECT COALESCE(MAX(id),0) AS max FROM results").get().max;
          db.prepare("INSERT OR REPLACE INTO sqlite_sequence(name, seq) VALUES('models',?)").run(maxModelId);
          db.prepare("INSERT OR REPLACE INTO sqlite_sequence(name, seq) VALUES('results',?)").run(maxResultId);
        }
        db.exec("COMMIT");
        return sendJson(res,200,{ ok:true, mode, importedModels:modelCount, importedResults:imported, skippedResults:skipped });
      }catch(error){ db.exec("ROLLBACK"); throw error; }
    }
    if(req.method==="GET" && pathname==="/api/model-tags"){
      return sendJson(res,200,{ tags:getTagVocabulary() });
    }
    if(req.method==="POST" && pathname==="/api/model-tags"){
      const body=await readBody(req);
      const tag=normalizeTagName(body.tag ?? body.name);
      if(!tag) return sendJson(res,400,{ error:"Enter a tag name" });
      const tags=ensureTagsInVocabulary([tag]);
      return sendJson(res,200,{ tags, tag });
    }
    if(req.method==="DELETE" && pathname==="/api/model-tags"){
      const body=await readBody(req);
      const tag=normalizeTagName(body.tag ?? body.name);
      if(!tag) return sendJson(res,400,{ error:"Enter a tag name" });
      const next=getTagVocabulary().filter(item=>item!==tag);
      // Strip the deleted tag from every model so filters stay honest, atomically.
      db.exec("BEGIN IMMEDIATE");
      try{
        setTagVocabulary(next);
        const rows=db.prepare("SELECT id, tags_json FROM models").all();
        for(const row of rows){
          const tagsList=parseTagList(row.tags_json).filter(item=>item!==tag);
          db.prepare("UPDATE models SET tags_json=? WHERE id=?").run(JSON.stringify(tagsList), row.id);
        }
        db.exec("COMMIT");
      }catch(error){ db.exec("ROLLBACK"); throw error; }
      return sendJson(res,200,{ tags:getTagVocabulary(), removed:tag });
    }
    if(req.method==="GET" && pathname==="/api/models"){
      const rows=db.prepare(`SELECT m.*,
        (SELECT COUNT(*) FROM results r WHERE r.model_id=m.id) AS run_count,
        (SELECT COUNT(*) FROM results r WHERE r.model_id=m.id AND r.status='complete') AS complete_count
        FROM models m WHERE m.archived=0 ORDER BY m.sort_order,m.created,m.id`).all();
      return sendJson(res,200,rows.map(serializeModel));
    }
    if(req.method==="POST" && pathname==="/api/models"){
      const body=await readBody(req);
      const source=["lm-studio","manual","qwen"].includes(body.source)?body.source:"openrouter";
      const VALID_REASONING=["none","minimal","low","medium","high","xhigh"];
      const reasoningLevel=VALID_REASONING.includes(body.reasoningLevel)?body.reasoningLevel:null;
      const hasTags=body.tags!==undefined;
      const tags=hasTags?normalizeTags(body.tags):[];
      if(tags.length) ensureTagsInVocabulary(tags);
      const tagsJson=JSON.stringify(tags);
      if(source==="manual"){
        const displayName=String(body.displayName||"").trim();
        if(!displayName || displayName.length>100 || /[ -]/.test(displayName)) return sendJson(res,400,{ error:"Enter a model name" });
        const modelId=`manual/${legacySlug(displayName)}`;
        const existing=db.prepare("SELECT * FROM models WHERE openrouter_id=?").get(modelId);
        if(existing&&existing.source!==source) return sendJson(res,409,{ error:"That model name is already in use from another source" });
        const provider=String(body.provider||existing?.provider||"Manual").trim().slice(0,60)||"Manual";
        const color=String(body.color||existing?.color||COLORS[db.prepare("SELECT COUNT(*) AS count FROM models").get().count%COLORS.length]);
        if(existing){
          if(hasTags) db.prepare("UPDATE models SET archived=0,display_name=?,provider=?,source=?,color=?,reasoning_level=?,tags_json=? WHERE id=?").run(displayName,provider,source,color,reasoningLevel,tagsJson,existing.id);
          else db.prepare("UPDATE models SET archived=0,display_name=?,provider=?,source=?,color=?,reasoning_level=? WHERE id=?").run(displayName,provider,source,color,reasoningLevel,existing.id);
          return sendJson(res,200,serializeModel(db.prepare("SELECT * FROM models WHERE id=?").get(existing.id)));
        }
        const next=db.prepare("SELECT COALESCE(MAX(sort_order),-1)+1 AS value FROM models").get().value;
        const info=db.prepare("INSERT INTO models(openrouter_id,display_name,provider,source,color,created,sort_order,reasoning_level,tags_json) VALUES(?,?,?,?,?,?,?,?,?)")
          .run(modelId,displayName,provider,source,color,Date.now(),next,reasoningLevel,tagsJson);
        return sendJson(res,201,serializeModel(db.prepare("SELECT * FROM models WHERE id=?").get(Number(info.lastInsertRowid))));
      }
      const modelId=String(body.modelId ?? body.openrouterId ?? "").trim();
      if(!modelId || modelId.length>200 || /[\u0000-\u001f\u007f]/.test(modelId)) return sendJson(res,400,{ error:source==="lm-studio"?"Enter a valid LM Studio model id":"Enter a valid OpenRouter model id" });
      if(source==="openrouter"&&!/^[A-Za-z0-9_.:-]+\/[A-Za-z0-9_.:-]+$/.test(modelId)) return sendJson(res,400,{ error:"Enter a valid OpenRouter model id" });
      const existing=db.prepare("SELECT * FROM models WHERE openrouter_id=?").get(modelId);
      if(existing&&existing.source!==source) return sendJson(res,409,{ error:"That model id is already pinned from another source" });
      const displayName=String(body.displayName || modelId.split("/").at(-1)).trim().slice(0,100);
      const provider=String(body.provider || (source==="lm-studio"?"LM Studio":modelId.split("/")[0])).trim().slice(0,60);
      const color=String(body.color || COLORS[db.prepare("SELECT COUNT(*) AS count FROM models").get().count % COLORS.length]);
      if(existing){
        if(hasTags) db.prepare("UPDATE models SET archived=0,display_name=?,provider=?,source=?,color=?,reasoning_level=?,tags_json=? WHERE id=?").run(displayName,provider,source,color,reasoningLevel,tagsJson,existing.id);
        else db.prepare("UPDATE models SET archived=0,display_name=?,provider=?,source=?,color=?,reasoning_level=? WHERE id=?").run(displayName,provider,source,color,reasoningLevel,existing.id);
        return sendJson(res,200,serializeModel(db.prepare("SELECT * FROM models WHERE id=?").get(existing.id)));
      }
      const next=db.prepare("SELECT COALESCE(MAX(sort_order),-1)+1 AS value FROM models").get().value;
      const info=db.prepare("INSERT INTO models(openrouter_id,display_name,provider,source,color,created,sort_order,reasoning_level,tags_json) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(modelId,displayName,provider,source,color,Date.now(),next,reasoningLevel,tagsJson);
      return sendJson(res,201,serializeModel(db.prepare("SELECT * FROM models WHERE id=?").get(Number(info.lastInsertRowid))));
    }
    let match=routeMatch(pathname,/^\/api\/models\/(\d+)$/);
    if(match && req.method==="PATCH"){
      const body=await readBody(req);
      const model=getModel(match[1]);
      if(!model) return sendJson(res,404,{ error:"model not found" });
      const updates=[]; const values=[];
      if(body.displayName!=null){ updates.push("display_name=?"); values.push(String(body.displayName).trim().slice(0,100)); }
      if(body.provider!=null){ updates.push("provider=?"); values.push(String(body.provider).trim().slice(0,60)||"Manual"); }
      if(body.color!=null){ updates.push("color=?"); values.push(String(body.color).slice(0,20)); }
      if(body.sortOrder!=null){ updates.push("sort_order=?"); values.push(clampInt(body.sortOrder,0,10000)); }
      if(body.reasoningLevel!==undefined){
        const VALID=["none","minimal","low","medium","high","xhigh"];
        const level=VALID.includes(body.reasoningLevel)?body.reasoningLevel:null;
        updates.push("reasoning_level=?"); values.push(level);
      }
      if(body.tags!==undefined){
        const tags=normalizeTags(body.tags);
        if(tags.length) ensureTagsInVocabulary(tags);
        updates.push("tags_json=?"); values.push(JSON.stringify(tags));
      }
      if(updates.length) db.prepare(`UPDATE models SET ${updates.join(",")} WHERE id=?`).run(...values,model.id);
      return sendJson(res,200,serializeModel(db.prepare("SELECT * FROM models WHERE id=?").get(model.id)));
    }
    if(match && req.method==="DELETE"){
      // Include already-archived rows so delete is idempotent (stale UI / double-click).
      const model=db.prepare("SELECT * FROM models WHERE id=?").get(Number(match[1]));
      if(!model) return sendJson(res,404,{ error:"model not found" });
      const hard=url.searchParams.get("hard")==="1" || url.searchParams.get("purge")==="1";
      if(hard){
        // Full purge: drop this model's results, queue items, then the roster row.
        db.exec("BEGIN IMMEDIATE");
        try{
          db.prepare("DELETE FROM job_items WHERE model_id=?").run(model.id);
          db.prepare("DELETE FROM results WHERE model_id=?").run(model.id);
          db.prepare("DELETE FROM models WHERE id=?").run(model.id);
          db.exec("COMMIT");
        }catch(error){ db.exec("ROLLBACK"); throw error; }
        return sendJson(res,200,{ ok:true, purged:true, id:model.id });
      }
      db.prepare("UPDATE models SET archived=1 WHERE id=?").run(model.id);
      return sendJson(res,200,{ ok:true, archived:true, id:model.id });
    }
    if(req.method==="POST" && pathname==="/api/results"){
      const body=await readBody(req,5_000_000);
      const modelId=clampInt(body.modelId,1,Number.MAX_SAFE_INTEGER);
      const test=TEST_BY_ID[String(body.testId||"").trim()];
      if(!modelId||!test) return sendJson(res,400,{ error:"Select a model and a test" });
      const model=getModel(modelId);
      if(!model) return sendJson(res,404,{ error:"Model not found" });
      const output=String(body.output||"");
      if(!output.trim()) return sendJson(res,400,{ error:"Paste the model output to document" });
      if(output.length>4_000_000) return sendJson(res,400,{ error:"Output is too large (4 MB max)" });
      const now=Date.now(),cost=Number(body.cost);
      const durationMs=clampInt(body.durationMs,0,Number.MAX_SAFE_INTEGER);
      let correctness=clampInt(body.correctness,0,70);
      let quality=clampInt(body.quality,0,30);
      // Accept full usage from mpg-drive (token counts for efficiency metrics).
      // Whitelist known fields only — never spread untrusted body.usage.
      // Fall back to cost-only for older clients.
      const usage = (()=>{
        const baseCost = Number.isFinite(cost)&&cost>0 ? cost : null;
        if(!body.usage || typeof body.usage!=="object" || Array.isArray(body.usage)) return { cost: baseCost };
        const u = body.usage;
        const num = (v) => { const n=Number(v); return Number.isFinite(n)&&n>=0 ? n : 0; };
        const out = {
          prompt_tokens: num(u.prompt_tokens),
          completion_tokens: num(u.completion_tokens),
          total_tokens: num(u.total_tokens),
          cost: baseCost != null ? baseCost : (Number.isFinite(Number(u.cost))&&Number(u.cost)>0 ? Number(u.cost) : null)
        };
        const rt = num(u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens);
        if(rt > 0){
          out.reasoning_tokens = rt;
          out.completion_tokens_details = { reasoning_tokens: rt };
        }
        if(u.retries != null && Number.isFinite(Number(u.retries))) out.retries = Number(u.retries);
        if(u.fellBack === true) out.fellBack = true;
        return out;
      })();
      const notes=String(body.notes||"").slice(0,4000);
      const rubric={};
      if(body.agentMeta && typeof body.agentMeta==="object") rubric.agent=body.agentMeta;
      // Auto-grade Reason tests on document/self-run submit so Pi entries score immediately.
      const wantAuto=body.autoScore!==false;
      let reasoningGrade=null;
      if(wantAuto && test.grader && output){
        reasoningGrade=gradeReasoningOutput(test, output);
        if(reasoningGrade){
          correctness=reasoningGrade.correctness;
          rubric.reasoning=reasoningGrade;
          rubric.graderVersion=REASON_GRADER_VERSION;
        }
      }
      const auto=wantAuto ? buildAutoScore(test,{
        correctness,
        checks:reasoningGrade?.checks||null,
        metadata:rubric.agent||null
      }) : null;
      if(auto){
        correctness=auto.correctness;
        quality=auto.quality;
        rubric.autoQuality=auto.autoQuality;
      }else if(quality==null && correctness!=null && body.quality!=null){
        quality=clampInt(body.quality,0,30);
      }
      // If caller provided both scores explicitly, honor them for Build / overrides.
      if(body.correctness!=null && body.quality!=null && body.autoScore===false){
        correctness=clampInt(body.correctness,0,70);
        quality=clampInt(body.quality,0,30);
      }
      const scored=correctness!=null && quality!=null ? 1 : 0;
      const score=scored ? String(Number(correctness)+Number(quality)) : "";
      const info=db.prepare(`INSERT INTO results(model,test,test_id,type,output,date,created,model_id,status,duration_ms,usage_json,notes,benchmark_version,source,started,completed,reasoning_level,correctness,quality,corr,qual,score,scored,rubric_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          model.display_name,test.name,test.id,test.outputType,output,dateStamp(now),now,model.id,"complete",durationMs,
          JSON.stringify(usage),notes,BENCHMARK_VERSION,"manual",now,now,model.reasoning_level||null,
          correctness,quality,correctness!=null?String(correctness):"",quality!=null?String(quality):"",score,scored,
          Object.keys(rubric).length?JSON.stringify(rubric):null
        );
      return sendJson(res,201,publicResult(db.prepare("SELECT * FROM results WHERE id=?").get(Number(info.lastInsertRowid)),true));
    }
    if(req.method==="GET" && pathname==="/api/results"){
      const filters=[]; const values=[];
      if(url.searchParams.get("modelId")){ filters.push("model_id=?"); values.push(Number(url.searchParams.get("modelId"))); }
      if(url.searchParams.get("testId")){ filters.push("test_id=?"); values.push(url.searchParams.get("testId")); }
      const limit=clampInt(url.searchParams.get("limit") || 1000,1,5000);
      const rows=db.prepare(`SELECT * FROM results ${filters.length?"WHERE "+filters.join(" AND "):""} ORDER BY created DESC,id DESC LIMIT ?`).all(...values,limit);
      return sendJson(res,200,rows.map(row=>publicResult(row)));
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)\/stl$/);
    if(match && req.method==="GET"){
      const row=db.prepare("SELECT * FROM results WHERE id=?").get(Number(match[1]));
      if(!row) return sendJson(res,404,{ error:"result not found" });
      if(row.test_id!=="print3d" || row.type!=="openscad") return sendJson(res,400,{ error:"Only Printable Object results can be exported as STL" });
      if(row.status!=="complete" || !String(row.output||"").trim()) return sendJson(res,409,{ error:"Complete the Printable Object run before exporting an STL" });
      const stl=await cachedStl(row.output);
      const model=db.prepare("SELECT openrouter_id FROM models WHERE id=?").get(row.model_id);
      const filename=`printable-object__${safeDownloadPart(model?.openrouter_id||row.model,"model")}__${safeDownloadPart(row.date||dateStamp(),dateStamp())}.stl`;
      res.writeHead(200,{"Content-Type":"model/stl","Content-Length":stl.length,"Content-Disposition":`attachment; filename="${filename}"`,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
      return res.end(stl);
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)\/play$/);
    if(match && req.method==="GET"){
      // Full-tab play page for HTML artifacts. Modal iframes cannot reliably do
      // pointer-lock FPS controls; this is the real judging surface.
      const row=db.prepare("SELECT * FROM results WHERE id=?").get(Number(match[1]));
      if(!row) return sendJson(res,404,{ error:"result not found" });
      const test=TEST_BY_ID[row.test_id];
      if(!test || test.outputType!=="html" || row.type!=="html") return sendJson(res,400,{ error:"Only HTML game artifacts can be opened in the browser player" });
      if(row.status!=="complete" || !String(row.output||"").trim()) return sendJson(res,409,{ error:"Complete the run before opening the artifact" });
      const html=playableHtmlDocument(row.output);
      const body=Buffer.from(html,"utf8");
      res.writeHead(200,{
        "Content-Type":"text/html; charset=utf-8",
        "Content-Length":body.length,
        "Content-Security-Policy":ARTIFACT_CSP,
        "Cache-Control":"no-store",
        "X-Content-Type-Options":"nosniff",
        "Referrer-Policy":"no-referrer"
      });
      return res.end(body);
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
      const body=await readBody(req);
      const modelIds=Array.isArray(body.modelIds) ? [...new Set(body.modelIds.map(Number))] : [Number(body.modelId)];
      const models=modelIds.map(getModel).filter(Boolean);
      if(!models.length || models.length!==modelIds.length) return sendJson(res,400,{ error:"Select a valid model" });
      if(models.some(model=>model.source==="manual")) return sendJson(res,400,{ error:"Manual models can't be auto-run. Use Document result instead." });
      const missingProviders=[...new Set(models.map(model=>providerFor(model.source)).filter(prov=>prov.id!=="lm-studio"&&!prov.key).map(prov=>prov.label))];
      if(missingProviders.length) return sendJson(res,503,{ error:`${missingProviders.join(", ")} key is not configured` });
      const requested=Array.isArray(body.testIds) && body.testIds.length ? [...new Set(body.testIds)] : TESTS.map(test=>test.id);
      const tests=requested.map(id=>TEST_BY_ID[id]).filter(Boolean);
      if(!tests.length || tests.length!==requested.length) return sendJson(res,400,{ error:"Select valid benchmark tests" });
      const buildRuns=Math.max(1,Math.min(Number(body.buildRuns)||1,5));
      // Optional one-off thinking override for this job only (does not change model default).
      const reasoningOverride=body.reasoningLevel===undefined?undefined:body.reasoningLevel;
      if(reasoningOverride!==undefined && reasoningOverride!==null && reasoningOverride!=="" && !normalizeReasoningLevel(reasoningOverride)){
        return sendJson(res,400,{ error:"Invalid reasoningLevel. Use none|minimal|low|medium|high|xhigh or empty for default." });
      }
      const job=createPersistedJob(models,tests,buildRuns,reasoningOverride);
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
    if(!res.headersSent) return sendJson(res,error.status||(error.message==="invalid JSON body"?400:500),{ error:error.message });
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

server.on("error", (err)=>{
  // The Supabase single-writer lock is acquired during boot, before this
  // listen attempt. If we exit here without releasing it, we leak a stale
  // remote lock that blocks the next launch (on any machine) for ~120s.
  // Release the lock directly (a single DELETE), not via finalize() — finalize
  // runs a full push first, which can exceed its 8s budget and skip the release,
  // leaking the lock. On a failed boot we just pulled, so there is nothing worth
  // pushing anyway. Bound the remote release so a stalled Supabase request can
  // never hang the failed boot: local cleanup and exit run regardless (finally).
  let bailing=false;
  const bail=async(code)=>{
    if(bailing) return;
    bailing=true;
    try{
      if(sync.enabled){
        const flush=Promise.resolve().then(()=>sync.finalize());
        const timeout=new Promise((_,reject)=>setTimeout(()=>reject(new Error("timeout")),5000).unref?.());
        try{ await Promise.race([flush,timeout]); }
        catch(e){ console.warn("  Supabase sync finalize on exit failed:", e?.message||e); }
      }
    }finally{
      process.exit(code);
    }
  };
  if(err && err.code==="EADDRINUSE"){
    console.error(`\n  Port ${PORT} is already in use.`);
    console.error(`  Open the existing studio at http://localhost:${PORT}`);
    console.error("  Or stop the other process, or set PG_PORT to a free port.\n");
    void bail(1);
    return;
  }
  console.error("\n  Failed to start the benchmark server:", err);
  void bail(1);
});

server.listen(PORT,"127.0.0.1",()=>{
  const address=server.address();
  const actualPort=typeof address==="object" ? address.port : PORT;
  console.log("\n  STONE LABS PROVING GROUND");
  console.log(`  Open:       http://localhost:${actualPort}`);
  console.log(`  Results DB: ${DB_PATH}`);
  console.log(`  OpenRouter: ${OPENROUTER_KEY ? "ready" : "key missing"}`);
  console.log(`  LM Studio:  ${LM_STUDIO_API}`);
  console.log("  (close this window to stop the server)\n");
  if(jobQueue.length)console.log(`  Resuming ${jobQueue.length} durable benchmark job(s).\n`);
  processQueue();
  if(process.platform==="win32"&&!process.env.PG_NO_OPEN)exec(`start "" "http://localhost:${actualPort}"`);
});

function shutdown(){
  if(shuttingDown)return;
  shuttingDown=true;
  try{ clearInterval(checkpointTimer); }catch{}
  abortAllJobResources();
  for(const child of activeOpenScadChildren)terminateProcessTree(child);
  try{
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE job_items SET status='queued',error='Resuming after server restart',started=NULL,completed=NULL WHERE status='running'").run();
    db.prepare("UPDATE results SET status='queued',error=NULL,started=NULL,completed=NULL WHERE id IN (SELECT result_id FROM job_items WHERE status='queued')").run();
    db.prepare("UPDATE jobs SET status='queued',started=NULL,current_json=NULL,error=NULL WHERE status IN ('running','cancelling')").run();
    db.exec("COMMIT");
  }catch{try{db.exec("ROLLBACK");}catch{}}
  // Fold WAL into results.db and push the final shared state to Supabase.
  checkpointDb("TRUNCATE");
  const finish=async()=>{
    if(sync.enabled){ try{ await sync.finalize(); }catch{} }
    try{ db.close(); }catch{}
    process.exit(0);
  };
  server.close(()=>setTimeout(()=>{ void finish(); },250));
  setTimeout(()=>{ void finish(); },2500).unref();
}
process.on("SIGINT",shutdown);
process.on("SIGTERM",shutdown);
