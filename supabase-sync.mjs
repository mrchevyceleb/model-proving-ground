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
//   sync_clock(row -> mtime) and mark sync_dirty on INSERT/UPDATE, and record a
//   sync_tombstone on DELETE. The "silent" flag in sync_meta (read inside every
//   trigger's WHEN clause) suppresses clock/dirty/tombstone noise during the
//   sync loop's own merges, and is reset to 0 at every boot (so a crash mid-sync
//   cannot leave tracking disabled). The clock is Lamport-style: a local write
//   sets mtime to MAX(previous_clock_for_row + 1, wall_now), so a machine whose
//   wall clock is behind still produces a strictly-greater version and its edit
//   always syncs.
// - PULL (incremental, two-phase, keyset-paginated): query only lightweight
//   metadata (store, id, updated_at, synced_at) since the last server-assigned
//   synced_at watermark using keyset pagination on (synced_at, store, id) —
//   never OFFSET — compare against local clocks, and fetch full JSONB `data`
//   ONLY for rows whose remote updated_at is strictly newer than local state.
//   The watermark advances ONLY from the contiguous Phase 1 metadata scan (never
//   from Phase 2 data reads). A periodic metadata-only reconciliation sweep
//   (default every 6h, ~40KB gzipped, zero `data`) guarantees recovery from any
//   late-committing transaction or stale remote drift.
// - PUSH (dirty-only): when local sync_dirty and sync_tombstone are empty,
//   push makes ZERO network calls. When local rows changed, it checks remote
//   updated_at only for those changed ids, POSTs LWW winners outside any
//   transaction (backed by an atomic server-side BEFORE UPDATE LWW guard), and
//   clears dirty flags only when no newer local edit landed mid-flight.
//
// Transactions are kept to local-only work (no awaits inside BEGIN/COMMIT) so a
// sync cycle never holds the DB open across a network call and block an HTTP
// write with "cannot start a transaction within a transaction".
//
// Tombstones reuse mpg_rows (no extra Supabase table / DDL): a tombstone is a row
// whose data is EXACTLY {"__tombstone": <number>}. Its updated_at is the delete
// time, so the same LWW rule covers data vs. delete.
//
// Table (migrations 20261120000100_proving_ground.sql + 20261130000100_mpg_rows_synced_at.sql):
//   create table public.mpg_rows (store text not null, id text not null, data jsonb not null,
//     updated_at timestamptz not null default now(),
//     synced_at timestamptz not null default pg_catalog.clock_timestamp(),
//     primary key (store, id));
//   create index mpg_rows_synced_at_idx on public.mpg_rows (synced_at, store, id);
import { readStudioKeyFile, readStudioLocalEnv, supabaseAdminHeaders } from "./studio-secrets.mjs";

const ALL_STORES = ["models", "results", "jobs", "job_items"];
const DEFAULT_SYNC_STORES = ["models", "results"];
const PUSH_EVERY_MS = Math.max(10_000, Number(process.env.PG_SYNC_PUSH_MS || 60_000));
const RECONCILE_EVERY_MS = Math.max(60_000, Number(process.env.PG_SYNC_RECONCILE_MS || 6 * 60 * 60 * 1000));
const PAGE = 1000;
const DATA_BATCH = 25;
const BULK_PULL_THRESHOLD = 200;
// Overlap window to protect against MVCC commit ordering right after a write
// burst; once server time passes watermark + overlap, strict `gt` returns []
// and periodic metadata-only reconciliation recovers any slower transaction.
const SYNC_OVERLAP_MS = 30_000;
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

function postgrestQuote(value){
  return '"' + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function postgrestInFilter(ids){
  return `in.(${ids.map(postgrestQuote).join(",")})`;
}

function postgrestKeysetOr(last){
  const ts = postgrestQuote(last.synced_at);
  const st = postgrestQuote(last.store);
  const id = postgrestQuote(last.id);
  return `(synced_at.gt.${ts},and(synced_at.eq.${ts},store.gt.${st}),and(synced_at.eq.${ts},store.eq.${st},id.gt.${id}))`;
}

function parseTimestampMicros(iso){
  if(typeof iso !== "string" || !iso) return null;
  const ms = Date.parse(iso);
  if(!Number.isFinite(ms)) return null;
  const frac = iso.match(/\.(\d+)/)?.[1] || "";
  const subMs = Number(frac.slice(3, 6).padEnd(3, "0")) || 0;
  return ms * 1000 + subMs;
}

function newerTimestamp(current, candidate){
  const candUs = parseTimestampMicros(candidate);
  if(candUs === null) return current;
  const curUs = parseTimestampMicros(current);
  if(curUs === null || candUs > curUs) return candidate;
  return current;
}

// One-time schema for local change tracking. Idempotent. Must run after the
// synced tables (models/results/jobs/job_items) exist. Live queue tables
// (jobs/job_items) stay local by default so multiple servers sharing Supabase
// never steal or duplicate each other's active runs.
function installSyncSchema(db, activeStores){
  db.exec(`CREATE TABLE IF NOT EXISTS sync_meta(k TEXT PRIMARY KEY, v TEXT)`);
  db.exec(`INSERT OR IGNORE INTO sync_meta(k,v) VALUES('silent','0')`);
  // Always reset on boot: a crash mid-sync could leave silent=1 persisted, which
  // would silently disable all change tracking on the next launch.
  db.exec(`UPDATE sync_meta SET v='0' WHERE k='silent'`);
  db.exec(`CREATE TABLE IF NOT EXISTS sync_clock(store TEXT NOT NULL, id TEXT NOT NULL, mtime REAL NOT NULL, PRIMARY KEY(store,id))`);
  db.exec(`CREATE TABLE IF NOT EXISTS sync_tombstone(store TEXT NOT NULL, id TEXT NOT NULL, deleted_at REAL NOT NULL, PRIMARY KEY(store,id))`);
  db.exec(`CREATE TABLE IF NOT EXISTS sync_dirty(store TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(store,id))`);
  // Drop triggers for ALL stores first so switching PG_SYNC_JOBS off removes
  // legacy queue triggers, and upgrading an existing DB updates trigger bodies.
  for(const store of ALL_STORES){
    for(const evt of ["ai","au","ad"]) db.exec(`DROP TRIGGER IF EXISTS pg_sync_${store}_${evt}`);
  }
  for(const evt of ["ai","au","ad"]) db.exec(`DROP TRIGGER IF EXISTS pg_sync_result_outputs_${evt}`);
  const activeSet = new Set(activeStores);
  for(const store of ALL_STORES){
    if(!activeSet.has(store)){
      db.prepare("DELETE FROM sync_dirty WHERE store=?").run(store);
      db.prepare("DELETE FROM sync_tombstone WHERE store=?").run(store);
    }
  }
  const silent = `NOT (SELECT CAST(v AS INTEGER) FROM sync_meta WHERE k='silent')`;
  for(const store of activeStores){
    const T = quoteIdent(store);
    // Monotonic logical clock: a write never produces a version <= the row's last
    // known version, so a behind-clock machine's edit still beats the remote copy.
    const bump = `MAX(COALESCE((SELECT mtime FROM sync_clock WHERE store='${store}' AND id=CAST(NEW.id AS TEXT)), 0) + 1, ${SQL_NOW_MS})`;
    // Output externalization clears inline results.output to NULL inside an AFTER INSERT/UPDATE
    // trigger after moving the text to result_outputs; skip re-bumping sync_clock/dirty for that
    // internal clear or for NULL-preserving no-ops (e.g. SET output=output) when every other
    // column is unchanged.
    let auGuard = silent;
    if(store === "results"){
      const nonOutCols = db.prepare(`PRAGMA table_info("results")`).all().map(r => r.name).filter(c => c !== "output");
      if(nonOutCols.length){
        const sameMeta = nonOutCols.map(c => `NEW.${quoteIdent(c)} IS OLD.${quoteIdent(c)}`).join(" AND ");
        auGuard = `(${silent}) AND NOT (NEW."output" IS NULL AND ${sameMeta})`;
      }
    }
    db.exec(`CREATE TRIGGER pg_sync_${store}_ai AFTER INSERT ON ${T} WHEN ${silent} BEGIN INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES('${store}', CAST(NEW.id AS TEXT), ${bump}); INSERT OR IGNORE INTO sync_dirty(store,id) VALUES('${store}', CAST(NEW.id AS TEXT)); DELETE FROM sync_tombstone WHERE store='${store}' AND id=CAST(NEW.id AS TEXT); END`);
    db.exec(`CREATE TRIGGER pg_sync_${store}_au AFTER UPDATE ON ${T} WHEN ${auGuard} BEGIN INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES('${store}', CAST(NEW.id AS TEXT), ${bump}); INSERT OR IGNORE INTO sync_dirty(store,id) VALUES('${store}', CAST(NEW.id AS TEXT)); END`);
    db.exec(`CREATE TRIGGER pg_sync_${store}_ad AFTER DELETE ON ${T} WHEN ${silent} BEGIN INSERT OR REPLACE INTO sync_tombstone(store,id,deleted_at) VALUES('${store}', CAST(OLD.id AS TEXT), ${SQL_NOW_MS}); DELETE FROM sync_clock WHERE store='${store}' AND id=CAST(OLD.id AS TEXT); DELETE FROM sync_dirty WHERE store='${store}' AND id=CAST(OLD.id AS TEXT); END`);
    if(store === "results" && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='result_outputs'").get()){
      const bumpNew = `MAX(COALESCE((SELECT mtime FROM sync_clock WHERE store='results' AND id=CAST(NEW.result_id AS TEXT)), 0) + 1, ${SQL_NOW_MS})`;
      const bumpOld = `MAX(COALESCE((SELECT mtime FROM sync_clock WHERE store='results' AND id=CAST(OLD.result_id AS TEXT)), 0) + 1, ${SQL_NOW_MS})`;
      db.exec(`CREATE TRIGGER pg_sync_result_outputs_ai AFTER INSERT ON "result_outputs" WHEN (${silent}) AND EXISTS(SELECT 1 FROM "results" WHERE id=NEW.result_id AND "output" IS NULL) BEGIN INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES('results', CAST(NEW.result_id AS TEXT), ${bumpNew}); INSERT OR IGNORE INTO sync_dirty(store,id) VALUES('results', CAST(NEW.result_id AS TEXT)); END`);
      db.exec(`CREATE TRIGGER pg_sync_result_outputs_au AFTER UPDATE OF "output" ON "result_outputs" WHEN (${silent}) AND CAST(OLD."output" AS BLOB) IS NOT CAST(NEW."output" AS BLOB) AND EXISTS(SELECT 1 FROM "results" WHERE id=NEW.result_id AND "output" IS NULL) BEGIN INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES('results', CAST(NEW.result_id AS TEXT), ${bumpNew}); INSERT OR IGNORE INTO sync_dirty(store,id) VALUES('results', CAST(NEW.result_id AS TEXT)); END`);
      db.exec(`CREATE TRIGGER pg_sync_result_outputs_ad AFTER DELETE ON "result_outputs" WHEN (${silent}) AND EXISTS(SELECT 1 FROM "results" WHERE id=OLD.result_id AND "output" IS NULL) BEGIN INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES('results', CAST(OLD.result_id AS TEXT), ${bumpOld}); INSERT OR IGNORE INTO sync_dirty(store,id) VALUES('results', CAST(OLD.result_id AS TEXT)); END`);
    }
  }
}

// Advance a clock without ever lowering it (guards against a write landing mid-push).
const UPSERT_CLOCK_MAX = `INSERT INTO sync_clock(store,id,mtime) VALUES(?,?,?)
  ON CONFLICT(store,id) DO UPDATE SET mtime=MAX(sync_clock.mtime, excluded.mtime)`;

export async function initSupabaseSync({
  db, rootDir, instanceId, host, enabled = true, fetchImpl = fetch,
  pageSize = PAGE, reconcileEveryMs = RECONCILE_EVERY_MS,
  syncJobs = process.env.PG_SYNC_JOBS === "1"
}){
  const disabled = process.env.PG_SUPABASE_SYNC === "0" || process.env.PG_SUPABASE_SYNC === "false";
  const cfg = (!disabled && enabled) ? loadSupabaseConfig(rootDir) : null;
  if(!cfg){
    return { enabled:false, pull:async()=>({}), push:async()=>({}), start(){}, finalize:async()=>{}, remoteMaxId(){ return 0; }, status:()=>({ enabled:false, syncJobs:false, stores:[] }) };
  }

  const STORES = syncJobs ? ALL_STORES : DEFAULT_SYNC_STORES;
  const STORE_SET = new Set(STORES);

  installSyncSchema(db, STORES);

  // Local column allow-list per store, so a remote row from a newer schema (with
  // extra columns) merges into the columns we have instead of rolling back pull.
  const tableCols = {};
  for(const store of STORES){
    tableCols[store] = new Set(db.prepare(`PRAGMA table_info(${quoteIdent(store)})`).all().map(r => r.name));
  }
  const useResultOutputs = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='result_outputs'").get());
  const decodeBlob = (v) => v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : String(v ?? "");
  function selectStoreRow(store, id){
    if(store === "results" && useResultOutputs){
      const row = db.prepare("SELECT r.*, CAST(COALESCE(r.output, ro.output, '') AS BLOB) AS output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id WHERE r.id=?").get(id);
      if(row) row.output = decodeBlob(row.output);
      return row;
    }
    return db.prepare(`SELECT * FROM ${quoteIdent(store)} WHERE id=?`).get(id);
  }
  function selectStoreRows(store){
    if(store === "results" && useResultOutputs){
      return db.prepare("SELECT r.*, CAST(COALESCE(r.output, ro.output, '') AS BLOB) AS output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id").all() // slop-guard: allow-full-result-list
        .map(row => ({ ...row, output: decodeBlob(row.output) }));
    }
    return db.prepare(`SELECT * FROM ${quoteIdent(store)}`).all();
  }

  const headers = {
    ...supabaseAdminHeaders(cfg.key),
    "Content-Type": "application/json"
  };
  const state = { enabled:true, syncJobs:Boolean(syncJobs), stores:[...STORES], projectHost:new URL(cfg.base).hostname, lastPullAt:null, lastPushAt:null, lastError:null, pulled:null, pushed:null };
  let timer = null;
  let busy = false;
  let stopped = false;
  let inflight = Promise.resolve();
  let hasSyncedAt = true;
  let lastServerNowMs = 0;

  function getMeta(k){
    return db.prepare("SELECT v FROM sync_meta WHERE k=?").get(k)?.v ?? null;
  }
  function setMeta(k, v){
    db.prepare("INSERT OR REPLACE INTO sync_meta(k,v) VALUES(?,?)").run(k, String(v));
  }
  const prevSyncJobs = getMeta("sync_jobs_enabled");
  if(syncJobs && prevSyncJobs !== "1"){
    // Force a full metadata reconcile if job syncing is explicitly turned on later
    // so rows skipped while local-only are discovered cleanly.
    setMeta("last_reconcile_at", "0");
  }
  setMeta("sync_jobs_enabled", syncJobs ? "1" : "0");
  function setSilent(on){ db.prepare("UPDATE sync_meta SET v=? WHERE k='silent'").run(on ? "1" : "0"); }

  async function rest(route, { method = "GET", body, prefer } = {}){
    const response = await fetchImpl(`${cfg.base}/${route}`, {
      method,
      redirect: "error",
      headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000)
    });
    const dateHeader = response.headers?.get?.("date");
    if(dateHeader){
      const parsed = Date.parse(dateHeader);
      if(Number.isFinite(parsed) && parsed > lastServerNowMs) lastServerNowMs = parsed;
    }
    if(!response.ok){
      await response.body?.cancel?.();
      const err = new Error(`Supabase ${method} ${route.split("?")[0]} HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  // Highest numeric remote row id per store, persisted across restarts and
  // refreshed whenever pull/push sees remote rows. Callers use it to allocate
  // new local ids ABOVE everything the canonical store has ever seen.
  const remoteMaxIds = {};
  const dirtyRemoteMax = new Set();
  for(const store of STORES){
    const saved = Number(getMeta(`remote_max_id:${store}`)) || 0;
    if(saved > 0) remoteMaxIds[store] = saved;
  }
  function trackRemoteId(store, rawId){
    const n = Number(rawId);
    if(Number.isFinite(n) && n > (Number(remoteMaxIds[store]) || 0)){
      remoteMaxIds[store] = n;
      dirtyRemoteMax.add(store);
    }
  }
  function trackRemoteIds(store, rows){
    for(const r of rows) trackRemoteId(store, r?.id);
  }
  function flushRemoteMaxIds(){
    for(const store of dirtyRemoteMax){
      setMeta(`remote_max_id:${store}`, remoteMaxIds[store]);
    }
    dirtyRemoteMax.clear();
  }

  function localRowVersion(store, id){
    const clock = db.prepare("SELECT mtime FROM sync_clock WHERE store=? AND id=?").get(store, id);
    const tomb = db.prepare("SELECT deleted_at FROM sync_tombstone WHERE store=? AND id=?").get(store, id);
    return Math.max(Number(clock?.mtime) || 0, Number(tomb?.deleted_at) || 0);
  }

  // Fresh id for a losing model row being re-homed out of an id collision.
  function allocateRehomeModelId(){
    const localMax = Number(db.prepare("SELECT COALESCE(MAX(id),0) AS value FROM models").get().value) || 0;
    const seq = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='models'").get()?.seq) || 0;
    return Math.max(localMax, seq, Number(remoteMaxIds.models) || 0) + 1;
  }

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
    const markDirty = db.prepare("INSERT OR IGNORE INTO sync_dirty(store,id) VALUES(?,?)");
    bump.run("models", String(freshId), now);
    markDirty.run("models", String(freshId));
    for(const r of db.prepare("SELECT id FROM results WHERE model_id=?").all(freshId)){
      bump.run("results", String(r.id), now);
      markDirty.run("results", String(r.id));
    }
    for(const r of db.prepare("SELECT id FROM job_items WHERE model_id=?").all(freshId)){
      bump.run("job_items", String(r.id), now);
      markDirty.run("job_items", String(r.id));
    }
    console.warn(`[pg-sync] id collision: re-homed local model ${loserId} -> ${freshId} before applying remote row`);
    return freshId;
  }

  // Keyset pagination on id.asc (never OFFSET, so concurrent deletes/updates
  // cannot shift unread rows past the cursor).
  async function fetchStoreAll(store, select){
    const out = [];
    let lastId = null;
    for(;;){
      const cursor = lastId === null ? "" : `&id=gt.${encodeURIComponent(lastId)}`;
      const rows = await rest(`mpg_rows?store=eq.${encodeURIComponent(store)}&select=${encodeURIComponent(select)}${cursor}&order=id.asc&limit=${pageSize}`);
      if(!Array.isArray(rows) || !rows.length) break;
      out.push(...rows);
      if(rows.length < pageSize) break;
      lastId = String(rows[rows.length - 1].id);
    }
    return out;
  }

  async function fetchStoreByIds(store, ids, select){
    const out = [];
    for(let i = 0; i < ids.length; i += DATA_BATCH){
      const chunk = ids.slice(i, i + DATA_BATCH);
      const rows = await rest(`mpg_rows?store=eq.${encodeURIComponent(store)}&id=${encodeURIComponent(postgrestInFilter(chunk))}&select=${encodeURIComponent(select)}`);
      if(Array.isArray(rows) && rows.length) out.push(...rows);
    }
    return out;
  }

  // Keyset pagination on (synced_at, store, id) with no OFFSET: updating an
  // already-read row moves it to a newer synced_at without shifting unread rows
  // backward past the cursor.
  async function fetchMetaRows(watermark){
    if(hasSyncedAt){
      let firstFilter = "";
      if(watermark){
        const wmMs = Date.parse(watermark);
        if(Number.isFinite(wmMs)){
          if(lastServerNowMs > 0 && lastServerNowMs - wmMs > SYNC_OVERLAP_MS){
            firstFilter = `&synced_at=gt.${encodeURIComponent(watermark)}`;
          }else{
            const sinceIso = new Date(Math.max(0, wmMs - SYNC_OVERLAP_MS)).toISOString();
            firstFilter = `&synced_at=gte.${encodeURIComponent(sinceIso)}`;
          }
        }
      }
      try{
        const out = [];
        let last = null;
        for(;;){
          const cursor = last
            ? `&or=${encodeURIComponent(postgrestKeysetOr(last))}`
            : firstFilter;
          const rows = await rest(`mpg_rows?select=${encodeURIComponent("store,id,updated_at,synced_at")}${cursor}&order=synced_at.asc,store.asc,id.asc&limit=${pageSize}`);
          if(!Array.isArray(rows) || !rows.length) break;
          out.push(...rows);
          if(rows.length < pageSize) break;
          last = rows[rows.length - 1];
        }
        return out;
      }catch(error){
        // Graceful fallback if connected to an unmigrated database or test stub
        // without the synced_at column: drop back to metadata-only per-store pull.
        if(error?.status !== 400) throw error;
        hasSyncedAt = false;
      }
    }
    const out = [];
    for(const store of STORES){
      const rows = await fetchStoreAll(store, "id,updated_at");
      for(const r of rows) out.push({ store, id: r.id, updated_at: r.updated_at });
    }
    return out;
  }

  function toSqliteValue(col, value){
    if(value === undefined) return null;
    if(value !== null && typeof value === "object" && col.endsWith("_json")){
      return JSON.stringify(value);
    }
    return value;
  }

  // True upsert (ON CONFLICT DO UPDATE), NOT INSERT OR REPLACE. REPLACE deletes
  // the existing row first, which would fire ON DELETE CASCADE on FK children
  // (job_items -> jobs/results) and destroy newer child rows.
  function upsertLocal(store, data){
    const allowed = tableCols[store];
    if(!allowed) return;
    const cols = Object.keys(data).filter(c => allowed.has(c));
    if(!cols.includes("id")) return;
    const nonId = cols.filter(c => c !== "id");
    const conflict = nonId.length
      ? ` ON CONFLICT(id) DO UPDATE SET ${nonId.map(c => `${quoteIdent(c)}=excluded.${quoteIdent(c)}`).join(",")}`
      : ` ON CONFLICT(id) DO NOTHING`;
    const sql = `INSERT INTO ${quoteIdent(store)} (${cols.map(quoteIdent).join(",")}) VALUES (${cols.map(() => "?").join(",")})${conflict}`;
    db.prepare(sql).run(...cols.map(c => {
      const val = (store === "results" && useResultOutputs && c === "output" && data[c] == null) ? "" : data[c];
      return toSqliteValue(c, val);
    }));
  }

  // Apply a remote data row under LWW. Returns true if it changed local state.
  function applyRemoteRow(store, id, ru, data){
    if(data.id == null || String(data.id) !== id) return false;
    const localVersion = localRowVersion(store, id);
    if(ru > localVersion){
      if(store === "models" && typeof data.openrouter_id === "string"){
        const twin = db.prepare("SELECT id FROM models WHERE openrouter_id=? AND id<>?").get(data.openrouter_id, data.id);
        if(twin){
          const msg = `sync twin: models '${data.openrouter_id}' exists locally on id ${twin.id}, ignoring remote id ${data.id}`;
          console.warn(`[pg-sync] ${msg}`);
          state.lastError = msg;
          rememberTwinAlias(data.id, twin.id);
          return false;
        }
        const local = db.prepare("SELECT openrouter_id FROM models WHERE id=?").get(data.id);
        if(local && local.openrouter_id !== data.openrouter_id){
          const msg = `sync collision: models id ${id} was '${local.openrouter_id}' locally, '${data.openrouter_id}' remotely; re-homing local copy`;
          console.warn(`[pg-sync] ${msg}`);
          state.lastError = msg;
          rehomeLocalModel(data.id);
        }
      }
      if(store === "results" && data.batch_id != null){
        const local = db.prepare("SELECT batch_id FROM results WHERE id=?").get(data.id);
        if(local && local.batch_id !== data.batch_id){
          const msg = `sync collision: results id ${id} belongs to batch ${local.batch_id} locally but ${data.batch_id} remotely; keeping local, re-run the losing test`;
          console.warn(`[pg-sync] ${msg}`);
          state.lastError = msg;
          return false;
        }
      }
      let row = data;
      if((store === "results" || store === "job_items") && data.model_id != null){
        const aliasId = loadTwinAliases().get(Number(data.model_id));
        if(aliasId) row = { ...data, model_id: aliasId };
      }
      upsertLocal(store, row);
      db.prepare("DELETE FROM sync_tombstone WHERE store=? AND id=?").run(store, id);
      db.prepare("DELETE FROM sync_dirty WHERE store=? AND id=?").run(store, id);
      db.prepare("INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES(?,?,?)").run(store, id, ru);
      return true;
    }
    return false;
  }

  // Apply a remote tombstone under LWW. Returns true if it deleted local state.
  function applyRemoteTombstone(store, id, td){
    const localVersion = localRowVersion(store, id);
    if(td > localVersion){
      db.prepare(`DELETE FROM ${quoteIdent(store)} WHERE id=?`).run(id);
      db.prepare("DELETE FROM sync_dirty WHERE store=? AND id=?").run(store, id);
      db.prepare(UPSERT_CLOCK_MAX).run(store, id, td);
      return true;
    }
    return false;
  }

  // Seed a clock and dirty mark for local rows that predate the triggers
  // (one-time migration) so they push on the first cycle. Rows already clocked
  // (from pull) are skipped.
  function seedLocalOnlyClocks(){
    if(getMeta("clocks_seeded")) return;
    const now = Date.now();
    for(const store of STORES){
      const T = quoteIdent(store);
      db.prepare(`INSERT OR IGNORE INTO sync_dirty(store,id) SELECT ?, CAST(id AS TEXT) FROM ${T} WHERE NOT EXISTS (SELECT 1 FROM sync_clock WHERE store=? AND id=CAST(${T}.id AS TEXT))`).run(store, store);
      db.prepare(`INSERT OR IGNORE INTO sync_clock(store,id,mtime) SELECT ?, CAST(id AS TEXT), ? FROM ${T}`).run(store, now);
    }
    setMeta("clocks_seeded", "1");
    setMeta("dirty_seeded", "1");
  }

  async function pull(){
    const stats = { rowsMerged:0, tombstonesApplied:0 };
    const watermark = getMeta("remote_synced_at");
    const lastReconcileAt = Number(getMeta("last_reconcile_at")) || 0;
    const fullReconcile = !watermark || (Date.now() - lastReconcileAt >= reconcileEveryMs);

    // Phase 1: lightweight metadata fetch (never downloads `data` JSONB).
    // On periodic full reconciliation (default every 6h), scan all metadata
    // without a watermark filter to catch any late-committing transactions or
    // stale remote overwrites while still transferring zero `data` for unchanged rows.
    const metaRows = await fetchMetaRows(fullReconcile ? null : watermark);
    let maxSyncedAt = watermark;
    const neededByStore = new Map(STORES.map(s => [s, new Set()]));
    const staleRemote = []; // rows where remote updated_at < localVersion -> repair on next push
    for(const row of metaRows){
      if(!STORE_SET.has(row?.store)) continue;
      const store = row.store;
      const id = String(row.id);
      trackRemoteId(store, id);
      if(row.synced_at) maxSyncedAt = newerTimestamp(maxSyncedAt, row.synced_at);
      const ru = Date.parse(row.updated_at) || 0;
      const lv = localRowVersion(store, id);
      if(ru > lv){
        neededByStore.get(store).add(id);
      }else if(ru < lv){
        staleRemote.push({ store, id, lv });
      }
    }

    // Phase 2: fetch full `data` ONLY for rows newer than local state.
    // Never advance maxSyncedAt from Phase 2 reads — only the contiguous
    // Phase 1 metadata scan may advance the cursor.
    const remote = {};
    for(const store of STORES){
      const ids = [...neededByStore.get(store)];
      if(!ids.length){ remote[store] = []; continue; }
      const fetched = ids.length > BULK_PULL_THRESHOLD
        ? await fetchStoreAll(store, "id,data,updated_at")
        : await fetchStoreByIds(store, ids, "id,data,updated_at");
      trackRemoteIds(store, fetched);
      remote[store] = fetched;
    }

    // Phase 3: short local-only transaction to merge fetched rows, queue
    // self-healing for any stale remote rows, and advance watermarks.
    setSilent(true);
    try{
      db.exec("BEGIN IMMEDIATE");
      for(const store of STORES){
        for(const row of remote[store]){
          if(!row?.data || typeof row.data !== "object") continue;
          const id = String(row.id);
          const d = row.data;
          const keys = Object.keys(d);
          const isTomb = keys.length === 1 && typeof d.__tombstone === "number" && Number.isFinite(d.__tombstone);
          if(isTomb){
            if(applyRemoteTombstone(store, id, d.__tombstone)) stats.tombstonesApplied++;
          }else{
            const ru = Date.parse(row.updated_at) || 0;
            if(applyRemoteRow(store, id, ru, d)) stats.rowsMerged++;
          }
        }
      }
      // Self-heal stale remote overwrites: if remote metadata is strictly older
      // than our local state, re-mark the live row dirty (or restore its tombstone)
      // so the next push republishes our winning version.
      for(const s of staleRemote){
        const exists = db.prepare(`SELECT 1 FROM ${quoteIdent(s.store)} WHERE id=?`).get(s.id);
        if(exists){
          db.prepare("INSERT OR IGNORE INTO sync_dirty(store,id) VALUES(?,?)").run(s.store, s.id);
        }else{
          const clk = db.prepare("SELECT mtime FROM sync_clock WHERE store=? AND id=?").get(s.store, s.id);
          const td = Number(clk?.mtime) || s.lv;
          if(td > 0){
            db.prepare("INSERT INTO sync_tombstone(store,id,deleted_at) VALUES(?,?,?) ON CONFLICT(store,id) DO UPDATE SET deleted_at=MAX(sync_tombstone.deleted_at, excluded.deleted_at)")
              .run(s.store, s.id, td);
          }
        }
      }
      seedLocalOnlyClocks();
      if(hasSyncedAt && maxSyncedAt && maxSyncedAt !== watermark){
        setMeta("remote_synced_at", maxSyncedAt);
      }
      if(fullReconcile){
        setMeta("last_reconcile_at", Date.now());
      }
      flushRemoteMaxIds();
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
    const dirtySeeded = getMeta("dirty_seeded") === "1";

    // Fast path: once dirty tracking is active, an idle studio makes ZERO HTTP calls.
    let dirtyList = null;
    let tombList = null;
    if(dirtySeeded){
      dirtyList = db.prepare("SELECT store, id FROM sync_dirty").all();
      tombList = db.prepare("SELECT store, id, deleted_at FROM sync_tombstone").all();
      if(!dirtyList.length && !tombList.length){
        state.lastPushAt = Date.now();
        state.pushed = stats;
        return stats;
      }
    }

    // 1. Network: snapshot remote updated_at ONLY for candidate ids (or once per
    //    store during the one-time upgrade reconciliation when !dirtySeeded).
    const remote = {};
    if(dirtySeeded){
      const idsByStore = new Map(STORES.map(s => [s, new Set()]));
      for(const d of dirtyList) if(STORE_SET.has(d.store)) idsByStore.get(d.store).add(String(d.id));
      for(const t of tombList) if(STORE_SET.has(t.store)) idsByStore.get(t.store).add(String(t.id));
      for(const store of STORES){
        const m = new Map();
        const ids = [...idsByStore.get(store)];
        if(ids.length){
          const rows = await fetchStoreByIds(store, ids, "id,updated_at");
          trackRemoteIds(store, rows);
          for(const r of rows) m.set(String(r.id), Date.parse(r.updated_at) || 0);
        }
        remote[store] = m;
      }
    }else{
      for(const store of STORES){
        const m = new Map();
        const rows = await fetchStoreAll(store, "id,updated_at");
        trackRemoteIds(store, rows);
        for(const r of rows) m.set(String(r.id), Date.parse(r.updated_at) || 0);
        remote[store] = m;
      }
    }

    // 2. Short transaction: decide what to push and snapshot its data.
    const toPush = [];     // {store, id, data, mtime}
    const cleanDirty = []; // {store, id, mtime}
    const tombs = [];      // {store, id, td}
    const retireTombs = []; // {store, id, td}
    setSilent(true);
    try{
      db.exec("BEGIN IMMEDIATE");
      if(dirtySeeded){
        for(const d of dirtyList){
          if(!STORE_SET.has(d.store)) continue;
          const store = d.store;
          const id = String(d.id);
          const row = selectStoreRow(store, id);
          const clk = db.prepare("SELECT mtime FROM sync_clock WHERE store=? AND id=?").get(store, id);
          const mtime = Number(clk?.mtime) || 0;
          if(!row){
            cleanDirty.push({ store, id, mtime });
            continue;
          }
          const remoteAt = remote[store].get(id);
          if(remoteAt === undefined || mtime > remoteAt){
            toPush.push({ store, id, data: { ...row }, mtime });
          }else{
            cleanDirty.push({ store, id, mtime });
          }
        }
        for(const t of tombList){
          if(!STORE_SET.has(t.store)) continue;
          const store = t.store;
          const id = String(t.id);
          const td = Number(t.deleted_at) || 0;
          if(db.prepare(`SELECT 1 FROM ${quoteIdent(store)} WHERE id=?`).get(id)){
            retireTombs.push({ store, id, td });
            continue;
          }
          const remoteAt = remote[store].get(id);
          if(remoteAt === undefined || td > remoteAt) tombs.push({ store, id, td });
          else retireTombs.push({ store, id, td });
        }
      }else{
        for(const store of STORES){
          const ru = remote[store];
          for(const row of selectStoreRows(store)){
            const id = String(row.id);
            const clk = db.prepare("SELECT mtime FROM sync_clock WHERE store=? AND id=?").get(store, id);
            const mtime = Number(clk?.mtime) || 0;
            const remoteAt = ru.get(id);
            if(remoteAt === undefined || mtime > remoteAt){
              toPush.push({ store, id, data: { ...row }, mtime });
            }else{
              cleanDirty.push({ store, id, mtime });
            }
          }
          for(const t of db.prepare("SELECT id, deleted_at FROM sync_tombstone WHERE store=?").all(store)){
            const id = String(t.id);
            const td = Number(t.deleted_at) || 0;
            if(db.prepare(`SELECT 1 FROM ${quoteIdent(store)} WHERE id=?`).get(id)){
              retireTombs.push({ store, id, td });
              continue;
            }
            const remoteAt = ru.get(id);
            if(remoteAt === undefined || td > remoteAt) tombs.push({ store, id, td });
            else retireTombs.push({ store, id, td });
          }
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
        trackRemoteId(item.store, item.id);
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
        trackRemoteId(t.store, t.id);
        stats.tombstonesPushed++;
      }catch(error){
        stats.errors++;
        state.lastError = String(error.message || error).slice(0, 240);
      }
    }

    // 4. Short transaction: advance clocks (never lower), retire pushed/stale
    //    tombstones, and clear sync_dirty ONLY if no newer local write bumped the
    //    row's clock while the network POST was in flight.
    const clearDirtyIfUnchanged = db.prepare(
      "DELETE FROM sync_dirty WHERE store=? AND id=? AND COALESCE((SELECT mtime FROM sync_clock WHERE store=? AND id=?), 0) <= ?"
    );
    setSilent(true);
    try{
      db.exec("BEGIN IMMEDIATE");
      for(const item of pushedData){
        db.prepare(UPSERT_CLOCK_MAX).run(item.store, item.id, item.mtime);
        clearDirtyIfUnchanged.run(item.store, item.id, item.store, item.id, item.mtime);
      }
      for(const item of cleanDirty){
        clearDirtyIfUnchanged.run(item.store, item.id, item.store, item.id, item.mtime);
      }
      for(const t of pushedTombs){
        db.prepare("DELETE FROM sync_tombstone WHERE store=? AND id=? AND deleted_at=?").run(t.store, t.id, t.td);
        db.prepare(UPSERT_CLOCK_MAX).run(t.store, t.id, t.td);
      }
      for(const t of retireTombs){
        db.prepare("DELETE FROM sync_tombstone WHERE store=? AND id=? AND deleted_at=?").run(t.store, t.id, t.td);
      }
      if(!dirtySeeded && stats.errors === 0){
        setMeta("dirty_seeded", "1");
      }
      flushRemoteMaxIds();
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
    timer = setInterval(tick, PUSH_EVERY_MS);
    timer.unref?.();
  }

  async function finalize(){
    if(timer){ try{ clearInterval(timer); }catch{} timer = null; }
    stopped = true;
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
    remoteMaxId(store){ return Number(remoteMaxIds[store]) || 0; },
    status(){ return { ...state, pushEveryMs: PUSH_EVERY_MS }; }
  };
}
