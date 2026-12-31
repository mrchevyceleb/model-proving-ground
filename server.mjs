// Stone Labs Proving Ground local benchmark server.
// Node 22+ with --experimental-sqlite. No dependencies and no build step.
import http from "http";
import https from "https";
import { Readable, pipeline } from "stream";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";
import { exec, execFileSync, spawn } from "child_process";
import { randomUUID, createHash } from "crypto";
import { DatabaseSync } from "node:sqlite";
import {
  BENCHMARK_VERSION, V2_VERSION, V3_VERSION, BATTERIES, TESTS, TEST_BY_ID, ALL_TESTS_BY_ID,
  isValidVersion, normalizeVersion, getBattery, getTestsForVersion, getTestById,
  classifyResultVersion, resultBelongsToBattery, publicBenchmarkConfig, CARRY_FORWARD_IDS, V2_ONLY_TEST_IDS, V3_LAUNCH_EPOCH_MS,
  defaultRuns, testWeight
} from "./benchmark-config.mjs";
import { initSupabaseSync, loadSupabaseConfig } from "./supabase-sync.mjs";
import { loadStudioProviderKeys } from "./studio-secrets.mjs";
import { createTrailerStore, TRAILER_SYNC_QUERY } from "./trailer-store.mjs";
import { subscriptionRoute, runSubscriptionTest, cliV3SystemPrompt } from "./oneshot-cli.mjs";
import {
  shouldFallbackFromSubscription,
  grokExe,
  grokCliStatus,
  discoverGrokCatalog,
  normalizeGrokModelId,
  hasGrokEffortSuffix,
  formatGrokDisplayName,
  mapGrokEffort
} from "./subscription-cli-ext.mjs";
import { listWorkspaceFiles } from "./oneshot-bundle.mjs";
import { detectTools, publicToolStatus } from "./tool-discovery.mjs";
import { buildRuntimePromptBlueprint } from "./v3-tooling.mjs";
import { VOICE_KEY_ERROR } from "./cybersec-narration.mjs";
import { readCybersecVisualizerHtml, resolveCybersecModule, loadCybersecContract, buildCybersecMessages } from "./cybersec-adapter.mjs";
import {
  CYBERSEC_TELEMETRY_FILE, NO_EXPLAINER_KEY_ERROR, auditCybersecRun, explainerPaths, explainerProviders,
  generateCybersecExplainer, readExplainerStatus, renderHyperframes
} from "./cybersec-explainer.mjs";
import { buildWorkspaceZip, hasDownloadableWorkspace, hasMultiFileWorkWebApp, isSafeWorkspacePath, resolveWorkPlayFile, WORKSPACE_SECRET_NAME_RE } from "./workspace-zip.mjs";
import { createGlobalTestPool, runJobItemsWithPool } from "./test-scheduler.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PG_PORT || 8777);
// A server started before the last source edit runs the OLD code while the
// browser is handed the NEW tester.html off disk. A scoring save then dies on a
// validation rule that no longer exists, which looks like "save is broken" with
// no clue why. Track it and say so instead.
const BOOTED_AT = Date.now();
const BOOT_SOURCES = ["server.mjs","benchmark-config.mjs","test-scheduler.mjs","oneshot-cli.mjs","subscription-cli-ext.mjs","oneshot-routing.mjs","oneshot-images.mjs","agent-runner.mjs","oneshot-bundle.mjs","supabase-sync.mjs","trailer-store.mjs","studio-secrets.mjs","tool-discovery.mjs","v3-tooling.mjs","cybersec-adapter.mjs","cybersec-explainer.mjs","cybersec-narration.mjs","elevenlabs-mcp.mjs","cybersec-mcp.mjs","workspace-zip.mjs"];
function sourceHash(file){
  try{return createHash("sha256").update(fs.readFileSync(path.join(__dirname,file))).digest("hex")}catch{return null}
}
const BOOT_SOURCE_HASHES = new Map(BOOT_SOURCES.map(file=>[file,sourceHash(file)]));
const sourceChecks = new Map();
function staleSources(){
  // Git checkout/Syncthing may change timestamps without changing the code.
  return BOOT_SOURCES.filter(file=>{
    const stat=fs.statSync(path.join(__dirname,file),{throwIfNoEntry:false});
    if(!stat) return BOOT_SOURCE_HASHES.get(file)!==null;
    const last=sourceChecks.get(file);
    if(last?.ctimeMs!==stat.ctimeMs || last.mtimeMs!==stat.mtimeMs){
      sourceChecks.set(file,{ctimeMs:stat.ctimeMs,mtimeMs:stat.mtimeMs,hash:sourceHash(file)});
    }
    return sourceChecks.get(file).hash!==BOOT_SOURCE_HASHES.get(file);
  });
}
const PAUSE_QUEUE = process.env.PG_PAUSE_QUEUE === "1";
function parseQueueBatteries(raw, fallback){
  const list = String(raw || "").split(",").map(v => v.trim()).filter(isValidVersion);
  return new Set(list.length ? list : [fallback]);
}
// Each server instance only claims/recovers queued jobs belonging to its own
// configured battery version(s), even if PG_SYNC_JOBS=1 is explicitly enabled.
const QUEUE_BATTERIES = parseQueueBatteries(process.env.PG_QUEUE_BATTERIES, BENCHMARK_VERSION);

// Results live in the repo-local results.db. Supabase (supabase-sync.mjs) is the
// shared brain across machines: multi-writer per-row last-write-wins sync. Pull on
// boot + interval, push changed rows + tombstones. PG_DB_PATH isolates a DB and
// disables sync (override with PG_SYNC_FORCE=1 for multi-instance tests).
const LOCAL_DB_PATH = path.join(__dirname, "results.db");
const CHECKPOINT_EVERY_MS = Math.max(15_000, Number(process.env.PG_DB_CHECKPOINT_MS || 60_000));
const INSTANCE_ID = randomUUID();
const HOST_NAME = os.hostname() || "unknown-host";

const DB_PATH = process.env.PG_DB_PATH ? path.resolve(process.env.PG_DB_PATH) : LOCAL_DB_PATH;
// There is no local file lock and no global writer lock; Supabase coordinates peers.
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
// Override with PG_TEST_CONCURRENCY (floor 1, cap 9 = V3 battery size).
const TEST_CONCURRENCY = envClampedInt("PG_TEST_CONCURRENCY", 9, {min:1, max:9});
// Shared global cap across ALL active jobs so 1 launch-day job uses all 9 slots while
// multi-model batches share the same pool fairly instead of spawning 27 workers at once.
const GLOBAL_TEST_CONCURRENCY = envClampedInt("PG_GLOBAL_TEST_CONCURRENCY", 9, {min:1, max:18});
const globalTestPool = createGlobalTestPool(GLOBAL_TEST_CONCURRENCY);
const OPENROUTER_API = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
const LM_STUDIO_API = (process.env.PG_LM_STUDIO_URL || "http://127.0.0.1:1234/v1").replace(/\/+$/, "");
const COLORS = ["#8b7cff", "#42d7c8", "#ffb65c", "#ff7890", "#72b7ff", "#6bdc8b", "#f4d35e"];
// Hard cap for a runner child when a caller asks for one. One-shot runs pass
// timeoutMs 0 (no clock) plus a silence watchdog instead.
const AGENT_TEST_TIMEOUT_MS = Number(process.env.PG_AGENT_TIMEOUT_MS || 60*60_000);

loadStudioProviderKeys(__dirname);

const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY?.trim() || "";

// Qwen Token Plan (OpenAI-compatible). Used for preview models not yet on OpenRouter
// (e.g. qwen3.8-max-preview). Override region/base with QWEN_BASE_URL.
const QWEN_API_BASE = (process.env.QWEN_BASE_URL || "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1").replace(new RegExp("/+$"), "");
const QWEN_KEY = process.env.QWEN_API_KEY?.trim() || "";
// Z.ai GLM Coding Plan (OpenAI-compatible passthrough). GLM 5.3 was pulled from
// OpenRouter's catalog, so the roster's zai-source specimens route natively here.
const ZAI_API_BASE = (process.env.ZAI_BASE_URL || "https://api.z.ai/api/coding/paas/v4").replace(new RegExp("/+$"), "");
const ZAI_KEY = (process.env.ZAI_GLM_CODING_API_KEY || process.env.Z_AI_API_KEY || process.env.ZAI_CODING_CN_API_KEY || "").trim();

// xAI native API (OpenAI-compatible). Grok benches skip OpenRouter.
// Model ids on xAI are "grok-4.7", not OpenRouter's "x-ai/grok-4.7".
const XAI_API_BASE = (process.env.XAI_BASE_URL || "https://api.x.ai/v1").replace(new RegExp("/+$"), "");
const XAI_KEY = (process.env.GROK_API_KEY || process.env.XAI_API_KEY || "").trim();

// StepFun native API (OpenAI-compatible).
const STEPFUN_API_BASE = (process.env.STEPFUN_API_BASE || "https://api.stepfun.ai/v1").replace(new RegExp("/+$"), "");
const STEPFUN_KEY = process.env.STEPFUN_API_KEY?.trim() || "";

// Google Gemini API (OpenAI-compatible surface). Gemini 4 Argon is not on
// OpenRouter; the roster's google-source specimens route natively here.
const GOOGLE_API_BASE = (process.env.GOOGLE_API_BASE || "https://generativelanguage.googleapis.com/v1beta/openai").replace(new RegExp("/+$"), "");
const GOOGLE_KEY = process.env.GOOGLE_API_KEY?.trim() || "";
function providerModelId(model, prov){
  const id = String(model.openrouter_id || "");
  if(prov.id === "xai") return id.replace(/^x-ai\//, "");
  if(prov.id === "stepfun") return id.replace(/^stepfun\//, "");
  if(prov.id === "google") return id.replace(/^google\//, "");
  if(prov.id === "zai") return id.replace(/^z-ai\//, "");
  return id;
}

// One routing table for every provider. Adding a provider adds one line here.
//   usage   - provider supports OpenRouter's usage:{include:true} request flag
//   thinking- "openrouter" (reasoning:{effort}) | "qwen" (enable_thinking) | null
function providerFor(source){
  const s = String(source || "openrouter");
  if(s === "lm-studio") return { id:"lm-studio", label:"LM Studio", base:LM_STUDIO_API, key:"", keyEnv:"", usage:false, thinking:null };
  if(s === "grok-cli")  return { id:"grok-cli", label:"Grok Build CLI", base:"", key:"", keyEnv:"", usage:true, thinking:"grok-cli" };
  if(s === "qwen")      return { id:"qwen", label:"Qwen Token Plan", base:QWEN_API_BASE, key:QWEN_KEY, keyEnv:"QWEN_API_KEY", usage:true, thinking:"qwen" };
  if(s === "zai")       return { id:"zai", label:"Z.ai Coding Plan", base:ZAI_API_BASE, key:ZAI_KEY, keyEnv:"Z_AI_API_KEY", usage:true, thinking:null };
  if(s === "xai")       return { id:"xai", label:"xAI", base:XAI_API_BASE, key:XAI_KEY, keyEnv:"GROK_API_KEY", usage:true, thinking:"xai" };
  if(s === "stepfun")   return { id:"stepfun", label:"StepFun", base:STEPFUN_API_BASE, key:STEPFUN_KEY, keyEnv:"STEPFUN_API_KEY", usage:true, thinking:null };
  // thinking:"xai" emits reasoning_effort with xhigh->high, which is exactly Google's dial (none|minimal|low|medium|high).
  if(s === "google")    return { id:"google", label:"Google AI", base:GOOGLE_API_BASE, key:GOOGLE_KEY, keyEnv:"GOOGLE_API_KEY", usage:true, thinking:"xai" };
  return { id:"openrouter", label:"OpenRouter", base:OPENROUTER_API, key:OPENROUTER_KEY, keyEnv:"OPENROUTER_API_KEY", usage:true, thinking:"openrouter" };
}
// Each hosted provider has its own key. The sidebar gates every model on its own provider, so a missing Z.ai key
// never blocks OpenRouter models and a missing OpenRouter key never blocks Z.ai ones.
const HOSTED_SOURCES = ["openrouter", "qwen", "zai", "xai", "stepfun", "google"];
function providerReadiness(){
  const hosted = Object.fromEntries(HOSTED_SOURCES.map(source => {
    const prov = providerFor(source);
    return [prov.id, { label:prov.label, keyEnv:prov.keyEnv, configured:Boolean(prov.key) }];
  }));
  const grok = grokCliStatus();
  hosted["grok-cli"] = {
    label:"Grok Build CLI · Ultra",
    keyEnv:"",
    configured:grok.available,
    authenticated:grok.authenticated,
    version:grok.version,
    defaultEffort:grok.defaultEffort,
    cli:true
  };
  return hosted;
}
function missingKeyMessage(providers){
  const names = providers.map(prov => prov.label).join(" and ");
  const vars = providers.map(prov => prov.keyEnv).join(" and ");
  return providers.length === 1
    ? `${names} is waiting on its key. Add ${vars} to the studio's environment, restart the studio, and you're set.`
    : `${names} are waiting on their keys. Add ${vars} to the studio's environment, restart the studio, and you're set.`;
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
  corr:"TEXT", qual:"TEXT", test_id:"TEXT", model_id:"INTEGER", status:"TEXT DEFAULT 'complete'",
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
  const aliases=new Map(
    [...Object.values(ALL_TESTS_BY_ID), ...(BATTERIES[V2_VERSION]?.tests||[]), ...(BATTERIES[V3_VERSION]?.tests||[])]
      .flatMap(test=>[[test.name,test.id],[test.shortName,test.id]])
  );
  for(const[name,id]of Object.entries({
    "Halo clone":"halo","XCOM clone":"xcom","3D-printable model":"print3d",
    "Fake-bug triage":"fake-bug"
  })) aliases.set(name,id);
  const rows=db.prepare("SELECT id,model_id,model,test_id,test,score,corr,qual,created FROM results WHERE model_id IS NULL OR test_id IS NULL").all();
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
// Keep list, metadata, and score-save reads completely off results.output overflow pages.
// A local-only shadow index table maintained by SQLite triggers stays in sync across all
// writes (including Supabase pulls) without adding columns to the replicated results rows.
const RESULT_META_COLS=[
  "model_id","status","test_id","model","test","score","corr","qual","date","notes","type",
  "correctness","quality","scored","duration_ms","error","finish_reason","usage_json","batch_id",
  "started","completed","benchmark_version","source","run_index","run_total","reasoning_level"
];
const RESULT_META=RESULT_META_COLS.join(",");
const listRubricExpr=(col="rubric_json")=>`CASE WHEN json_valid(${col}) THEN json_object(
  'battery',json_extract(${col},'$.battery'),
  'toolsUsed',coalesce(json_extract(${col},'$.toolsUsed'),json_extract(${col},'$.agent.toolsUsed')),
  'hasCybersec',coalesce(json_type(${col},'$.cybersec'),json_type(${col},'$.agent.cybersec'))='object',
  'hasVideo',json_type(${col},'$.agent.video')='object') END`;
const LIST_RUBRIC=listRubricExpr("rubric_json");
const LIST_RUBRIC_NEW=listRubricExpr("NEW.rubric_json");
const RI_META_COLS=["created",...RESULT_META_COLS,"rubric_json"];
const SQL_JS_WS="char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
const HAS_OUT_NEW=`CASE WHEN NEW.output IS NULL THEN 0 WHEN instr(CAST(NEW.output AS BLOB),X'00')>0 THEN 1 ELSE COALESCE(length(trim(CAST(NEW.output AS TEXT),${SQL_JS_WS}))>0,0) END`;
const OUT_LEN_NEW=`CASE WHEN NEW.output IS NULL THEN 0 WHEN typeof(NEW.output) NOT IN ('text','blob') THEN length(CAST(NEW.output AS TEXT)) WHEN instr(CAST(NEW.output AS BLOB),X'00')=0 THEN COALESCE(length(CAST(NEW.output AS TEXT)),0) ELSE length(json_extract(replace(replace(json_quote(CAST(NEW.output AS TEXT)),'\\\\','A'),'\\u0000','A'),'$')) END`;
const decodeBlobText=(val)=>val instanceof Uint8Array?Buffer.from(val).toString("utf8"):String(val??"");
// Mirror classifyResultVersion for SQLite writers outside this process, including pre-launch runs.
const batterySql=r=>`CASE CASE WHEN json_valid(${r}.rubric_json) THEN json_extract(${r}.rubric_json,'$.battery') END
  WHEN '${V2_VERSION}' THEN '${V2_VERSION}' WHEN '${V3_VERSION}' THEN '${V3_VERSION}'
  ELSE CASE WHEN trim(${r}.benchmark_version)='${V3_VERSION}' AND
    (${r}.test_id IN ('${[...V2_ONLY_TEST_IDS].join("','")}') OR
     (${r}.test_id IN ('${[...CARRY_FORWARD_IDS].join("','")}') AND ${r}.created>0 AND ${r}.created<${V3_LAUNCH_EPOCH_MS}))
    THEN '${V2_VERSION}' ELSE trim(${r}.benchmark_version) END END`;
const videoSql=r=>`CASE WHEN json_valid(${r}.rubric_json) THEN coalesce(json_extract(${r}.rubric_json,'$.agent.video'),json_extract(${r}.rubric_json,'$.video')) END`;
const RI_IDENTITY_CHANGED=`(OLD.created IS NOT NEW.created OR OLD.model_id IS NOT NEW.model_id OR OLD.test_id IS NOT NEW.test_id
  OR OLD.benchmark_version IS NOT NEW.benchmark_version OR OLD.source IS NOT NEW.source OR OLD.batch_id IS NOT NEW.batch_id
  OR CASE WHEN OLD.rubric_json IS NEW.rubric_json THEN 0 ELSE ${batterySql("OLD")} IS NOT ${batterySql("NEW")} END)`;
const RI_SCHEMA_VER="v6";
db.exec("DROP INDEX IF EXISTS idx_results_list");
db.exec("DROP INDEX IF EXISTS idx_results_list_v2");
// Install tables, covering indexes, triggers, output externalization, and backfill inside
// one IMMEDIATE transaction so no concurrent writer can slip between trigger replacement
// and row synchronization. Keeping large HTML/text outputs in result_outputs ensures
// score/notes PATCH updates on results never rewrite multi-megabyte overflow pages.
db.exec("BEGIN IMMEDIATE");
let prevSyncSilent=null;
let hasSyncMeta=false;
try{
  hasSyncMeta=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_meta'").get());
  if(hasSyncMeta){
    prevSyncSilent=db.prepare("SELECT v FROM sync_meta WHERE k='silent'").get()?.v ?? null;
    db.prepare("INSERT OR REPLACE INTO sync_meta(k,v) VALUES('silent','1')").run();
  }
  db.exec("CREATE TABLE IF NOT EXISTS result_index_seq(k INTEGER PRIMARY KEY CHECK(k=1),next_gen INTEGER NOT NULL DEFAULT 0)");
  db.exec("INSERT OR IGNORE INTO result_index_seq(k,next_gen) VALUES(1,0)");
  db.exec("CREATE TABLE IF NOT EXISTS result_outputs(result_id INTEGER PRIMARY KEY,output TEXT NOT NULL DEFAULT '')");
  db.exec(`CREATE TABLE IF NOT EXISTS result_index(
    id INTEGER PRIMARY KEY,
    created INTEGER,
    model_id INTEGER,
    status TEXT,
    test_id TEXT,
    model TEXT,
    test TEXT,
    score TEXT,
    corr TEXT,
    qual TEXT,
    date TEXT,
    notes TEXT,
    type TEXT,
    correctness INTEGER,
    quality INTEGER,
    scored INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    error TEXT,
    finish_reason TEXT,
    usage_json TEXT,
    batch_id TEXT,
    started INTEGER,
    completed INTEGER,
    benchmark_version TEXT,
    source TEXT,
    run_index INTEGER,
    run_total INTEGER,
    reasoning_level TEXT,
    output_length INTEGER NOT NULL DEFAULT 0,
    has_output INTEGER NOT NULL DEFAULT 0,
    list_rubric TEXT,
    row_gen INTEGER NOT NULL DEFAULT 1,
    meta_version INTEGER NOT NULL DEFAULT 1,
    output_version INTEGER NOT NULL DEFAULT 1,
    rubric_json TEXT
  )`);
  const riCols=new Set(db.prepare("PRAGMA table_info(result_index)").all().map(r=>r.name));
  if(!riCols.has("row_gen")) db.exec("ALTER TABLE result_index ADD COLUMN row_gen INTEGER NOT NULL DEFAULT 1");
  if(!riCols.has("output_version")) db.exec("ALTER TABLE result_index ADD COLUMN output_version INTEGER NOT NULL DEFAULT 1");
  const riVer=db.prepare("SELECT value FROM studio_meta WHERE key='result_index_schema'").get()?.value;
  if(riVer!==RI_SCHEMA_VER){
    db.exec("DROP INDEX IF EXISTS idx_result_index_list");
    db.exec("DROP INDEX IF EXISTS idx_result_index_model_test");
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_result_index_list ON result_index(
    created DESC,id DESC,${RESULT_META},output_length,has_output,list_rubric,row_gen,meta_version,output_version)`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_result_index_model_status ON result_index(model_id,status)");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_result_index_model_test ON result_index(
    model_id,test_id,created DESC,id DESC,status,scored,score,has_output,correctness,benchmark_version,list_rubric)`);
  // Check the actual values, including UPDATE rowid / _rowid_ aliases of INTEGER PRIMARY KEY.
  db.exec(`CREATE TRIGGER IF NOT EXISTS pg_result_index_owner BEFORE UPDATE ON results
    WHEN OLD.id IS NOT NEW.id BEGIN SELECT RAISE(ABORT,'results.id is immutable'); END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS pg_result_outputs_owner BEFORE UPDATE ON result_outputs
    WHEN OLD.result_id IS NOT NEW.result_id BEGIN SELECT RAISE(ABORT,'result_outputs.result_id is immutable'); END`);
  db.exec("DROP TRIGGER IF EXISTS pg_result_index_ai");
  db.exec("DROP TRIGGER IF EXISTS pg_result_index_au_meta");
  db.exec("DROP TRIGGER IF EXISTS pg_result_index_au_output");
  db.exec("DROP TRIGGER IF EXISTS pg_result_index_au_output_clear");
  db.exec("DROP TRIGGER IF EXISTS pg_result_index_ad");
  db.exec("DROP TRIGGER IF EXISTS pg_result_outputs_ai");
  db.exec("DROP TRIGGER IF EXISTS pg_result_outputs_au");
  db.exec("DROP TRIGGER IF EXISTS pg_result_outputs_ad");
  const riNeedsSync=riVer!==RI_SCHEMA_VER
    || Number(db.prepare("SELECT COUNT(*) AS c FROM results").get().c)!==Number(db.prepare("SELECT COUNT(*) AS c FROM result_index").get().c)
    || Boolean(db.prepare("SELECT 1 FROM results r LEFT JOIN result_index ri ON ri.id=r.id WHERE ri.id IS NULL LIMIT 1").get())
    || Boolean(db.prepare("SELECT 1 FROM results WHERE output IS NOT NULL LIMIT 1").get());
  if(riNeedsSync){
    db.exec("DELETE FROM result_index WHERE id NOT IN (SELECT id FROM results)");
    db.exec("DELETE FROM result_outputs WHERE result_id NOT IN (SELECT id FROM results)");
    const existing=new Map(db.prepare("SELECT id,created,model_id,test_id,benchmark_version,source,batch_id,row_gen,meta_version,output_version,output_length,has_output FROM result_index").all().map(r=>[r.id,r]));
    let nextGen=Number(db.prepare("SELECT next_gen FROM result_index_seq WHERE k=1").get()?.next_gen||0);
    for(const row of existing.values()){
      const g=Number(row.row_gen||0);
      if(g>nextGen) nextGen=g;
    }
    const upsertOut=db.prepare("INSERT INTO result_outputs(result_id,output) VALUES(?,?) ON CONFLICT(result_id) DO UPDATE SET output=excluded.output");
    const delOut=db.prepare("DELETE FROM result_outputs WHERE result_id=?");
    const clearInline=db.prepare("UPDATE results SET output=NULL WHERE id=?");
    const upsert=db.prepare(`INSERT INTO result_index(id,created,${RESULT_META},output_length,has_output,list_rubric,row_gen,meta_version,output_version,rubric_json)
      VALUES(?,?,${RESULT_META_COLS.map(()=>"?").join(",")},?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        created=excluded.created,
        ${RESULT_META_COLS.map(c=>`${c}=excluded.${c}`).join(",")},
        output_length=excluded.output_length,
        has_output=excluded.has_output,
        list_rubric=excluded.list_rubric,
        row_gen=excluded.row_gen,
        meta_version=excluded.meta_version,
        output_version=excluded.output_version,
        rubric_json=excluded.rubric_json`);
    const q=db.prepare(`SELECT r.id,r.created,${RESULT_META_COLS.map(c=>`r.${c}`).join(",")},${listRubricExpr("r.rubric_json")} AS list_rubric,r.rubric_json,r.output IS NOT NULL AS has_inline,
      r.output IS NOT NULL AND CAST(r.output AS BLOB) IS NOT CAST(COALESCE(ro.output,'') AS BLOB) AS changed_bytes,
      CAST(COALESCE(r.output,ro.output,'') AS BLOB) AS effective_output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id`); // slop-guard: allow-full-result-list
    for(const r of q.iterate()){
      const text=decodeBlobText(r.effective_output);
      const outLen=[...text].length;
      const hasOut=text.trim().length>0?1:0;
      if(r.has_inline){
        if(text.length>0) upsertOut.run(r.id,text);
        else delOut.run(r.id);
        clearInline.run(r.id);
      }
      const prev=existing.get(r.id);
      let rowGen,metaVer,outVer;
      if(!prev || prev.created!==r.created || prev.model_id!==r.model_id || prev.test_id!==r.test_id || prev.benchmark_version!==r.benchmark_version || prev.source!==r.source || prev.batch_id!==r.batch_id){
        rowGen=++nextGen;
        metaVer=1;
        outVer=1;
      }else{
        rowGen=riCols.has("row_gen") ? Number(prev.row_gen)||++nextGen : ++nextGen;
        metaVer=(Number(prev.meta_version)||1)+1;
        outVer=(Number(prev.output_version)||1)+(r.changed_bytes || prev.output_length!==outLen || prev.has_output!==hasOut?1:0);
      }
      upsert.run(r.id,r.created,...RESULT_META_COLS.map(c=>r[c]),outLen,hasOut,r.list_rubric,rowGen,metaVer,outVer,r.rubric_json);
    }
    db.prepare("UPDATE result_index_seq SET next_gen=? WHERE k=1").run(nextGen);
    db.prepare("INSERT INTO studio_meta(key,value) VALUES('result_index_schema',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(RI_SCHEMA_VER);
  }
  db.exec(`CREATE TRIGGER pg_result_index_ai AFTER INSERT ON results BEGIN
    UPDATE result_index_seq SET next_gen=next_gen+1 WHERE k=1;
    INSERT INTO result_outputs(result_id,output)
    SELECT NEW.id,NEW.output WHERE NEW.output IS NOT NULL AND length(CAST(NEW.output AS BLOB))>0
    ON CONFLICT(result_id) DO UPDATE SET output=excluded.output;
    DELETE FROM result_outputs WHERE result_id=NEW.id AND (NEW.output IS NULL OR length(CAST(NEW.output AS BLOB))=0);
    INSERT INTO result_index(id,created,${RESULT_META},output_length,has_output,list_rubric,row_gen,meta_version,output_version,rubric_json)
    VALUES(NEW.id,NEW.created,${RESULT_META_COLS.map(c=>`NEW.${c}`).join(",")},
      ${OUT_LEN_NEW},${HAS_OUT_NEW},
      ${LIST_RUBRIC_NEW},(SELECT next_gen FROM result_index_seq WHERE k=1),1,1,NEW.rubric_json)
    ON CONFLICT(id) DO UPDATE SET
      created=excluded.created,
      ${RESULT_META_COLS.map(c=>`${c}=excluded.${c}`).join(",")},
      output_length=excluded.output_length,
      has_output=excluded.has_output,
      list_rubric=excluded.list_rubric,
      rubric_json=excluded.rubric_json,
      row_gen=excluded.row_gen,
      meta_version=1,
      output_version=1;
    UPDATE results SET output=NULL WHERE id=NEW.id AND output IS NOT NULL;
  END`);
  db.exec(`CREATE TRIGGER pg_result_index_au_meta AFTER UPDATE OF ${RI_META_COLS.join(",")} ON results BEGIN
    UPDATE result_index_seq SET next_gen=next_gen+1 WHERE k=1 AND ${RI_IDENTITY_CHANGED};
    UPDATE result_index SET
      created=NEW.created,
      ${RESULT_META_COLS.map(c=>`${c}=NEW.${c}`).join(",")},
      list_rubric=CASE WHEN OLD.rubric_json IS NEW.rubric_json THEN list_rubric ELSE ${LIST_RUBRIC_NEW} END,
      rubric_json=NEW.rubric_json,
      row_gen=CASE WHEN ${RI_IDENTITY_CHANGED} THEN (SELECT next_gen FROM result_index_seq WHERE k=1) ELSE row_gen END,
      meta_version=CASE WHEN ${RI_IDENTITY_CHANGED} THEN 1 ELSE meta_version+1 END,
      output_version=CASE WHEN ${RI_IDENTITY_CHANGED} THEN 1 WHEN OLD.rubric_json IS NEW.rubric_json THEN output_version
        WHEN ${videoSql("OLD")} IS NOT ${videoSql("NEW")} THEN output_version+1 ELSE output_version END
    WHERE id=NEW.id;
  END`);
  db.exec(`CREATE TRIGGER pg_result_index_au_output AFTER UPDATE OF output ON results WHEN NEW.output IS NOT NULL BEGIN
    UPDATE result_index SET
      output_length=${OUT_LEN_NEW},
      has_output=${HAS_OUT_NEW},
      meta_version=meta_version+1,
      output_version=output_version+1
    WHERE id=NEW.id AND CAST(NEW.output AS BLOB) IS NOT CAST(COALESCE((SELECT output FROM result_outputs WHERE result_id=NEW.id),'') AS BLOB);
    INSERT INTO result_outputs(result_id,output)
    SELECT NEW.id,NEW.output WHERE length(CAST(NEW.output AS BLOB))>0
      AND CAST(NEW.output AS BLOB) IS NOT CAST(COALESCE((SELECT output FROM result_outputs WHERE result_id=NEW.id),'') AS BLOB)
    ON CONFLICT(result_id) DO UPDATE SET output=excluded.output;
    DELETE FROM result_outputs WHERE result_id=NEW.id AND length(CAST(NEW.output AS BLOB))=0;
    UPDATE results SET output=NULL WHERE id=NEW.id AND output IS NOT NULL;
  END`);
  // External-storage write contract:
  // - Non-NULL output on results (including '' to clear) transfers into result_outputs,
  //   updates result_index, and clears inline results.output back to NULL.
  // - NULL -> NULL updates on results.output (e.g. SET output=output or COALESCE(NULL, output))
  //   preserve existing externalized content untouched.
  // - Direct writes/deletes on result_outputs (from any connection while results.output IS NULL)
  //   keep result_index synchronized without double-bumping writes initiated via results.
  db.exec(`CREATE TRIGGER pg_result_outputs_ai AFTER INSERT ON result_outputs
    WHEN EXISTS(SELECT 1 FROM results WHERE id=NEW.result_id AND output IS NULL)
    BEGIN
      UPDATE result_index SET
        output_length=${OUT_LEN_NEW},
        has_output=${HAS_OUT_NEW},
        meta_version=meta_version+1,
        output_version=output_version+1
      WHERE id=NEW.result_id;
    END`);
  db.exec(`CREATE TRIGGER pg_result_outputs_au AFTER UPDATE OF output ON result_outputs
    WHEN CAST(OLD.output AS BLOB) IS NOT CAST(NEW.output AS BLOB)
      AND EXISTS(SELECT 1 FROM results WHERE id=NEW.result_id AND output IS NULL)
    BEGIN
      UPDATE result_index SET
        output_length=${OUT_LEN_NEW},
        has_output=${HAS_OUT_NEW},
        meta_version=meta_version+1,
        output_version=output_version+1
      WHERE id=NEW.result_id;
    END`);
  db.exec(`CREATE TRIGGER pg_result_outputs_ad AFTER DELETE ON result_outputs
    WHEN EXISTS(SELECT 1 FROM results WHERE id=OLD.result_id AND output IS NULL)
    BEGIN
      UPDATE result_index SET
        output_length=0,
        has_output=0,
        meta_version=meta_version+1,
        output_version=output_version+1
      WHERE id=OLD.result_id;
    END`);
  db.exec(`CREATE TRIGGER pg_result_index_ad AFTER DELETE ON results BEGIN
    UPDATE result_index_seq SET next_gen=next_gen+1 WHERE k=1;
    DELETE FROM result_index WHERE id=OLD.id;
    DELETE FROM result_outputs WHERE result_id=OLD.id;
  END`);
  if(hasSyncMeta) db.prepare("INSERT OR REPLACE INTO sync_meta(k,v) VALUES('silent',?)").run(prevSyncSilent ?? "0");
  db.exec("COMMIT");
}catch(err){
  db.exec("ROLLBACK");
  throw err;
}
db.exec("CREATE INDEX IF NOT EXISTS idx_results_model_status ON results(model_id,status)");
db.exec("CREATE INDEX IF NOT EXISTS idx_results_batch ON results(batch_id)");
db.exec("CREATE INDEX IF NOT EXISTS idx_results_test_status ON results(test_id,status)");
db.exec("CREATE INDEX IF NOT EXISTS idx_job_items_job_position ON job_items(job_id,position)");

// Supabase shared state: merge the canonical remote rows into this local DB
// before any queue recovery runs. Peer-to-peer last-write-wins, no lock.
// Disabled automatically for explicit PG_DB_PATH runs (tests, side DBs).
const sync = await initSupabaseSync({
  db,
  rootDir: __dirname,
  instanceId: INSTANCE_ID,
  host: HOST_NAME,
  enabled: process.env.PG_SYNC_FORCE === "1" || !process.env.PG_DB_PATH
});
const trailerStore=createTrailerStore({config:sync.enabled?loadSupabaseConfig(__dirname):null});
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

function jobBelongsToQueueBatteries(jobId){
  const rows=db.prepare(`SELECT ji.test_id,r.benchmark_version,r.rubric_json,r.created
    FROM job_items ji
    LEFT JOIN results r ON r.id=ji.result_id
    WHERE ji.job_id=?`).all(jobId);
  if(!rows.length) return false;
  return rows.every(row=>{
    const ver=classifyResultVersion({
      benchmark_version:row.benchmark_version,
      rubric_json:row.rubric_json,
      test_id:row.test_id,
      created:row.created
    });
    return QUEUE_BATTERIES.has(isValidVersion(ver)?ver:BENCHMARK_VERSION);
  });
}
function ownedJobIdsWithStatuses(statuses){
  if(!statuses.length) return [];
  const marks=statuses.map(()=>"?").join(",");
  return db.prepare(`SELECT id FROM jobs WHERE status IN (${marks})`).all(...statuses)
    .map(row=>row.id)
    .filter(jobBelongsToQueueBatteries);
}
function requeueOwnedJobs(jobIds,{resetCompleted=false}={}){
  if(!jobIds.length) return;
  const resetItem=resetCompleted
    ? "UPDATE job_items SET status='queued',error='Resuming after server restart',started=NULL,completed=NULL WHERE job_id=? AND status='running'"
    : "UPDATE job_items SET status='queued',error='Resuming after server restart',started=NULL WHERE job_id=? AND status='running'";
  const resetResult=resetCompleted
    ? "UPDATE results SET status='queued',error=NULL,started=NULL,completed=NULL WHERE id IN (SELECT result_id FROM job_items WHERE job_id=? AND status='queued')"
    : "UPDATE results SET status='queued',error=NULL,started=NULL WHERE id IN (SELECT result_id FROM job_items WHERE job_id=? AND status='queued')";
  const resetJob=resetCompleted
    ? "UPDATE jobs SET status='queued',started=NULL,current_json=NULL,error=NULL WHERE id=? AND status IN ('running','cancelling')"
    : "UPDATE jobs SET status='queued',started=NULL,current_json=NULL,error=NULL WHERE id=? AND status IN ('running','queued','cancelling') AND EXISTS (SELECT 1 FROM job_items WHERE job_items.job_id=jobs.id AND job_items.status='queued')";
  const stmtItem=db.prepare(resetItem);
  const stmtResult=db.prepare(resetResult);
  const stmtJob=db.prepare(resetJob);
  for(const id of jobIds){
    stmtItem.run(id);
    stmtResult.run(id);
    stmtJob.run(id);
  }
}

// A crash may leave the currently claimed item marked running. Requeue only
// jobs owned by this server's configured battery so peers running another
// battery (e.g. V2 vs V3 sharing Supabase) never hijack or interrupt each other.
if(!PAUSE_QUEUE){
  db.exec("BEGIN IMMEDIATE");
  try{
    const owned=ownedJobIdsWithStatuses(["running","queued","cancelling"]);
    requeueOwnedJobs(owned);
    const orphans=db.prepare(`SELECT id,batch_id,benchmark_version,rubric_json,test_id,created
      FROM results
      WHERE status IN ('queued','running') AND id NOT IN (SELECT result_id FROM job_items)`).all();
    const hasLocalJob=db.prepare("SELECT 1 FROM jobs WHERE id=?");
    const markInterrupted=db.prepare("UPDATE results SET status='interrupted',error=COALESCE(error,'Run has no durable queue record') WHERE id=?");
    for(const row of orphans){
      const ver=classifyResultVersion(row);
      if(!QUEUE_BATTERIES.has(isValidVersion(ver)?ver:BENCHMARK_VERSION)) continue;
      // Synced results from another machine have no local jobs row; leave them alone.
      if(row.batch_id && !hasLocalJob.get(row.batch_id)) continue;
      markInterrupted.run(row.id);
    }
    db.exec("COMMIT");
  }catch(error){ db.exec("ROLLBACK");throw error; }
}

function sendJson(res, code, data, extraHeaders=null){
  const body = JSON.stringify(data);
  res.writeHead(code, {
    "Content-Type":"application/json; charset=utf-8",
    "Content-Length":Buffer.byteLength(body),
    "Cache-Control":"no-store",
    ...(extraHeaders || {})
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
function cleanHtmlArtifact(raw){
  let value=String(raw||"").trim();
  const tagged=[...value.matchAll(/```(?:html)?\s*\n([\s\S]*?)```/gi)].map(match=>match[1]);
  if(tagged.length)value=tagged.sort((a,b)=>b.length-a.length)[0].trim();
  else value=value.replace(/^```[a-zA-Z0-9_-]*\s*\n?/,'').replace(/\n?```\s*$/,'').trim();
  const lower=value.toLowerCase();
  let start=lower.indexOf("<!doctype");
  if(start<0)start=lower.indexOf("<html");
  const end=lower.lastIndexOf("</html>");
  if(start>=0&&end>start){
    let stop=end+7;
    const tm=value.slice(stop).match(/^(?:\s*(?:<!--[\s\S]*?-->|<(?:script|style)\b[\s\S]*?<\/(?:script|style)\s*>))+/i);
    if(tm)stop+=tm[0].length;
    value=value.slice(start,stop);
  }
  return value.trim();
}
// V2 one-shot builds pick their own libraries, still with no network APIs and no remote images.
const ONESHOT_CDNS="https://cdn.jsdelivr.net https://unpkg.com https://esm.sh";
const ONESHOT_CSP=`default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data: ${ONESHOT_CDNS}; worker-src blob:; style-src 'unsafe-inline' ${ONESHOT_CDNS} https://fonts.googleapis.com; img-src data: blob:; media-src data: blob:; font-src data: https://fonts.gstatic.com; connect-src 'none'; base-uri 'none'; form-action 'none'`;
// Render pages are served from a local file server, so 'self' covers the model's own files.
const ONESHOT_RENDER_CSP=`default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: ${ONESHOT_CDNS}; worker-src blob:; style-src 'self' 'unsafe-inline' ${ONESHOT_CDNS} https://fonts.googleapis.com; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
// srcdoc inherits the wrapper's policy, so it has to allow what ONESHOT_CSP allows.
const ONESHOT_PLAY_WRAPPER_CSP=`default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data: ${ONESHOT_CDNS}; style-src 'unsafe-inline' ${ONESHOT_CDNS} https://fonts.googleapis.com; font-src data: https://fonts.gstatic.com; frame-src *; img-src data: blob:; media-src data: blob:; worker-src blob:; connect-src *; base-uri 'none'`;
// Multi-file web builds served from /api/results/:id/work-play/*. They run on the Studio's own
// origin, so they may only fetch from their own folder and never reach the Studio's API.
const workPlayHost=req=>{
  const raw=String(req.headers["x-forwarded-host"]||req.headers.host||"").split(",")[0].trim();
  return /^[a-z0-9.\-:\[\]]+$/i.test(raw)?raw:null;
};
const isCrossOriginRequest=req=>{
  const site=String(req.headers["sec-fetch-site"]||"").trim().toLowerCase();
  if(site && site!=="same-origin" && site!=="none") return true;
  const origin=String(req.headers.origin||"").trim();
  if(!origin) return false;
  try{ return new URL(origin).host.toLowerCase()!==String(workPlayHost(req)||"").toLowerCase(); }
  catch{ return true; }
};
const workPlayCsp=(connectTarget,mic)=>{
  // A remote editor shares Studio's host. Keep its workers and resources in the run too.
  const files=mic?connectTarget:"'self'";
  return `default-src 'self'; script-src ${files} 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: data: ${ONESHOT_CDNS}; worker-src ${files} blob:; style-src ${files} 'unsafe-inline' ${ONESHOT_CDNS} https://fonts.googleapis.com; img-src ${files} data: blob:; media-src ${files} data: blob:; font-src ${files} data: https://fonts.gstatic.com; connect-src ${connectTarget} blob: data:; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action '${mic?"self":"none"}'`;
};
const WORK_PLAY_MIME={
  ".html":"text/html; charset=utf-8",
  ".htm":"text/html; charset=utf-8",
  ".js":"application/javascript; charset=utf-8",
  ".mjs":"application/javascript; charset=utf-8",
  ".css":"text/css; charset=utf-8",
  ".json":"application/json; charset=utf-8",
  ".wasm":"application/wasm",
  ".pck":"application/octet-stream",
  ".data":"application/octet-stream",
  ".bin":"application/octet-stream",
  ".glb":"model/gltf-binary",
  ".gltf":"model/gltf+json",
  ".png":"image/png",
  ".jpg":"image/jpeg",
  ".jpeg":"image/jpeg",
  ".webp":"image/webp",
  ".gif":"image/gif",
  ".svg":"image/svg+xml",
  ".ico":"image/x-icon",
  ".mp3":"audio/mpeg",
  ".m4a":"audio/mp4",
  ".aac":"audio/aac",
  ".flac":"audio/flac",
  ".opus":"audio/ogg; codecs=opus",
  ".ogg":"audio/ogg",
  ".wav":"audio/wav",
  ".mp4":"video/mp4",
  ".webm":"video/webm",
  ".vtt":"text/vtt; charset=utf-8",
  ".srt":"application/x-subrip",
  ".cube":"text/plain; charset=utf-8",
  ".onnx":"application/octet-stream",
  ".ort":"application/octet-stream",
  ".gz":"application/gzip",
  ".tgz":"application/gzip",
  ".woff":"font/woff",
  ".woff2":"font/woff2",
  ".ttf":"font/ttf",
  ".otf":"font/otf",
  ".txt":"text/plain; charset=utf-8"
};
// Diagnostic hook (keep literally in sync with `hook` in tester.html injectSandbox).
// On the standalone /play page it also renders a visible THREE \u2713/\u2717 status pill.
const ARTIFACT_DIAG_HOOK=`<script id="__pg_hook">(function(){var SELF=(window.top===window.self);function sink(t,m){var s=String(m);try{parent.postMessage({__pgArtifactError:true,type:t,msg:s},'*')}catch(e){}try{console.warn('[artifact]['+t+'] '+s)}catch(e){}}function threeStatus(ok,extra){if(!SELF)return;var d=document.getElementById('__pg_diag');if(!d){d=document.createElement('div');d.id='__pg_diag';d.style.cssText='position:fixed;top:12px;right:12px;z-index:2147483647;max-width:72vw;font:12px/1.4 system-ui,sans-serif;padding:9px 12px;border-radius:8px;pointer-events:none;white-space:pre-wrap;box-shadow:0 6px 24px rgba(0,0,0,.5)';(document.body||document.documentElement).appendChild(d);}if(ok){d.style.background='rgba(10,30,18,.95)';d.style.color='#9fffb6';d.style.border='1px solid rgba(120,255,160,.5)';d.textContent='THREE \u2713 loaded '+(extra||'');setTimeout(function(){if(d){d.style.transition='opacity .8s';d.style.opacity='0';setTimeout(function(){if(d&&d.parentNode)d.parentNode.removeChild(d)},900)}},3500);}else{d.style.background='rgba(30,12,16,.96)';d.style.color='#ffb4b4';d.style.border='1px solid rgba(255,120,120,.55)';d.textContent='THREE \u2717 '+(extra||'');}}window.addEventListener('error',function(e){var tg=e.target;if(tg&&tg.nodeType===1&&tg.tagName==='SCRIPT'&&tg.src){sink('script','External script failed to load: '+tg.src);return}sink('error',(e.message||'error')+' line '+(e.lineno||'?'))},true);window.addEventListener('unhandledrejection',function(e){sink('promise',(e.reason&&(e.reason.message||e.reason))||String(e.reason))});window.addEventListener('securitypolicyviolation',function(e){sink('csp','CSP '+e.violatedDirective+' blocked '+(e.blockedURI||'a resource')+(e.lineNumber?(' (line '+e.lineNumber+')'):''))});var ce=console.error;console.error=function(){sink('console',Array.prototype.join.call(arguments,' '));if(ce)return ce.apply(console,arguments)};window.addEventListener('load',function(){var tag=null,sc=document.scripts||[];for(var i=0;i<sc.length;i++){var u=(sc[i].src||'').toLowerCase();if(u.indexOf('three')>-1&&u.indexOf('.js')>-1){tag=sc[i].src;break}}if(!tag)return;if(typeof window.THREE==='undefined'){sink('threejs','THREE did not load. '+tag+' was blocked (ad/privacy blocker or CSP) or the network request failed; window.THREE is undefined.');threeStatus(false,'did not load. The Three.js script was blocked (ad/privacy blocker or CSP) or the request failed. Disable blockers for localhost and reload.')}else{threeStatus(true,'(r'+(window.THREE.REVISION||'?')+')')}});})();<\/script>`;
function playableHtmlDocument(raw,testId){
  let html=cleanHtmlArtifact(raw);
  if(!html){
    const error=new Error("This result has no HTML artifact to play");
    error.status=409;
    throw error;
  }
  const cspMeta=`<meta http-equiv="Content-Security-Policy" content="${ONESHOT_CSP}">`;
  const banner=`<div id="__pg_play_banner" style="position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;background:rgba(16,16,20,.92);color:#f2efe8;border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:8px 14px;font:12px/1.2 system-ui,sans-serif;pointer-events:none;opacity:.92">Playing generated artifact</div><script>setTimeout(function(){var b=document.getElementById('__pg_play_banner');if(b)b.remove()},4500)<\/script>`;
  if(/<head[^>]*>/i.test(html))html=html.replace(/<head[^>]*>/i,match=>match+cspMeta+ARTIFACT_DIAG_HOOK);
  else if(/<html[^>]*>/i.test(html))html=html.replace(/<html[^>]*>/i,match=>match+`<head>${cspMeta}${ARTIFACT_DIAG_HOOK}</head>`);
  else html=`<!DOCTYPE html><html><head>${cspMeta}${ARTIFACT_DIAG_HOOK}<meta charset="utf-8"></head><body>${html}</body></html>`;
  if(/<body[^>]*>/i.test(html))html=html.replace(/<body[^>]*>/i,match=>match+banner);
  else html+=banner;
  return html;
}
// Microphone capture requires a real origin. Never grant it to srcdoc.
function playerSandbox({allowDownloads},mic){
  return `allow-scripts allow-pointer-lock${allowDownloads?" allow-downloads":""}${mic?" allow-same-origin allow-forms":""}`;
}
function standalonePlayerDocument(artifact,title,test,origin,ipv6){
  const srcdoc=String(artifact||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const source=origin?`src="${origin}/index.html"`:`srcdoc="${srcdoc}"`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${String(title).replace(/[<>&]/g,"")}</title><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#09090c}iframe{display:block;width:100%;height:100%;border:0;background:#09090c}</style></head><body><iframe id="artifact" title="${String(title).replace(/["<>&]/g,"")}" sandbox="${playerSandbox(test,origin)}" allow="${origin?"microphone; ":""}fullscreen" referrerpolicy="${ipv6?"origin":"no-referrer"}" ${source}></iframe></body></html>`;
}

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
function parseJson(value, fallback=null){ try{ return value ? JSON.parse(value) : fallback; }catch{ return fallback; } }
function publicResult(row, includeOutput=false){
  if(!row) return null;
  const {output,usage_json,rubric_json,...result}=row;
  result.rubric=row.rubric??parseJson(rubric_json,null);
  result.usage=parseJson(usage_json,{});
  result.effective_battery=classifyResultVersion(result);
  if(output!==undefined){
    const text=String(output||"");
    result.has_output=Boolean(text.trim());
    if(result.output_length==null) result.output_length=[...text].length;
  }else{
    result.has_output=Boolean(row.has_output);
  }
  if(includeOutput) result.output=output;
  return result;
}
function listResults(version,{modelId,testId,limit=Infinity}={}){
  const filters=[],values=[];
  if(modelId){ filters.push("model_id=?"); values.push(Number(modelId)); }
  if(testId){ filters.push("test_id=?"); values.push(testId); }
  if(version!=="all"){
    const {tests,extraTests,retiredTests}=getBattery(version);
    const ids=[...tests,...extraTests,...retiredTests].map(test=>test.id);
    filters.push(`test_id IN (${ids.map(()=>"?")})`);
    values.push(...ids);
    // Only V2 can inherit an older battery. Keep explicit rubric overrides.
    if(version===V3_VERSION){
      filters.push("(instr(benchmark_version,?) OR json_extract(list_rubric,'$.battery')=?)");
      values.push(version,version);
    }
  }
  const where=filters.length?"WHERE "+filters.join(" AND "):"";
  // Read solely from the output-free result_index table so list queries never touch HTML blobs.
  // Force the chronological covering index on unfiltered board reads, and let SQLite use
  // selective model/test indexes when filtered.
  const indexHint=!modelId&&!testId?" INDEXED BY idx_result_index_list":"";
  const query=db.prepare(`SELECT id,created,${RESULT_META},output_length,has_output,
    list_rubric AS rubric_json,row_gen,meta_version,output_version FROM result_index${indexHint} ${where}
    ORDER BY created DESC,id DESC`);
  const rows=[];
  for(const row of query.iterate(...values)){
    // Test ids were scoped above. Apply the canonical classification before LIMIT.
    const result=publicResult(row);
    if(version!=="all" && result.effective_battery!==version) continue;
    rows.push(result);
    if(rows.length>=limit) break;
  }
  return rows;
}
function listResultsSnapshot(version=BENCHMARK_VERSION, opts={}){
  db.exec("BEGIN");
  try{
    const maxRowGen=Number(db.prepare("SELECT next_gen FROM result_index_seq WHERE k=1").get()?.next_gen||0);
    const rows=listResults(version,opts);
    db.exec("COMMIT");
    return { rows, maxRowGen };
  }catch(error){
    try{ db.exec("ROLLBACK"); }catch{}
    throw error;
  }
}
function resolveQueryVersion(raw, { allowAll = false } = {}){
  const trimmed = String(raw ?? "").trim();
  if(!trimmed) return { ok:true, version: allowAll ? "all" : BENCHMARK_VERSION, explicit:false };
  if(allowAll && trimmed.toLowerCase() === "all") return { ok:true, version:"all", explicit:true };
  const normalized = normalizeVersion(trimmed);
  if(normalized && isValidVersion(normalized)) return { ok:true, version:normalized, explicit:true };
  return {
    ok:false,
    error:`Unknown benchmark version "${trimmed}". Use ${V3_VERSION} or ${V2_VERSION}${allowAll ? " or all" : ""}.`
  };
}
function isScoredRow(row){
  if(!row) return false;
  if(row.scored === true || Number(row.scored) === 1) return true;
  return row.score != null && String(row.score).trim() !== "" && Number.isFinite(Number(row.score));
}
function rankResultRow(row){
  if(!row) return -1;
  const hasOutput = row.has_output;
  if(row.status === "complete") return 300 + (isScoredRow(row) ? 20 : 0) + (hasOutput ? 10 : 0);
  if(row.status === "running" || row.status === "queued") return 200;
  if(isScoredRow(row)) return 320 + (hasOutput ? 10 : 0);
  if(row.status === "error" || row.status === "interrupted") return hasOutput ? 120 : 40;
  if(row.status === "cancelled") return hasOutput ? 80 : 0;
  return hasOutput ? 60 : 10;
}
function buildBatterySummary(version){
  const battery = getBattery(version);
  const batteryTests = getTestsForVersion(version);
  const allModels = db.prepare("SELECT * FROM models WHERE archived=0 ORDER BY sort_order, created, id").all();
  const filteredResults = listResults(version);
  const byModelTest = new Map();
  for(const row of filteredResults){
    const key = `${Number(row.model_id)}:${row.test_id}`;
    if(!byModelTest.has(key)) byModelTest.set(key, []);
    byModelTest.get(key).push(row);
  }
  const summaryModels = allModels.map(model => {
    let completedTests = 0;
    let scoredTests = 0;
    let naTests = 0;
    let weightSum = 0;
    let weightedSum = 0;
    const scoresByTest = {};
    for(const test of batteryTests){
      const rows = byModelTest.get(`${Number(model.id)}:${test.id}`) || [];
      if(!rows.length) continue;
      const best = rows.slice().sort((a, b) => {
        const diff = rankResultRow(b) - rankResultRow(a);
        if(diff) return diff;
        return (Number(b.created || 0) - Number(a.created || 0)) || (Number(b.id || 0) - Number(a.id || 0));
      })[0];
      const newest = rows[0];
      const scored = isScoredRow(best);
      if(best.status === "complete" || best.status === "override" || scored) completedTests++;
      if(scored){
        const numeric = Number(best.score);
        if(Number.isFinite(numeric)){
          const weight = Number(testWeight(test.id)) || 1;
          scoredTests++;
          weightSum += weight;
          weightedSum += numeric * weight;
          scoresByTest[test.id] = numeric;
        }
      }else if(String(newest?.error || "").startsWith("N/A")){
        naTests++;
      }
    }
    const applicableTests = Math.max(0, batteryTests.length - naTests);
    const weightedScore = weightSum > 0 ? Math.round((weightedSum / weightSum) * 100) / 100 : null;
    const official = applicableTests > 0 && scoredTests >= applicableTests;
    return {
      modelId: Number(model.id),
      openrouterId: model.openrouter_id,
      displayName: model.display_name,
      provider: model.provider || "",
      source: model.source || "openrouter",
      color: model.color,
      tags: parseTagList(model.tags_json),
      completedTests,
      scoredTests,
      totalTests: batteryTests.length,
      weightedScore,
      official,
      scoresByTest
    };
  });
  summaryModels.sort((a, b) => {
    if(a.official !== b.official) return a.official ? -1 : 1;
    const sa = a.weightedScore ?? -1;
    const sb = b.weightedScore ?? -1;
    if(sa !== sb) return sb - sa;
    if(a.scoredTests !== b.scoredTests) return b.scoredTests - a.scoredTests;
    if(a.completedTests !== b.completedTests) return b.completedTests - a.completedTests;
    return a.displayName.localeCompare(b.displayName);
  });
  return {
    version,
    battery: {
      version: battery.version,
      label: battery.label,
      fullLabel: battery.fullLabel,
      status: battery.status,
      testCount: batteryTests.length
    },
    totalTests: batteryTests.length,
    totalResults: filteredResults.length,
    models: summaryModels
  };
}
function csvCell(value){
  const text = value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function resultsToCsv(rows){
  const headers = ["id","effective_battery","benchmark_version","model_id","model","test_id","test","status","score","correctness","quality","scored","source","duration_ms","date","notes"];
  const lines = [headers.join(",")];
  for(const row of rows){
    lines.push([
      row.id,
      classifyResultVersion(row),
      row.benchmark_version || "",
      row.model_id ?? "",
      row.model || "",
      row.test_id || "",
      row.test || "",
      row.status || "",
      row.score ?? "",
      row.correctness ?? "",
      row.quality ?? "",
      row.scored ?? 0,
      row.source || "",
      row.duration_ms ?? "",
      row.date || "",
      row.notes || ""
    ].map(csvCell).join(","));
  }
  return lines.join("\n") + "\n";
}
function isPathInside(rootDir, targetPath){
  const root = path.resolve(rootDir);
  const resolved = path.resolve(targetPath);
  const rel = path.relative(root, resolved);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
async function readJailedTextFile(rootDir, relCandidates, maxBytes = 5_000_000){
  if(!fs.existsSync(rootDir)) return null;
  let realRoot;
  try{ realRoot = fs.realpathSync(rootDir); }catch{ return null; }
  for(const rel of relCandidates){
    const candidate = path.resolve(realRoot, rel);
    if(!isPathInside(realRoot, candidate)) continue;
    try{
      if(!fs.existsSync(candidate)) continue;
      const realTarget = fs.realpathSync(candidate);
      if(!isPathInside(realRoot, realTarget)) continue;
      const stat = fs.statSync(realTarget);
      if(!stat.isFile() || stat.size > maxBytes) continue;
      return await fs.promises.readFile(realTarget, "utf8");
    }catch{}
  }
  return null;
}
const ARTIFACT_SKIP_DIRS = new Set([".git", ".grok", "node_modules", ".next", "__pycache__", ".scratch"]);
function listSafeArtifacts(runDir, { maxFiles = 500, maxDepth = 8 } = {}){
  if(!fs.existsSync(runDir)) return { exists:false, files:[], truncated:false };
  let realRoot;
  try{ realRoot = fs.realpathSync(runDir); }catch{ return { exists:false, files:[], truncated:false }; }
  const files = [];
  let truncated = false;
  function walk(dir, depth){
    if(depth > maxDepth || truncated) return;
    let entries;
    try{ entries = fs.readdirSync(dir, { withFileTypes:true }); }catch{ return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for(const entry of entries){
      if(truncated) return;
      if(WORKSPACE_SECRET_NAME_RE.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      let realFull;
      try{ realFull = fs.realpathSync(full); }catch{ continue; }
      if(!isSafeWorkspacePath(realRoot, realFull)) continue;
      let stat;
      try{ stat = fs.statSync(realFull); }catch{ continue; }
      if(stat.isDirectory()){
        if(ARTIFACT_SKIP_DIRS.has(entry.name)) continue;
        walk(realFull, depth + 1);
      }else if(stat.isFile()){
        if(files.length >= maxFiles){ truncated = true; return; }
        const rel = path.relative(realRoot, realFull).split(path.sep).join("/");
        files.push({ path: rel, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) });
      }
    }
  }
  walk(realRoot, 0);
  return { exists:true, files, truncated };
}
function parseJsonlEvents(raw, maxEvents = 5000){
  if(!raw || typeof raw !== "string") return [];
  const events = [];
  for(const line of raw.split(/\r?\n/)){
    const trimmed = line.trim();
    if(!trimmed) continue;
    try{
      events.push(JSON.parse(trimmed));
      if(events.length >= maxEvents) break;
    }catch{}
  }
  return events;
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
  "google/gemini-4-helium": { prompt:1.50, completion:7.50 },
  "google/gemini-helium": { prompt:1.50, completion:7.50 },
  "google/gemini-4-hydrogen": { prompt:1.50, completion:7.50 },
  "google/gemini-4-neon": { prompt:3.00, completion:15.00 },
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
  globalTestPool.cancelWaiters(jobId);
  const controllers=jobControllers.get(jobId);
  if(controllers) for(const controller of controllers) controller.abort();
  const children=jobAgentChildren.get(jobId);
  if(children) for(const child of children) child.kill();
  jobControllers.delete(jobId);
  jobAgentChildren.delete(jobId);
}
function abortAllJobResources(){
  globalTestPool.cancelAllWaiters();
  for(const jobId of [...jobControllers.keys(), ...jobAgentChildren.keys()]) abortJobResources(jobId);
}

function publicJob(job){
  const jobVersion = job.benchmarkVersion || job.items[0]?.benchmarkVersion || BENCHMARK_VERSION;
  return{
    id:job.id,status:job.status,benchmarkVersion:jobVersion,created:job.created,started:job.started||null,completed:job.completed||null,
    total:job.items.length,done:job.done,failed:job.failed,current:job.current,error:job.error||null,
    items:job.items.map(item=>({
      resultId:item.resultId,modelId:item.model.id,model:item.model.display_name,testId:item.test.id,
      test:item.test.name,benchmarkVersion:item.benchmarkVersion||jobVersion,status:item.status,error:item.error||null
    }))
  };
}
function updateResultStatus(id,fields){
  const entries=Object.entries(fields).filter(([,value])=>value!==undefined)
    .map(([name,value])=>[name, name==="output" && value===null ? "" : value]);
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
  const itemRows=db.prepare(`SELECT ji.*,m.openrouter_id,m.display_name,m.provider,m.source,m.color,m.created AS model_created,m.sort_order,m.archived,m.reasoning_level AS model_reasoning_level,r.reasoning_level AS result_reasoning_level,r.benchmark_version AS result_benchmark_version,r.rubric_json AS result_rubric_json,r.created AS result_created
    FROM job_items ji
    JOIN models m ON m.id=ji.model_id
    JOIN results r ON r.id=ji.result_id
    WHERE ji.job_id=? ORDER BY ji.position`).all(id);
  const items=[];
  for(const itemRow of itemRows){
    const classified=classifyResultVersion({
      benchmark_version:itemRow.result_benchmark_version,
      rubric_json:itemRow.result_rubric_json,
      test_id:itemRow.test_id,
      created:itemRow.result_created
    });
    const itemVersion=isValidVersion(classified)
      ? classified
      : (isValidVersion(itemRow.result_benchmark_version)?itemRow.result_benchmark_version:BENCHMARK_VERSION);
    const test=getTestById(itemRow.test_id,itemVersion)||ALL_TESTS_BY_ID[itemRow.test_id];
    if(!test)continue;
    // Prefer the snapshotted result effort so a one-off "rerun at high" survives restarts.
    const reasoningLevel=itemRow.result_reasoning_level||itemRow.model_reasoning_level||null;
    items.push({
      resultId:Number(itemRow.result_id),
      benchmarkVersion:itemVersion,
      model:{ id:Number(itemRow.model_id),openrouter_id:itemRow.openrouter_id,display_name:itemRow.display_name,provider:itemRow.provider,source:itemRow.source||"openrouter",color:itemRow.color,created:itemRow.model_created,sort_order:itemRow.sort_order,archived:itemRow.archived,reasoning_level:reasoningLevel },
      test,status:itemRow.status,error:itemRow.error||null,started:itemRow.started||null,completed:itemRow.completed||null
    });
  }
  return{
    id:row.id,status:row.status,benchmarkVersion:items[0]?.benchmarkVersion||BENCHMARK_VERSION,created:Number(row.created),started:row.started||null,completed:row.completed||null,
    done:Number(row.done||0),failed:Number(row.failed||0),current:parseJson(row.current_json,null),error:row.error||null,
    cancelRequested:row.status==="cancelling",items
  };
}
const VALID_REASONING_LEVELS=new Set(["none","minimal","low","medium","high","xhigh","max","ultra"]);
function normalizeReasoningLevel(level){
  if(level==null||level==="") return null;
  const value=String(level).trim().toLowerCase();
  return VALID_REASONING_LEVELS.has(value)?value:null;
}
function isCoveredRow(row){
  if(!row) return false;
  if(isScoredRow(row)) return true;
  if(row.status==="running" || row.status==="queued") return true;
  if(row.status!=="complete" && row.status!=="override") return false;
  const hasCorrectness=row.correctness!=null && String(row.correctness).trim()!=="" && Number.isFinite(Number(row.correctness));
  return Boolean(row.has_output || hasCorrectness);
}
// Current Score Override target for (modelId, testId, version): newest covered run
// in the active battery (whether already scored or a newer completed rerun awaiting
// grading), falling back to the newest run if none is covered. Matches client
// scoreOverrideTarget() in tester.html.
function findCurrentBatteryResult(modelId, testId, version){
  const query=db.prepare(`SELECT id,created,model_id,test_id,status,scored,score,has_output,correctness,benchmark_version,list_rubric AS rubric_json
    FROM result_index INDEXED BY idx_result_index_model_test
    WHERE model_id=? AND test_id=?
    ORDER BY created DESC, id DESC`);
  let newest=null;
  for(const row of query.iterate(Number(modelId), testId)){
    if(classifyResultVersion(row)!==version) continue;
    if(!newest) newest=row;
    if(isCoveredRow(row)) return row;
  }
  return newest;
}
function hasCompletedBatteryResult(modelId, testId, version){
  if(!getTestById(testId, version)) return false;
  const query=db.prepare(`SELECT id,created,model_id,test_id,status,scored,score,benchmark_version,list_rubric AS rubric_json
    FROM result_index INDEXED BY idx_result_index_model_test
    WHERE model_id=? AND test_id=?`);
  for(const row of query.iterate(Number(modelId), testId)){
    if(!(row.status==="complete" || row.status==="override" || isScoredRow(row))) continue;
    if(classifyResultVersion(row)===version) return true;
  }
  return false;
}
function createPersistedJob(models,tests,reasoningOverride=undefined,version=BENCHMARK_VERSION,{onlyMissing=false}={}){
  const id=randomUUID(),created=Date.now(),items=[];
  // undefined = use each model's current setting. null/valid string = pin this job to that effort.
  const forcedReasoning=reasoningOverride===undefined?undefined:normalizeReasoningLevel(reasoningOverride);
  const pairs=[];
  for(const model of models){
    const reasoningLevel=forcedReasoning!==undefined?forcedReasoning:(model.reasoning_level||null);
    const runModel={ ...model, reasoning_level:reasoningLevel };
    for(const test of tests){
      if(onlyMissing && hasCompletedBatteryResult(model.id, test.id, version)) continue;
      pairs.push({ model:runModel, test });
    }
  }
  if(!pairs.length){
    const error=new Error(`All selected tests are already complete for ${version}`);
    error.status=400;
    throw error;
  }
  const initialRubric=JSON.stringify({ battery: version });
  db.exec("BEGIN IMMEDIATE");
  try{
    const total=pairs.length;
    db.prepare("INSERT INTO jobs(id,status,created,total,done,failed) VALUES(?,?,?,?,0,0)").run(id,"queued",created,total);
    const nextResultId=syncedIdAllocator("results","results");
    const nextJobItemId=syncedIdAllocator("job_items","job_items");
    let position=0;
    for(const { model:runModel, test } of pairs){
      const info=db.prepare(`INSERT INTO results(
        id,model,test,score,corr,qual,date,notes,type,output,created,
        test_id,model_id,status,correctness,quality,scored,batch_id,benchmark_version,run_index,run_total,reasoning_level,rubric_json
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        nextResultId(),runModel.display_name,test.name,"","","",dateStamp(created),"",test.outputType,"",created,
        test.id,runModel.id,"queued",null,null,0,id,version,1,1,runModel.reasoning_level,initialRubric
      );
      const resultId=Number(info.lastInsertRowid);
      db.prepare("INSERT INTO job_items(id,job_id,result_id,model_id,test_id,position,status) VALUES(?,?,?,?,?,?,'queued')")
        .run(nextJobItemId(),id,resultId,runModel.id,test.id,position++);
      items.push({ model:runModel,test,benchmarkVersion:version,resultId,runIndex:1,runTotal:1,status:"queued",error:null,started:null,completed:null });
    }
    db.exec("COMMIT");
  }catch(error){db.exec("ROLLBACK");throw error;}
  return{id,status:"queued",benchmarkVersion:version,created,started:null,completed:null,done:0,failed:0,current:null,error:null,cancelRequested:false,items};
}

if(!PAUSE_QUEUE)for(const row of db.prepare("SELECT id FROM jobs WHERE status='queued' ORDER BY created,id").all()){
  if(!jobBelongsToQueueBatteries(row.id)) continue;
  const job=loadPersistedJob(row.id);
  if(job){jobs.set(job.id,job);jobQueue.push(job);}
}

function agentChildEnv(sources, { benchmarkVersion = BENCHMARK_VERSION, test = null } = {}){
  const env={};
  for(const key of ["PATH","Path","PATHEXT","SystemRoot","SYSTEMROOT","WINDIR","COMSPEC","TEMP","TMP","TMPDIR","HOME","USERPROFILE","HOMEDRIVE","HOMEPATH","LANG","LC_ALL","NODE_NO_WARNINGS"]){
    if(process.env[key]!=null)env[key]=process.env[key];
  }
  const sourceList=Array.isArray(sources)?sources:[sources];
  for(const source of sourceList){
    const prov=providerFor(source);
    // Only expose the credential the selected provider needs, so an LM Studio child
    // never receives the Qwen or OpenRouter key.
    if(prov.id==="openrouter") env.OPENROUTER_API_KEY=OPENROUTER_KEY;
    else if(prov.id==="qwen"){ env.QWEN_API_KEY=QWEN_KEY; env.QWEN_BASE_URL=QWEN_API_BASE; }
    else if(prov.id==="zai"){ env.Z_AI_API_KEY=ZAI_KEY; env.ZAI_BASE_URL=ZAI_API_BASE; }
    else if(prov.id==="xai"){ env.GROK_API_KEY=XAI_KEY; env.XAI_BASE_URL=XAI_API_BASE; }
    else if(prov.id==="google"){ env.GOOGLE_API_KEY=GOOGLE_KEY; env.GOOGLE_API_BASE=GOOGLE_API_BASE; }
  }
  // The runner must work to the same clock the prompt viewer shows.
  if(benchmarkVersion===V3_VERSION){
    for(const key of ["PG_TEST_MAX_MS","PG_TEST_WRAPUP_MS"]) if(process.env[key]!=null) env[key]=process.env[key];
  }
  const isV3ToolOrSpecial = benchmarkVersion === V3_VERSION && (
    test?.tier === "tooling" ||
    test?.tier === "cybersec" ||
    Boolean(test?.videoAddendum) ||
    (Array.isArray(test?.capabilities) && test.capabilities.length > 0)
  );
  if(isV3ToolOrSpecial){
    for(const key of [
      "CARGO_HOME","RUSTUP_HOME","APPDATA","LOCALAPPDATA","ProgramFiles","ProgramFiles(x86)",
      "XDG_CONFIG_HOME","XDG_CACHE_HOME","XDG_DATA_HOME",
      "PG_BLENDER_BIN","PG_GODOT_BIN","PG_CARGO_BIN","PG_FFMPEG_BIN","PG_HYPERFRAMES_BIN","PG_CYBERSEC_DIR"
    ]){
      if(process.env[key]!=null) env[key]=process.env[key];
    }
    // Host runner proxy reads ELEVENLABS_API_KEY inside Node and scrubs child shells via scrubChildEnv.
    // Never pass ELEVENLABS_API_KEY for V2 tests or tests without elevenlabs capability.
    if(Array.isArray(test?.capabilities) && test.capabilities.includes("elevenlabs") && process.env.ELEVENLABS_API_KEY){
      env.ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
    }
  }
  return env;
}
function runAgentTest(model, test, onProgress, jobId=null, { extraArgs=[], extraSources=[], timeoutMs=AGENT_TEST_TIMEOUT_MS, idleMs=0, benchmarkVersion=BENCHMARK_VERSION }={}){
  return new Promise((resolve, reject)=>{
    const started=Date.now();
    const prov=providerFor(model.source);
    const endpoint=`${prov.base}/chat/completions`;
    const args=[path.join(__dirname,"agent-runner.mjs"), test.id, "--version", benchmarkVersion, "--model", providerModelId(model, prov), "--endpoint", endpoint, "--source", prov.id, ...(test.maxSteps?["--max-steps", String(test.maxSteps)]:[]), ...(model.reasoning_level?["--reasoning",model.reasoning_level]:[]), ...extraArgs];
    const child=spawn(process.execPath,args,{
      cwd:__dirname,
      env:agentChildEnv([model.source,...extraSources],{ benchmarkVersion, test }),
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
        let failed=null;
        if(extraArgs.length&&match){ try{ failed=JSON.parse(match[1]); }catch{} }
        const error=new Error(failed?.error||`Agent runner exited ${code}. ${(stderr || output).slice(-1000)}`);
        if(failed) error.runMeta={ usage:failed.usage, durationMs:failed.durationMs, finishReason:failed.timedOut?"time_limit":null };
        reject(error);
        return;
      }
      let result;
      try{ result=JSON.parse(match[1]); }catch(error){ reject(new Error(`Could not parse agent result: ${error.message}`)); return; }
      resolve({
        output:output.replace(/\nPG_RESULT_JSON:.*\s*$/s,"").trim(),
        finishReason:result.timedOut ? "time_limit" : result.finished ? "done" : "step_limit",
        usage:result.usage || {},
        // The runner's clock spans restarts; this process's clock only covers the last one.
        durationMs:result.durationMs ?? Date.now()-started,
        correctness:result.correctness!=null && Number.isFinite(Number(result.correctness)) ? Number(result.correctness) : null,
        metadata:result
      });
    });
  });
}

// V2 one-shot: the runner handles retries and resume, this adds the routes and the render.
// Outside the repo and user profile on purpose: CLI harnesses walk parent folders for
// CLAUDE.md/AGENTS.md and skills, and benchmark runs must measure raw model capability.
const PG_ROOT=path.resolve(process.env.PG_ARENA_ROOT||(process.platform==="win32"?"C:\\pg-arena":path.join(os.tmpdir(),"pg-arena")));
const ONESHOT_ROOT=path.resolve(process.env.PG_ONESHOT_DIR||path.join(PG_ROOT,"v2"));
// Renaming V3 to V2 must not strand existing checkpoints or rendered trailers.
// An explicit test root stays fixed; normal launches keep V3 rows under v3/.
const V3_ONESHOT_ROOT=process.env.PG_ONESHOT_DIR?ONESHOT_ROOT:path.resolve(PG_ROOT,"v3");
const ONESHOT_SILENT_MS=Math.max(30*60_000,Number(process.env.PG_ONESHOT_SILENT_MS||60*60_000));
const RENDER_TIMEOUT_MS=Math.max(60_000,Number(process.env.PG_RENDER_TIMEOUT_MS||45*60_000));
function oneShotDir(resultId,version=db.prepare("SELECT benchmark_version FROM result_index WHERE id=?").get(Number(resultId))?.benchmark_version){
  const id=Number(resultId);
  return path.join(String(version||"").startsWith("v3")?V3_ONESHOT_ROOT:ONESHOT_ROOT,`r${id}`);
}
const disabledFallbacks=new Set();
function oneShotFallback(model,prov){
  const id=String(model.openrouter_id||"");
  let candidate=null;
  if(prov.id==="openrouter"){
    if(id.startsWith("x-ai/")&&XAI_KEY) candidate=providerFor("xai");
    else if(id.startsWith("google/")&&GOOGLE_KEY&&process.env.PG_DISABLE_GOOGLE_FALLBACK!=="1") candidate=providerFor("google");
  }else if(prov.id!=="lm-studio"&&OPENROUTER_KEY&&id.includes("/")){
    candidate=providerFor("openrouter");
  }
  return candidate&&!disabledFallbacks.has(candidate.id)?candidate:null;
}
// Top levels differ by model (max, xhigh or high) and OpenRouter's labels can differ from the
// vendor's, so read the real ones. Picking xhigh or max in the roster means "as far as it goes".
const EFFORT_RANK=["none","minimal","low","medium","high","xhigh","max","ultra"];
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
  if(model.source==="grok-cli"){
    const cliModel=normalizeGrokModelId(model.openrouter_id);
    return {reasoning:mapGrokEffort(level,cliModel),maxTokens:null,pricing:null};
  }
  if(providerFor(model.source).id!=="openrouter") return {reasoning:level,maxTokens:null,pricing:null};
  const id=String(model.openrouter_id||"");
  const catalog=await openRouterCatalog(id);
  const entry=catalog.get(id)||catalog.get(id.split(":")[0]);
  const top=[...(entry?.reasoning?.supported_efforts||[])].sort((a,b)=>EFFORT_RANK.indexOf(b)-EFFORT_RANK.indexOf(a))[0];
  const wantsTop=level==="xhigh"||level==="max";
  return {reasoning:wantsTop?(top||"xhigh"):level,maxTokens:entry?.top_provider?.max_completion_tokens||null,pricing:entry?.pricing||null};
}
async function runOneShotTest(baseModel,test,onProgress,jobId,resultId,isStopping,benchmarkVersion=BENCHMARK_VERSION){
  const started=Date.now();
  const runDir=oneShotDir(resultId);
  const runKey=String(db.prepare("SELECT created FROM result_index WHERE id=?").get(resultId)?.created??"");
  const limits=await oneShotLimits(baseModel);
  const model={...baseModel,reasoning_level:limits.reasoning};
  updateResultStatus(resultId,{reasoning_level:limits.reasoning});
  // V2 no-shell one-shot tests keep subscription CLI routing intact (except repo-backed/collab).
  // V3 measures raw model capability via direct API agent-runner.mjs for ALL 9 tests by default
  // so no user CLI config/settings/hooks/plugins/memory can skew scores (opt-in: PG_V3_ALLOW_SUBSCRIPTION_CLI=1).
  const isV3=String(benchmarkVersion||"").startsWith("v3");
  const allowV3SubCli=process.env.PG_V3_ALLOW_SUBSCRIPTION_CLI==="1";
  const isExplicitCliSource=isV3 && baseModel.source==="grok-cli";
  const noApiFallback=process.env.PG_SUBSCRIPTION_NO_API_FALLBACK==="1" || isExplicitCliSource;
  const needsAgentRunner=Boolean(
    !isExplicitCliSource && (
      (isV3 && !allowV3SubCli) ||
      test.repoPath ||
      (!isV3 && (
        test.tier==="collab" ||
        test.tier==="tooling" ||
        test.tier==="cybersec" ||
        test.videoAddendum ||
        (Array.isArray(test.capabilities) && test.capabilities.length>0)
      ))
    )
  );
  const route=needsAgentRunner?null:subscriptionRoute(baseModel,{ isV3 });
  let viaPlan=null,planError=null,planFallbackReason=null;
  if(route){
    try{
      const routeEffort=route.harness==="grok"?limits.reasoning:(limits.reasoning||"high");
      viaPlan=await runSubscriptionTest({route,test,version:benchmarkVersion,effort:routeEffort,maxTokens:limits.maxTokens,pricing:limits.pricing,runDir,runKey,onProgress,isStopping,
        trackChild:child=>{if(jobId) trackAgentChild(jobId,child);return()=>{if(jobId) untrackAgentChild(jobId,child)}}});
    }catch(error){
      const decision=shouldFallbackFromSubscription(error,{isV3,noApiFallback,isStopping:isStopping()});
      if(!decision.fallback) throw error;
      // Subscription CLI unauthenticated, missing day-0 model slug, or out of quota: start clean on OpenRouter/API.
      planError=String(error.message||error).slice(0,300);
      planFallbackReason=decision.reason;
      console.log(`[subscription-fallback] ${route.via} (${decision.reason}) -> ${providerFor(model.source).label}: ${planError.slice(0,160)}`);
      // Keep cybersec-telemetry.jsonl intact on cybersec fallback so completed/blocked challenges resume without losing disclosures or double-billing.
      const cleanupNames=["work","session","cli.json","cli-collab.json","codex-home","events.jsonl","el-tool.mjs","grok-prompt.txt"];
      if(test.tier!=="cybersec") cleanupNames.push(CYBERSEC_TELEMETRY_FILE);
      for(const name of cleanupNames) fs.rmSync(path.join(runDir,name),{recursive:true,force:true});
      try{
        for(const name of fs.readdirSync(runDir)){
          if(/^(?:cybersec-tool-\d+\.mjs|codex-cybersec-\d+|mcp-cybersec-\d+\.json|grok-cybersec-prompt-\d+\.txt)$/.test(name)){
            fs.rmSync(path.join(runDir,name),{recursive:true,force:true});
          }
        }
      }catch(cleanupErr){ console.warn("  subscription-fallback cleanup skipped:",cleanupErr?.message||cleanupErr); }
    }
  }
  if(viaPlan) return finishOneShot(viaPlan,test,runDir,jobId,onProgress,resultId,benchmarkVersion);
  const fallback=oneShotFallback(model,providerFor(model.source));
  let readDirArg=[];
  if(test.repoPath){
    const readRepo=process.env.PG_PENGI_REPO_DIR||test.repoPath;
    if(!readRepo||!fs.existsSync(readRepo)||!fs.statSync(readRepo).isDirectory()) throw new Error(`Required repository directory is missing: ${readRepo||test.repoPath}`);
    readDirArg=["--read-dir",fs.realpathSync(readRepo)];
  }
  let result;
  try{
    result=await runAgentTest(model,test,onProgress,jobId,{
      // No clock on one-shot runs: the runner only ends when it goes completely silent.
      timeoutMs:0, idleMs:ONESHOT_SILENT_MS,
      benchmarkVersion,
      extraSources:fallback?[fallback.id]:[],
      extraArgs:["--run-dir",runDir,"--run-key",runKey,...readDirArg,...(limits.maxTokens?["--max-tokens",String(limits.maxTokens)]:[]),...(fallback?["--fallback-endpoint",`${fallback.base}/chat/completions`,"--fallback-source",fallback.id,"--fallback-model",providerModelId(model,fallback)]:[])]
    });
  }catch(error){
    const msg=String(error?.message||error);
    if(fallback && new RegExp(`(?:^|\\b)${fallback.id}\\s+fallback\\s+failed\\s*\\(HTTP\\s*(?:401|402|403)\\b`, "i").test(msg)){
      disabledFallbacks.add(fallback.id);
      console.log(`[fallback] disabled ${fallback.id} fallback for this server session after auth/billing error`);
    }
    throw error;
  }
  const output=(result.metadata?.outputPath && fs.existsSync(result.metadata.outputPath))
    ? fs.readFileSync(result.metadata.outputPath,"utf8")
    : (result.output||"");
  const autoCorrectness=(test.autograded || result.metadata?.autograded) && Number.isFinite(Number(result.metadata?.correctness))
    ? Number(result.metadata.correctness)
    : null;
  return finishOneShot({...result,output,correctness:autoCorrectness,metadata:{...result.metadata,via:providerFor(model.source).label,...(planError?{planError,planFallbackReason}:{})}},test,runDir,jobId,onProgress,resultId,benchmarkVersion);
}
async function finishOneShot(result,test,runDir,jobId,onProgress,resultId,benchmarkVersion=BENCHMARK_VERSION){
  const finishing=Date.now();
  const elapsedMs=()=>result.durationMs+Date.now()-finishing;
  let metadata=result.metadata;
  if(test.render==="hyperframes"){
    const renderSource=metadata?.videoDir||path.join(runDir,"work");
    onProgress({phase:"rendering",elapsedMs:elapsedMs()});
    metadata={...metadata,...await queueRender(()=>renderTrailer(runDir,test,jobId,{ benchmarkVersion, sourceDir:renderSource }))};
    if(metadata.video&&trailerStore.enabled){
      onProgress({phase:"sharing video",elapsedMs:elapsedMs()});
      try{metadata.video.storage=await trailerStore.publish(resultId,path.join(runDir,"trailer.mp4"))}
      catch(error){metadata.video.syncError=error.message}
    }
  }
  return {...result,metadata,durationMs:elapsedMs()};
}
let trailerSyncBusy=false;
async function syncTrailerVideos(){
  if(!trailerStore.enabled||trailerSyncBusy||shuttingDown)return;
  trailerSyncBusy=true;
  try{
    const rows=db.prepare(TRAILER_SYNC_QUERY).all();
    for(const row of rows){
      if(shuttingDown)break;
      const video=parseJson(row.rubric_json,{})?.agent?.video;
      if(!video||video.storage)continue;
      const file=path.join(oneShotDir(row.id,row.benchmark_version),"trailer.mp4");
      if(!fs.existsSync(file))continue;
      try{
        const storage=await trailerStore.publish(row.id,file);
        // Re-read after the upload so concurrent scoring changes stay intact.
        const current=parseJson(db.prepare("SELECT rubric_json FROM results WHERE id=?").get(row.id)?.rubric_json,{});
        if(current?.agent?.video?.bytes!==video.bytes)continue;
        current.agent.video.storage=storage;delete current.agent.video.syncError;
        db.prepare("UPDATE results SET rubric_json=? WHERE id=?").run(JSON.stringify(current),row.id);
      }catch(error){console.warn(`  Trailer ${row.id}: ${error.message}`)}
    }
  }finally{trailerSyncBusy=false}
}
let renderQueue=Promise.resolve();
function queueRender(task){
  const run=renderQueue.then(task,task);
  renderQueue=run.catch(()=>{});
  return run;
}
// Only treat <audio> as renderable if an HTML file points src= at a real local file in dest.
function hasStaticLocalAudio(dest){
  const root=path.resolve(dest);
  for(const {path:file} of listWorkspaceFiles(root)){
    if(!/\.html?$/i.test(file)) continue;
    const html=fs.readFileSync(path.join(root,file),"utf8");
    const tags=html.match(/<audio\b[^>]*>/gi)||[];
    for(const tag of tags){
      const src=tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1]?.trim();
      if(!src || /^(?:data:|blob:|https?:|\/\/)/i.test(src)) continue;
      const clean=src.split(/[?#]/)[0];
      const abs=clean.startsWith("/")?path.join(root,clean):path.resolve(root,path.dirname(file),clean);
      const rel=path.relative(root,abs);
      if(rel && !rel.startsWith("..") && !path.isAbsolute(rel) && fs.existsSync(abs) && fs.statSync(abs).isFile()) return true;
    }
  }
  return false;
}
function renderedHasAudio(file){
  const ffprobeBin=process.env.FFPROBE_PATH||"ffprobe";
  try{
    const out=execFileSync(ffprobeBin,["-v","error","-select_streams","a","-show_entries","stream=codec_type","-of","csv=p=0",file],{encoding:"utf8",windowsHide:true});
    return { probed:true, hasAudio:out.trim().length>0 };
  }catch(error){
    console.warn(`  Audio probe skipped (${error.code||error.message}); set FFPROBE_PATH or ensure ffprobe is on PATH`);
    return { probed:false, hasAudio:null };
  }
}
function renderWithHyperframes({cwd,out,jobId}){
  return renderHyperframes({cwd,out,timeoutMs:RENDER_TIMEOUT_MS,kill:terminateProcessTree,onChild:child=>{
    if(!jobId) return ()=>{};
    trackAgentChild(jobId,child);
    return ()=>untrackAgentChild(jobId,child);
  }});
}
function currentGeneration(row){
  return db.prepare("SELECT row_gen FROM result_index WHERE id=?").get(row.id)?.row_gen===row.row_gen;
}
// Reused IDs must never share a pending disk read, running job or render destination.
const explainerKey=row=>`${row.id}:${row.row_gen}`;
const explainerJobs=new Map();
const explainerPending=new Map();
function explainerConfigError(){
  if(!explainerProviders().length) return NO_EXPLAINER_KEY_ERROR;
  return process.env.ELEVENLABS_API_KEY?.trim()?null:VOICE_KEY_ERROR;
}
function startCybersecExplainer(row,run){
  const id=Number(row.id),key=explainerKey(row);
  if(explainerJobs.has(key)) return explainerJobs.get(key);
  const job={ status:"running", phase:"narrating", startedAt:Date.now() };
  explainerJobs.set(key,job);
  job.promise=generateCybersecExplainer({
    runDir:oneShotDir(id,row.benchmark_version),rowGen:row.row_gen,isCurrent:()=>currentGeneration(row),
    run:{ score:Number(row.score), ...run.result, ...run, model:row.model },
    csp:ONESHOT_RENDER_CSP,
    render:({cwd,out})=>queueRender(()=>renderWithHyperframes({cwd,out,jobId:`explainer-${key}`})),
    onPhase:phase=>{ job.phase=phase; }
  }).then(outcome=>{
    if(outcome.status==="error") console.warn(`  Cybersec explainer ${id}: ${outcome.error}`);
  }).catch(error=>console.warn(`  Cybersec explainer ${id}: ${error.message}`)).finally(()=>explainerJobs.delete(key));
  return job;
}
function publicExplainer(row){
  const job=explainerJobs.get(explainerKey(row));
  const saved=readExplainerStatus(oneShotDir(row.id,row.benchmark_version),row.row_gen);
  const configError=explainerConfigError();
  return {
    ...saved,row_gen:row.row_gen,
    ...(job?{ status:"running", phase:job.phase, startedAt:job.startedAt, elapsedMs:Date.now()-job.startedAt, error:null }:{}),
    keyConfigured:!configError,configError
  };
}
function cybersecRow(id,requireCybersec=true){
  const row=db.prepare("SELECT r.*, ri.row_gen, ri.output_version, CAST(COALESCE(r.output, ro.output, '') AS BLOB) AS output FROM results r JOIN result_index ri ON ri.id=r.id LEFT JOIN result_outputs ro ON ro.result_id=r.id WHERE r.id=?").get(Number(id));
  if(row) row.output=decodeBlobText(row.output);
  return row && (!requireCybersec || row.type==="cybersec" || row.test_id==="cybersec-2026") ? row : null;
}
// A synced run may have only the nested output.json envelope. Take the first
// populated breakdown and timeline independently, even when disk holds an empty array.
async function cybersecData(row){
  const runDir=oneShotDir(row.id,row.benchmark_version);
  const [raw,trace]=await Promise.all([
    readJailedTextFile(runDir,["result.json","work/result.json"]),
    readJailedTextFile(runDir,["events.jsonl","work/events.jsonl"])
  ]);
  const disk=parseJson(raw,null),rubric=parseJson(row.rubric_json,{})||{};
  const saved=rubric.cybersec || rubric.agent?.cybersec;
  const output=row.type==="cybersec"?parseJson(row.output,null):null;
  const sources=[disk?.result,disk,saved?.result,saved,output?.result,output].filter(Boolean);
  const firstList=lists=>lists.find(list=>Array.isArray(list)&&list.length)||[];
  const challenges=firstList(sources.flatMap(s=>[s.challenges,s.results]));
  const events=firstList([parseJsonlEvents(trace),...sources.map(s=>s.events)]);
  const number=values=>values.find(n=>n!=null && String(n).trim() && Number.isFinite(Number(n)));
  const rawScore=number([...sources.flatMap(s=>[s.score,s.totalScore]),rubric.agent?.score,row.score]);
  const score=rawScore==null?null:Number(rawScore);
  const maxScore=Number(number(sources.map(s=>s.maxScore)))||100;
  const result={...sources[0],model:row.model||sources[0]?.model,score,maxScore,challenges};
  return {resultId:row.id,score,maxScore,result,events,audit:cybersecAudit(row,rubric,result,disk)};
}
// Saved audit first; runs from before the audit existed are rebuilt from whatever logs remain.
function cybersecAudit(row,rubric,result,disk=null){
  if(rubric.cybersec?.audit) return rubric.cybersec.audit;
  if(disk?.audit) return disk.audit;
  const requested=rubric.agent?.model || db.prepare("SELECT openrouter_id FROM models WHERE id=?").get(Number(row.model_id))?.openrouter_id || row.model;
  return auditCybersecRun({
    runDir:oneShotDir(row.id,row.benchmark_version), requestedModel:requested, since:Number(row.started||row.created||0),
    challenges:Array.isArray(result?.challenges)?result.challenges:[]
  });
}
// A failed render is the model's result, not a harness error: it keeps its source and the
// error shows in the viewer. Only V2 pengi-trailer auto-injects its default soundtrack.
function renderTrailer(runDir,test,jobId,{ benchmarkVersion=BENCHMARK_VERSION, sourceDir=null }={}){
  const source=sourceDir?path.resolve(sourceDir):path.join(runDir,"work"),dest=path.join(runDir,"render"),out=path.join(runDir,"trailer.mp4");
  if(!fs.existsSync(source)||!fs.existsSync(path.join(source,"index.html"))){
    return Promise.resolve({renderError:"index.html was not created in the HyperFrames workspace"});
  }
  fs.rmSync(dest,{recursive:true,force:true});fs.rmSync(out,{force:true});
  fs.cpSync(source,dest,{recursive:true});
  const entry=path.join(dest,"index.html");
  const html=fs.readFileSync(entry,"utf8");
  const rootMatch=html.match(/<[a-z]+\b[^>]*\bdata-composition-id\b[^>]*>/i);
  if(!rootMatch) return Promise.resolve({renderError:"index.html has no composition root"});
  const csp=`<meta http-equiv="Content-Security-Policy" content="${ONESHOT_RENDER_CSP}">`;
  const withCsp=doc=>/<head[^>]*>/i.test(doc)?doc.replace(/<head[^>]*>/i,match=>match+csp):csp+doc;
  const allowPengiMusic=benchmarkVersion===V2_VERSION && test.id==="pengi-trailer" && Boolean(test.music);
  const injectMusic=doc=>{
    fs.copyFileSync(path.join(__dirname,"fixtures","v2",test.id,test.music),path.join(dest,"pg-music.mp3"));
    const rm=doc.match(/<[a-z]+\b[^>]*\bdata-composition-id\b[^>]*>/i);
    const dur=Number(rm?.[0]?.match(/\bdata-duration\s*=\s*["']?(\d+(?:\.\d+)?)/i)?.[1]);
    const musicDur=Number.isFinite(dur)&&dur>0?Math.min(45,dur):45;
    const audio=`<audio id="pg-music" class="clip" src="pg-music.mp3" data-start="0" data-duration="${musicDur}" data-track-index="90" data-volume="1"></audio>`;
    return rm?doc.replace(rm[0],rm[0]+audio):doc;
  };
  let rooted=html, musicInjected=false;
  if(allowPengiMusic && !hasStaticLocalAudio(dest)){
    rooted=injectMusic(html);
    musicInjected=true;
  }
  fs.writeFileSync(entry,withCsp(rooted));
  // Other pages get it too, or a navigation could leave the policy behind. Files that open
  // with <template> are sub-compositions, which only ever run inside the entry page.
  for(const {path:file} of listWorkspaceFiles(dest)){
    const full=path.join(dest,file);
    if(full===entry||!/\.html?$/i.test(file)) continue;
    const doc=fs.readFileSync(full,"utf8");
    if(!/^\s*<template\b/i.test(doc)) fs.writeFileSync(full,withCsp(doc));
  }
  const execRender=()=>renderWithHyperframes({cwd:dest,out,jobId}).then(({error})=>error?{renderError:error}:{ok:true});
  return execRender().then(res=>{
    if(res.renderError) return res;
    if(allowPengiMusic && !musicInjected){
      const probe=renderedHasAudio(out);
      if(probe.probed && !probe.hasAudio){
        fs.writeFileSync(entry,withCsp(injectMusic(rooted)));
        fs.rmSync(out,{force:true});
        return execRender().then(retry=>retry.renderError?retry:{video:{bytes:fs.statSync(out).size}});
      }
    }
    return {video:{bytes:fs.statSync(out).size}};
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
  const itemVersion=item.benchmarkVersion||job.benchmarkVersion||BENCHMARK_VERSION;
  try{
    // One-shot / V3 tooling runs handle their own retries and resume inside the runner; a
    // failure here is the result, never re-queued by the job layer.
    const result=await runOneShotTest(item.model,item.test,onProgress,job.id,item.resultId,()=>job.cancelRequested||shuttingDown,itemVersion);
    const correctness=Number.isFinite(result.correctness)?result.correctness:null;
    item.status="complete";item.completed=Date.now();
    const runRubric={ battery:itemVersion };
    if(result.metadata){
      runRubric.agent={...result.metadata, ...(Number.isFinite(correctness)?{correctness}:{})};
      if(Array.isArray(result.metadata.toolsUsed)) runRubric.toolsUsed=result.metadata.toolsUsed;
      if(result.metadata.cybersec && typeof result.metadata.cybersec==="object") runRubric.cybersec=result.metadata.cybersec;
    }
    if(result.reasoningChars) runRubric.reasoningChars=result.reasoningChars;
    if(result.attempts>1) runRubric.attempts=result.attempts;
    if(result.maxTokens) runRubric.maxTokens=result.maxTokens;
    if(result.providerRetries) runRubric.providerRetries=result.providerRetries;
    if(result.providerErrors?.length) runRubric.providerErrors=result.providerErrors;
    const isAutograded=Boolean(item.test.autograded || result.metadata?.autograded);
    const rawAutoScore=isAutograded ? (result.metadata?.score ?? result.metadata?.cybersec?.score ?? null) : null;
    const autoScore=rawAutoScore!=null && Number.isFinite(Number(rawAutoScore)) ? clampInt(Number(rawAutoScore),0,100) : null;
    let finalCorrectness=correctness;
    let finalQuality=null;
    let finalScore="";
    let finalScored=0;
    if(autoScore!=null){
      finalScored=1;
      finalScore=String(autoScore);
      finalCorrectness=result.metadata?.correctness!=null && Number.isFinite(Number(result.metadata.correctness))
        ? clampInt(result.metadata.correctness,0,70)
        : clampInt(Math.round(autoScore*0.7),0,70);
      finalQuality=result.metadata?.quality!=null && Number.isFinite(Number(result.metadata.quality))
        ? clampInt(result.metadata.quality,0,30)
        : clampInt(autoScore-finalCorrectness,0,30);
    }
    updateResultStatus(item.resultId,{
      status:"complete",output:result.output,
      correctness:finalCorrectness,corr:finalCorrectness==null?"":String(finalCorrectness),
      quality:finalQuality,qual:finalQuality==null?"":String(finalQuality),
      score:finalScore,scored:finalScored,
      duration_ms:result.durationMs,
      finish_reason:result.finishReason||"stop",usage_json:JSON.stringify(result.usage||{}),
      rubric_json:JSON.stringify(runRubric),completed:item.completed,error:null
    });
    // Runs on its own: the benchmark result is already saved and a failed video can't touch it.
    if(runRubric.cybersec?.audit && !shuttingDown) startCybersecExplainer(cybersecRow(item.resultId),runRubric.cybersec);
  }catch(error){
    item.completed=Date.now();
    if(shuttingDown){
      item.status="queued";item.error="Resuming after server restart";item.started=null;item.completed=null;
      updateResultStatus(item.resultId,{status:"queued",error:null,started:null,completed:null});
    }else{
      item.error=job.cancelRequested?"Cancelled by user":error.message;
      item.status=job.cancelRequested?"cancelled":"error";
      const runMeta=error.runMeta||{};
      const errRubric={ battery:itemVersion };
      if(runMeta.reasoningChars) errRubric.reasoningChars=runMeta.reasoningChars;
      if(runMeta.attempts) errRubric.attempts=runMeta.attempts;
      if(runMeta.maxTokens) errRubric.maxTokens=runMeta.maxTokens;
      if(runMeta.providerErrors?.length) errRubric.providerErrors=runMeta.providerErrors;
      updateResultStatus(item.resultId,{
        status:item.status,error:item.error,duration_ms:runMeta.durationMs||Date.now()-item.started,
        finish_reason:runMeta.finishReason||null,usage_json:runMeta.usage?JSON.stringify(runMeta.usage):null,
        rubric_json:JSON.stringify(errRubric),completed:item.completed
      });
    }
  }
  persistItem(job,item);refreshJobCounts(job);persistJob(job);
}
// Tests inside one job pull from the shared global test-worker pool (fairly across
// concurrent jobs), capped per job by TEST_CONCURRENCY and server-wide by
// GLOBAL_TEST_CONCURRENCY. V3 multi-test jobs start slowest outliers first.
async function processJob(job){
  if(job.cancelRequested||job.status==="cancelled"){finalizeCancellation(job);return;}
  job.status="running";job.started=job.started||Date.now();job.completed=null;job.error=null;
  refreshJobCounts(job);persistJob(job);
  const pending=job.items.filter(item=>!TERMINAL_ITEM_STATUSES.has(item.status));
  await runJobItemsWithPool({
    jobId:job.id,
    items:pending,
    benchmarkVersion:job.benchmarkVersion,
    perJobConcurrency:TEST_CONCURRENCY,
    pool:globalTestPool,
    isStopped:()=>job.cancelRequested||shuttingDown,
    runItem:item=>runJobItem(job,item)
  });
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

async function livePromptBlueprints(tests, version){
  const isV3=version===V3_VERSION;
  const detected=isV3?detectTools({ versions:"background", rootDir:__dirname }):null;
  const viaCli=isV3 && process.env.PG_V3_ALLOW_SUBSCRIPTION_CLI==="1";
  const blueprints={};
  for(const test of tests){
    const blueprint=buildRuntimePromptBlueprint(test.id, version, detected);
    if(test.retired){
      // These runs used an older system prompt, so only the test prompt itself can be shown as sent.
      blueprints[test.id]={ ...blueprint, system:"", tools:[], followUps:[], messages:[{ role:"user", content:test.prompt }],
        note:"Retired V3 test. This is the test prompt its runs received; the system prompt of that time isn't kept." };
      continue;
    }
    if(blueprint.kind==="cybersec"){
      // Every challenge is its own request, so show all of them, not the summary prompt.
      const { challenges, diagnostic }=await loadCybersecContract();
      blueprint.requests=challenges.map((challenge,index)=>({
        label:`Challenge ${challenge.order??index+1}: ${challenge.title||challenge.id}`,
        messages:buildCybersecMessages({ challenge, index, total:challenges.length })
      }));
      if(!challenges.length) blueprint.note=diagnostic||"The cybersecurity module isn't available on this host, so its challenge prompts can't be shown.";
    }else if(viaCli) blueprint.cliSystem=cliV3SystemPrompt(blueprint.system);
    blueprints[test.id]=blueprint;
  }
  return blueprints;
}
// What a V3 run was really sent before its first reply, when its checkpoint is on this machine.
async function sentMessages(row){
  if(classifyResultVersion(row)!==V3_VERSION) return null;
  const saved=parseJson(await readJailedTextFile(oneShotDir(row.id,row.benchmark_version),["state.json"],50_000_000)||"null",null);
  // Run ids can be reused after a delete, so the checkpoint has to be this run's.
  if(!saved?.key?.endsWith(`|${row.created}`)) return null;
  const messages=saved.chatMessages||saved.messages||[];
  const firstReply=messages.findIndex(message=>message.role==="assistant");
  return firstReply>0?messages.slice(0,firstReply):null;
}
const VIDEO_HEADERS={"Content-Type":"video/mp4","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"};
// Ignore malformed or multipart ranges. Only GET selects a subset of the file.
function sendPlaybackFile(req,res,file,headers=VIDEO_HEADERS,size=fs.statSync(file).size){
  const response={...headers,"Accept-Ranges":"bytes","Content-Length":size};
  const range=req.method==="GET" && /^bytes=(?:(\d+)-(\d*)|-(\d+))$/i.exec(req.headers.range||"");
  let slice;
  if(range){
    const [,first,last,suffix]=range;
    const start=suffix?Math.max(0,size-Number(suffix)):Number(first);
    const end=last?Math.min(Number(last),size-1):size-1;
    if(start>end){
      res.writeHead(416,{...response,"Content-Range":`bytes */${size}`,"Content-Length":0});
      return res.end();
    }
    slice={start,end};
    response["Content-Range"]=`bytes ${start}-${end}/${size}`;
    response["Content-Length"]=end-start+1;
  }
  res.writeHead(slice?206:200,response);
  if(req.method==="HEAD" || !size) return res.end();
  // Seeking can cancel an earlier stream while the file is still being read.
  pipeline(fs.createReadStream(file,slice),res,error=>{
    if(error && error.code!=="ERR_STREAM_PREMATURE_CLOSE") console.error("[playback]",error.message);
  });
}
// Fetch the bytes and generation together so a replaced row can't supply another run's HTML.
function playerRow(id){
  return db.prepare(`SELECT ri.id,ri.row_gen,ri.test_id,ri.benchmark_version,ri.created,ri.type,ri.status,
    ri.model,ri.list_rubric AS rubric_json,CAST(COALESCE(r.output, ro.output, '') AS BLOB) AS output
    FROM results r JOIN result_index ri ON ri.id=r.id LEFT JOIN result_outputs ro ON ro.result_id=r.id WHERE r.id=?`).get(id);
}
async function handleApi(req,res,url,voiceHost){
  // A voice host has exactly one workspace as its web root, never Studio or its APIs.
  const pathname=voiceHost?`/api/results/${voiceHost[1]}/work-play${url.pathname}`:url.pathname;
  try{
    if(req.method==="GET" && pathname==="/api/health"){
      const tools=publicToolStatus(detectTools({ versions:"background", rootDir:__dirname }));
      return sendJson(res,200,{
        ok:true,
        app:"model-proving-ground",projectRoot:__dirname,processId:process.pid,bootedAt:BOOTED_AT,
        keyConfigured:Boolean(OPENROUTER_KEY),
        lmStudioUrl:LM_STUDIO_API,
        queueRunning:activeJobCount>0,
        activeJobs:activeJobCount,
        jobConcurrency:JOB_CONCURRENCY,testConcurrency:TEST_CONCURRENCY,globalTestConcurrency:GLOBAL_TEST_CONCURRENCY,
        queuedJobs:jobQueue.length,
        queuePaused:PAUSE_QUEUE,
        queueBatteries:[...QUEUE_BATTERIES],
        version:BENCHMARK_VERSION,
        activeVersion:BENCHMARK_VERSION,
        availableVersions:[V3_VERSION,V2_VERSION],
        tools,
        grokCli:grokCliStatus(),
        staleSources:staleSources(),
        dbPath:DB_PATH,
        dbShared: path.resolve(DB_PATH) !== path.resolve(LOCAL_DB_PATH),
        sync: sync.enabled ? sync.status() : { enabled:false }
      });
    }
    if(req.method==="GET" && pathname==="/api/tools"){
      const refresh=url.searchParams.get("refresh")==="1"||url.searchParams.get("refresh")==="true";
      const detected=detectTools({ refresh, versions:"background", rootDir:__dirname });
      return sendJson(res,200,{ ok:true, ...publicToolStatus(detected), versionsPending:Boolean(detected.versionsPending) });
    }
    if(req.method==="GET" && pathname==="/api/config"){
      const ver=resolveQueryVersion(url.searchParams.get("version"));
      if(!ver.ok) return sendJson(res,400,{ error:ver.error });
      return sendJson(res,200,{ ...publicBenchmarkConfig(ver.version), keyConfigured:Boolean(OPENROUTER_KEY), providers:providerReadiness(), autoSync:catalogSyncSnapshot(), staleSources:staleSources() });
    }
    if(req.method==="GET" && pathname==="/api/tests/prompts"){
      const ver=resolveQueryVersion(url.searchParams.get("version"));
      if(!ver.ok) return sendJson(res,400,{ error:ver.error });
      // Operator-only (loopback server). Returns the EXACT messages + params the
      // LLM receives for each test, built by the same function the runners call,
      // with this host's live tools and clock.
      const battery = getBattery(ver.version);
      const blueprints = await livePromptBlueprints([...battery.tests, ...battery.extraTests, ...battery.retiredTests], ver.version);
      return sendJson(res,200,{ version:ver.version, tests:blueprints });
    }
    if(req.method==="GET" && pathname==="/api/summary"){
      const ver=resolveQueryVersion(url.searchParams.get("version"));
      if(!ver.ok) return sendJson(res,400,{ error:ver.error });
      return sendJson(res,200,buildBatterySummary(ver.version));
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
    if(req.method==="GET" && pathname==="/api/grok-catalog"){
      const refresh=url.searchParams.get("fresh")==="1" || url.searchParams.get("refresh")==="1";
      const catalog=discoverGrokCatalog({ refresh });
      return sendJson(res,200,catalog);
    }
    if(req.method==="GET" && (pathname==="/api/export/csv" || (pathname==="/api/exports" && url.searchParams.get("format")==="csv"))){
      const ver=resolveQueryVersion(url.searchParams.get("version"),{ allowAll:true });
      if(!ver.ok) return sendJson(res,400,{ error:ver.error });
      const csv=resultsToCsv(listResults(ver.version).reverse());
      const body=Buffer.from(csv,"utf8");
      res.writeHead(200,{
        "Content-Type":"text/csv; charset=utf-8",
        "Content-Length":body.length,
        "Content-Disposition":`attachment; filename="proving-ground-${safeDownloadPart(ver.version,"all")}-${dateStamp()}.csv"`,
        "Cache-Control":"no-store"
      });
      return res.end(body);
    }
    if(req.method==="GET" && (pathname==="/api/export" || pathname==="/api/export/json" || pathname==="/api/exports")){
      const ver=resolveQueryVersion(url.searchParams.get("version"),{ allowAll:true });
      if(!ver.ok) return sendJson(res,400,{ error:ver.error });
      const models=db.prepare("SELECT * FROM models ORDER BY sort_order, created, id").all();
      let results=db.prepare("SELECT r.*, CAST(COALESCE(r.output, ro.output, '') AS BLOB) AS output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id ORDER BY r.created, r.id").all().map(row=>({ ...row, output:decodeBlobText(row.output) })); // slop-guard: allow-full-result-list
      if(ver.version!=="all") results=results.filter(row=>resultBelongsToBattery(row,ver.version));
      return sendJson(res,200,{ version:ver.version!=="all"?ver.version:BENCHMARK_VERSION, exportedAt:Date.now(), models, results });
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
          const source=["lm-studio","manual","grok-cli","qwen","zai","xai","stepfun","google"].includes(m.source)?m.source:"openrouter";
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
          const nullableText=(value)=>value==null?null:String(value);
          const nullableJson=(value)=>value==null?null:(typeof value==="string"?value:JSON.stringify(value));
          const values=[
            String(displayName||r.model||""), String(r.test||""), String(r.score||""), String(r.corr||""), String(r.qual||""), String(r.date||""), String(r.notes||""), String(r.type||""), String(r.output||""), Number(r.created||Date.now()), String(r.test_id||""), modelId, String(r.status||"complete"), nullableInt(r.correctness), nullableInt(r.quality), Number(r.scored??0), nullableInt(r.duration_ms), nullableText(r.error), nullableText(r.finish_reason), nullableJson(r.usage_json), nullableJson(r.rubric_json), nullableText(r.batch_id), nullableInt(r.started), nullableInt(r.completed), String(r.benchmark_version||BENCHMARK_VERSION), String(r.source||"auto"), Number(r.run_index??1), Number(r.run_total??1), nullableText(r.reasoning_level)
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
        (SELECT COUNT(*) FROM result_index r WHERE r.model_id=m.id) AS run_count,
        (SELECT COUNT(*) FROM result_index r WHERE r.model_id=m.id AND r.status='complete') AS complete_count
        FROM models m WHERE m.archived=0 ORDER BY m.sort_order,m.created,m.id`).all();
      return sendJson(res,200,rows.map(serializeModel));
    }
    if(req.method==="POST" && pathname==="/api/models"){
      const body=await readBody(req);
      const source=["lm-studio","manual","grok-cli","qwen","zai","xai","stepfun","google"].includes(body.source)?body.source:"openrouter";
      const VALID_REASONING=["none","minimal","low","medium","high","xhigh","max","ultra"];
      let reasoningLevel=VALID_REASONING.includes(body.reasoningLevel)?body.reasoningLevel:null;
      const hasTags=body.tags!==undefined;
      const tags=hasTags?normalizeTags(body.tags):[];
      if(tags.length) ensureTagsInVocabulary(tags);
      const tagsJson=JSON.stringify(tags);
      if(source==="manual"){
        const displayName=String(body.displayName||"").trim();
        if(!displayName || displayName.length>100 || /[\x00-\x1f\x7f]/.test(displayName)) return sendJson(res,400,{ error:"Enter a model name" });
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
      if(source==="grok-cli"){
        const cliModel=normalizeGrokModelId(body.modelId ?? body.openrouterId ?? "");
        if(!cliModel || cliModel.length>180 || /[\u0000-\u001f\u007f\s]/.test(cliModel) || !/^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/.test(cliModel)){
          return sendJson(res,400,{ error:"Enter a valid Grok CLI model id (e.g. grok-5, grok-5-beta, grok-4.7)" });
        }
        const modelId=`grok-cli/${cliModel}`;
        const existing=db.prepare("SELECT * FROM models WHERE openrouter_id=?").get(modelId);
        if(existing&&existing.source!==source) return sendJson(res,409,{ error:"That model id is already pinned from another source" });
        if(hasGrokEffortSuffix(cliModel)){
          reasoningLevel=null;
        }else if(body.reasoningLevel===undefined){
          reasoningLevel=mapGrokEffort(existing?.reasoning_level ?? "xhigh", cliModel);
        }else{
          reasoningLevel=mapGrokEffort(reasoningLevel, cliModel);
        }
        const displayName=String(body.displayName || formatGrokDisplayName(cliModel)).trim().slice(0,100);
        const provider=String(body.provider || (/^grok(?:[-.]|$)/i.test(cliModel)?"xAI":"Grok CLI")).trim().slice(0,60);
        const color=String(body.color || existing?.color || COLORS[db.prepare("SELECT COUNT(*) AS count FROM models").get().count % COLORS.length]);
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
        const VALID=["none","minimal","low","medium","high","xhigh","max","ultra"];
        let level=VALID.includes(body.reasoningLevel)?body.reasoningLevel:null;
        if(model.source==="grok-cli"){
          level=mapGrokEffort(level, normalizeGrokModelId(model.openrouter_id));
        }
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
      const testId=String(body.testId||"").trim();
      const rawVersion=body.benchmarkVersion ?? body.version;
      let version;
      if(rawVersion!=null && String(rawVersion).trim()!==""){
        const v=String(rawVersion).trim();
        if(!isValidVersion(v)) return sendJson(res,400,{ error:`Unknown benchmark version "${v}". Use ${V3_VERSION} or ${V2_VERSION}.` });
        version=v;
      }else{
        const v3Battery=getBattery(V3_VERSION);
        const v2ById=getBattery(V2_VERSION).testById;
        if(v3Battery.testById[testId] || v3Battery.extraTestById?.[testId]) version=BENCHMARK_VERSION;
        else if(v2ById[testId]) version=V2_VERSION;
        else version=BENCHMARK_VERSION;
      }
      const test=getTestById(testId,version);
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
      const rubric=(body.rubric && typeof body.rubric==="object" && !Array.isArray(body.rubric)) ? { ...body.rubric } : {};
      if(body.agentMeta && typeof body.agentMeta==="object") rubric.agent=body.agentMeta;
      if(body.cybersec && typeof body.cybersec==="object") rubric.cybersec=body.cybersec;
      rubric.battery=version;
      // If caller provided both scores explicitly, honor them for overrides.
      if(body.correctness!=null && body.quality!=null && body.autoScore===false){
        correctness=clampInt(body.correctness,0,70);
        quality=clampInt(body.quality,0,30);
      }
      // A single 0-100 score wins; legacy split scores sum.
      const scored=singleScore!=null || (correctness!=null && quality!=null) ? 1 : 0;
      const score=singleScore!=null ? String(singleScore) : scored ? String(Number(correctness)+Number(quality)) : "";
      const createIfMissing=body.createIfMissing===true;
      let conflictErr=null,createdRow=null;
      db.exec("BEGIN IMMEDIATE");
      try{
        if(createIfMissing && findCurrentBatteryResult(model.id,test.id,version)){
          conflictErr="A run already exists for this test. Refresh and reopen Score Override to edit the current grade.";
        }else{
          const info=db.prepare(`INSERT INTO results(model,test,test_id,type,output,date,created,model_id,status,duration_ms,usage_json,notes,benchmark_version,source,started,completed,reasoning_level,correctness,quality,corr,qual,score,scored,rubric_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(
              model.display_name,test.name,test.id,test.outputType,output,dateStamp(now),now,model.id,scoreOnly?"override":"complete",durationMs,
              JSON.stringify(usage),notes,version,scoreOnly?"override":"manual",now,now,model.reasoning_level||null,
              correctness,quality,correctness!=null?String(correctness):"",quality!=null?String(quality):"",score,scored,
              JSON.stringify(rubric)
            );
          createdRow=db.prepare("SELECT r.*, CAST(COALESCE(r.output, ro.output, '') AS BLOB) AS output, ri.row_gen, ri.meta_version, ri.output_version, ri.output_length, ri.has_output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id LEFT JOIN result_index ri ON ri.id=r.id WHERE r.id=?").get(Number(info.lastInsertRowid));
          if(createdRow) createdRow.output=decodeBlobText(createdRow.output);
        }
        db.exec("COMMIT");
      }catch(error){ db.exec("ROLLBACK"); throw error; }
      if(conflictErr) return sendJson(res,409,{ error:conflictErr });
      return sendJson(res,201,publicResult(createdRow,true));
    }
    if(req.method==="GET" && pathname==="/api/results"){
      const ver=resolveQueryVersion(url.searchParams.get("version"),{ allowAll:true });
      if(!ver.ok) return sendJson(res,400,{ error:ver.error });
      const {modelId,testId,limit}=Object.fromEntries(url.searchParams);
      const {rows,maxRowGen}=listResultsSnapshot(ver.version,{modelId,testId,limit:clampInt(limit||1000,1,5000)});
      return sendJson(res,200,rows,{ "X-PG-Max-Row-Gen": String(maxRowGen) });
    }
    const requestedGen=url.searchParams.get("row_gen");
    function staleAsset(row){
      if(requestedGen===null || row?.row_gen===Number(requestedGen)) return false;
      sendJson(res,409,{error:"This run was deleted and replaced. Refresh to load the current run."});
      return true;
    }
    if(req.method==="GET" && pathname==="/api/cybersec/visualizer"){
      const id=url.searchParams.get("resultId");
      const row=id && cybersecRow(id);
      if(id && staleAsset(row)) return;
      const data=row && await cybersecData(row);
      if(row && !currentGeneration(row)) return sendJson(res,409,{error:"This run was deleted or replaced."});
      const html=readCybersecVisualizerHtml(undefined,data||{});
      const body=Buffer.from(html,"utf8");
      res.writeHead(200,{
        "Content-Type":"text/html; charset=utf-8",
        "Content-Length":body.length,
        "Content-Security-Policy":"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'",
        "Cache-Control":"no-store",
        "X-Content-Type-Options":"nosniff",
        "Referrer-Policy":"no-referrer"
      });
      return res.end(body);
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)\/cybersec$/);
    if(match && req.method==="GET"){
      const row=cybersecRow(match[1],false);
      if(staleAsset(row)) return;
      if(!row) return sendJson(res,404,{ error:"result not found" });
      const data=await cybersecData(row);
      if(!currentGeneration(row)) return sendJson(res,409,{error:"This run was deleted or replaced."});
      const mod=resolveCybersecModule();
      return sendJson(res,200,{
        ...data,row_gen:row.row_gen,output_version:row.output_version,explainer:publicExplainer(row),
        visualizerAvailable:mod.hasVisualizer,diagnostic:data.result.diagnostic || mod.reason
      });
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)\/cybersec\/explainer$/);
    if(match && req.method==="POST"){
      if(isCrossOriginRequest(req)) return sendJson(res,403,{ error:"Cross-origin request blocked" });
      const row=cybersecRow(match[1]);
      if(staleAsset(row)) return;
      if(!row) return sendJson(res,404,{ error:"Cybersec result not found" });
      if(row.status!=="complete" && row.status!=="override") return sendJson(res,409,{ error:"Complete the run before generating its explainer" });
      const key=explainerKey(row);
      if(!explainerJobs.has(key)){
        let setup=explainerPending.get(key);
        if(!setup){
          const configError=explainerConfigError();
          if(configError) return sendJson(res,503,{ error:configError });
          setup=(async()=>{
            const { result,audit }=await cybersecData(row);
            if(!currentGeneration(row)) return "This run was deleted or replaced.";
            if(!result.challenges.length || result.score==null) return "This run has no saved score or challenges to explain";
            startCybersecExplainer(row,{ ...result,audit });
          })().finally(()=>explainerPending.delete(key));
          explainerPending.set(key,setup);
        }
        const error=await setup;
        if(error) return sendJson(res,409,{error});
      }
      return sendJson(res,202,publicExplainer(row));
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)\/cybersec\/video$/);
    if(match && (req.method==="GET" || req.method==="HEAD")){
      const row=cybersecRow(match[1]);
      if(staleAsset(row)) return;
      if(!row) return sendJson(res,404,{ error:"Cybersec result not found" });
      const runDir=oneShotDir(row.id,row.benchmark_version);
      if(!readExplainerStatus(runDir,row.row_gen).videoAvailable) return sendJson(res,404,{ error:"This run has no explainer video yet" });
      return sendPlaybackFile(req,res,explainerPaths(runDir).video);
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)\/artifacts$/);
    if(match && req.method==="GET"){
      const row=db.prepare("SELECT id,row_gen,test_id,benchmark_version,created,list_rubric AS rubric_json FROM result_index WHERE id=?").get(Number(match[1]));
      if(staleAsset(row)) return;
      if(!row) return sendJson(res,404,{ error:"result not found" });
      const runDir=oneShotDir(row.id,row.benchmark_version);
      const listing=listSafeArtifacts(runDir);
      return sendJson(res,200,{
        resultId:Number(row.id),
        hasWorkspaceZip:hasDownloadableWorkspace(runDir),
        hasMultiFileWebApp:classifyResultVersion(row)===V3_VERSION && hasMultiFileWorkWebApp(runDir),
        ...listing
      });
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)\/workspace\.zip$/);
    if(match && (req.method==="GET" || req.method==="HEAD")){
      const row=db.prepare("SELECT id,row_gen,test_id,model,model_id,status,date,benchmark_version FROM result_index WHERE id=?").get(Number(match[1]));
      if(staleAsset(row)) return;
      if(!row) return sendJson(res,404,{ error:"result not found" });
      const model=row.model_id!=null?db.prepare("SELECT openrouter_id,display_name FROM models WHERE id=?").get(Number(row.model_id)):null;
      const slug=`${safeDownloadPart(row.test_id,"test")}__${safeDownloadPart(model?.openrouter_id||row.model,"model")}__r${Number(row.id)}`;
      const zip=buildWorkspaceZip(oneShotDir(row.id,row.benchmark_version),{ rootFolderName:slug });
      if(!zip.ok || !zip.buffer) return sendJson(res,404,{ error:"No downloadable workspace files exist for this run" });
      res.writeHead(200,{
        "Content-Type":"application/zip",
        "Content-Disposition":`attachment; filename="${slug}.zip"`,
        "Content-Length":zip.buffer.length,
        "Cache-Control":"no-store",
        "X-Content-Type-Options":"nosniff",
        "X-Workspace-Files":String(zip.fileCount),
        "X-Workspace-Truncated":zip.truncated?"1":"0"
      });
      return res.end(req.method==="HEAD"?undefined:zip.buffer);
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)\/video$/);
    if(match && req.method==="GET"){
      const row=db.prepare("SELECT id,row_gen,test_id,benchmark_version,created,rubric_json FROM result_index WHERE id=?").get(Number(match[1]));
      if(staleAsset(row)) return;
      if(!row) return sendJson(res,404,{error:"Trailer result not found"});
      const effectiveVersion=classifyResultVersion(row);
      const test=getTestById(row.test_id,effectiveVersion)||ALL_TESTS_BY_ID[row.test_id];
      const rubric=parseJson(row.rubric_json,{})||{};
      const video=rubric?.agent?.video || rubric?.video;
      const isVideoResult=Boolean(row.test_id==="pengi-trailer" || test?.render==="hyperframes" || test?.outputType==="video" || video);
      if(!isVideoResult) return sendJson(res,404,{error:"Trailer result not found"});
      const file=path.join(oneShotDir(row.id,row.benchmark_version),"trailer.mp4");
      let available;
      try{available=await trailerStore.materialize(Number(match[1]),video,file)}
      catch{return sendJson(res,503,{error:"The trailer could not be fetched from shared storage. Please try again."})}
      if(!currentGeneration(row))return sendJson(res,409,{error:"This run was deleted or replaced."});
      if(!available)return sendJson(res,404,{error:video?"This trailer was rendered on another machine but has not reached shared storage yet.":"This result has no rendered video"});
      return sendPlaybackFile(req,res,file);
    }
    const play=req.method==="GET" && routeMatch(pathname,/^\/api\/results\/(\d+)\/play$/);
    const work=(req.method==="GET"||req.method==="HEAD") && routeMatch(pathname,/^\/api\/results\/(\d+)\/work-play(?:\/(.*))?$/);
    if(play||work){
      const id=Number((play||work)[1]);
      const row=play?playerRow(id):db.prepare("SELECT id,row_gen,test_id,benchmark_version,created,type,status,list_rubric AS rubric_json FROM result_index WHERE id=?").get(id);
      if(staleAsset(row)) return;
      if(!row) return sendJson(res,404,{ error:"result not found" });
      const effectiveVersion=classifyResultVersion(row);
      const test=getTestById(row.test_id,effectiveVersion)||ALL_TESTS_BY_ID[row.test_id];
      if(!test || test.outputType!=="html" || row.type!=="html") return sendJson(res,400,{ error:"Only HTML game artifacts can be opened in the browser player" });
      if(row.status!=="complete" && row.status!=="override") return sendJson(res,409,{ error:"Complete the run before opening the artifact" });
      const runDir=oneShotDir(id,row.benchmark_version);
      const mic=effectiveVersion===V3_VERSION && test.allowMicrophone;
      const host=workPlayHost(req);
      const ipv6=mic && /^(?:\[::1\]|::1)(?::\d+)?$/.test(host);
      const loopback=voiceHost || ipv6 || /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(host);
      const origin=mic && loopback
        ? `http://voice-${row.id}-${row.row_gen}.localhost:${req.socket.localPort}` : null;
      if(play){
        if(!origin && (mic || (effectiveVersion===V3_VERSION && hasMultiFileWorkWebApp(runDir)))){
          res.writeHead(302,{ Location:`/api/results/${Number(row.id)}/work-play/index.html${url.search}`, "Cache-Control":"no-store" });
          return res.end();
        }
        const artifact=origin?null:playableHtmlDocument(decodeBlobText(row.output),row.test_id);
        const html=standalonePlayerDocument(artifact,`${test.name} · ${row.model||"model"}`,test,origin,ipv6);
        const body=Buffer.from(html,"utf8");
        res.writeHead(200,{
          "Content-Type":"text/html; charset=utf-8",
          "Content-Length":body.length,
          "Content-Security-Policy":origin?`default-src 'none'; frame-src ${origin}; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'self'`:ONESHOT_PLAY_WRAPPER_CSP,
          "Cache-Control":"no-store",
          "X-Content-Type-Options":"nosniff",
          "Referrer-Policy":"no-referrer"
        });
        return res.end(body);
      }
      if(voiceHost){
        if(!origin || Number(voiceHost[2])!==row.row_gen) return sendText(res,404,"Artifact not found");
      }else if(origin){
        res.writeHead(302,{ Location:`${origin}/${work[2]||"index.html"}${url.search}`, "Cache-Control":"no-store" });
        return res.end();
      }
      if(work[2]===undefined){
        res.writeHead(302,{ Location:`/api/results/${Number(row.id)}/work-play/index.html${url.search}`, "Cache-Control":"no-store" });
        return res.end();
      }
      if(mic && req.headers["service-worker"]) return sendText(res,403,"Forbidden");
      const resolved=resolveWorkPlayFile(runDir,work[2]);
      const connectTarget=voiceHost?"'self'":host?`${host}/api/results/${id}/work-play/`:"";
      const port=req.socket.localPort;
      const headers={
        "Permissions-Policy":mic?"microphone=(self), camera=()":"microphone=()",
        "Cache-Control":"no-store",
        "X-Content-Type-Options":"nosniff",
        "Referrer-Policy":"no-referrer",
        "Cross-Origin-Opener-Policy":"same-origin",
        "Cross-Origin-Embedder-Policy":"require-corp",
        "Cross-Origin-Resource-Policy":"same-origin",
        // On every file, because a worker script follows its own policy, not the page's.
        "Content-Security-Policy":workPlayCsp(connectTarget,mic)
      };
      if(mic){
        // Chrome ignores IPv6 literals in frame-ancestors. Verify the [::1] wrapper
        // by origin on entry. Reloads and forms come from the already admitted voice frame.
        const localFrame=voiceHost && req.headers["sec-fetch-dest"]==="iframe" &&
          (req.headers.referer===`http://[::1]:${port}/` || req.headers["sec-fetch-site"]==="same-origin");
        const ancestors=voiceHost?`http://127.0.0.1:${port} http://localhost:${port}`:"'self'";
        if(!localFrame) headers["Content-Security-Policy"]+=`; frame-ancestors ${ancestors}`;
        headers["Content-Security-Policy"]+=`; sandbox ${playerSandbox(test,mic)}`;
        if(!voiceHost){
          // Isolate the editor from Studio's DOM and enable SharedArrayBuffer in Chrome.
          headers["Document-Isolation-Policy"]="isolate-and-require-corp";
          // Intersect form-action 'self' with the run path so forms can't post to Studio APIs.
          headers["Content-Security-Policy"]+=`, form-action ${connectTarget||"'none'"}`;
        }
      }
      if(!resolved.ok){
        if(mic && resolved.status===404 && (!work[2]||work[2]==="index.html")){
          const stored=playerRow(row.id);
          if(stored?.row_gen!==row.row_gen)return sendText(res,409,"This run was deleted or replaced.");
          const html=cleanHtmlArtifact(decodeBlobText(stored.output));
          if(!html) return sendJson(res,409,{error:"This result has no HTML artifact to play"});
          res.writeHead(200,{...headers,"Content-Type":WORK_PLAY_MIME[".html"],"Content-Length":Buffer.byteLength(html)});
          return res.end(html);
        }
        return sendJson(res,resolved.status||404,{ error:resolved.status===403?"Blocked workspace path":"Workspace asset not found" });
      }
      headers["Content-Type"]=WORK_PLAY_MIME[resolved.ext]||"application/octet-stream";
      return sendPlaybackFile(req,res,resolved.fullPath,headers,resolved.size);
    }
    match=routeMatch(pathname,/^\/api\/results\/(\d+)$/);
    if(match && req.method==="GET"){
      const id=Number(match[1]),view=url.searchParams.get("view");
      if(view==="output"){
        const row=db.prepare("SELECT CAST(COALESCE(r.output, ro.output, '') AS BLOB) AS source, ri.row_gen, ri.meta_version, ri.output_version FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id LEFT JOIN result_index ri ON ri.id=r.id WHERE r.id=?").get(id);
        if(!row)return sendJson(res,404,{ error:"result not found" });
        res.writeHead(200,{
          "Content-Type":"text/plain; charset=utf-8",
          "X-Content-Type-Options":"nosniff",
          "Cache-Control":"no-store",
          "X-PG-Row-Gen":String(row.row_gen||0),
          "X-PG-Meta-Version":String(row.meta_version||0),
          "X-PG-Output-Version":String(row.output_version||0)
        });
        return res.end(row.source);
      }
      if(view==="meta"){
        const row=db.prepare(`SELECT id,created,${RESULT_META},output_length,has_output,row_gen,meta_version,output_version,rubric_json FROM result_index WHERE id=?`).get(id);
        if(!row) return sendJson(res,404,{ error:"result not found" });
        return sendJson(res,200,publicResult(row,false));
      }
      const row=view==="prompt"
        ?db.prepare("SELECT id,row_gen,test_id,benchmark_version,created,list_rubric AS rubric_json FROM result_index WHERE id=?").get(id)
        :db.prepare("SELECT r.*, CAST(COALESCE(r.output, ro.output, '') AS BLOB) AS output, ri.row_gen, ri.meta_version, ri.output_version, ri.output_length, ri.has_output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id LEFT JOIN result_index ri ON ri.id=r.id WHERE r.id=?").get(id);
      if(!row) return sendJson(res,404,{ error:"result not found" });
      if(view!=="prompt") row.output=decodeBlobText(row.output);
      const detail=view==="prompt"?{row_gen:row.row_gen}:publicResult(row,true);
      return sendJson(res,200,{ ...detail, sent_messages:await sentMessages(row) });
    }
    if(match && req.method==="PATCH"){
      const body=await readBody(req);
      const id=Number(match[1]);
      // One score, 0-100. Matt grades every run with a single slider, so that
      // number is the result. Auto-graded tests still keep their correctness /
      // quality detail, and legacy callers that send the split get its sum.
      // Notes-only (or rubric-only) PATCHes on already-scored runs preserve score atomically,
      // and scoreIfUnscored keeps an untouched default slider from overwriting a peer's grade.
      const hasScoreField=Object.prototype.hasOwnProperty.call(body,"score")
        || Object.prototype.hasOwnProperty.call(body,"correctness")
        || Object.prototype.hasOwnProperty.call(body,"quality");
      const scoreIfUnscored=body.scoreIfUnscored===true;
      const requireLatestForTest=body.requireLatestForTest===true;
      const rawExpectedRowGen=body.expectedRowGen;
      const expectedRowGen=rawExpectedRowGen!=null && String(rawExpectedRowGen).trim()!=="" ? Number(rawExpectedRowGen) : null;
      if(expectedRowGen!=null && (!Number.isSafeInteger(expectedRowGen) || expectedRowGen<=0)){
        return sendJson(res,400,{ error:"expectedRowGen must be a positive integer" });
      }
      const rawExpectedOutputVer=body.expectedOutputVersion;
      const expectedOutputVersion=rawExpectedOutputVer!=null && String(rawExpectedOutputVer).trim()!=="" ? Number(rawExpectedOutputVer) : null;
      if(expectedOutputVersion!=null && (!Number.isSafeInteger(expectedOutputVersion) || expectedOutputVersion<=0)){
        return sendJson(res,400,{ error:"expectedOutputVersion must be a positive integer" });
      }
      const singleScore=clampInt(body.score,0,100);
      const correctness=clampInt(body.correctness,0,70);
      const quality=clampInt(body.quality,0,30);
      const legacyScore=correctness!=null && quality!=null ? correctness+quality : null;
      const finalScore=singleScore!=null ? singleScore : legacyScore;
      const hasNotes=Object.prototype.hasOwnProperty.call(body,"notes") && body.notes!==undefined;
      const notes=hasNotes ? String(body.notes ?? "").slice(0,4000) : null;
      const submitted=Boolean(body.rubric && typeof body.rubric==="object");
      if(hasScoreField && finalScore==null){
        return sendJson(res,400,{ error:"A score from 0 to 100 is required" });
      }
      let statusCode=200,payload=null;
      db.exec("BEGIN IMMEDIATE");
      try{
        const row=db.prepare("SELECT id,created,model_id,test_id,benchmark_version,row_gen,output_version,status,score,scored,rubric_json FROM result_index WHERE id=?").get(id);
        if(!row){
          statusCode=404;payload={ error:"result not found" };
        }else if(expectedRowGen!=null && Number(row.row_gen)!==expectedRowGen){
          statusCode=409;payload={ error:"This run was deleted and replaced. Refresh to load the current run." };
        }else if(expectedOutputVersion!=null && Number(row.output_version)!==expectedOutputVersion){
          statusCode=409;payload={ error:"This artifact changed while you were grading it. Refresh to review the current output before saving." };
        }else{
          const rowVersion=classifyResultVersion(row);
          const currentForTest=requireLatestForTest ? findCurrentBatteryResult(row.model_id,row.test_id,rowVersion) : null;
          if(requireLatestForTest && currentForTest && Number(currentForTest.id)!==id){
            statusCode=409;payload={ error:"A newer run exists for this test. Refresh and reopen Score Override to grade the current run." };
          }else{
          const rowRubric=parseJson(row.rubric_json,{}) || {};
          if((row.status!=="complete" && row.status!=="override") || rowRubric?.agent?.providerStopped===true){
            statusCode=409;payload={ error:"Incomplete or provider-stopped runs cannot be scored complete" };
          }else{
            const alreadyScored=isScoredRow(row);
            const applyScore=hasScoreField && !(scoreIfUnscored && alreadyScored);
            if(!applyScore && (!alreadyScored || (!hasNotes && !submitted && !scoreIfUnscored))){
              statusCode=400;payload={ error:"A score from 0 to 100 is required" };
            }else{
              const rubric=submitted?{...rowRubric,...body.rubric}:rowRubric;
              if(rowRubric.battery && !rubric.battery) rubric.battery=rowRubric.battery;
              if(applyScore){
                db.prepare("UPDATE results SET score=?,scored=1,correctness=COALESCE(?,correctness),quality=COALESCE(?,quality),corr=COALESCE(?,corr),qual=COALESCE(?,qual),notes=COALESCE(?,notes),rubric_json=COALESCE(?,rubric_json) WHERE id=?")
                  .run(String(finalScore),correctness,quality,correctness!=null?String(correctness):null,quality!=null?String(quality):null,notes,submitted?JSON.stringify(rubric):null,id);
              }else if(hasNotes || submitted){
                db.prepare("UPDATE results SET notes=COALESCE(?,notes),rubric_json=COALESCE(?,rubric_json) WHERE id=?")
                  .run(notes,submitted?JSON.stringify(rubric):null,id);
              }
              const updated=db.prepare(`SELECT id,created,${RESULT_META},output_length,has_output,row_gen,meta_version,output_version,list_rubric AS rubric_json FROM result_index WHERE id=?`).get(id);
              payload=publicResult(url.searchParams.get("view")==="score"?updated:{...updated,rubric});
            }
          }
          }
        }
        db.exec("COMMIT");
      }catch(error){ db.exec("ROLLBACK"); throw error; }
      return sendJson(res,statusCode,payload);
    }
    if(match && req.method==="DELETE"){
      db.prepare("DELETE FROM results WHERE id=?").run(Number(match[1]));
      return sendJson(res,200,{ ok:true });
    }
    if(req.method==="POST" && pathname==="/api/jobs"){
      const body=await readBody(req);
      const rawVersion=body.benchmarkVersion ?? body.version;
      const version=(rawVersion==null || String(rawVersion).trim()==="") ? BENCHMARK_VERSION : String(rawVersion).trim();
      if(!isValidVersion(version)){
        return sendJson(res,400,{ error:`Unknown benchmark version "${version}". Use ${V3_VERSION} or ${V2_VERSION}.` });
      }
      const battery=getBattery(version);
      const modelIds=Array.isArray(body.modelIds) ? [...new Set(body.modelIds.map(Number))] : [Number(body.modelId)];
      const models=modelIds.map(getModel).filter(Boolean);
      if(!models.length || models.length!==modelIds.length) return sendJson(res,400,{ error:"Select a valid model" });
      if(models.some(model=>model.source==="manual")) return sendJson(res,400,{ error:"Manual models can't be auto-run. Use Document result instead." });
      if(version!==V3_VERSION && models.some(model=>model.source==="grok-cli")) return sendJson(res,400,{ error:"Grok CLI models run on Proving Ground V3 (v3.0) only." });
      if(models.some(model=>model.source==="grok-cli") && !grokExe()) return sendJson(res,503,{ error:"Grok Build CLI (grok) was not found on PATH, ~/.local/bin/grok, or ~/.grok/bin. Install grok or set PG_GROK_BIN, restart Studio, and try again." });
      const missingProviders=[...new Map(models.map(model=>providerFor(model.source)).filter(prov=>prov.id!=="lm-studio"&&prov.id!=="grok-cli"&&!prov.key).map(prov=>[prov.id,prov])).values()];
      if(missingProviders.length) return sendJson(res,503,{ error:missingKeyMessage(missingProviders) });
      const requested=Array.isArray(body.testIds) && body.testIds.length ? [...new Set(body.testIds)] : battery.tests.map(test=>test.id);
      const tests=requested.map(id=>battery.testById[id]||battery.extraTestById?.[id]).filter(Boolean);
      if(!tests.length || tests.length!==requested.length) return sendJson(res,400,{ error:"Select valid benchmark tests" });
      // One run per test, always. buildRuns in the request body is ignored.
      const reasoningOverride=body.reasoningLevel===undefined?undefined:body.reasoningLevel;
      if(reasoningOverride!==undefined && reasoningOverride!==null && reasoningOverride!=="" && !normalizeReasoningLevel(reasoningOverride)){
        return sendJson(res,400,{ error:"Invalid reasoningLevel. Use none|minimal|low|medium|high|xhigh|max or empty for default." });
      }
      const onlyMissing=body.onlyMissing===true || body.catchup===true;
      const job=createPersistedJob(models,tests,reasoningOverride,version,{ onlyMissing });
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
  const voiceHost=/^voice-(\d+)-(\d+)\.localhost(?::\d+)?$/i.exec(req.headers.host);
  if(voiceHost){
    if(!["GET","HEAD"].includes(req.method)||req.headers["service-worker"]) return sendText(res,403,"Forbidden");
    return handleApi(req,res,url,voiceHost);
  }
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
  // Flush any pending sync push (bounded) before exiting a failed boot, so a
  // stalled Supabase request can never hang the exit: local cleanup and exit
  // run regardless (finally).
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

const trailerSyncTimer=setInterval(()=>void syncTrailerVideos(),60_000);
trailerSyncTimer.unref();
server.listen(PORT,"127.0.0.1",()=>{
  const address=server.address();
  const actualPort=typeof address==="object" ? address.port : PORT;
  console.log("\n  STONE LABS PROVING GROUND");
  console.log(`  Open:       http://localhost:${actualPort}`);
  console.log(`  Results DB: ${DB_PATH}`);
  console.log(`  OpenRouter: ${OPENROUTER_KEY ? "ready" : "key missing"}`);
  console.log(`  LM Studio:  ${LM_STUDIO_API}`);
  console.log(`  Queue:      ${PAUSE_QUEUE ? "paused" : [...QUEUE_BATTERIES].join(", ")}`);
  console.log(`  Sync:       ${sync.enabled ? `${(sync.status().stores||[]).join(", ")}${sync.status().syncJobs ? "" : " (jobs local-only)"}` : "disabled"}`);
  console.log("  (close this window to stop the server)\n");
  if(jobQueue.length)console.log(`  Resuming ${jobQueue.length} durable benchmark job(s).\n`);
  if(CATALOG_SYNC_ENABLED) console.log(`  Catalog:    auto-adding new OpenRouter releases every ${CATALOG_SYNC_MINUTES}m`);
  processQueue();
  startCatalogSync();
  void syncTrailerVideos();
  detectTools({ versions:"background", rootDir:__dirname });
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
  clearInterval(trailerSyncTimer);
  abortAllJobResources();
  if(!PAUSE_QUEUE)try{
    db.exec("BEGIN IMMEDIATE");
    requeueOwnedJobs(ownedJobIdsWithStatuses(["running","cancelling"]),{resetCompleted:true});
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
