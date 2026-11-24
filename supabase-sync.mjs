import { createHash } from "node:crypto";
// Supabase-backed MULTI-WRITER shared state for the proving ground studio.
// Local SQLite stays the fast working store; Supabase Postgres (mpg_rows) is the
// canonical shared state so the same models/scores/artifacts follow Matt across
// machines. No file sync, and NO global lock: every machine is a peer that pulls
// and pushes concurrently. Two studios can run at once without one stopping the
// other (that was the whole point of dropping the single-writer mpg_lock).
//
// Convergence model (per-row last-write-wins with a monotonic logical clock):
// - Local change tracking is automatic. Triggers on each synced table bump
//   sync_clock(row -> mtime) on INSERT/UPDATE and record a sync_tombstone on
//   DELETE. The "silent" flag in sync_meta (read inside every trigger's WHEN
//   clause) suppresses clock/tombstone noise during the sync loop's own merges,
//   and is reset to 0 at every boot (so a crash mid-sync cannot leave tracking
//   disabled). The clock is Lamport-style: a local write sets mtime to
//   MAX(previous_clock_for_row + 1, wall_now), so a machine whose wall clock is
//   behind still produces a strictly-greater version and its edit always syncs.
// - PULL: fetch every remote row (no transaction held across network), then one
//   SHORT local-only transaction applies only rows whose updated_at is newer than
//   the local clock (or absent). Tombstone rows delete the local row unless the
//   local copy is newer. Merge-only; never destroys a newer local row.
// - PUSH: a short transaction decides what changed (local mtime > remote
//   updated_at, or absent remotely) and snapshots the data; POSTs run OUTSIDE any
//   transaction with per-item resilience; then a short transaction advances
//   clocks (never lowering them) and retires only the tombstones it actually
//   pushed. An idle machine never clobbers a change made elsewhere.
//
// Transactions are kept to local-only work (no awaits inside BEGIN/COMMIT) so a
// sync cycle never holds the DB open across a network call and block an HTTP
// write with "cannot start a transaction within a transaction".
//
// Tombstones reuse mpg_rows (no extra Supabase table / DDL): a tombstone is a row
// whose data is EXACTLY {"__tombstone": <number>}. Its updated_at is the delete
// time, so the same LWW rule covers data vs. delete.
//
// Table (already created once per project):
//   create table public.mpg_rows (store text not null, id text not null, data jsonb not null, updated_at timestamptz not null default now(), primary key (store, id));
//   alter table public.mpg_rows enable row level security;
//
// Known residuals (acceptable for a single operator):
//  - Conflict resolution is not atomic end-to-end: remote versions are fetched,
//    then rows are upserted. A peer committing a newer version in that window can
//    be overwritten. A fully atomic fix needs a Supabase-side conditional-upsert
//    RPC (DDL) which is not creatable from here. The window is sub-second for the
//    small change sets typical of this studio.
//  - Local tables use AUTOINCREMENT integer ids shared via mpg_rows(store,id).
//    Boot-pull advances each machine's sqlite_sequence past remote ids, so
//    collisions need two machines to create a NEW row in the same ~sync window
//    without having pulled each other's id. A global id (UUID/sequence) is a
//    larger separate migration.
import { readStudioKeyFile, readStudioLocalEnv, supabaseAdminHeaders } from "./studio-secrets.mjs";

const STORES = ["models", "results", "jobs", "job_items"];
const PUSH_EVERY_MS = Math.max(10_000, Number(process.env.PG_SYNC_PUSH_MS || 20_000));
const PAGE = 1000;
// Sub-second millisecond wall clock in SQL (SQLite 3.42+ supports 'subsec').
const SQL_NOW_MS = `CAST(strftime('%s','now','subsec') AS REAL)*1000`;

const FROZEN_PROJECT_HOST_HASH = "942e8796a5383e5c3a2c8db9a80611bf80a9b6877dbcaf914cc4c238e2444844";

function fromKeyFile(text, name){
  const assignment = String.raw`^\s*(?:(?:export\s+)?(?:const|let|var)\s+)?${name}\s*=\s*"([^"\r\n]+)"`;
  return text.match(new RegExp(assignment, "m"))?.[1] || "";
}

export function loadSupabaseConfig(rootDir){
  const localEnv = readStudioLocalEnv(rootDir);
  const env = localEnv ?? process.env;
  let url = env.PG_SUPABASE_URL?.trim();
  let key = (env.PG_SUPABASE_KEY || env.PG_SUPABASE_SERVICE_KEY)?.trim();
  if (localEnv || url || key) {
    if (!url && !key) return null;
    if (!url || !key) throw new Error("Set both PG_SUPABASE_URL and PG_SUPABASE_KEY in the studio environment");
  } else {
    const local = readStudioKeyFile(rootDir).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    url = fromKeyFile(local, "PG_SUPABASE_URL").trim();
    key = fromKeyFile(local, "PG_SUPABASE_KEY").trim();
    if (!url && !key && /\bPG_SUPABASE_(?:URL|KEY)\b/.test(local)) {
      throw new Error("Use top-level double-quoted PG_SUPABASE_URL and PG_SUPABASE_KEY assignments in key.local.js");
    }
    if (Boolean(url) !== Boolean(key)) throw new Error("Set both PG_SUPABASE_URL and PG_SUPABASE_KEY in key.local.js");
  }
  if(!url || !key) return null;
  const endpoint = URL.canParse(url) ? new URL(url) : null;
  const loopback = endpoint && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
  if (!endpoint || (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("PG_SUPABASE_URL must use HTTPS outside loopback");
  }
  if(createHash("sha256").update(endpoint.hostname.replace(/\.$/, "")).digest("hex") === FROZEN_PROJECT_HOST_HASH){
    throw new Error("The frozen Supabase project cannot be used by the studio");
  }
  return { base: endpoint.href.replace(/\/+$/, "") + "/rest/v1", key };
}

function quoteIdent(name){ return '"' + String(name).replace(/"/g, '""') + '"'; }

// One-time schema for local change tracking. Idempotent. Must run after the
// synced tables (models/results/jobs/job_items) exist.
function installSyncSchema(db){
  db.exec(`CREATE TABLE IF NOT EXISTS sync_meta(k TEXT PRIMARY KEY, v TEXT)`);
  db.exec(`INSERT OR IGNORE INTO sync_meta(k,v) VALUES('silent','0')`);
  // Always reset on boot: a crash mid-sync could leave silent=1 persisted, which
  // would silently disable all change tracking on the next launch.
  db.exec(`UPDATE sync_meta SET v='0' WHERE k='silent'`);
  db.exec(`CREATE TABLE IF NOT EXISTS sync_clock(store TEXT NOT NULL, id TEXT NOT NULL, mtime REAL NOT NULL, PRIMARY KEY(store,id))`);
  db.exec(`CREATE TABLE IF NOT EXISTS sync_tombstone(store TEXT NOT NULL, id TEXT NOT NULL, deleted_at REAL NOT NULL, PRIMARY KEY(store,id))`);
  const silent = `NOT (SELECT CAST(v AS INTEGER) FROM sync_meta WHERE k='silent')`;
  for(const store of STORES){
    const T = quoteIdent(store);
    // Drop first so an older trigger definition (e.g. a pre-Lamport version left
    // by a previous boot) is upgraded; CREATE TRIGGER IF NOT EXISTS alone would
    // keep the stale body. Cheap (12 triggers) and keeps code/schema in sync.
    for(const evt of ["ai","au","ad"]) db.exec(`DROP TRIGGER IF EXISTS pg_sync_${store}_${evt}`);
    // Monotonic logical clock: a write never produces a version <= the row's last
    // known version, so a behind-clock machine's edit still beats the remote copy.
    const bump = `MAX(COALESCE((SELECT mtime FROM sync_clock WHERE store='${store}' AND id=NEW.id), 0) + 1, ${SQL_NOW_MS})`;
    db.exec(`CREATE TRIGGER pg_sync_${store}_ai AFTER INSERT ON ${T} WHEN ${silent} BEGIN INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES('${store}', NEW.id, ${bump}); DELETE FROM sync_tombstone WHERE store='${store}' AND id=NEW.id; END`);
    db.exec(`CREATE TRIGGER pg_sync_${store}_au AFTER UPDATE ON ${T} WHEN ${silent} BEGIN INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES('${store}', NEW.id, ${bump}); END`);
    db.exec(`CREATE TRIGGER pg_sync_${store}_ad AFTER DELETE ON ${T} WHEN ${silent} BEGIN INSERT OR REPLACE INTO sync_tombstone(store,id,deleted_at) VALUES('${store}', OLD.id, ${SQL_NOW_MS}); DELETE FROM sync_clock WHERE store='${store}' AND id=OLD.id; END`);
  }
}

// Advance a clock without ever lowering it (guards against a write landing mid-push).
const UPSERT_CLOCK_MAX = `INSERT INTO sync_clock(store,id,mtime) VALUES(?,?,?)
  ON CONFLICT(store,id) DO UPDATE SET mtime=MAX(sync_clock.mtime, excluded.mtime)`;

export async function initSupabaseSync({ db, rootDir, instanceId, host, enabled = true }){
  const disabled = process.env.PG_SUPABASE_SYNC === "0" || process.env.PG_SUPABASE_SYNC === "false";
  const cfg = (!disabled && enabled) ? loadSupabaseConfig(rootDir) : null;
  if(!cfg){
    return { enabled:false, pull:async()=>({}), push:async()=>({}), start(){}, finalize:async()=>{}, remoteMaxId(){ return 0; }, status:()=>({ enabled:false }) };
  }

  installSyncSchema(db);

  // Local column allow-list per store, so a remote row from a newer schema (with
  // extra columns) merges into the columns we have instead of rolling back pull.
  const tableCols = {};
  for(const store of STORES){
    tableCols[store] = new Set(db.prepare(`PRAGMA table_info(${quoteIdent(store)})`).all().map(r => r.name));
  }

  const headers = {
    ...supabaseAdminHeaders(cfg.key),
    "Content-Type": "application/json"
  };
  const state = { enabled:true, projectHost:new URL(cfg.base).hostname, lastPullAt:null, lastPushAt:null, lastError:null, pulled:null, pushed:null };
  let timer = null;
  let busy = false;
  let stopped = false;
  let inflight = Promise.resolve();

  function setSilent(on){ db.prepare("UPDATE sync_meta SET v=? WHERE k='silent'").run(on ? "1" : "0"); }

  async function rest(route, { method = "GET", body, prefer } = {}){
    const response = await fetch(`${cfg.base}/${route}`, {
      method,
      redirect: "error",
      headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000)
    });
    if(!response.ok){
      await response.body?.cancel();
      throw new Error(`Supabase ${method} ${route.split("?")[0]} HTTP ${response.status}`);
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  // Highest numeric remote row id per store, refreshed on every pull/push
  // fetch. Callers use it to allocate new local ids ABOVE everything the
  // canonical store has ever seen, so two machines can never hand the same
  // id to two different models/results (the GPT-6 Astra / DeepSeek V4.1
  // Flash collision class).
  const remoteMaxIds = {};
  function trackRemoteIds(store, rows){
    let max = Number(remoteMaxIds[store]) || 0;
    for(const r of rows){
      const n = Number(r?.id);
      if(Number.isFinite(n) && n > max) max = n;
    }
    remoteMaxIds[store] = max;
  }

  // Fresh id for a losing model row being re-homed out of an id collision.
  // Floors on MAX(id), sqlite_sequence (never decreases even after deletes),
  // and the highest id the canonical store has ever served (including
  // tombstone envelopes, which pull still returns), so it can never collide
  // with any id that has ever existed locally or remotely.
  function allocateRehomeModelId(){
    const localMax = Number(db.prepare("SELECT COALESCE(MAX(id),0) AS value FROM models").get().value) || 0;
    const seq = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='models'").get()?.seq) || 0;
    return Math.max(localMax, seq, Number(remoteMaxIds.models) || 0) + 1;
  }

  // A remote models row just won LWW on an id our local table uses for a
  // DIFFERENT model (two machines allocated the same autoincrement id). Keep
  // BOTH identities: the local model moves to a fresh collision-proof id,
  // its results/job_items follow it, clocks are bumped so the re-home itself
  // pushes and wins LWW everywhere, and then the remote row applies cleanly
  // onto the freed id. Without this, one model row is silently overwritten
  // while its results stay attached to the id — re-attributing a whole
  // scored battery to the wrong model.
  // Two machines can auto-roster the same new model before either sees the other,
  // which gives one model two ids. models.openrouter_id is UNIQUE, so the second
  // row cannot be inserted here; the alias keeps the remote id resolvable.
  const TWIN_ALIAS_KEY = "sync_model_twins";
  let twinAliases = null;
  function loadTwinAliases(){
    if(twinAliases) return twinAliases;
    twinAliases = new Map();
    try{
      const row = db.prepare("SELECT value FROM studio_meta WHERE key=?").get(TWIN_ALIAS_KEY);
      for(const pair of JSON.parse(row?.value || "[]")) twinAliases.set(Number(pair[0]), Number(pair[1]));
    }catch{}
    return twinAliases;
  }
  function rememberTwinAlias(remoteId, localId){
    const aliases = loadTwinAliases();
    if(aliases.get(Number(remoteId)) === Number(localId)) return;
    aliases.set(Number(remoteId), Number(localId));
    try{
      db.prepare("INSERT INTO studio_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(TWIN_ALIAS_KEY, JSON.stringify([...aliases].map(([from, to]) => [from, to])));
    }catch{}
  }
  function rehomeLocalModel(loserId){
    const freshId = allocateRehomeModelId();
    const now = Date.now();
    db.prepare("UPDATE results SET model_id=? WHERE model_id=?").run(freshId, loserId);
    db.prepare("UPDATE job_items SET model_id=? WHERE model_id=?").run(freshId, loserId);
    db.prepare("UPDATE models SET id=? WHERE id=?").run(freshId, loserId);
    const bump = db.prepare("INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES(?,?,?)");
    bump.run("models", String(freshId), now);
    for(const r of db.prepare("SELECT id FROM results WHERE model_id=?").all(freshId)) bump.run("results", String(r.id), now);
    for(const r of db.prepare("SELECT id FROM job_items WHERE model_id=?").all(freshId)) bump.run("job_items", String(r.id), now);
    console.warn(`[pg-sync] id collision: re-homed local model ${loserId} -> ${freshId} before applying remote row`);
    return freshId;
  }

  async function fetchAll(store, select = "*"){
    const out = [];
    for(let offset = 0; ; offset += PAGE){
      const rows = await rest(`mpg_rows?store=eq.${encodeURIComponent(store)}&select=${encodeURIComponent(select)}&limit=${PAGE}&offset=${offset}`);
      if(!Array.isArray(rows) || !rows.length) break;
      out.push(...rows);
      if(rows.length < PAGE) break;
    }
    return out;
  }

  // True upsert (ON CONFLICT DO UPDATE), NOT INSERT OR REPLACE. REPLACE deletes
  // the existing row first, which would fire ON DELETE CASCADE on FK children
  // (job_items -> jobs/results) and destroy newer child rows. Filter to columns
  // the local table actually has so a newer-schema remote row merges cleanly.
  function upsertLocal(store, data){
    const allowed = tableCols[store];
    if(!allowed) return;
    const cols = Object.keys(data).filter(c => allowed.has(c));
    if(!cols.includes("id")) return; // need the PK to upsert
    const nonId = cols.filter(c => c !== "id");
    const conflict = nonId.length
      ? ` ON CONFLICT(id) DO UPDATE SET ${nonId.map(c => `${quoteIdent(c)}=excluded.${quoteIdent(c)}`).join(",")}`
      : ` ON CONFLICT(id) DO NOTHING`;
    const sql = `INSERT INTO ${quoteIdent(store)} (${cols.map(quoteIdent).join(",")}) VALUES (${cols.map(() => "?").join(",")})${conflict}`;
    db.prepare(sql).run(...cols.map(c => data[c]));
  }

  // Apply a remote data row under LWW. Returns true if it changed local state.
  function applyRemoteRow(store, id, ru, data){
    // Envelope id must agree with the row payload id, else skip (do not let a
    // malformed/renamed row corrupt identity tracking).
    if(data.id == null || String(data.id) !== id) return false;
    const clock = db.prepare("SELECT mtime FROM sync_clock WHERE store=? AND id=?").get(store, id);
    const tomb = db.prepare("SELECT deleted_at FROM sync_tombstone WHERE store=? AND id=?").get(store, id);
    const localVersion = Math.max(Number(clock?.mtime) || 0, Number(tomb?.deleted_at) || 0);
    if(ru > localVersion){
      if(store === "models" && typeof data.openrouter_id === "string"){
        // Same model, two ids: two machines auto-rostered the release before they
        // ever saw each other. models.openrouter_id is UNIQUE, so applying this
        // row would throw and abort the whole pull. The model is already here, so
        // keep the local row (its results point at it) and skip the twin.
        const twin = db.prepare("SELECT id FROM models WHERE openrouter_id=? AND id<>?").get(data.openrouter_id, data.id);
        if(twin){
          const msg = `sync twin: models '${data.openrouter_id}' exists locally on id ${twin.id}, ignoring remote id ${data.id}`;
          console.warn(`[pg-sync] ${msg}`);
          state.lastError = msg;
          // Remember the alias so results/job_items that arrive pointing at the
          // discarded id still land on the model that actually exists here.
          rememberTwinAlias(data.id, twin.id);
          return false;
        }
        // Cross-machine id collision guard, evaluated ONLY when the remote row
        // actually wins LWW (a stale remote row must never trigger a re-home).
        // Two machines allocated the same autoincrement id to different models;
        // keep BOTH identities (see rehomeLocalModel) so scores are never
        // silently re-attributed, then let the remote row apply on the freed id.
        const local = db.prepare("SELECT openrouter_id FROM models WHERE id=?").get(data.id);
        if(local && local.openrouter_id !== data.openrouter_id){
          const msg = `sync collision: models id ${id} was '${local.openrouter_id}' locally, '${data.openrouter_id}' remotely; re-homing local copy`;
          console.warn(`[pg-sync] ${msg}`);
          state.lastError = msg;
          rehomeLocalModel(data.id);
        }
      }
      if(store === "results" && data.batch_id != null){
        // Same collision class for result rows: same id, different batch = two
        // machines wrote different benchmark runs to one id. LWW would silently
        // destroy one machine's paid run, so keep ours and surface the clash in
        // sync health instead. The losing run is visible in its job and can be
        // re-run; re-running is cheaper than silently losing results.
        const local = db.prepare("SELECT batch_id FROM results WHERE id=?").get(data.id);
        if(local && local.batch_id !== data.batch_id){
          const msg = `sync collision: results id ${id} belongs to batch ${local.batch_id} locally but ${data.batch_id} remotely; keeping local, re-run the losing test`;
          console.warn(`[pg-sync] ${msg}`);
          state.lastError = msg;
          return false; // do not clobber; local row and clock stay authoritative here
        }
      }
      // Dependent rows that point at a discarded twin model id are remapped onto
      // the model row this machine actually kept, so scores are never orphaned.
      let row = data;
      if((store === "results" || store === "job_items") && data.model_id != null){
        const aliasId = loadTwinAliases().get(Number(data.model_id));
        if(aliasId) row = { ...data, model_id: aliasId };
      }
      upsertLocal(store, row);
      db.prepare("DELETE FROM sync_tombstone WHERE store=? AND id=?").run(store, id);
      db.prepare("INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES(?,?,?)").run(store, id, ru);
      return true;
    }
    return false; // local copy is same/newer, or a newer local tombstone holds: keep it.
  }

  // Apply a remote tombstone under LWW. Returns true if it deleted local state.
  function applyRemoteTombstone(store, id, td){
    const clock = db.prepare("SELECT mtime FROM sync_clock WHERE store=? AND id=?").get(store, id);
    const tomb = db.prepare("SELECT deleted_at FROM sync_tombstone WHERE store=? AND id=?").get(store, id);
    const localVersion = Math.max(Number(clock?.mtime) || 0, Number(tomb?.deleted_at) || 0);
    if(td > localVersion){
      // Let a real failure throw and roll the pull transaction back; do NOT mark
      // the row synced on a failed delete (that would create a permanent ghost).
      db.prepare(`DELETE FROM ${quoteIdent(store)} WHERE id=?`).run(id);
      // Anti-resurrection marker: remember this id was deleted at version td so a
      // stale (older) data row pulled later does not bring it back.
      db.prepare(UPSERT_CLOCK_MAX).run(store, id, td);
      return true;
    }
    return false;
  }

  // Seed a clock for local rows that predate the triggers (one-time migration) so
  // they push on the first cycle. Rows already clocked (from pull) are skipped.
  function seedLocalOnlyClocks(){
    const done = db.prepare("SELECT v FROM sync_meta WHERE k='clocks_seeded'").get();
    if(done) return;
    const now = Date.now();
    for(const store of STORES){
      db.prepare(`INSERT OR IGNORE INTO sync_clock(store,id,mtime) SELECT ?, id, ? FROM ${quoteIdent(store)}`).run(store, now);
    }
    db.prepare("INSERT OR REPLACE INTO sync_meta(k,v) VALUES('clocks_seeded','1')").run();
  }

  async function pull(){
    const stats = { rowsMerged:0, tombstonesApplied:0 };
    // 1. Network: fetch everything first, with no transaction held open.
    const remote = {};
    for(const store of STORES) remote[store] = await fetchAll(store, "id,data,updated_at");
    for(const store of STORES) trackRemoteIds(store, remote[store]);
    // 2. Short local-only transaction to merge.
    setSilent(true);
    try{
      db.exec("BEGIN IMMEDIATE");
      for(const store of STORES){
        for(const row of remote[store]){
          if(!row?.data || typeof row.data !== "object") continue;
          const id = String(row.id);
          const d = row.data;
          const keys = Object.keys(d);
          // Strict tombstone envelope: exactly one key, a finite number.
          const isTomb = keys.length === 1 && typeof d.__tombstone === "number" && Number.isFinite(d.__tombstone);
          if(isTomb){
            if(applyRemoteTombstone(store, id, d.__tombstone)) stats.tombstonesApplied++;
          }else{
            const ru = Date.parse(row.updated_at) || 0;
            if(applyRemoteRow(store, id, ru, d)) stats.rowsMerged++;
          }
        }
      }
      seedLocalOnlyClocks();
      db.exec("COMMIT");
    }catch(error){
      try{ db.exec("ROLLBACK"); }catch{}
      throw error;
    }finally{
      setSilent(false);
    }
    state.lastPullAt = Date.now();
    state.pulled = stats;
    return stats;
  }

  async function push(){
    const stats = { rowsPushed:0, tombstonesPushed:0, errors:0 };
    // 1. Network: snapshot remote (store,id -> updated_at ms) for LWW comparison.
    const remote = {};
    for(const store of STORES){
      const m = new Map();
      const rows = await fetchAll(store, "id,updated_at");
      trackRemoteIds(store, rows);
      for(const r of rows) m.set(String(r.id), Date.parse(r.updated_at) || 0);
      remote[store] = m;
    }
    // 2. Short transaction: decide what to push and snapshot its data.
    const toPush = []; // {store, id, data, mtime}
    const tombs = [];  // {store, id, td}
    setSilent(true);
    try{
      db.exec("BEGIN IMMEDIATE");
      for(const store of STORES){
        const ru = remote[store];
        for(const row of db.prepare(`SELECT * FROM ${quoteIdent(store)}`).all()){
          const id = String(row.id);
          const clk = db.prepare("SELECT mtime FROM sync_clock WHERE store=? AND id=?").get(store, id);
          const mtime = Number(clk?.mtime) || 0;
          const remoteAt = ru.get(id);
          if(remoteAt === undefined || mtime > remoteAt){
            toPush.push({ store, id, data: { ...row }, mtime });
          }
        }
        for(const t of db.prepare("SELECT id, deleted_at FROM sync_tombstone WHERE store=?").all(store)){
          const id = String(t.id);
          const td = Number(t.deleted_at) || 0;
          // If a live row now exists for this id (re-created), the tombstone is
          // stale: retire it locally and do not push a delete that would clobber
          // the live row.
          if(db.prepare(`SELECT 1 FROM ${quoteIdent(store)} WHERE id=?`).get(id)) continue;
          const remoteAt = ru.get(id);
          if(remoteAt === undefined || td > remoteAt) tombs.push({ store, id, td });
        }
      }
      db.exec("COMMIT");
    }catch(error){
      try{ db.exec("ROLLBACK"); }catch{}
      throw error;
    }finally{
      setSilent(false);
    }
    // 3. Network: POST outside any transaction (silent is OFF here so concurrent
    //    HTTP writes keep tracking). Per-item resilience.
    const pushedData = [];
    for(const item of toPush){
      try{
        await rest("mpg_rows", {
          method:"POST",
          prefer:"resolution=merge-duplicates,return=minimal",
          body:[{ store:item.store, id:item.id, data:item.data, updated_at: new Date(item.mtime).toISOString() }]
        });
        pushedData.push(item);
        stats.rowsPushed++;
      }catch(error){
        stats.errors++;
        state.lastError = String(error.message || error).slice(0, 240);
      }
    }
    const pushedTombs = [];
    for(const t of tombs){
      try{
        await rest("mpg_rows", {
          method:"POST",
          prefer:"resolution=merge-duplicates,return=minimal",
          body:[{ store:t.store, id:t.id, data:{ __tombstone: t.td }, updated_at: new Date(t.td).toISOString() }]
        });
        pushedTombs.push(t);
        stats.tombstonesPushed++;
      }catch(error){
        stats.errors++;
        state.lastError = String(error.message || error).slice(0, 240);
      }
    }
    // 4. Short transaction: advance clocks (never lower) + retire ONLY the
    //    tombstones we actually pushed, matched on deleted_at so a newer delete
    //    that landed mid-push is preserved.
    setSilent(true);
    try{
      db.exec("BEGIN IMMEDIATE");
      for(const item of pushedData) db.prepare(UPSERT_CLOCK_MAX).run(item.store, item.id, item.mtime);
      for(const t of pushedTombs){
        db.prepare("DELETE FROM sync_tombstone WHERE store=? AND id=? AND deleted_at=?").run(t.store, t.id, t.td);
        db.prepare(UPSERT_CLOCK_MAX).run(t.store, t.id, t.td);
      }
      db.exec("COMMIT");
    }catch(error){
      try{ db.exec("ROLLBACK"); }catch{}
      throw error;
    }finally{
      setSilent(false);
    }
    state.lastPushAt = Date.now();
    state.pushed = stats;
    return stats;
  }

  function tick(){
    if(busy || stopped) return;
    busy = true;
    inflight = (async ()=>{
      try{
        await pull();
        const ps = await push();
        // Only report clean health when nothing failed this cycle; otherwise keep
        // the per-item error visible so /api/health does not lie about sync.
        if(ps.errors === 0) state.lastError = null;
      }catch(error){
        state.lastError = String(error.message || error).slice(0, 240);
      }finally{
        busy = false;
      }
    })();
  }

  function start(){
    if(timer) return;
    // First sync on the interval (boot already pulled), so we never race the
    // synchronous boot/queue-recovery transactions.
    timer = setInterval(tick, PUSH_EVERY_MS);
    timer.unref?.();
  }

  async function finalize(){
    if(timer){ try{ clearInterval(timer); }catch{} timer = null; }
    stopped = true;
    // Wait for any in-flight cycle so shutdown never runs a second pull/push
    // concurrently with the interval tick.
    await inflight.catch(()=>{});
    const work = (async ()=>{
      try{ await pull(); await push(); }
      catch(error){ state.lastError = String(error.message || error).slice(0, 240); }
    })();
    await Promise.race([work, new Promise(resolve => setTimeout(resolve, 8_000))]);
  }

  return {
    enabled: true,
    pull,
    push,
    start,
    finalize,
    // Highest row id the canonical store has ever served for a store.
    // Safe to call before the first pull (returns 0).
    remoteMaxId(store){ return Number(remoteMaxIds[store]) || 0; },
    status(){ return { ...state, pushEveryMs: PUSH_EVERY_MS }; }
  };
}
