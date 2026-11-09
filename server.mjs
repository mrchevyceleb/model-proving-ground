// Stone Labs Proving Ground local benchmark server.
// Node 22+ with --experimental-sqlite. No dependencies and no build step.
import http from "http";
import https from "https";
import { Readable } from "stream";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";
import { exec, spawn } from "child_process";
import { createHash, randomUUID } from "crypto";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { BENCHMARK_VERSION, TESTS, TEST_BY_ID, THREE_JS_CDN, publicBenchmarkConfig, buildPromptBlueprint, defaultRuns, REASONING_RETRY_NUDGE, truncationContinueNudge } from "./benchmark-config.mjs";
import { finalizeAutoScore } from "./reasoning-grader.mjs";
import { holdoutsActive, activeSeasonMeta } from "./holdouts.mjs";
import { initSupabaseSync } from "./supabase-sync.mjs";
import { handleArena, startArtifactServer, stopAllLaunches } from "./arena/server.mjs";
import { ARENA_ROOT } from "./arena/core.mjs";
import { subscriptionRoute, runSubscriptionTest } from "./oneshot-cli.mjs";
import { listWorkspaceFiles } from "./oneshot-bundle.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PG_PORT || 8777);
// A server started before the last source edit runs the OLD code while the
// browser is handed the NEW tester.html off disk. A scoring save then dies on a
// validation rule that no longer exists, which looks like "save is broken" with
// no clue why. Track it and say so instead.
const BOOTED_AT = Date.now();
const BOOT_SOURCES = ["server.mjs","benchmark-config.mjs","oneshot-cli.mjs","agent-runner.mjs","oneshot-bundle.mjs","sandbox-evaluator.mjs","reasoning-grader.mjs","supabase-sync.mjs"];
function staleSources(){
  const stale=[];
  for(const file of BOOT_SOURCES){
    try{
      if(fs.statSync(path.join(__dirname,file)).mtimeMs>BOOTED_AT) stale.push(file);
    }catch{}
  }
  return stale;
}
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
// Cross-machine coordination is handled by Supabase peer sync.
// There is no local file lock or global writer lock; isolated PG_DB_PATH runs are local-only.
function envClampedInt(name, fallback, {min, max}){
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const value = Number(raw);
  // Garbage like "abc" or negative values fall back to the documented default instead of
  // poisoning the runner with NaN (a NaN worker count silently runs zero tests).
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}
// How many independent jobs may run at once. Override with PG_JOB_CONCURRENCY.
// Floor 1, cap 6 so we do not melt OpenRouter quotas.
const JOB_CONCURRENCY = envClampedInt("PG_JOB_CONCURRENCY", 3, {min:1, max:6});
// Launch-day speed: tests inside ONE job also run in parallel. Default fires the whole
// battery at once; the per-request provider retry layer absorbs rate limits and drops.
// Override with PG_TEST_CONCURRENCY (floor 1, cap 9 = battery size).
const TEST_CONCURRENCY = envClampedInt("PG_TEST_CONCURRENCY", 9, {min:1, max:9});
// Whole-test auto-retry: when a test dies on a provider-class error (5xx, network drop,
// overloaded backend, rate limit) the job re-runs that test itself instead of parking the
// result as an error a human has to re-queue. Model-side failures (bad/empty output, our
// own timeout aborts) are real results and are never auto-retried.
const TEST_AUTO_RETRIES = envClampedInt("PG_TEST_AUTO_RETRIES", 2, {min:0, max:4});
const TEST_AUTO_RETRY_MS = Math.max(5_000, envClampedInt("PG_TEST_AUTO_RETRY_MS", 60_000, {min:0, max:3_600_000}));
const OPENROUTER_API = "https://openrouter.ai/api/v1";
const LM_STUDIO_API = (process.env.PG_LM_STUDIO_URL || "http://127.0.0.1:1234/v1").replace(/\/+$/, "");
const COLORS = ["#8b7cff", "#42d7c8", "#ffb65c", "#ff7890", "#72b7ff", "#6bdc8b", "#f4d35e"];
// Frontier / full-thinking models can reason for a long time before any code streams.
// GLM 5.2 Halo/TARDIS both died on the old 20-minute wall mid-run. Keep these large.
// Override with PG_SIMPLE_TIMEOUT_MS / PG_AGENT_TIMEOUT_MS (milliseconds) if needed.
const SIMPLE_COMPLETION_TIMEOUT_MS = Number(process.env.PG_SIMPLE_TIMEOUT_MS || 90*60_000);
const AGENT_TEST_TIMEOUT_MS = Number(process.env.PG_AGENT_TIMEOUT_MS || 60*60_000);
// Node fetch/undici defaults headersTimeout + bodyTimeout to 300_000ms (5 min).
// That is NOT the studio architecture. Simple tests are 90 min. Thinking models
// can sit silent before the first token, so match the architecture timeout.
// Frontier XHIGH builds often die on OpenRouter stream-drop / 5xx with 0 output.
// Retry the whole completion a few times before failing the test.
const PROVIDER_RETRY_LIMIT = Math.max(0, Number(process.env.PG_PROVIDER_RETRIES || 2));
const PROVIDER_RETRY_BASE_MS = Math.max(250, Number(process.env.PG_PROVIDER_RETRY_MS || 2_000));
const VIDEO_PREFLIGHT_TESTS=new Set(["diablo","drone-nyc"]);
const ARTIFACT_PREFLIGHT_ENABLED=process.env.PG_ARTIFACT_PREFLIGHT!=="0";
const ARTIFACT_PREFLIGHT_TIMEOUT_MS=Math.max(10_000,Number(process.env.PG_ARTIFACT_PREFLIGHT_TIMEOUT_MS||45_000));
const ARTIFACT_REPAIR_LIMIT=Math.max(0,Math.min(2,Number(process.env.PG_ARTIFACT_REPAIRS||2)));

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
// Z.ai GLM Coding Plan (OpenAI-compatible passthrough). GLM 5.3 was pulled from
// OpenRouter's catalog, so the roster's zai-source specimens route natively here.
const ZAI_API_BASE = (process.env.ZAI_BASE_URL || "https://api.z.ai/api/coding/paas/v4").replace(new RegExp("/+$"), "");
function loadZaiKey(){
  if(process.env.Z_AI_API_KEY) return process.env.Z_AI_API_KEY.trim();
  if(process.env.ZAI_CODING_CN_API_KEY) return process.env.ZAI_CODING_CN_API_KEY.trim();
  try{
    const local = fs.readFileSync(path.join(__dirname, "key.local.js"), "utf8");
    return local.match(/sk-zai-[A-Za-z0-9_.-]+/)?.[0] || "";
  }catch{ return ""; }
}
const ZAI_KEY = loadZaiKey();

// xAI native API (OpenAI-compatible). Grok benches skip OpenRouter.
// Model ids on xAI are "grok-4.7", not OpenRouter's "x-ai/grok-4.7".
const XAI_API_BASE = (process.env.XAI_BASE_URL || "https://api.x.ai/v1").replace(new RegExp("/+$"), "");
function loadXaiKey(){
  if(process.env.GROK_API_KEY) return process.env.GROK_API_KEY.trim();
  if(process.env.XAI_API_KEY) return process.env.XAI_API_KEY.trim();
  try{
    const local = fs.readFileSync(path.join(__dirname, "key.local.js"), "utf8");
    return local.match(/xai-[A-Za-z0-9_.-]+/)?.[0] || "";
  }catch{ return ""; }
}
const XAI_KEY = loadXaiKey();

// StepFun native API (OpenAI-compatible). Step 5 Preview is not on OpenRouter.
const STEPFUN_API_BASE = (process.env.STEPFUN_BASE_URL || "https://api.stepfun.ai/v1").replace(new RegExp("/+$"), "");
function loadStepfunKey(){
  if(process.env.STEPFUN_API_KEY) return process.env.STEPFUN_API_KEY.trim();
  try{
    const local = fs.readFileSync(path.join(__dirname, "key.local.js"), "utf8");
    return local.match(/STEPFUN_API_KEY\s*=\s*"([^"]+)"/)?.[1] || "";
  }catch{ return ""; }
}
const STEPFUN_KEY = loadStepfunKey();

// Google Gemini API (OpenAI-compatible surface). Gemini 4 Argon is not on
// OpenRouter; the roster's google-source specimens route natively here.
const GOOGLE_API_BASE = (process.env.GOOGLE_API_BASE || "https://generativelanguage.googleapis.com/v1beta/openai").replace(new RegExp("/+$"), "");
function loadGoogleKey(){
  if(process.env.GOOGLE_API_KEY) return process.env.GOOGLE_API_KEY.trim();
  try{
    const local = fs.readFileSync(path.join(__dirname, "key.local.js"), "utf8");
    return local.match(/GOOGLE_API_KEY\s*=\s*"([^"]+)"/)?.[1] || "";
  }catch{ return ""; }
}
const GOOGLE_KEY = loadGoogleKey();
function providerModelId(model, prov){
  const id = String(model.openrouter_id || "");
  if(prov.id === "xai") return id.replace(/^x-ai\//, "");
  if(prov.id === "stepfun") return id.replace(/^stepfun\//, "");
  if(prov.id === "google") return id.replace(/^google\//, "");
  return id;
}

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
  if(s === "zai")       return { id:"zai", label:"Z.ai Coding Plan", base:ZAI_API_BASE, key:ZAI_KEY, usage:true, thinking:null };
  if(s === "xai")       return { id:"xai", label:"xAI", base:XAI_API_BASE, key:XAI_KEY, usage:true, thinking:"xai" };
  if(s === "stepfun")   return { id:"stepfun", label:"StepFun", base:STEPFUN_API_BASE, key:STEPFUN_KEY, usage:true, thinking:null };
  // thinking:"xai" emits reasoning_effort with xhigh->high, which is exactly Google's dial (none|minimal|low|medium|high).
  if(s === "google")    return { id:"google", label:"Google AI", base:GOOGLE_API_BASE, key:GOOGLE_KEY, usage:true, thinking:"xai" };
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
const DEFAULT_MODEL_TAGS=["open","closed","frontier","local","auto"];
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

// Allocate row ids that are unique across EVERY machine sharing the canonical
// store. Local AUTOINCREMENT alone is per-database: two machines that both
// pulled the same state hand the same next id to different rows, and the
// id-keyed LWW sync then overwrites one side while orphaned rows (results,
// job_items) stay attached to the wrong identity — silently re-attributing a
// whole scored battery (this exact bug put GPT-6 Astra's scores on DeepSeek
// V4.1 Flash). Allocating above the highest id the canonical store has ever
// served makes that impossible outside a same-~20s simultaneous write window.
// SQLite bumps sqlite_sequence past an explicit id, so plain inserts stay
// safe too.
function syncedIdAllocator(table, store){
  // sqlite_sequence floors the local side: AUTOINCREMENT never decreases it,
  // so even a hard purge that removes the current MAX(id) row cannot make a
  // later allocation reuse an id that was already pushed to peers.
  const seq = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name=?").get(table)?.seq) || 0;
  const localMax = Number(db.prepare(`SELECT COALESCE(MAX(id),0) AS value FROM ${table}`).get().value) || 0;
  const remoteMax = sync?.enabled ? sync.remoteMaxId(store) : 0;
  let next = Math.max(seq, localMax, remoteMax);
  return ()=>++next;
}
function allocateModelId(){
  return syncedIdAllocator("models","models")();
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
  const aliases=new Map(Object.values(TEST_BY_ID).flatMap(test=>[[test.name,test.id],[test.shortName,test.id]]));
  for(const[name,id]of Object.entries({
    "Halo clone":"halo","XCOM clone":"xcom","3D-printable model":"print3d",
    "Fake-bug triage":"fake-bug"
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

// Supabase shared state: merge canonical remote rows into this local DB before
// any queue recovery runs.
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
// A paused peer owns no workers: never requeue another machine's shared run.
if(!PAUSE_QUEUE){
  db.exec("BEGIN IMMEDIATE");
  try{
    db.prepare("UPDATE job_items SET status='queued',error='Resuming after server restart',started=NULL WHERE status='running'").run();
    db.prepare("UPDATE results SET status='queued',error=NULL,started=NULL WHERE id IN (SELECT result_id FROM job_items WHERE status='queued')").run();
    db.prepare("UPDATE jobs SET status='queued',started=NULL,current_json=NULL,error=NULL WHERE status IN ('running','queued','cancelling') AND EXISTS (SELECT 1 FROM job_items WHERE job_items.job_id=jobs.id AND job_items.status='queued')").run();
    db.prepare("UPDATE results SET status='interrupted',error=COALESCE(error,'Run has no durable queue record') WHERE status IN ('queued','running') AND id NOT IN (SELECT result_id FROM job_items)").run();
    db.exec("COMMIT");
  }catch(error){ db.exec("ROLLBACK");throw error; }
}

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
const THREE_JS_MODULE_CDN=THREE_JS_CDN.replace(/build\/three\.min\.js$/i,"build/three.module.js");
// Artifact iframe only. Three.js CDN scripts, no network APIs.
const ARTIFACT_CSP=`default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: ${THREE_JS_CDN} ${THREE_JS_MODULE_CDN}; worker-src blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'`;
// V3 one-shot builds pick their own libraries, still with no network APIs and no remote images.
const ONESHOT_CDNS="https://cdn.jsdelivr.net https://unpkg.com https://esm.sh";
const ONESHOT_CSP=`default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data: ${ONESHOT_CDNS}; worker-src blob:; style-src 'unsafe-inline' ${ONESHOT_CDNS} https://fonts.googleapis.com; img-src data: blob:; media-src data: blob:; font-src data: https://fonts.gstatic.com; connect-src 'none'; base-uri 'none'; form-action 'none'`;
// Trusted /play shell. Must not inherit the artifact's connect-src 'none' or
// Cursor/Edge tooling (ws://localhost:3777) and WebGL compositing go black.
const PLAY_WRAPPER_CSP=`default-src 'none'; script-src 'unsafe-inline' blob: ${THREE_JS_CDN} ${THREE_JS_MODULE_CDN}; style-src 'unsafe-inline'; frame-src *; img-src data: blob:; worker-src blob:; connect-src *; base-uri 'none'`;
// Render pages are served from a local file server, so 'self' covers the model's own files.
const ONESHOT_RENDER_CSP=`default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: ${ONESHOT_CDNS}; worker-src blob:; style-src 'self' 'unsafe-inline' ${ONESHOT_CDNS} https://fonts.googleapis.com; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
// srcdoc inherits the wrapper's policy, so it has to allow what ONESHOT_CSP allows.
const ONESHOT_PLAY_WRAPPER_CSP=`default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data: ${ONESHOT_CDNS}; style-src 'unsafe-inline' ${ONESHOT_CDNS} https://fonts.googleapis.com; font-src data: https://fonts.gstatic.com; frame-src *; img-src data: blob:; media-src data: blob:; worker-src blob:; connect-src *; base-uri 'none'`;
// Diagnostic hook (keep literally in sync with `hook` in tester.html injectSandbox).
// On the standalone /play page it also renders a visible THREE \u2713/\u2717 status pill.
const ARTIFACT_DIAG_HOOK=`<script id="__pg_hook">(function(){var SELF=(window.top===window.self);function sink(t,m){var s=String(m);try{parent.postMessage({__pgArtifactError:true,type:t,msg:s},'*')}catch(e){}try{console.warn('[artifact]['+t+'] '+s)}catch(e){}}function threeStatus(ok,extra){if(!SELF)return;var d=document.getElementById('__pg_diag');if(!d){d=document.createElement('div');d.id='__pg_diag';d.style.cssText='position:fixed;top:12px;right:12px;z-index:2147483647;max-width:72vw;font:12px/1.4 system-ui,sans-serif;padding:9px 12px;border-radius:8px;pointer-events:none;white-space:pre-wrap;box-shadow:0 6px 24px rgba(0,0,0,.5)';(document.body||document.documentElement).appendChild(d);}if(ok){d.style.background='rgba(10,30,18,.95)';d.style.color='#9fffb6';d.style.border='1px solid rgba(120,255,160,.5)';d.textContent='THREE \u2713 loaded '+(extra||'');setTimeout(function(){if(d){d.style.transition='opacity .8s';d.style.opacity='0';setTimeout(function(){if(d&&d.parentNode)d.parentNode.removeChild(d)},900)}},3500);}else{d.style.background='rgba(30,12,16,.96)';d.style.color='#ffb4b4';d.style.border='1px solid rgba(255,120,120,.55)';d.textContent='THREE \u2717 '+(extra||'');}}window.addEventListener('error',function(e){var tg=e.target;if(tg&&tg.nodeType===1&&tg.tagName==='SCRIPT'&&tg.src){sink('script','External script failed to load: '+tg.src);return}sink('error',(e.message||'error')+' line '+(e.lineno||'?'))},true);window.addEventListener('unhandledrejection',function(e){sink('promise',(e.reason&&(e.reason.message||e.reason))||String(e.reason))});window.addEventListener('securitypolicyviolation',function(e){sink('csp','CSP '+e.violatedDirective+' blocked '+(e.blockedURI||'a resource')+(e.lineNumber?(' (line '+e.lineNumber+')'):''))});var ce=console.error;console.error=function(){sink('console',Array.prototype.join.call(arguments,' '));if(ce)return ce.apply(console,arguments)};window.addEventListener('load',function(){var tag=null,sc=document.scripts||[];for(var i=0;i<sc.length;i++){var u=(sc[i].src||'').toLowerCase();if(u.indexOf('three')>-1&&u.indexOf('.js')>-1){tag=sc[i].src;break}}if(!tag)return;if(typeof window.THREE==='undefined'){sink('threejs','THREE did not load. '+tag+' was blocked (ad/privacy blocker or CSP) or the network request failed; window.THREE is undefined.');threeStatus(false,'did not load. The Three.js script was blocked (ad/privacy blocker or CSP) or the request failed. Disable blockers for localhost and reload.')}else{threeStatus(true,'(r'+(window.THREE.REVISION||'?')+')')}});})();<\/script>`;
// Playback-only lift for Diablo clones. The prompt used to say "dark/gloomy/fog"
// with no lighting floor, so every model crushed the crypt. This does not change
// stored artifacts or scores; it only makes existing runs camera-readable.
const DIABLO_PLAY_EXPOSE=`<style id="__pg_diablo_expose">html,body{background:#241c16!important}canvas{filter:brightness(1.55) contrast(1.08) saturate(1.08)!important}#vignette,.vignette,[id*="vignette" i]{box-shadow:none!important;opacity:0!important;background:transparent!important}</style>`;
const XCOM_PLAY_EXPOSE=`<style id="__pg_xcom_expose">html,body{background:#0c1822!important}#vignette,.vignette,[id*="vignette" i]{opacity:.4!important}#stage{z-index:0}#squadPanel,#firePanel,.panel{z-index:30!important;pointer-events:auto!important}#topbar,#sweep,#vignette,#scan,#turnTint,#popups,#log,#hint{pointer-events:none!important}</style>`;
// Playback-only. Fullscreen canvas + setPointerCapture inside an opaque sandbox
// swallows pointerup, so tile clicks and HUD die after the first press.
const XCOM_INPUT_PATCH=`<script id="__pg_xcom_input">(function(){var p=Element.prototype;if(p.__pgCap)return;p.setPointerCapture=function(){};p.releasePointerCapture=function(){};p.__pgCap=1})();<\/script>`;
function pinThreePlayback(html){
  return String(html||"").replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/three@[^/]+/gi,"https://cdn.jsdelivr.net/npm/three@0.160.0");
}
function salvageXcomClicks(html){
  // Playback-only. Qwen (and similar) raycast the soldier hitbox before amber
  // tiles, so the obvious move squares around Hale eat clicks and do nothing.
  // Left-drag also treated a 5px jitter as orbit, which skipped the pick.
  // Worse: the Dijkstra parent map can contain a 2-node cycle, so walking it
  // in pathTo spins forever and freezes the tab on the first tile click.
  return String(html||"")
    .replace(
      /while\(k\)\{(var p=k\.split\(','\)\.map\(Number\);out\.unshift\(\{x:p\[0\],y:p\[1\]\}\);k=reach\.par\.get\(k\))\}/g,
      "var _pgSeen={};while(k&&!_pgSeen[k]){_pgSeen[k]=1;$1}"
    )
    .replace(
      /if\(uHits\.length\)return\{unit:uHits\[0\]\.object\.userData\.unit\};/g,
      "var _pgU=null;for(var _pgi=0;_pgi<uHits.length;_pgi++){var _uu=uHits[_pgi].object.userData.unit;if(_uu&&_uu.team==='enemy'){_pgU=_uu;break}}if(_pgU)return{unit:_pgU};"
    )
    .replace(
      /dom\.addEventListener\('pointerdown',function\(e\)\{down=\{x:e\.clientX,y:e\.clientY\};dragged=false;dom\.setPointerCapture\(e\.pointerId\)\}\);/g,
      "dom.addEventListener('pointerdown',function(e){if(e.button===0){down=null;dragged=false;return}down={x:e.clientX,y:e.clientY};dragged=false});"
    )
    .replace(/Math\.abs\(dx\)\s*\+\s*Math\.abs\(dy\)\s*>\s*\d+/g,"Math.abs(dx)+Math.abs(dy)>24");
}
const DIABLO_RENDERER_PATCH=`<script id="__pg_diablo_r">(function(){if(!window.THREE||THREE.WebGLRenderer&&THREE.WebGLRenderer.__pg)return;var O=THREE.WebGLRenderer;function W(p){var r=new O(p);try{r.toneMappingExposure=Math.max(Number(r.toneMappingExposure)||1,2.4)}catch(e){}return r}W.prototype=O.prototype;W.__pg=1;THREE.WebGLRenderer=W;if(THREE.FogExp2&&!THREE.FogExp2.__pg){var FE=THREE.FogExp2;function F(c,d){return new FE(c,Math.min(Number(d)||0.01,0.014))}F.prototype=FE.prototype;F.__pg=1;THREE.FogExp2=F}if(THREE.Scene&&!THREE.Scene.__pg){var OS=THREE.Scene;function S(){var s=new OS();try{s.add(new THREE.HemisphereLight(0xffe0b0,0x2a1810,0.85));s.add(new THREE.AmbientLight(0xffc8a0,0.4))}catch(e){}return s}S.prototype=OS.prototype;S.__pg=1;THREE.Scene=S}})();<\/script>`;
function escapeRegExp(value){
  return String(value).replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
}
function hoistEarlyDomLookups(html){
  // Playback-only. Models often `var overlay=getElementById(...)` AFTER they
  // already wired overlay.addEventListener / overlay.classList in the same
  // script. `var` is undefined until that line, so boot throws and Click to
  // Deploy never hides the start gate. Stored artifacts stay untouched.
  // var-only on purpose: var is function-scoped and duplicate var declarations
  // are legal, so this regex surgery cannot create the redeclaration or
  // block-scoping hazards that moving let/const would. It only ever fires on
  // scripts that already crash boot, so the fallback stays a dead artifact.
  return String(html||"").replace(/<script(\b(?![^>]*\bsrc\b)[^>]*)>([\s\S]*?)<\/script>/gi,(full,attrs,body)=>{
    const declRe=/\bvar\s+(?:[A-Za-z_$][\w$]*\s*=\s*document\.getElementById\(\s*(['"])[^'"]+\1\s*\)(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*,\s*)*[A-Za-z_$][\w$]*\s*=\s*document\.getElementById\(\s*(['"])[^'"]+\2\s*\)(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*;/g;
    const found=[];
    let match;
    while((match=declRe.exec(body))){
      const names=[...match[0].matchAll(/([A-Za-z_$][\w$]*)\s*=\s*document\.getElementById/g)].map(item=>item[1]);
      if(!names.length)continue;
      const before=body.slice(0,match.index);
      const useRe=new RegExp(`\\b(?:${names.map(escapeRegExp).join("|")})\\b`);
      if(!useRe.test(before))continue;
      found.push(match[0]);
    }
    if(!found.length)return full;
    let next=body;
    for(const decl of found) next=next.replace(decl,"");
    const chunk=found.join("\n");
    const boot=next.match(/function\s+boot\s*\(\s*\)\s*\{(?:\s*["']use strict["']\s*;)?/);
    if(boot){
      const at=boot.index+boot[0].length;
      next=`${next.slice(0,at)}\n${chunk}\n${next.slice(at)}`;
    }else{
      next=next.replace(/^(\s*(?:["']use strict["']\s*;)?)/,`$1\n${chunk}\n`);
    }
    return `<script${attrs}>${next}</script>`;
  });
}
function sanitizeThreePlayback(html){
  // Playback-only syntax salvage for unambiguous model typos. Stored artifacts
  // and scores stay untouched; this only saves already-paid browser playback.
  return hoistEarlyDomLookups(String(html||"")
    .replace(/0x[0-9a-fA-F]*[g-zG-Z_$\u00C0-\uFFFF][\w$\u00C0-\uFFFF]*\s*:\s*\d+(?=\s*[,}])/g,"0x000000")
    .replace(/0x[0-9a-fA-F]*[g-zG-Z_$\u00C0-\uFFFF][\w$\u00C0-\uFFFF]*/g,"0x000000")
    .replace(/\bx\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g,"x:$1,z:$2,")
    // Generated taxi code added an undefined `c` immediately before adding the
    // intended cab mesh. Collapse that duplicate add instead of crashing boot.
    .replace(/\bg\.add\(b\s*,\s*c\)\s*;\s*g\.add\(b\s*,\s*cb\)\s*;/g,"g.add(b,cb);"));
}
function sanitizeDiabloPlayback(html){
  return sanitizeThreePlayback(html)
    // MeshBasicMaterial has color but no emissive. Preserve intended hit flashes
    // without mutating Three.js material classes (which breaks shader uniforms).
    // The member chain includes bracket indexing: without it, `e.mats[k].m.emissive.setHex`
    // matches from `m` and emits `e.mats[k].(m.emissive||m.color).setHex` — a `(` after a
    // `.` is a SyntaxError that kills the whole game script and blanks the canvas.
    .replace(/\b([A-Za-z_$][\w$]*(?:(?:\.[A-Za-z_$][\w$]*)|(?:\[[^\]\n]+\]))*)\.emissive\.(getHex|setHex|lerp)\b/g,"($1.emissive||$1.color).$2");
}
const THREE_JS_TESTS=new Set(["halo","xcom","diablo","drone-nyc"]);
// Playback-only. Three.js Object3D.position/rotation/scale are getter-only Vector3s.
// Models often Object.assign(mesh,{position:vec}) which TypeErrors and blacks the scene.
const THREE_OBJECT3D_ASSIGN_PATCH=`<script id="__pg_three_assign">(function(){if(Object.assign.__pg)return;var OA=Object.assign;function assign(t){if(t&&t.isObject3D){for(var i=1;i<arguments.length;i++){var src=arguments[i];if(!src)continue;var keys=Object.keys(src);for(var k=0;k<keys.length;k++){var key=keys[k],val=src[key],cur=t[key];if((key==="position"||key==="rotation"||key==="scale"||key==="quaternion"||key==="up")&&cur&&val&&typeof cur.copy==="function")cur.copy(val);else try{t[key]=val}catch(e){}}}return t}return OA.apply(this,arguments)}assign.__pg=1;Object.assign=assign;var OM=window.THREE&&THREE.Mesh;if(OM&&!OM.__pgSafe){function M(g,m){var valid=Array.isArray(m)?m.every(function(x){return x&&x.isMaterial}):m&&m.isMaterial;if(!valid)m=new THREE.MeshBasicMaterial({color:0x777777});return Reflect.construct(OM,[g,m],new.target||M)}Object.setPrototypeOf(M,OM);M.prototype=OM.prototype;M.__pgSafe=1;THREE.Mesh=M}})();<\/script>`;
// Playback-only speed assist for archived slow drones. New preflight-passing
// artifacts start at honest 1x; old/unverified artifacts start at 2.5x and expose
// a visible toggle so recording can be fast without silently changing the score.
function droneClockPatch(defaultSpeed=1){
  const speed=defaultSpeed>1?2.5:1;
  return `<script id="__pg_drone_speed">(function(){if(!window.THREE||!THREE.Clock||THREE.Clock.prototype.__pgSpeed)return;var gd=THREE.Clock.prototype.getDelta;window.__pgDroneSpeed=${speed};THREE.Clock.prototype.getDelta=function(){return Math.min(gd.call(this)*(Number(window.__pgDroneSpeed)||1),0.12)};THREE.Clock.prototype.__pgSpeed=1;window.__pgToggleDroneSpeed=function(btn){window.__pgDroneSpeed=window.__pgDroneSpeed>1?1:2.5;if(btn)btn.textContent='PLAYBACK '+window.__pgDroneSpeed+'×'}})();<\/script>`;
}
// Playback-only. Heavy cities often clamp Clock.getDelta() to 0.05, which makes
// honest 50 m/s boost look like ~25 m/s in slow headless Chrome and blocks filming.
function liftDroneDtClamp(html){
  return String(html||"")
    .replace(/Math\.min\(\s*([A-Za-z_$][\w$]*\.getDelta\(\))\s*,\s*0\.0[2-9]\d*\s*\)/g,"$1")
    .replace(/Math\.min\(\s*0\.0[2-9]\d*\s*,\s*([A-Za-z_$][\w$]*\.getDelta\(\))\s*\)/g,"$1");
}
function playbackGuide(testId,droneSpeed=1){
  const controls=testId==="diablo"
    ? "WASD / click move · LMB basic · 1–4 skills · Space evade · Q potion"
    : testId==="drone-nyc"
      ? "Click scene · mouse look · WASD fly · E up · Q down · Shift boost · Esc release"
    : testId==="xcom"
      ? "Left-click amber tiles to move · click hostiles to shoot · right-drag to orbit · Space end turn"
      : "";
  if(!controls)return "";
  const speed=testId==="drone-nyc"?`<button onclick="__pgToggleDroneSpeed(this)" style="pointer-events:auto;margin-top:7px;border:1px solid rgba(255,255,255,.3);border-radius:6px;background:#151820;color:#bde8ff;padding:4px 7px;font:700 10px system-ui;cursor:pointer">PLAYBACK ${droneSpeed>1?"2.5":"1"}×</button>`:"";
  return `<div id="__pg_controls" style="position:fixed;top:58px;right:12px;z-index:2147483646;max-width:330px;background:rgba(10,11,15,.82);color:#f2efe8;border:1px solid rgba(255,255,255,.16);border-radius:8px;padding:8px 10px;font:11px/1.45 system-ui,sans-serif;box-shadow:0 5px 20px rgba(0,0,0,.35);pointer-events:none"><b style="display:block;color:#9fa8b8;font-size:9px;letter-spacing:.12em">PLAYBACK GUIDE · PROMPT CONTROLS</b>${controls}${speed}</div>`;
}
function insertAfterThreeScript(html,snippet){
  if(/<script[^>]+three[^>]*><\/script>/i.test(html)) return html.replace(/<script[^>]+three[^>]*><\/script>/i,m=>m+snippet);
  return html.replace(/<\/head>/i,snippet+"</head>");
}
function withDiabloPlayExpose(html){
  html=sanitizeDiabloPlayback(html);
  html=html.replace(/<head[^>]*>/i,match=>match+DIABLO_PLAY_EXPOSE);
  return insertAfterThreeScript(html,DIABLO_RENDERER_PATCH);
}
function playableHtmlDocument(raw,testId,{droneSpeed=1}={}){
  let html=cleanHtmlArtifact(raw);
  if(!html){
    const error=new Error("This result has no HTML artifact to play");
    error.status=409;
    throw error;
  }
  const oneShot=TEST_BY_ID[testId]?.tier==="oneshot";
  const cspMeta=`<meta http-equiv="Content-Security-Policy" content="${oneShot?ONESHOT_CSP:ARTIFACT_CSP}">`;
  const bannerHint=testId==="xcom"?" · left-click amber tiles / hostiles · right-drag orbits"
    :testId==="diablo"?" · click to move and attack"
    :(testId==="halo"||testId==="drone-nyc")?" · click the page to capture mouse"
    :"";
  const banner=`<div id="__pg_play_banner" style="position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;background:rgba(16,16,20,.92);color:#f2efe8;border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:8px 14px;font:12px/1.2 system-ui,sans-serif;pointer-events:none;opacity:.92">Playing generated artifact${bannerHint}</div><script>setTimeout(function(){var b=document.getElementById('__pg_play_banner');if(b)b.remove()},4500)<\/script>`;
  if(/<head[^>]*>/i.test(html))html=html.replace(/<head[^>]*>/i,match=>match+cspMeta+ARTIFACT_DIAG_HOOK);
  else if(/<html[^>]*>/i.test(html))html=html.replace(/<html[^>]*>/i,match=>match+`<head>${cspMeta}${ARTIFACT_DIAG_HOOK}</head>`);
  else html=`<!DOCTYPE html><html><head>${cspMeta}${ARTIFACT_DIAG_HOOK}<meta charset="utf-8"></head><body>${html}</body></html>`;
  if(THREE_JS_TESTS.has(testId)){
    html=pinThreePlayback(html);
    html=sanitizeThreePlayback(html);
    html=insertAfterThreeScript(html,THREE_OBJECT3D_ASSIGN_PATCH);
  }
  if(testId==="xcom"){
    html=salvageXcomClicks(html);
    html=html.replace(/<head[^>]*>/i,match=>match+XCOM_PLAY_EXPOSE);
    html=insertAfterThreeScript(html,XCOM_INPUT_PATCH);
  }
  if(testId==="drone-nyc"){
    html=liftDroneDtClamp(html);
    html=insertAfterThreeScript(html,droneClockPatch(droneSpeed));
  }
  if(testId==="diablo") html=withDiabloPlayExpose(html);
  const playbackChrome=banner+playbackGuide(testId,droneSpeed);
  if(/<body[^>]*>/i.test(html))html=html.replace(/<body[^>]*>/i,match=>match+playbackChrome);
  else html+=playbackChrome;
  return html;
}
function standalonePlayerDocument(artifact,title="Generated benchmark artifact",{allowDownloads=false}={}){
  const srcdoc=String(artifact||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${String(title).replace(/[<>&]/g,"")}</title><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#09090c}iframe{display:block;width:100%;height:100%;border:0;background:#09090c}</style></head><body><iframe id="artifact" title="${String(title).replace(/["<>&]/g,"")}" sandbox="allow-scripts allow-pointer-lock${allowDownloads?" allow-downloads":""}" allow="fullscreen" referrerpolicy="no-referrer" srcdoc="${srcdoc}"></iframe></body></html>`;
}

const activeArtifactSmokeChildren=new Set();
const artifactPreflightCache=new Map();
const ARTIFACT_PREFLIGHT_CACHE_MS=10*60_000;
function artifactPreflightSummary(report){
  return (report?.failures||[]).map(item=>`${item.code}: ${item.detail}`).join(" | ").slice(0,1600);
}
async function runArtifactPreflight(output,testId,signal){
  if(!ARTIFACT_PREFLIGHT_ENABLED||!VIDEO_PREFLIGHT_TESTS.has(testId))return{available:false,ok:true,skipped:true,failures:[]};
  if(signal?.aborted){const error=new Error("Artifact preflight cancelled");error.name="AbortError";throw error}
  const cleaned=cleanHtmlArtifact(output);
  const cacheKey=`${testId}:${createHash("sha256").update(cleaned).digest("hex")}`;
  const cached=artifactPreflightCache.get(cacheKey);
  if(cached&&Date.now()-cached.at<ARTIFACT_PREFLIGHT_CACHE_MS)return cached.report;
  if(cached)artifactPreflightCache.delete(cacheKey);
  const directory=fs.mkdtempSync(path.join(tmpdir(),"model-proving-ground-smoke-"));
  const input=path.join(directory,"artifact.html");
  fs.writeFileSync(input,cleaned,"utf8");
  return new Promise((resolve,reject)=>{
    let child,stdout="",stderr="",settled=false,timer,stopping=false;
    const finish=(report,error=null)=>{
      if(settled)return;settled=true;clearTimeout(timer);
      signal?.removeEventListener("abort",onAbort);if(child)activeArtifactSmokeChildren.delete(child);
      try{fs.rmSync(directory,{recursive:true,force:true,maxRetries:3,retryDelay:100})}catch{}
      if(error)reject(error);else{
        if(report?.available){artifactPreflightCache.set(cacheKey,{at:Date.now(),report});if(artifactPreflightCache.size>100)artifactPreflightCache.delete(artifactPreflightCache.keys().next().value)}
        resolve(report);
      }
    };
    const stop=async(reason,aborted=false)=>{
      if(settled||stopping)return;stopping=true;
      if(child)await terminateProcessTree(child);
      if(aborted){const error=new Error(reason);error.name="AbortError";finish(null,error);return}
      finish({available:false,ok:false,infrastructureError:reason,failures:[{code:"preflight_unavailable",detail:reason}]});
    };
    const onAbort=()=>void stop("Artifact preflight cancelled",true);
    try{
      child=spawn(process.execPath,[path.join(__dirname,"scripts","artifact-smoke.mjs"),"--file",input,"--test",testId],{
        cwd:__dirname,stdio:["ignore","pipe","pipe"],windowsHide:true,detached:process.platform!=="win32"
      });
    }catch(error){finish({available:false,ok:false,infrastructureError:error.message,failures:[{code:"preflight_unavailable",detail:error.message}]});return}
    activeArtifactSmokeChildren.add(child);
    signal?.addEventListener("abort",onAbort,{once:true});
    if(signal?.aborted){onAbort();return}
    child.stdout.on("data",chunk=>{stdout=(stdout+chunk.toString()).slice(-256_000)});
    child.stderr.on("data",chunk=>{stderr=(stderr+chunk.toString()).slice(-32_000)});
    child.on("error",error=>finish({available:false,ok:false,infrastructureError:error.message,failures:[{code:"preflight_unavailable",detail:error.message}]}));
    child.on("close",()=>{
      if(stopping)return;
      const marker=stdout.match(/PG_ARTIFACT_SMOKE:(\{.*\})/s);
      if(!marker){finish({available:false,ok:false,infrastructureError:(stderr||stdout||"Artifact preflight returned no result").slice(-1200),failures:[{code:"preflight_unavailable",detail:(stderr||"No smoke result").slice(-500)}]});return}
      try{finish({available:true,...JSON.parse(marker[1])})}
      catch(error){finish({available:false,ok:false,infrastructureError:error.message,failures:[{code:"preflight_unavailable",detail:error.message}]})}
    });
    timer=setTimeout(()=>void stop(`Artifact preflight timed out after ${Math.round(ARTIFACT_PREFLIGHT_TIMEOUT_MS/1000)}s`),ARTIFACT_PREFLIGHT_TIMEOUT_MS);
  });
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
  "google/gemini-4-argon": { prompt:2.00, completion:10.00 },
  "google/gemini-3.5-flash-lite": { prompt:0.30, completion:2.50 },
  "google/gemini-3.1-pro-preview": { prompt:2.00, completion:12.00 },
  "google/gemini-3-flash-preview": { prompt:0.50, completion:3.00 },
  // xAI
  "x-ai/grok-4.5": { prompt:2.00, completion:6.00 },
  // Moonshot Kimi (platform.kimi.ai list)
  "moonshotai/kimi-k3.1-pro": { prompt:2.00, completion:10.00 },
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
  if(raw==="kimi-k3.1-pro" || raw.startsWith("manual/kimi-k3.1-pro")) return "moonshotai/kimi-k3.1-pro";
  if(raw==="qwen3.8-max-preview" || raw.startsWith("qwen/qwen3.8-max")) return "qwen3.8-max-preview";
  return null;
}
function listPriceFor(id){
  const raw=String(id||"").trim();
  if(raw.endsWith(":free")) return { prompt:0, completion:0 };
  const key=listPriceKeyFor(raw);
  return key ? LIST_PRICE_PER_M[key] : null;
}
// One catalog fetch at a time: the 1-minute roster sync, the modal's fresh
// reload and the pricing preload can all land together.
let catalogFetchInFlight=null;
async function fetchCatalog({force=false}={}){
  if(!force && Date.now()-catalogCache.at < 5*60_000 && catalogCache.models.length) return catalogCache.models;
  if(catalogFetchInFlight) return catalogFetchInFlight;
  catalogFetchInFlight=(async()=>{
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
      createdAt:Number.isFinite(Number(model.created)) ? Number(model.created) * 1000 : null,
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
  })().finally(()=>{ catalogFetchInFlight=null; });
  return catalogFetchInFlight;
}

// --- Roster auto-sync (opt-in) --------------------------------------------
// The roster is Matt's curated sidebar: models only land there when he pins
// them from the picker, which always refetches the live OpenRouter catalog
// fresh. Auto-rostering every new release flooded the sidebar with models he
// will never test, so it is OFF unless PG_CATALOG_SYNC=1. When enabled, the
// FIRST sync only records a baseline of the catalog as it stands (nothing
// floods in retroactively); every sync after that adds whatever newly
// appeared, newest release at the top, polling every minute by default.
const CATALOG_SYNC_ENABLED = process.env.PG_CATALOG_SYNC === "1";
const CATALOG_SYNC_MINUTES = Math.max(1, Number(process.env.PG_CATALOG_SYNC_MINUTES) || 1);
const CATALOG_KNOWN_KEY = "catalog_known_ids";
const CATALOG_BASELINE_KEY = "catalog_baseline_at";
const CATALOG_LAST_SYNC_KEY = "catalog_last_sync";
// Auto-additions are queued here until a browser has actually told Matt about
// them, so a later no-op sync can never swallow the announcement.
const CATALOG_PENDING_KEY = "catalog_pending_adds";
// A real catalog has hundreds of text models. Anything near-empty is a provider
// glitch or a schema change, and treating it as truth would either record a
// useless baseline or make the next healthy check roster the whole catalog.
const CATALOG_MIN_MODELS = 25;
function readStudioMeta(key, fallback=null){
  try{
    const row=db.prepare("SELECT value FROM studio_meta WHERE key=?").get(key);
    return row ? row.value : fallback;
  }catch{ return fallback; }
}
function writeStudioMeta(key,value){
  db.prepare("INSERT INTO studio_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key,String(value));
}
function readJsonMeta(key,fallback){
  try{
    const parsed=JSON.parse(readStudioMeta(key,"") || "null");
    return parsed ?? fallback;
  }catch{ return fallback; }
}
// OpenRouter variant ids (:free, :extended, :nitro, :online) and router
// meta-models are not distinct releases, so the roster never auto-pins them.
function isCatalogJunkId(id){
  const raw=String(id||"").trim();
  if(!raw) return true;
  if(raw.includes(":")) return true;
  if(/^(openrouter|system|auto)\//i.test(raw)) return true;
  return false;
}
function catalogSyncSnapshot(){
  const lastSync=readJsonMeta(CATALOG_LAST_SYNC_KEY,null);
  const pendingAdds=readJsonMeta(CATALOG_PENDING_KEY,[]);
  // Auto-added specimens carry the "auto" tag, so Matt can always see which
  // models put themselves on the roster long after the toast faded.
  let autoAdded=0;
  try{ autoAdded=Number(db.prepare(`SELECT COUNT(*) AS count FROM models WHERE archived=0 AND tags_json LIKE '%"auto"%'`).get().count)||0; }catch{}
  return {
    enabled:CATALOG_SYNC_ENABLED,
    intervalMinutes:CATALOG_SYNC_MINUTES,
    baselineAt:Number(readStudioMeta(CATALOG_BASELINE_KEY,0)) || null,
    lastSync,
    pendingAdds,
    autoAdded
  };
}
function queueCatalogAddsForAnnouncement(added,reason){
  if(!added.length) return;
  const cutoff=Date.now()-30*24*60*60_000;
  const entries=readJsonMeta(CATALOG_PENDING_KEY,[])
    .filter(entry=>entry&&Number(entry.at)>cutoff)
    .slice(-9);
  entries.push({ at:Date.now(), reason, models:added.map(item=>({ openrouter_id:item.openrouter_id, display_name:item.display_name })) });
  writeStudioMeta(CATALOG_PENDING_KEY,JSON.stringify(entries));
}
// One sync at a time: the boot timer, the interval and the modal's button can all
// land together, and two runners would both see the same model as new.
let catalogSyncInFlight=null;
function syncCatalogToRoster({reason="scheduled"}={}){
  if(catalogSyncInFlight) return catalogSyncInFlight;
  catalogSyncInFlight=(async()=>{
  // The OpenRouter catalog is public, so a missing key does not block the roster sync.
  // Always fetch fresh: the 5-minute cache would defeat the 1-minute interval.
  const models=await fetchCatalog({ force:true });
  if(models.length<CATALOG_MIN_MODELS) throw new Error(`OpenRouter catalog looked empty (${models.length} text models) - leaving the roster untouched`);
  const currentIds=models.map(model=>model.id);
  // Roster rows already in the DB (including archived ones) are never re-added,
  // so removing a specimen from the roster sticks.
  const knownInDb=db.prepare("SELECT openrouter_id FROM models").all().map(row=>String(row.openrouter_id||""));
  if(!readStudioMeta(CATALOG_BASELINE_KEY)){
    writeStudioMeta(CATALOG_KNOWN_KEY,JSON.stringify([...new Set([...currentIds,...knownInDb])]));
    writeStudioMeta(CATALOG_BASELINE_KEY,String(Date.now()));
    const summary={ at:Date.now(), reason, baseline:true, added:[], catalogSize:currentIds.length };
    writeStudioMeta(CATALOG_LAST_SYNC_KEY,JSON.stringify(summary));
    console.log(`  Catalog sync: baseline recorded (${currentIds.length} live models). New releases will roster themselves from here.`);
    return { ok:true, ...summary };
  }
  const known=new Set(readJsonMeta(CATALOG_KNOWN_KEY,[]).map(String));
  const present=new Set([...known,...knownInDb]);
  const fresh=models
    .filter(model=>!present.has(model.id) && !isCatalogJunkId(model.id))
    .sort((a,b)=>(a.createdAt||0)-(b.createdAt||0));
  // A model that briefly vanishes from the catalog must not lose its "known"
  // status, or it would be rostered again out of nowhere when it comes back.
  const nextKnown=new Set([...known,...currentIds,...knownInDb]);
  const added=[];
  let floorOrder=Number(db.prepare("SELECT COALESCE(MIN(sort_order),0) AS value FROM models").get().value)||0;
  db.exec("BEGIN IMMEDIATE");
  try{
    for(const model of fresh){
      const displayName=String(model.name||model.id).slice(0,100);
      const provider=String(model.provider||"openrouter").slice(0,60);
      // Same default the manual pin path uses: a model that can think starts at max.
      const reasoningLevel=(model.supportedParameters||[]).includes("reasoning") ? "max" : null;
      const count=Number(db.prepare("SELECT COUNT(*) AS count FROM models").get().count)||0;
      floorOrder-=1;
      const info=db.prepare("INSERT INTO models(id,openrouter_id,display_name,provider,source,color,created,sort_order,reasoning_level,tags_json) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(openrouter_id) DO NOTHING")
        .run(allocateModelId(),model.id,displayName,provider,"openrouter",COLORS[count%COLORS.length],Number(model.createdAt)||Date.now(),floorOrder,reasoningLevel,JSON.stringify(["auto"]));
      nextKnown.add(model.id);
      if(!info.changes) continue;
      added.push({ id:Number(info.lastInsertRowid), openrouter_id:model.id, display_name:displayName, provider });
    }
    const summary={ at:Date.now(), reason, baseline:false, added, catalogSize:currentIds.length };
    if(added.length){
      // Existing databases only seed the default vocabulary once, so the filter
      // chip and the tag editor need the tag added explicitly.
      try{ ensureTagsInVocabulary(["auto"]); }catch(error){ console.warn("  Catalog sync: could not add the auto tag to the vocabulary:",error?.message||error); }
    }
    writeStudioMeta(CATALOG_KNOWN_KEY,JSON.stringify([...nextKnown]));
    writeStudioMeta(CATALOG_LAST_SYNC_KEY,JSON.stringify(summary));
    queueCatalogAddsForAnnouncement(added,reason);
    db.exec("COMMIT");
    if(added.length) console.log(`  Catalog sync: added ${added.length} new model(s): ${added.map(item=>item.openrouter_id).join(", ")}`);
    return { ok:true, ...summary };
  }catch(error){
    try{ db.exec("ROLLBACK"); }catch{}
    throw error;
  }
  })().finally(()=>{ catalogSyncInFlight=null; });
  return catalogSyncInFlight;
}
let catalogSyncTimer=null;
function startCatalogSync(){
  if(!CATALOG_SYNC_ENABLED) return;
  const run=reason=>syncCatalogToRoster({reason}).catch(error=>console.warn("  Catalog sync failed:",error?.message||error));
  setTimeout(()=>run("boot"),8_000).unref?.();
  catalogSyncTimer=setInterval(()=>run("interval"),CATALOG_SYNC_MINUTES*60_000);
  catalogSyncTimer.unref?.();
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
const VALID_REASONING_LEVELS=new Set(["none","minimal","low","medium","high","xhigh","max"]);
function normalizeReasoningLevel(level){
  if(level==null||level==="") return null;
  const value=String(level).trim().toLowerCase();
  return VALID_REASONING_LEVELS.has(value)?value:null;
}
function createPersistedJob(models,tests,reasoningOverride=undefined){
  const id=randomUUID(),created=Date.now(),items=[];
  // undefined = use each model's current setting. null/valid string = pin this job to that effort.
  const forcedReasoning=reasoningOverride===undefined?undefined:normalizeReasoningLevel(reasoningOverride);
  db.exec("BEGIN IMMEDIATE");
  try{
    const total=models.length*tests.length;
    db.prepare("INSERT INTO jobs(id,status,created,total,done,failed) VALUES(?,?,?,?,0,0)").run(id,"queued",created,total);
    const nextResultId=syncedIdAllocator("results","results");
    const nextJobItemId=syncedIdAllocator("job_items","job_items");
    let position=0;
    for(const model of models){
      const reasoningLevel=forcedReasoning!==undefined?forcedReasoning:(model.reasoning_level||null);
      const runModel={ ...model, reasoning_level:reasoningLevel };
      for(const test of tests){
        const info=db.prepare(`INSERT INTO results(
          id,model,test,score,corr,qual,date,notes,type,output,created,
          test_id,model_id,status,correctness,quality,scored,batch_id,benchmark_version,run_index,run_total,reasoning_level
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          nextResultId(),model.display_name,test.name,"","","",dateStamp(created),"",test.outputType,"",created,
          test.id,model.id,"queued",null,null,0,id,BENCHMARK_VERSION,1,1,reasoningLevel
        );
        const resultId=Number(info.lastInsertRowid);
        db.prepare("INSERT INTO job_items(id,job_id,result_id,model_id,test_id,position,status) VALUES(?,?,?,?,?,?,'queued')")
          .run(nextJobItemId(),id,resultId,model.id,test.id,position++);
        items.push({ model:runModel,test,resultId,runIndex:1,runTotal:1,status:"queued",error:null,started:null,completed:null });
      }
    }
    db.exec("COMMIT");
  }catch(error){db.exec("ROLLBACK");throw error;}
  return{id,status:"queued",created,started:null,completed:null,done:0,failed:0,current:null,error:null,cancelRequested:false,items};
}

if(!PAUSE_QUEUE)for(const row of db.prepare("SELECT id FROM jobs WHERE status='queued' ORDER BY created,id").all()){
  const job=loadPersistedJob(row.id);
  if(job){jobs.set(job.id,job);jobQueue.push(job);}
}

function expandedCompletionBudget(testMaxTokens, usage={}, currentMaxTokens){
  const used=Number(usage.completion_tokens||currentMaxTokens||testMaxTokens)||testMaxTokens;
  const reasoningTok=Number(usage.completion_tokens_details?.reasoning_tokens||0);
  // Never lower thinking. Only grow the shared completion budget so full reasoning still has room to finish the answer.
  const needed=Math.max(currentMaxTokens*2, used+Math.max(testMaxTokens,16_000), reasoningTok+testMaxTokens);
  return Math.min(Math.max(needed, currentMaxTokens+1), 200_000);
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
function finalizeSimpleOutput(content, reasoningText, test, finishReason=null, allowLengthSalvage=true){
  if(String(content||"").trim()) return { output:content, salvagedFromReasoning:false };
  if(test.outputType==="text"){
    const writeup=String(reasoningText||"").trim();
    if(writeup && finishReason && finishReason!=="length"){
      return { output:writeup, salvagedFromReasoning:true };
    }
    return { output:"", salvagedFromReasoning:false };
  }
  // A length-truncated thinking dump is not a graded answer. Hold salvage back on the
  // first attempt so the caller can expand the completion budget and give the model a
  // real chance to deliver; salvage stays available as a last resort on the final pass.
  if(finishReason==="length" && !allowLengthSalvage) return { output:"", salvagedFromReasoning:false };
  const salvaged=salvageOutputFromReasoning(reasoningText, test);
  if(salvaged.trim()) return { output:salvaged, salvagedFromReasoning:true };
  return { output:"", salvagedFromReasoning:false };
}

function partialArtifactWorthKeeping(output,test,{continuation=false}={}){
  const text=String(output||"").trim();
  if(!text)return false;
  if(continuation)return true;
  if(test.outputType==="html")return/^(?:```(?:html)?\s*)?(?:<!doctype\s+html|<html\b)/i.test(text);
  if(test.outputType==="openscad")return/^(?:```(?:openscad|scad)?\s*)?(?:\/\/|\/\*|\$|[A-Za-z_]\w*\s*=|module\s+|function\s+|union\s*\(|difference\s*\()/i.test(text);
  return false;
}

function providerPost(urlString, { headers, body, signal, timeoutMs=SIMPLE_COMPLETION_TIMEOUT_MS } = {}){
  // Raw node http/https instead of global fetch/undici. Node fetch defaults
  // headersTimeout/bodyTimeout to 300_000ms (~5m). That is NOT studio
  // architecture. Simple tests are 90 min; thinking models can sit silent
  // before the first token.
  const url = new URL(urlString);
  const payload = typeof body === "string" ? body : JSON.stringify(body || {});
  const hdrs = { ...(headers || {}), "Content-Length": Buffer.byteLength(payload) };
  return new Promise((resolve, reject) => {
    const transport=url.protocol==="http:"?http:https;
    const req = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol==="http:"?80:443),
      path: url.pathname + url.search,
      method: "POST",
      headers: hdrs,
      timeout: 0,
      servername: url.hostname
    }, (res) => {
      let webBody = null;
      resolve({
        ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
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
      req.destroy(new Error(`Provider timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(killer);
      req.destroy(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once:true });
    }
    req.on("error", (err) => { clearTimeout(killer); if (signal) signal.removeEventListener("abort", onAbort); reject(err); });
    req.on("close", () => { clearTimeout(killer); if (signal) signal.removeEventListener("abort", onAbort); });
    req.setTimeout(0);
    req.write(payload);
    req.end();
  });
}

async function streamSimpleCompletion(model,test,{maxTokens,messages,allowLengthSalvage=true,salvagePartialOnDrop=false},onProgress,started,parentSignal){
  const prov=providerFor(model.source);
  if(prov.id!=="lm-studio"&&!prov.key) throw new Error(`${prov.label} key is not configured`);
  const endpoint=`${prov.base}/chat/completions`;
  const reasoningLevel=model.reasoning_level||null;
  const headers={ "Content-Type":"application/json" };
  if(prov.key) headers.Authorization=`Bearer ${prov.key}`;
  const body={
    model:providerModelId(model, prov),
    messages,
    temperature:0,
    max_tokens:maxTokens,
    stream:true,
    ...(prov.usage?{stream_options:{ include_usage:true }}:{}),
  };
  if(reasoningLevel){
    if(prov.thinking==="openrouter") body.reasoning={effort:reasoningLevel};
    else if(prov.thinking==="xai"){
      const map={none:"low",minimal:"low",low:"low",medium:"medium",high:"high",xhigh:"high",max:"high"};
      body.reasoning_effort=map[String(reasoningLevel).toLowerCase()]||"high";
    }
    else if(prov.thinking==="qwen"){
      if(reasoningLevel==="none") throw new Error(`${prov.label} requires thinking enabled; choose minimal or higher`);
      body.enable_thinking=true;
    }
  }
  const response=await providerPost(endpoint,{
    headers,
    body:JSON.stringify(body),
    signal:parentSignal,
    timeoutMs:SIMPLE_COMPLETION_TIMEOUT_MS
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
    let chunk;
    try{
      chunk=await reader.read();
    }catch(error){
      if(!isAbortError(error) && isRetryableProviderError(error)){
        // A final SSE frame may be complete but lack its newline. Malformed JSON is
        // ignored by processLine; preserve any content parsed before the transport died.
        if(buffer.trim()){try{processLine(buffer)}catch{}}
        // Keep every plausible artifact prefix (and every continuation tail), not
        // just large chunks, so a dropped stream never restarts paid build work.
        if(test.category==="Build"&&partialArtifactWorthKeeping(output,test,{continuation:salvagePartialOnDrop})){
          return{
            output,
            finishReason:finishReason||"stream_drop",
            usage,
            reasoningChars:reasoningText.length,
            maxTokens,
            salvagedFromReasoning:false,
            recoveredStreamDrop:true
          };
        }
        const dropped=new Error(`Provider stream terminated after ${output.length} chars / ${reasoningText.length} reasoning chars`);
        dropped.retryableProvider=true;
        throw dropped;
      }
      throw error;
    }
    const{done,value}=chunk;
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
  const finalized=finalizeSimpleOutput(output, reasoningText, test, finishReason, allowLengthSalvage);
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
    // A genuine restart must actually begin a document; a resume-from-mid-file tail
    // also ends with </html>, and preferring it would discard the paid prefix.
    // cleanHtmlArtifact already slices to the first <!doctype/<html anywhere in the
    // tail and trims a BOM, so this only rejects tails with no document start at all.
    // <body starts stay excluded: a resume of a head-truncated build legitimately
    // begins there and must fall through to the overlap stitch.
    const startsDocument=/^<!doctype\s+html/i.test(restarted)||/^<html[\s>]/i.test(restarted)||/^<head[\s>]/i.test(restarted);
    if(restarted && startsDocument && /<\/html>/i.test(restarted) && restarted.length>=Math.min(head.length,800)) return restarted;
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

function compactArtifactPreflight(report){
  if(!report)return null;
  const initial=report.metrics?.initial||{};
  return{
    available:report.available!==false,
    ok:Boolean(report.ok),
    failures:(report.failures||[]).slice(0,12),
    errors:(report.errors||[]).slice(0,8),
    metrics:{
      renders:initial.renders??null,
      canvases:Array.isArray(initial.canvases)?initial.canvases.length:null,
      motion:report.metrics?.motion||null,
      visual:report.metrics?.visual||null
    }
  };
}
function artifactPreflightScore(report){
  if(!report?.available)return Number.POSITIVE_INFINITY;
  const weights={runtime_error:20,preflight_crash:20,three_missing:15,canvas_missing:15,render_loop_missing:12,controls_missing:8,controls_inert:10,flight_too_slow_or_blocked:8,intro_gate:5,scene_too_dark:4,visual_unreadable:6};
  return(report.failures||[]).reduce((sum,item)=>sum+(weights[item.code]||3),0);
}
async function makeVideoReady(model,test,last,baseMessages,onProgress,started,signal){
  onProgress({phase:"browser preflight",chars:last.output.length,reasoningChars:last.reasoningChars||0,elapsedMs:Date.now()-started});
  let report=await runArtifactPreflight(last.output,test.id,signal);
  if(!report.available)return{last,videoReady:null,authoredPreflight:compactArtifactPreflight(report),artifactRepairPasses:0,preflightHistory:[]};
  const history=[compactArtifactPreflight(report)];
  let best={output:last.output,report,score:artifactPreflightScore(report)};
  let artifactRepairPasses=0;
  const artifactRepairErrors=[];
  while(!report.ok&&artifactRepairPasses<ARTIFACT_REPAIR_LIMIT){
    artifactRepairPasses+=1;
    const failureText=artifactPreflightSummary(report)||"The browser artifact is not video-ready";
    onProgress({
      phase:`repairing browser artifact (${artifactRepairPasses}/${ARTIFACT_REPAIR_LIMIT})`,
      chars:last.output.length,reasoningChars:last.reasoningChars||0,elapsedMs:Date.now()-started,
      maxTokens:test.maxTokens,artifactRepairPasses,preflightFailures:report.failures?.length||0
    });
    const repairModel=model.reasoning_level?{...model,reasoning_level:"low"}:model;
    let repair=null;
    for(let repairAttempt=1;repairAttempt<=2&&!repair;repairAttempt++){
      try{
        repair=await streamSimpleCompletion(repairModel,test,{
          maxTokens:test.maxTokens,
          salvagePartialOnDrop:true,
          allowLengthSalvage:false,
          messages:[
            ...baseMessages,
            {role:"assistant",content:last.output},
            {role:"user",content:`BROWSER PREFLIGHT FAILED. Repair the existing artifact; do not redesign or add scope. Failures: ${failureText}\n\nReturn ONLY one complete corrected HTML document. Preserve all working mechanics and visuals. Make the smallest reliable fixes, ensure controls are visible immediately, and ensure the result runs with no console errors.`}
          ]
        },onProgress,started,signal);
      }catch(error){
        if(isAbortError(error))throw error;
        artifactRepairErrors.push(String(error?.message||error).slice(0,300));
        if(!isRetryableProviderError(error)||repairAttempt>=2)break;
        onProgress({phase:`retrying targeted artifact repair (${repairAttempt}/2)`,chars:last.output.length,elapsedMs:Date.now()-started,artifactRepairPasses});
        await sleep(PROVIDER_RETRY_BASE_MS,signal);
      }
    }
    if(!repair)break;
    last={
      ...last,
      usage:mergeUsage(last.usage,repair.usage),
      reasoningChars:(last.reasoningChars||0)+(repair.reasoningChars||0),
      maxTokens:repair.maxTokens||last.maxTokens
    };
    if(!repair.output.trim())break;
    const candidate={
      ...last,
      output:repair.output,
      finishReason:repair.finishReason||last.finishReason,
      salvagedFromReasoning:Boolean(last.salvagedFromReasoning||repair.salvagedFromReasoning)
    };
    onProgress({phase:`verifying artifact repair (${artifactRepairPasses}/${ARTIFACT_REPAIR_LIMIT})`,chars:candidate.output.length,elapsedMs:Date.now()-started,artifactRepairPasses});
    report=await runArtifactPreflight(candidate.output,test.id,signal);
    history.push(compactArtifactPreflight(report));
    if(!report.available){report=best.report;break}
    const score=artifactPreflightScore(report);
    if(report.ok||score<best.score){last=candidate;best={output:candidate.output,report,score}}
    else report=best.report;
  }
  if(!best.report.ok){
    // Last resort for already-paid output: verify the same deterministic playback
    // document the studio will open (syntax/material salvage + visible guide).
    onProgress({phase:"verifying salvaged playback",chars:best.output.length,elapsedMs:Date.now()-started,artifactRepairPasses});
    const playbackReport=await runArtifactPreflight(playableHtmlDocument(best.output,test.id,{droneSpeed:2.5}),test.id,signal);
    history.push(compactArtifactPreflight(playbackReport));
    return{
      last:{...last,output:best.output},
      videoReady:Boolean(playbackReport.available&&playbackReport.ok),
      authoredPreflight:compactArtifactPreflight(best.report),
      playbackPreflight:compactArtifactPreflight(playbackReport),
      playbackSalvaged:Boolean(playbackReport.available&&playbackReport.ok),
      artifactRepairPasses,artifactRepairErrors,preflightHistory:history
    };
  }
  return{last,videoReady:true,authoredPreflight:compactArtifactPreflight(best.report),artifactRepairPasses,artifactRepairErrors,preflightHistory:history};
}

function isAbortError(error){
  if(!error) return false;
  if(error.name==="AbortError") return true;
  return /cancelled by user/i.test(String(error.message||""));
}
function isRetryableProviderError(error){
  if(!error || isAbortError(error)) return false;
  if(error.retryableProvider) return true;
  const msg=String(error.message||error);
  // node:http reports a premature response close as Error("aborted"), usually
  // with ECONNRESET. That is a provider drop, not an explicit user AbortError.
  if(/^aborted$/i.test(msg)) return true;
  if(/HTTP\s*5\d\d/i.test(msg)) return true;
  if(/Internal Server Error/i.test(msg)) return true;
  if(/Stream ended before a terminal/i.test(msg)) return true;
  if(/Empty stream with no terminal finish/i.test(msg)) return true;
  // "terminated" is undici's TypeError when OpenRouter drops an XHIGH stream mid-think.
  // Do not treat it as a user abort — AbortError / "cancelled by user" stay fatal via isAbortError.
  if(/terminated|UND_ERR|other side closed/i.test(msg)) return true;
  if(/ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|fetch failed|network|socket hang up/i.test(msg)) return true;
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
    return buildPromptBlueprint(test.id).messages;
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
          // Attempt 1 refuses salvage from a length-burn so the budget-expansion retry below
          // can actually fire. The final attempt allows it so nothing recoverable is thrown away.
          last=await streamSimpleCompletion(model, test, { maxTokens, messages, allowLengthSalvage:attempt>=2 }, onProgress, started, controller.signal);
          if(last.output.trim()) break;
          if(burnedBudgetOnReasoning(last.finishReason, last.usage, last.reasoningChars) && attempt<2){
            maxTokens=expandedCompletionBudget(test.maxTokens, last.usage, maxTokens);
            continue;
          }
          break;
        }

        // Continue a truncated artifact at most twice, always preserving the paid
        // prefix. A continuation can itself suffer a stream drop, so re-check the
        // stitched file before deciding it is done. Never continue reasoning salvage.
        let continuationPass=0;
        while(continuationPass<2 && last.output.trim() && !last.salvagedFromReasoning && artifactLooksTruncated(last.output, test, last.finishReason)){
          continuationPass+=1;
          continuedFromTruncation=true;
          const contMax=Math.min(Math.max(maxTokens*2, 131_072), 200_000);
          onProgress({
            phase:`continuing truncated artifact (${continuationPass}/2)`,
            chars:last.output.length,
            reasoningChars:last.reasoningChars||0,
            elapsedMs:Date.now()-started,
            maxTokens:contMax,
            attempt,
            providerAttempt
          });
          const cont=await streamSimpleCompletion(model, test, {
            maxTokens:contMax,
            salvagePartialOnDrop:true,
            // A continuation that burns its own budget on reasoning must not have that
            // thinking scraped and stitched onto a genuine artifact.
            allowLengthSalvage:false,
            messages:[
              ...baseMessages,
              { role:"assistant", content:last.output },
              { role:"user", content:truncationContinueNudge(test.outputType, last.output.slice(-1200)) }
            ]
          }, onProgress, started, controller.signal);
          last={
            // Keep the accumulated artifact when the continuation produced nothing usable.
            output:cont.output.trim() ? stitchContinuation(last.output, cont.output, test) : last.output,
            finishReason:cont.finishReason||last.finishReason,
            usage:mergeUsage(last.usage, cont.usage),
            reasoningChars:(last.reasoningChars||0)+(cont.reasoningChars||0),
            maxTokens:contMax,
            salvagedFromReasoning:Boolean(last.salvagedFromReasoning||cont.salvagedFromReasoning)
          };
          if(!cont.output.trim())break;
        }

        let video=null;
        if(last.output.trim()&&VIDEO_PREFLIGHT_TESTS.has(test.id)){
          video=await makeVideoReady(model,test,last,baseMessages,onProgress,started,controller.signal);
          last=video.last;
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
            providerErrors:providerErrors.length?providerErrors.slice():undefined,
            videoReady:video?.videoReady,
            artifactPreflight:video?.authoredPreflight||null,
            playbackPreflight:video?.playbackPreflight||null,
            playbackSalvaged:Boolean(video?.playbackSalvaged),
            artifactRepairPasses:video?.artifactRepairPasses||0,
            artifactRepairErrors:video?.artifactRepairErrors||undefined,
            preflightHistory:video?.preflightHistory||undefined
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

function agentChildEnv(...sources){
  const env={};
  for(const key of ["PATH","Path","PATHEXT","SystemRoot","SYSTEMROOT","WINDIR","COMSPEC","TEMP","TMP","HOME","USERPROFILE","LANG","LC_ALL","NODE_NO_WARNINGS"]){
    if(process.env[key]!=null)env[key]=process.env[key];
  }
  for(const source of sources){
    const prov=providerFor(source);
    // Only expose the credential the selected provider needs, so an LM Studio child
    // never receives the Qwen or OpenRouter key.
    if(prov.id==="openrouter") env.OPENROUTER_API_KEY=OPENROUTER_KEY;
    else if(prov.id==="qwen"){ env.QWEN_API_KEY=QWEN_KEY; env.QWEN_BASE_URL=QWEN_API_BASE; }
    else if(prov.id==="zai"){ env.Z_AI_API_KEY=ZAI_KEY; env.ZAI_BASE_URL=ZAI_API_BASE; }
    else if(prov.id==="xai"){ env.GROK_API_KEY=XAI_KEY; env.XAI_BASE_URL=XAI_API_BASE; }
    else if(prov.id==="google"){ env.GOOGLE_API_KEY=GOOGLE_KEY; env.GOOGLE_API_BASE=GOOGLE_API_BASE; }
  }
  return env;
}
function runAgentTest(model, test, onProgress, jobId=null, { extraArgs=[], extraSources=[], timeoutMs=AGENT_TEST_TIMEOUT_MS, idleMs=0 }={}){
  return new Promise((resolve, reject)=>{
    const started=Date.now();
    const prov=providerFor(model.source);
    const endpoint=`${prov.base}/chat/completions`;
    const args=[path.join(__dirname,"agent-runner.mjs"), test.id, "--model", providerModelId(model, prov), "--endpoint", endpoint, "--source", prov.id, ...(test.maxSteps?["--max-steps", String(test.maxSteps)]:[]), ...(model.reasoning_level?["--reasoning",model.reasoning_level]:[]), ...extraArgs];
    const child=spawn(process.execPath,args,{
      cwd:__dirname,
      env:agentChildEnv(model.source,...extraSources),
      windowsHide:true,
      stdio:["ignore","pipe","pipe"]
    });
    if(jobId) trackAgentChild(jobId, child);
    let output="", stderr="", settled=false;
    const release=()=>{ if(jobId) untrackAgentChild(jobId, child); };
    const stop=reason=>{
      if(settled) return;
      terminateProcessTree(child);
      release();
      settled=true;
      reject(new Error(reason));
    };
    let timeout=timeoutMs>0?setTimeout(()=>stop(`Agent test timed out after ${Math.round(timeoutMs/60000)} minutes`),timeoutMs):null;
    // A healthy one-shot runner is never quiet this long: it pulses every 30s while a stream is
    // live, its own stall checks end a silent call within 15 min, and retry waits are capped at 5.
    const idle=()=>{ if(!idleMs) return; clearTimeout(timeout); timeout=setTimeout(()=>stop(`Agent runner went silent for ${Math.round(idleMs/60000)} minutes`),idleMs); };
    idle();
    const consume=(chunk,isError=false)=>{
      idle();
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
        const reason=extraArgs.length&&match?JSON.parse(match[1]).error:null;
        reject(new Error(reason||`Agent runner exited ${code}. ${(stderr || output).slice(-1000)}`));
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

// V3 one-shot: the runner handles retries and resume, this adds the routes and the render.
// Outside the repo and user profile on purpose: Claude Code walks parent folders for
// CLAUDE.md and skills, and a subscription run must not pick those up.
const ONESHOT_ROOT=path.resolve(process.env.PG_ONESHOT_DIR||path.join(ARENA_ROOT,"v3"));
const ONESHOT_SILENT_MS=Math.max(30*60_000,Number(process.env.PG_ONESHOT_SILENT_MS||60*60_000));
const RENDER_TIMEOUT_MS=Math.max(60_000,Number(process.env.PG_RENDER_TIMEOUT_MS||45*60_000));
const oneShotDir=resultId=>path.join(ONESHOT_ROOT,`r${Number(resultId)}`);
function oneShotFallback(model,prov){
  const id=String(model.openrouter_id||"");
  if(prov.id==="openrouter"){
    if(id.startsWith("x-ai/")&&XAI_KEY) return providerFor("xai");
    if(id.startsWith("google/")&&GOOGLE_KEY) return providerFor("google");
    return null;
  }
  return prov.id!=="lm-studio"&&OPENROUTER_KEY&&id.includes("/")?providerFor("openrouter"):null;
}
// Top levels differ by model (max, xhigh or high) and OpenRouter's labels can differ from the
// vendor's, so read the real ones. Picking xhigh or max in the roster means "as far as it goes".
const EFFORT_RANK=["none","minimal","low","medium","high","xhigh","max"];
let openRouterModels=null;
// A model released after the last fetch forces a refresh, so new models work right away.
async function openRouterCatalog(wantedId=null){
  if(openRouterModels&&Date.now()-openRouterModels.at<10*60_000&&(!wantedId||openRouterModels.byId.has(wantedId))) return openRouterModels.byId;
  try{
    const response=await fetch(`${OPENROUTER_API}/models`,{signal:AbortSignal.timeout(15_000)});
    const {data}=await response.json();
    openRouterModels={at:Date.now(),byId:new Map(data.map(entry=>[entry.id,entry]))};
    return openRouterModels.byId;
  }catch{return openRouterModels?.byId||new Map()}
}
async function oneShotLimits(model){
  const level=model.reasoning_level;
  if(providerFor(model.source).id!=="openrouter") return {reasoning:level,maxTokens:null};
  const id=String(model.openrouter_id||"");
  const catalog=await openRouterCatalog(id);
  const entry=catalog.get(id)||catalog.get(id.split(":")[0]);
  const top=[...(entry?.reasoning?.supported_efforts||[])].sort((a,b)=>EFFORT_RANK.indexOf(b)-EFFORT_RANK.indexOf(a))[0];
  const wantsTop=level==="xhigh"||level==="max";
  return {reasoning:wantsTop?(top||"xhigh"):level,maxTokens:entry?.top_provider?.max_completion_tokens||null};
}
async function runOneShotTest(baseModel,test,onProgress,jobId,resultId,isStopping){
  const started=Date.now();
  const runDir=oneShotDir(resultId);
  const runKey=String(db.prepare("SELECT created FROM results WHERE id=?").get(resultId)?.created??"");
  const limits=await oneShotLimits(baseModel);
  const model={...baseModel,reasoning_level:limits.reasoning};
  updateResultStatus(resultId,{reasoning_level:limits.reasoning});
  const route=subscriptionRoute(baseModel);
  let viaPlan=null,planError=null;
  if(route){
    try{
      viaPlan=await runSubscriptionTest({route,test,effort:limits.reasoning||"high",maxTokens:limits.maxTokens,runDir,runKey,onProgress,isStopping,
        trackChild:child=>{if(jobId) trackAgentChild(jobId,child);return()=>{if(jobId) untrackAgentChild(jobId,child)}}});
    }catch(error){
      if(error.modelFailure||isStopping()) throw error;
      // Plan expired or out of quota: start clean on the API so the video still happens.
      planError=String(error.message||error).slice(0,300);
      for(const name of ["work","session","cli.json"]) fs.rmSync(path.join(runDir,name),{recursive:true,force:true});
    }
  }
  if(viaPlan) return finishOneShot(viaPlan,test,runDir,jobId,onProgress,started);
  const fallback=oneShotFallback(model,providerFor(model.source));
  const result=await runAgentTest(model,test,onProgress,jobId,{
    // No clock on one-shot runs: the runner only ends when it goes completely silent.
    timeoutMs:0, idleMs:ONESHOT_SILENT_MS,
    extraSources:fallback?[fallback.id]:[],
    extraArgs:["--run-dir",runDir,"--run-key",runKey,...(limits.maxTokens?["--max-tokens",String(limits.maxTokens)]:[]),...(fallback?["--fallback-endpoint",`${fallback.base}/chat/completions`,"--fallback-source",fallback.id,"--fallback-model",providerModelId(model,fallback)]:[])]
  });
  const output=fs.readFileSync(result.metadata.outputPath,"utf8");
  return finishOneShot({...result,output,correctness:null,metadata:{...result.metadata,via:providerFor(model.source).label,...(planError?{planError}:{})}},test,runDir,jobId,onProgress,started);
}
async function finishOneShot(result,test,runDir,jobId,onProgress,started){
  let metadata=result.metadata;
  if(test.render==="hyperframes"){
    onProgress({phase:"rendering",elapsedMs:Date.now()-started});
    metadata={...metadata,...await queueRender(()=>renderTrailer(runDir,test,jobId))};
  }
  return {...result,metadata,durationMs:Date.now()-started};
}
let renderQueue=Promise.resolve();
function queueRender(task){
  const run=renderQueue.then(task,task);
  renderQueue=run.catch(()=>{});
  return run;
}
// A failed render is the model's result, not a harness error: it keeps its source and the
// error shows in the viewer. The music goes in here so no model has to place it.
function renderTrailer(runDir,test,jobId){
  const source=path.join(runDir,"work"),dest=path.join(runDir,"render"),out=path.join(runDir,"trailer.mp4");
  fs.rmSync(dest,{recursive:true,force:true});fs.rmSync(out,{force:true});
  fs.cpSync(source,dest,{recursive:true});
  fs.copyFileSync(path.join(__dirname,"fixtures","v3",test.id,test.music),path.join(dest,"pg-music.mp3"));
  const entry=path.join(dest,"index.html");
  const html=fs.readFileSync(entry,"utf8");
  const audio=`<audio id="pg-music" class="clip" src="pg-music.mp3" data-start="0" data-duration="45" data-track-index="90" data-volume="1"></audio>`;
  const rooted=html.replace(/<[a-z]+\b[^>]*\bdata-composition-id\b[^>]*>/i,match=>match+audio);
  if(rooted===html) return Promise.resolve({renderError:"index.html has no composition root"});
  // Model code runs in a real browser here, so it gets the same no-network policy as the viewer.
  const csp=`<meta http-equiv="Content-Security-Policy" content="${ONESHOT_RENDER_CSP}">`;
  const withCsp=doc=>/<head[^>]*>/i.test(doc)?doc.replace(/<head[^>]*>/i,match=>match+csp):csp+doc;
  fs.writeFileSync(entry,withCsp(rooted));
  // Other pages get it too, or a navigation could leave the policy behind. Files that open
  // with <template> are sub-compositions, which only ever run inside the entry page.
  for(const {path:file} of listWorkspaceFiles(dest)){
    const full=path.join(dest,file);
    if(full===entry||!/\.html?$/i.test(file)) continue;
    const doc=fs.readFileSync(full,"utf8");
    if(!/^\s*<template\b/i.test(doc)) fs.writeFileSync(full,withCsp(doc));
  }
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!/KEY|TOKEN|SECRET/i.test(name)));
  return new Promise(resolve=>{
    const child=spawn("npx",["hyperframes","render",".","-o",JSON.stringify(out),"--fps","30","--quality","standard","--quiet"],{cwd:dest,env,shell:true,windowsHide:true,stdio:["ignore","pipe","pipe"]});
    if(jobId) trackAgentChild(jobId,child);
    let log="";
    const consume=chunk=>{log=(log+chunk).slice(-4000)};
    child.stdout.on("data",consume);child.stderr.on("data",consume);
    const timer=setTimeout(()=>terminateProcessTree(child),RENDER_TIMEOUT_MS);
    const finish=fields=>{clearTimeout(timer);if(jobId) untrackAgentChild(jobId,child);resolve(fields)};
    child.on("error",error=>finish({renderError:String(error.message||error)}));
    child.on("close",code=>{
      if(code!==0||!fs.existsSync(out)) return finish({renderError:`Render failed (exit ${code}). ${log.slice(-1200)}`});
      finish({video:{bytes:fs.statSync(out).size}});
    });
  });
}

// Reason + Agent tests are fully auto-scored (correctness 0-70 + quality 0-30).
const AUTO_SCORE_TEST_IDS=new Set(["fake-bug","datatool"]);
function buildAutoScore(test, { correctness=null, checks=null, metadata=null }={}){
  if(!AUTO_SCORE_TEST_IDS.has(test.id) || !Number.isFinite(Number(correctness))) return null;
  return finalizeAutoScore({ testId:test.id, correctness, checks, metadata });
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
    // Only kill THIS job's in-flight work. Sibling parallel jobs keep running.
    abortJobResources(job.id);
  }else finalizeCancellation(job);
}
async function runJobItem(job,item){
  item.status="running";item.error=null;item.started=Date.now();item.completed=null;
  const baseCurrent={model:item.model.display_name,test:item.test.name,testId:item.test.id};
  job.current={...baseCurrent,phase:"starting",elapsedMs:0};
  persistItem(job,item);persistJob(job);
  updateResultStatus(item.resultId,{status:"running",started:item.started,completed:null,error:null});
  let lastProgressWrite=0;
  const onProgress=progress=>{
    job.current={...baseCurrent,...progress};
    if(Date.now()-lastProgressWrite>1000){persistJob(job);lastProgressWrite=Date.now();}
  };
  let autoRetries=0;
  try{
    let result;
    while(true){
      try{
        result=item.test.tier==="oneshot"
          ?await runOneShotTest(item.model,item.test,onProgress,job.id,item.resultId,()=>job.cancelRequested||shuttingDown)
          :item.test.tier==="agent"
          ?await runAgentTest(item.model,item.test,onProgress,job.id)
          :await runSimpleTest(item.model,item.test,onProgress,job.id);
        break;
      }catch(error){
        // Whole-test auto-retry ONLY for provider-class failures (5xx, network drop,
        // overloaded backend, rate limit). Model-side failures and our own timeout
        // aborts are real results and must never be retried.
        if(job.cancelRequested||shuttingDown||item.test.tier==="oneshot")throw error;
        if(!TEST_AUTO_RETRIES||autoRetries>=TEST_AUTO_RETRIES||!isRetryableProviderError(error))throw error;
        autoRetries++;
        onProgress({phase:"provider-retry",elapsedMs:Date.now()-item.started,autoRetry:autoRetries,providerError:String(error.message||error).slice(0,140)});
        // Jittered backoff: parallel tests failing together must not retry in one
        // synchronized wave (that is what overloaded the provider in the first place).
        const deadline=Date.now()+TEST_AUTO_RETRY_MS*autoRetries*(0.75+Math.random()*0.5);
        // Slice the backoff so Cancel and shutdown stay responsive mid-sleep.
        while(Date.now()<deadline){
          if(job.cancelRequested||shuttingDown)throw error;
          await sleep(Math.min(500,deadline-Date.now()));
        }
        if(job.cancelRequested||shuttingDown)throw error;
      }
    }
          // Agent tests are fully auto-scored (correctness + quality).
          let correctness=Number.isFinite(result.correctness)?result.correctness:null;
          const autoScore=buildAutoScore(item.test,{
            correctness,
            checks:null,
            metadata:result.metadata||null
          });
          if(autoScore) correctness=autoScore.correctness;
          item.status="complete";item.completed=Date.now();
          // Wall duration when whole-test retries happened: the last attempt's own
          // duration would hide the failed attempts + backoff and flatter the suite time.
          const durationMs=autoRetries?(item.completed-item.started):result.durationMs;
          const runRubric=result.metadata?{agent:{...result.metadata, ...(Number.isFinite(correctness)?{correctness}:{})}}:{};
          if(autoScore) runRubric.autoQuality=autoScore.autoQuality;
          if(result.reasoningChars) runRubric.reasoningChars=result.reasoningChars;
          if(result.attempts>1) runRubric.attempts=result.attempts;
          if(result.maxTokens) runRubric.maxTokens=result.maxTokens;
          if(result.salvagedFromReasoning) runRubric.salvagedFromReasoning=true;
          if(result.continuedFromTruncation) runRubric.continuedFromTruncation=true;
          if(result.providerRetries) runRubric.providerRetries=result.providerRetries;
          if(autoRetries) runRubric.autoRetries=autoRetries;
          if(result.providerErrors?.length) runRubric.providerErrors=result.providerErrors;
          if(result.videoReady!=null) runRubric.videoReady=Boolean(result.videoReady);
          if(result.artifactPreflight) runRubric.artifactPreflight=result.artifactPreflight;
          if(result.playbackPreflight) runRubric.playbackPreflight=result.playbackPreflight;
          if(result.playbackSalvaged) runRubric.playbackSalvaged=true;
          if(result.artifactRepairPasses) runRubric.artifactRepairPasses=result.artifactRepairPasses;
          if(result.artifactRepairErrors?.length) runRubric.artifactRepairErrors=result.artifactRepairErrors;
          if(result.preflightHistory?.length) runRubric.preflightHistory=result.preflightHistory;
          updateResultStatus(item.resultId,{
            status:"complete",output:result.output,correctness,corr:correctness==null?"":String(correctness),
            quality:autoScore?autoScore.quality:null,
            qual:autoScore?String(autoScore.quality):"",
            score:autoScore?String(autoScore.score):"",
            scored:autoScore?1:0,
            duration_ms:durationMs,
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
            if(autoRetries) errRubric.autoRetries=autoRetries;
            updateResultStatus(item.resultId,{
              status:item.status,error:item.error,duration_ms:runMeta.durationMs||Date.now()-item.started,
              finish_reason:runMeta.finishReason||null,usage_json:runMeta.usage?JSON.stringify(runMeta.usage):null,
              rubric_json:Object.keys(errRubric).length?JSON.stringify(errRubric):null,completed:item.completed
            });
          }
        }
  persistItem(job,item);refreshJobCounts(job);persistJob(job);
}
// Tests inside one job run in parallel: TEST_CONCURRENCY workers pull the pending items
// in battery order. Jobs themselves still run up to JOB_CONCURRENCY at a time. Cancel,
// server shutdown, and crash-resume semantics are unchanged; each item keeps its own
// result row and the job banner snapshot (job.current) always reflects one live test.
async function processJob(job){
  if(job.cancelRequested||job.status==="cancelled"){finalizeCancellation(job);return;}
  job.status="running";job.started=job.started||Date.now();job.completed=null;job.error=null;
  refreshJobCounts(job);persistJob(job);
  const pending=job.items.filter(item=>!TERMINAL_ITEM_STATUSES.has(item.status));
  const width=Math.max(1,Math.min(TEST_CONCURRENCY,pending.length));
  const worker=async()=>{
    while(pending.length){
      if(job.cancelRequested||shuttingDown)return;
      await runJobItem(job,pending.shift());
    }
  };
  await Promise.all(Array.from({length:width},()=>worker()));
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
        jobConcurrency:JOB_CONCURRENCY,testConcurrency:TEST_CONCURRENCY,
        queuedJobs:jobQueue.length,
        artifactPreflight:{enabled:ARTIFACT_PREFLIGHT_ENABLED,tests:[...VIDEO_PREFLIGHT_TESTS],repairLimit:ARTIFACT_REPAIR_LIMIT},
        version:BENCHMARK_VERSION,
        staleSources:staleSources(),
        holdout: holdoutsActive() ? activeSeasonMeta() : null,
        dbPath:DB_PATH,
        dbShared: path.resolve(DB_PATH) !== path.resolve(LOCAL_DB_PATH),
        sync: sync.enabled ? sync.status() : { enabled:false }
      });
    }
    if(req.method==="GET" && pathname==="/api/config"){
      return sendJson(res,200,{ ...publicBenchmarkConfig(), keyConfigured:Boolean(OPENROUTER_KEY), holdout: holdoutsActive() ? activeSeasonMeta() : null, autoSync:catalogSyncSnapshot(), staleSources:staleSources() });
    }
    if(req.method==="GET" && pathname==="/api/tests/prompts"){
      // Operator-only (loopback server). Returns the EXACT messages + params the
      // LLM receives for each test, rebuilt from the same source of truth the
      // simple runner (server) and agent runner (agent-runner.mjs) use. When a
      // private holdout season is active, the reasoning prompts are overridden
      // here too so the viewer shows the literal bytes actually sent.
      const blueprints = {};
      for(const test of Object.values(TEST_BY_ID)){
        const bp = buildPromptBlueprint(test.id);

        blueprints[test.id] = bp;
      }
      return sendJson(res,200,{ version:BENCHMARK_VERSION, tests:blueprints, holdout: holdoutsActive() ? activeSeasonMeta() : null });
    }
    if(req.method==="POST" && pathname==="/api/artifacts/preflight"){
      const body=await readBody(req,5_000_000);
      const testId=String(body.testId||"").trim();
      if(!VIDEO_PREFLIGHT_TESTS.has(testId))return sendJson(res,400,{error:"Preflight supports Diablo Arena and Fifth Avenue Drone"});
      const output=String(body.output||"");
      if(!output.trim())return sendJson(res,400,{error:"Artifact output is required"});
      const report=await runArtifactPreflight(output,testId);
      return sendJson(res,200,report);
    }
    if(req.method==="GET" && pathname==="/api/catalog/status"){
      // Tiny payload the studio polls so a long-open tab notices a roster top-up.
      return sendJson(res,200,{ autoSync:catalogSyncSnapshot() });
    }
    if(req.method==="GET" && pathname==="/api/catalog"){
      // ?fresh=1 (the Add Model modal on open) bypasses the 5-minute cache so a
      // model released minutes ago is already listed.
      const models=await fetchCatalog({ force:url.searchParams.get("fresh")==="1" });
      return sendJson(res,200,{ models, fetchedAt:catalogCache.at, source:"openrouter", autoSync:catalogSyncSnapshot() });
    }
    if(req.method==="POST" && pathname==="/api/catalog/sync"){
      const summary=await syncCatalogToRoster({ reason:"manual" });
      return sendJson(res,200,{ ...summary, autoSync:catalogSyncSnapshot() });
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
          // Nullable integers must stay null on the way through: Number(null) is 0,
          // which would give a single-score run a fake 0/0 grader split on import.
          const nullableInt=(value)=>{ if(value==null||String(value).trim()==="") return null; const number=Number(value); return Number.isFinite(number)?Math.round(number):null; };
          const values=[
            String(displayName||r.model||""), String(r.test||""), String(r.score||""), String(r.corr||""), String(r.qual||""), String(r.date||""), String(r.notes||""), String(r.type||""), String(r.output||""), Number(r.created||Date.now()), String(r.test_id||""), modelId, String(r.status||"complete"), nullableInt(r.correctness), nullableInt(r.quality), Number(r.scored??0), nullableInt(r.duration_ms), String(r.error||null), String(r.finish_reason||null), String(r.usage_json||null), String(r.rubric_json||null), String(r.batch_id||null), nullableInt(r.started), nullableInt(r.completed), String(r.benchmark_version||BENCHMARK_VERSION), String(r.source||"auto"), Number(r.run_index??1), Number(r.run_total??1), String(r.reasoning_level||null)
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
      const source=["lm-studio","manual","qwen","xai","stepfun","google"].includes(body.source)?body.source:"openrouter";
      const VALID_REASONING=["none","minimal","low","medium","high","xhigh","max"];
      let reasoningLevel=VALID_REASONING.includes(body.reasoningLevel)?body.reasoningLevel:null;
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
        const info=db.prepare("INSERT INTO models(id,openrouter_id,display_name,provider,source,color,created,sort_order,reasoning_level,tags_json) VALUES(?,?,?,?,?,?,?,?,?,?)")
          .run(allocateModelId(),modelId,displayName,provider,source,color,Date.now(),next,reasoningLevel,tagsJson);
        return sendJson(res,201,serializeModel(db.prepare("SELECT * FROM models WHERE id=?").get(Number(info.lastInsertRowid))));
      }
      const modelId=String(body.modelId ?? body.openrouterId ?? "").trim();
      if(!modelId || modelId.length>200 || /[\u0000-\u001f\u007f]/.test(modelId)) return sendJson(res,400,{ error:source==="lm-studio"?"Enter a valid LM Studio model id":"Enter a valid OpenRouter model id" });
      if(source==="openrouter"&&!/^[A-Za-z0-9_.:-]+\/[A-Za-z0-9_.:-]+$/.test(modelId)) return sendJson(res,400,{ error:"Enter a valid OpenRouter model id" });
      const existing=db.prepare("SELECT * FROM models WHERE openrouter_id=?").get(modelId);
      if(existing&&existing.source!==source) return sendJson(res,409,{ error:"That model id is already pinned from another source" });
      // Every model runs at its real max, so a new OpenRouter model that can think starts there.
      if(body.reasoningLevel===undefined&&source==="openrouter"){
        const entry=(await openRouterCatalog(modelId)).get(modelId);
        reasoningLevel=entry?(entry.supported_parameters||[]).includes("reasoning")?"max":null:(existing?.reasoning_level??"max");
      }
      const displayName=String(body.displayName || modelId.split("/").at(-1)).trim().slice(0,100);
      const provider=String(body.provider || (source==="lm-studio"?"LM Studio":modelId.split("/")[0])).trim().slice(0,60);
      const color=String(body.color || COLORS[db.prepare("SELECT COUNT(*) AS count FROM models").get().count % COLORS.length]);
      if(existing){
        if(hasTags) db.prepare("UPDATE models SET archived=0,display_name=?,provider=?,source=?,color=?,reasoning_level=?,tags_json=? WHERE id=?").run(displayName,provider,source,color,reasoningLevel,tagsJson,existing.id);
        else db.prepare("UPDATE models SET archived=0,display_name=?,provider=?,source=?,color=?,reasoning_level=? WHERE id=?").run(displayName,provider,source,color,reasoningLevel,existing.id);
        return sendJson(res,200,serializeModel(db.prepare("SELECT * FROM models WHERE id=?").get(existing.id)));
      }
      const next=db.prepare("SELECT COALESCE(MAX(sort_order),-1)+1 AS value FROM models").get().value;
      const info=db.prepare("INSERT INTO models(id,openrouter_id,display_name,provider,source,color,created,sort_order,reasoning_level,tags_json) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(allocateModelId(),modelId,displayName,provider,source,color,Date.now(),next,reasoningLevel,tagsJson);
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
        const VALID=["none","minimal","low","medium","high","xhigh","max"];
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
      const scoreOnly=body.scoreOnly===true;
      if(!output.trim() && !scoreOnly) return sendJson(res,400,{ error:"Paste the model output to document" });
      if(output.length>4_000_000) return sendJson(res,400,{ error:"Output is too large (4 MB max)" });
      const now=Date.now(),cost=Number(body.cost);
      const durationMs=clampInt(body.durationMs,0,Number.MAX_SAFE_INTEGER);
      let correctness=clampInt(body.correctness,0,70);
      let quality=clampInt(body.quality,0,30);
      // One score, 0-100: the single slider Matt grades every run with.
      const singleScore=clampInt(body.score,0,100);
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
      if(VIDEO_PREFLIGHT_TESTS.has(test.id)){
        // Never trust a client-supplied "ok" bit: the server re-runs Chromium on
        // the exact submitted bytes. Client data is retained only as diagnostics.
        const verified=await runArtifactPreflight(output,test.id);
        rubric.artifactPreflight=compactArtifactPreflight(verified);
        rubric.videoReady=verified.available===false?null:Boolean(verified.ok);
        if(body.artifactPreflight&&typeof body.artifactPreflight==="object"&&!Array.isArray(body.artifactPreflight))rubric.clientArtifactPreflight=compactArtifactPreflight({available:true,...body.artifactPreflight});
        const repairs=clampInt(body.artifactRepairPasses,0,ARTIFACT_REPAIR_LIMIT);
        if(repairs)rubric.reportedArtifactRepairPasses=repairs;
      }
      // Auto-grade agent tests on document/self-run submit so Pi entries score immediately.
      const wantAuto=body.autoScore!==false;
      const auto=wantAuto ? buildAutoScore(test,{
        correctness,
        checks:null,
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
      // A single 0-100 score wins unless an auto-grader already priced the run
      // (its correctness + quality detail stays authoritative for those tests).
      const scored=auto ? 1 : singleScore!=null || (correctness!=null && quality!=null) ? 1 : 0;
      const score=auto
        ? String(Number(correctness)+Number(quality))
        : singleScore!=null ? String(singleScore) : scored ? String(Number(correctness)+Number(quality)) : "";
      const info=db.prepare(`INSERT INTO results(model,test,test_id,type,output,date,created,model_id,status,duration_ms,usage_json,notes,benchmark_version,source,started,completed,reasoning_level,correctness,quality,corr,qual,score,scored,rubric_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          model.display_name,test.name,test.id,test.outputType,output,dateStamp(now),now,model.id,scoreOnly?"override":"complete",durationMs,
          JSON.stringify(usage),notes,BENCHMARK_VERSION,scoreOnly?"override":"manual",now,now,model.reasoning_level||null,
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
    match=routeMatch(pathname,/^\/api\/results\/(\d+)\/video$/);
    if(match && req.method==="GET"){
      const file=path.join(oneShotDir(match[1]),"trailer.mp4");
      if(!fs.existsSync(file)) return sendJson(res,404,{ error:"This result has no rendered video" });
      const size=fs.statSync(file).size;
      const range=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range||"");
      const start=range?(range[1]?Number(range[1]):Math.max(0,size-Number(range[2]))):0;
      const end=range&&range[1]&&range[2]?Math.min(Number(range[2]),size-1):size-1;
      if(start>end||start>=size){res.writeHead(416,{"Content-Range":`bytes */${size}`});return res.end()}
      res.writeHead(range?206:200,{"Content-Type":"video/mp4","Content-Length":end-start+1,"Accept-Ranges":"bytes",...(range?{"Content-Range":`bytes ${start}-${end}/${size}`}:{}),"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
      return fs.createReadStream(file,{start,end}).pipe(res);
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)\/play$/);
    if(match && req.method==="GET"){
      // Full-tab player uses a trusted wrapper plus an opaque-origin sandboxed
      // iframe. Pointer lock still works, but generated code cannot read studio
      // localStorage/cookies or execute as the studio origin.
      const row=db.prepare("SELECT * FROM results WHERE id=?").get(Number(match[1]));
      if(!row) return sendJson(res,404,{ error:"result not found" });
      const test=TEST_BY_ID[row.test_id];
      if(!test || test.outputType!=="html" || row.type!=="html") return sendJson(res,400,{ error:"Only HTML game artifacts can be opened in the browser player" });
      if(row.status!=="complete" || !String(row.output||"").trim()) return sendJson(res,409,{ error:"Complete the run before opening the artifact" });
      const rubric=parseJson(row.rubric_json,{})||{};
      const droneSpeed=row.test_id==="drone-nyc"&&(rubric.artifactPreflight?.ok||rubric.videoReady)?1:2.5;
      const artifact=playableHtmlDocument(row.output,row.test_id,{droneSpeed});
      const html=standalonePlayerDocument(artifact,`${test.name} · ${row.model||"model"}`,{allowDownloads:Boolean(test.allowDownloads)});
      const body=Buffer.from(html,"utf8");
      res.writeHead(200,{
        "Content-Type":"text/html; charset=utf-8",
        "Content-Length":body.length,
        "Content-Security-Policy":test.tier==="oneshot"?ONESHOT_PLAY_WRAPPER_CSP:PLAY_WRAPPER_CSP,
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
      // One score, 0-100. Matt grades every run with a single slider, so that
      // number is the result. Auto-graded tests still keep their correctness /
      // quality detail, and legacy callers that send the split get its sum.
      const singleScore=clampInt(body.score,0,100);
      const correctness=clampInt(body.correctness,0,70);
      const quality=clampInt(body.quality,0,30);
      const legacyScore=correctness!=null && quality!=null ? correctness+quality : null;
      const finalScore=singleScore!=null ? singleScore : legacyScore;
      if(finalScore==null) return sendJson(res,400,{ error:"A score from 0 to 100 is required" });
      const notes=String(body.notes || "").slice(0,4000);
      const existingRubric=parseJson(row.rubric_json,{}) || {};
      const submittedRubric=body.rubric && typeof body.rubric==="object" ? body.rubric : {};
      const rubric={ ...existingRubric, ...submittedRubric };
      db.prepare(`UPDATE results SET score=?,scored=1,correctness=COALESCE(?,correctness),quality=COALESCE(?,quality),corr=COALESCE(?,corr),qual=COALESCE(?,qual),notes=?,rubric_json=? WHERE id=?`)
        .run(String(finalScore),correctness,quality,correctness!=null?String(correctness):null,quality!=null?String(quality):null,notes,JSON.stringify(rubric),Number(match[1]));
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
      // One run per test, always. buildRuns in the request body is ignored.
      const reasoningOverride=body.reasoningLevel===undefined?undefined:body.reasoningLevel;
      if(reasoningOverride!==undefined && reasoningOverride!==null && reasoningOverride!=="" && !normalizeReasoningLevel(reasoningOverride)){
        return sendJson(res,400,{ error:"Invalid reasoningLevel. Use none|minimal|low|medium|high|xhigh|max or empty for default." });
      }
      const job=createPersistedJob(models,tests,reasoningOverride);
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
      const job=PAUSE_QUEUE ? loadPersistedJob(match[1]) : jobs.get(match[1])||loadPersistedJob(match[1]);
      if(!job)return sendJson(res,404,{error:"job not found"});
      jobs.set(job.id,job);
      return sendJson(res,200,publicJob(job));
    }
    if(req.method==="GET"&&pathname==="/api/jobs"){
      const rows=db.prepare("SELECT id FROM jobs ORDER BY created DESC,id DESC LIMIT 20").all();
      const recent=rows.map(row=>PAUSE_QUEUE ? loadPersistedJob(row.id) : jobs.get(row.id)||loadPersistedJob(row.id)).filter(Boolean);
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
  if(url.pathname==="/arena"||url.pathname==="/arena/"||url.pathname.startsWith("/api/arena/")) return void handleArena(req,res,url);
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

startArtifactServer();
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
  if(CATALOG_SYNC_ENABLED) console.log(`  Catalog:    auto-adding new OpenRouter releases every ${CATALOG_SYNC_MINUTES}m`);
  processQueue();
  startCatalogSync();
  // Only open a browser from an interactive desktop. A server started over SSH or
  // through WMI runs in Session 0, where Edge would launch hidden on the real
  // profile and swallow every Edge window the user opens afterwards.
  const interactiveDesktop=/^(Console|RDP-Tcp#\d+)$/i.test(process.env.SESSIONNAME||"")&&!process.env.SSH_CONNECTION&&!process.env.SSH_CLIENT;
  if(process.platform==="win32"&&interactiveDesktop&&!process.env.PG_NO_OPEN)exec(`start "" "http://localhost:${actualPort}"`);
});

function shutdown(){
  if(shuttingDown)return;
  shuttingDown=true;
  try{ clearInterval(checkpointTimer); }catch{}
  try{ clearInterval(catalogSyncTimer); }catch{}
  abortAllJobResources();
  stopAllLaunches();
  for(const child of activeOpenScadChildren)terminateProcessTree(child);
  for(const child of activeArtifactSmokeChildren)terminateProcessTree(child);
  if(!PAUSE_QUEUE)try{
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
