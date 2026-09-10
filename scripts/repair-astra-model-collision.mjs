// One-shot repair for the cross-machine model id collision that re-attributed
// GPT-6 Astra's scored battery to DeepSeek V4.1 Flash (models id 9000034).
//
// What happened: two machines sharing the Supabase canonical store each
// allocated local AUTOINCREMENT id 9000034 to a different model (Astra on one,
// V4.1 Flash on the other). Id-keyed LWW kept the Flash model row, so Astra's
// 27 results + 3 jobs stayed attached to 9000034 and displayed as Flash scores.
//
// This script re-homes every "OpenAI: GPT-6 Astra" row onto a fresh model row
// with a collision-proof headroom id (first free id at or above 9100001, above
// every legacy AUTOINCREMENT the peers can hand out), bumps sync clocks so the
// repair pushes to the canonical store, asserts the expected invariants inside
// the transaction, and is fully idempotent.
//
// Usage: node scripts/repair-astra-model-collision.mjs [--dry]
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dry = process.argv.includes("--dry");
const ID_FLOOR = 9100001;
const DB_PATH = process.env.PG_DB_PATH || path.join(root, "results.db");
const db = new DatabaseSync(DB_PATH);

const strays = db.prepare(
  "SELECT DISTINCT model_id, model FROM results WHERE model = ? ORDER BY model_id"
).all("OpenAI: GPT-6 Astra");
console.log("Astra result groups:", strays.map(s => `model_id=${s.model_id}`).join(", ") || "none");

if(!strays.length){
  console.log("Nothing to repair (already clean).");
  process.exit(0);
}

// Astra may already have been re-homed by a previous run.
let astra = db.prepare("SELECT * FROM models WHERE openrouter_id = ?").get("openai/gpt-6-astra");
const now = Date.now();
const firstRun = Number(db.prepare(
  "SELECT MIN(created) AS value FROM results WHERE model = ?"
).get("OpenAI: GPT-6 Astra").value) || now;

function firstFreeModelId(){
  // First free id at or above the collision-proof floor. Floors above MAX(id)
  // and sqlite_sequence so it cannot collide with any id this DB has used.
  const seq = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='models'").get()?.seq) || 0;
  const max = Number(db.prepare("SELECT COALESCE(MAX(id),0) AS value FROM models").get().value) || 0;
  let id = Math.max(ID_FLOOR, seq + 1, max + 1);
  while(db.prepare("SELECT 1 FROM models WHERE id=?").get(id)) id++;
  return id;
}

db.exec("BEGIN IMMEDIATE");
try{
  if(!astra){
    const newId = firstFreeModelId();
    const info = db.prepare(
      "INSERT INTO models(id,openrouter_id,display_name,provider,source,color,created,sort_order,archived,reasoning_level,tags_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    ).run(newId, "openai/gpt-6-astra", "OpenAI: GPT-6 Astra", "openai", "openrouter",
      "#7ee0b8", firstRun, 61, 0, "xhigh", "[]");
    astra = db.prepare("SELECT * FROM models WHERE id=?").get(Number(info.lastInsertRowid));
    console.log(`Created Astra model row id=${astra.id}`);
  }else{
    console.log(`Astra model row already exists id=${astra.id}`);
  }

  // IS NULL OR <> : NULL model_id rows with the Astra label must move too.
  const results = db.prepare(
    "UPDATE results SET model_id=? WHERE model=? AND (model_id IS NULL OR model_id<>?)"
  ).run(astra.id, "OpenAI: GPT-6 Astra", astra.id);
  const jobItems = db.prepare(
    "UPDATE job_items SET model_id=? WHERE (model_id IS NULL OR model_id<>?) AND result_id IN (SELECT id FROM results WHERE model=?)"
  ).run(astra.id, astra.id, "OpenAI: GPT-6 Astra");
  console.log(`Re-homed results: ${results.changes}, job_items: ${jobItems.changes}`);

  // Belt-and-suspenders clock bumps (triggers normally fire; explicit upsert
  // guarantees the repair outruns remote copies regardless of silent windows).
  const bump = db.prepare("INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES(?,?,?)");
  bump.run("models", String(astra.id), now);
  for(const r of db.prepare("SELECT id FROM results WHERE model=?").all("OpenAI: GPT-6 Astra"))
    bump.run("results", String(r.id), now);
  for(const r of db.prepare("SELECT id FROM job_items WHERE model_id=?").all(astra.id))
    bump.run("job_items", String(r.id), now);

  // In-transaction invariants: every Astra-labeled row now points at the Astra
  // model, and no Astra-labeled row is still attached to a wrong model id.
  const astraCount = db.prepare("SELECT COUNT(*) n FROM results WHERE model=?").get("OpenAI: GPT-6 Astra").n;
  const attached = db.prepare("SELECT COUNT(*) n FROM results WHERE model=? AND model_id=?").get("OpenAI: GPT-6 Astra", astra.id).n;
  if(attached !== astraCount)
    throw new Error(`invariant failed: ${attached}/${astraCount} Astra results attached to id ${astra.id}`);

  if(dry){ db.exec("ROLLBACK"); console.log("[dry run] rolled back"); }
  else{ db.exec("COMMIT"); console.log("Committed."); }
}catch(error){
  db.exec("ROLLBACK");
  console.error("Repair rolled back:", error.message);
  process.exit(1);
}

// Post-commit verification
const flash = db.prepare("SELECT COUNT(*) n FROM results WHERE model_id=9000034").get().n;
const astraN = db.prepare("SELECT COUNT(*) n FROM results WHERE model_id=?").get(astra.id).n;
const scored = db.prepare("SELECT test,score FROM results WHERE model_id=? AND score<>'' ORDER BY id").all(astra.id);
console.log(`Verify: model 9000034 (Flash) now has ${flash} results; Astra(${astra.id}) has ${astraN}.`);
console.log("Astra scored tests:", scored.map(s => `${s.test}=${s.score}`).join(", "));
