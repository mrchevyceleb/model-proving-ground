#!/usr/bin/env node
/**
 * Run one agent test for Kimi K3 outside the studio queue, then write a fully
 * auto-scored result row into results.db so the dashboard picks it up as latest.
 *
 *   node --experimental-sqlite scripts/manual-kimi-agent-run.mjs fake-bug
 *   node --experimental-sqlite scripts/manual-kimi-agent-run.mjs datatool
 */
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { DatabaseSync } from "node:sqlite";
import { BENCHMARK_VERSION, TEST_BY_ID } from "../benchmark-config.mjs";
import { finalizeAutoScore } from "../reasoning-grader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
// Match server.mjs resolution so manual rows land in the DB the studio reads.
const SHARED_DB_DIR = process.env.PG_SHARED_DB_DIR
  || (process.platform === "win32"
    ? "C:\\GLOBAL-AGENT-CONFIGS\\model-proving-ground"
    : path.join(os.homedir(), "GLOBAL-AGENT-CONFIGS", "model-proving-ground"));
const LOCAL_DB_PATH = path.join(ROOT, "results.db");
function resolveDbPath(){
  if(process.env.PG_DB_PATH) return path.resolve(process.env.PG_DB_PATH);
  if(process.env.PG_DB_LOCAL === "1") return LOCAL_DB_PATH;
  const shared = path.join(SHARED_DB_DIR, "results.db");
  return fs.existsSync(shared) ? shared : LOCAL_DB_PATH;
}
const DB_PATH = resolveDbPath();
try{
  const lock = JSON.parse(fs.readFileSync(DB_PATH + ".lock", "utf8"));
  const age = Date.now() - Number(lock.heartbeatAt || lock.acquiredAt || 0);
  if(age < 120_000){
    console.warn(`Warning: results DB lock held by ${lock.host || "another machine"} (heartbeat ${Math.round(age/1000)}s ago). Writes may collide with the running studio.`);
  }
}catch{}
const task = process.argv[2];
// Roster id (studio / results.db), API model id (provider), optional endpoint + reasoning.
// Examples:
//   fake-bug moonshotai/kimi-k3 xhigh
//   datatool moonshotai/kimi-k3 xhigh --api-model kimi-k3 --endpoint https://api.moonshot.ai/v1/chat/completions
const positional = process.argv.slice(2).filter(a=>!a.startsWith("--"));
function flag(name, def=null){ const i=process.argv.indexOf("--"+name); return i>=0 ? process.argv[i+1] : def; }
const rosterModelId = positional[1] || "moonshotai/kimi-k3";
const reasoning = positional[2] || "xhigh";
const apiModelId = flag("api-model", rosterModelId);
const endpoint = flag("endpoint", process.env.PG_MODEL_ENDPOINT || null);

if(!["fake-bug","datatool"].includes(task)){
  console.error("Usage: node --experimental-sqlite scripts/manual-kimi-agent-run.mjs <fake-bug|datatool> [roster-model] [reasoning] [--api-model id] [--endpoint url]");
  process.exit(1);
}

const test = TEST_BY_ID[task];
console.log(`Using results DB: ${DB_PATH}`);
const db = new DatabaseSync(DB_PATH);
const model = db.prepare("SELECT * FROM models WHERE openrouter_id=? AND archived=0").get(rosterModelId);
if(!model){
  console.error(`Model not in roster: ${rosterModelId}`);
  process.exit(1);
}

function dateStamp(ts=Date.now()){
  const d=new Date(ts);
  return d.toLocaleString("en-US",{ month:"short", day:"numeric", year:"numeric", hour:"numeric", minute:"2-digit" });
}

function runAgent(){
  return new Promise((resolve, reject)=>{
    const started = Date.now();
    const args = [
      path.join(ROOT, "agent-runner.mjs"),
      task,
      "--model", apiModelId,
      "--max-steps", String(test.maxSteps),
      "--reasoning", reasoning,
      ...(endpoint ? ["--endpoint", endpoint] : [])
    ];
    console.log(`== starting ${task} for ${rosterModelId} via ${apiModelId}${endpoint?` @ ${endpoint}`:""} (think ${reasoning}, max ${test.maxSteps} steps)`);
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: process.env,
      windowsHide: true,
      stdio: ["ignore","pipe","pipe"]
    });
    let output = "", stderr = "";
    const onChunk = (chunk, isErr=false)=>{
      const text = chunk.toString();
      process.stdout.write(text);
      if(isErr) stderr = (stderr + text).slice(-200_000);
      output = (output + text).slice(-1_500_000);
    };
    child.stdout.on("data", c => onChunk(c));
    child.stderr.on("data", c => onChunk(c, true));
    child.on("error", reject);
    child.on("close", code=>{
      const match = [...output.matchAll(/PG_RESULT_JSON:(\{.*\})\s*$/gm)].at(-1);
      if(code !== 0 || !match){
        reject(new Error(`Agent runner exited ${code}. ${(stderr || output).slice(-1500)}`));
        return;
      }
      let result;
      try{ result = JSON.parse(match[1]); }
      catch(error){ reject(new Error(`Could not parse PG_RESULT_JSON: ${error.message}`)); return; }
      resolve({
        output: output.replace(/\nPG_RESULT_JSON:.*\s*$/s, "").trim(),
        result,
        durationMs: Date.now() - started
      });
    });
  });
}

const { output, result, durationMs } = await runAgent();
const metadata = result;
const rateLimited = /HTTP\s*429|rate-limited upstream/i.test(output);
const neverWrote = task === "datatool"
  ? !/\[step \d+\] write_file/i.test(output) && !result.checks?.some(check => Number(check.got) > 0)
  : !/\[step \d+\] write_file/i.test(output) && !result.triage;
// A pure 429 death is infrastructure, not capability. Store it as error so it cannot
// rank as the official score (fake-bug otherwise free-scores 35/70 from untouched fakes).
if(rateLimited && neverWrote){
  const now = Date.now();
  const info = db.prepare(`INSERT INTO results(
    model,test,score,corr,qual,date,notes,type,output,created,
    test_id,model_id,status,correctness,quality,scored,duration_ms,error,finish_reason,
    usage_json,rubric_json,batch_id,started,completed,benchmark_version,source,
    run_index,run_total,reasoning_level
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    model.display_name, test.name, "", "", "", dateStamp(now),
    "Rate-limited before any real work. Not scored.",
    test.outputType || "text", output, now, task, model.id, "error",
    null, null, 0, durationMs,
    "Provider rate-limit (HTTP 429) - not a capability score",
    "error", JSON.stringify(result.usage || {}),
    JSON.stringify({ agent: metadata, manualIngest: true, rateLimited: true }),
    null, now - durationMs, now, BENCHMARK_VERSION, "auto", 1, 1, reasoning
  );
  console.log("\n== INGESTED AS ERROR (rate-limit, not scored) ==");
  console.log(`  result id : ${info.lastInsertRowid}`);
  console.log(`  test      : ${task}`);
  db.close();
  process.exit(2);
}

const auto = finalizeAutoScore({
  testId: task,
  correctness: Number(result.correctness || 0),
  metadata
});
const now = Date.now();
const rubric = {
  agent: { ...metadata, correctness: auto.correctness },
  autoQuality: auto.autoQuality,
  manualIngest: true,
  note: "Ingested via scripts/manual-kimi-agent-run.mjs after studio rate-limit/timeout failures"
};

const info = db.prepare(`INSERT INTO results(
  model,test,score,corr,qual,date,notes,type,output,created,
  test_id,model_id,status,correctness,quality,scored,duration_ms,error,finish_reason,
  usage_json,rubric_json,batch_id,started,completed,benchmark_version,source,
  run_index,run_total,reasoning_level
) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
  model.display_name,
  test.name,
  String(auto.score),
  String(auto.correctness),
  String(auto.quality),
  dateStamp(now),
  "Manual agent re-run after rate-limit zeros (OpenRouter 429).",
  test.outputType || "text",
  output,
  now,
  task,
  model.id,
  "complete",
  auto.correctness,
  auto.quality,
  1,
  durationMs,
  null,
  result.finished ? "done" : "step_limit",
  JSON.stringify(result.usage || {}),
  JSON.stringify(rubric),
  null,
  now - durationMs,
  now,
  BENCHMARK_VERSION,
  "auto",
  1,
  1,
  reasoning
);

console.log("\n== INGESTED ==");
console.log(`  result id   : ${info.lastInsertRowid}`);
console.log(`  test        : ${task}`);
console.log(`  model       : ${model.display_name}`);
console.log(`  correctness : ${auto.correctness}/70`);
console.log(`  quality     : ${auto.quality}/30`);
console.log(`  score       : ${auto.score}/100`);
console.log(`  duration    : ${Math.round(durationMs/1000)}s`);
console.log(`  finish      : ${result.finished ? "done" : "step_limit"}`);
if(task === "datatool") console.log(`  buckets     : ${result.structureScore||0}/${result.matchScore||0}/${result.fxScore||0}/${result.voidsScore||0}/${result.entityScore||0}/${result.exceptionScore||0}/${result.balanceScore||0}`);
if(task === "fake-bug") console.log(`  decisions   : ${result.correct}/${result.total||15} (TP ${result.tp} TN ${result.tn} FP ${result.fp} FN ${result.fn})`);

db.close();
