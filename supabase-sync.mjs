// Supabase-backed shared state for the proving ground studio.
// Local SQLite stays the fast working store; Supabase Postgres (mpg_rows /
// mpg_lock on Matt's dedicated proving-ground project) is the canonical
// shared state so the same models/scores/artifacts follow him across
// machines. No file sync.
//
// Design:
// - Boot: acquire a remote single-writer lock, then PULL (merge remote rows
//   into local SQLite, remote wins per row id).
// - Live: heartbeat the lock + PUSH (upsert all local rows, delete remote rows
//   that vanished locally) on an interval.
// - Shutdown: final push, release the lock.
// - Theft: if the heartbeat finds another instance holding the lock, the
//   server shuts down instead of risking a two-writer divergence.
// Tables (create once per project):
//   create table public.mpg_rows (store text not null, id text not null, data jsonb not null, updated_at timestamptz not null default now(), primary key (store, id));
//   create table public.mpg_lock (id int primary key default 1 check (id = 1), instance_id text, host text, pid int, heartbeat_at timestamptz);
//   alter table public.mpg_rows enable row level security;
//   alter table public.mpg_lock enable row level security;
//
// Safety: pull is merge-only (never deletes local rows). Push replaces remote
// state, but only the lock holder can push, so there is exactly one writer.
import fs from "fs";
import path from "path";

const STORES = ["models", "results", "jobs", "job_items"];
const LOCK_STALE_MS = Math.max(30_000, Number(process.env.PG_DB_LOCK_STALE_MS || 120_000));
const PUSH_EVERY_MS = Math.max(10_000, Number(process.env.PG_SYNC_PUSH_MS || 20_000));
const PAGE = 1000;

function fromKeyFile(rootDir, name){
  try{
    const text = fs.readFileSync(path.join(rootDir, "key.local.js"), "utf8");
    const m = text.match(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + String.raw`\s*=\s*"([^"]+)"`));
    return m?.[1] || "";
  }catch{ return ""; }
}

function loadConfig(rootDir){
  const url = (process.env.PG_SUPABASE_URL || fromKeyFile(rootDir, "PG_SUPABASE_URL")).trim();
  const key = (process.env.PG_SUPABASE_KEY || process.env.PG_SUPABASE_SERVICE_KEY || fromKeyFile(rootDir, "PG_SUPABASE_KEY")).trim();
  if(!url || !key) return null;
  return { base: url.replace(/\/+$/, "") + "/rest/v1", key };
}

function quoteIdent(name){ return '"' + String(name).replace(/"/g, '""') + '"'; }

export async function initSupabaseSync({ db, rootDir, instanceId, host, enabled = true }){
  const disabled = process.env.PG_SUPABASE_SYNC === "0" || process.env.PG_SUPABASE_SYNC === "false";
  const cfg = (!disabled && enabled) ? loadConfig(rootDir) : null;
  if(!cfg) return { enabled: false };

  const headers = {
    apikey: cfg.key,
    Authorization: `Bearer ${cfg.key}`,
    "Content-Type": "application/json"
  };
  const state = { enabled: true, lastPullAt: null, lastPushAt: null, lastError: null, pulled: null };
  let pushTimer = null;
  let stolen = false;
  let onStolen = null;

  async function rest(route, { method = "GET", body, prefer } = {}){
    const response = await fetch(`${cfg.base}/${route}`, {
      method,
      headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000)
    });
    if(!response.ok){
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`Supabase ${method} ${route.split("?")[0]} HTTP ${response.status}: ${detail}`);
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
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

  async function getRemoteLock(){
    try{
      const rows = await rest("mpg_lock?id=eq.1&select=*");
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    }catch{ return null; }
  }

  function lockAgeMs(lock){
    const ts = Date.parse(lock?.heartbeat_at || "") || 0;
    return ts ? Date.now() - ts : Number.POSITIVE_INFINITY;
  }

  async function writeRemoteLock(){
    await rest("mpg_lock", {
      method: "POST",
      prefer: "resolution=merge-duplicates,return=minimal",
      body: { id: 1, instance_id: instanceId, host, pid: process.pid, heartbeat_at: new Date().toISOString() }
    });
  }

  async function acquireLock(){
    const existing = await getRemoteLock();
    if(existing && existing.instance_id && existing.instance_id !== instanceId){
      const age = lockAgeMs(existing);
      // Same machine + dead PID (hard kill): safe to steal immediately.
      let sameHostDead = false;
      if(existing.host === host && Number.isFinite(Number(existing.pid))){
        try{ process.kill(Number(existing.pid), 0); }
        catch{ sameHostDead = true; }
      }
      if(!sameHostDead && age < LOCK_STALE_MS){
        const err = new Error(`Results DB is locked by ${existing.host || "another machine"} (heartbeat ${Math.round(age / 1000)}s ago). Stop the studio there, or wait ~${Math.ceil(LOCK_STALE_MS / 1000)}s.`);
        err.code = "PG_DB_LOCKED";
        throw err;
      }
      if(!sameHostDead){
        console.warn(`  Stale remote lock from ${existing.host || "another machine"} — taking over.`);
      }
    }
    await writeRemoteLock();
  }

  async function heartbeatLock(){
    const existing = await getRemoteLock();
    if(existing && existing.instance_id && existing.instance_id !== instanceId){
      stolen = true;
      state.lastError = `Lock stolen by ${existing.host || "another machine"}`;
      if(onStolen) onStolen(existing);
      return false;
    }
    await writeRemoteLock();
    return true;
  }

  async function releaseLock(){
    const existing = await getRemoteLock();
    if(existing && existing.instance_id && existing.instance_id !== instanceId) return;
    await rest("mpg_lock?id=eq.1", { method: "DELETE" });
  }

  function upsertLocal(store, data){
    const cols = Object.keys(data);
    if(!cols.length) return;
    const sql = `INSERT OR REPLACE INTO ${store} (${cols.map(quoteIdent).join(",")}) VALUES (${cols.map(() => "?").join(",")})`;
    db.prepare(sql).run(...cols.map(c => data[c]));
  }

  async function pull(){
    const stats = {};
    db.exec("BEGIN IMMEDIATE");
    try{
      for(const store of STORES){
        const rows = await fetchAll(store, "id,data");
        let merged = 0;
        for(const row of rows){
          if(row?.data && typeof row.data === "object"){ upsertLocal(store, row.data); merged++; }
        }
        stats[store] = merged;
      }
      db.exec("COMMIT");
    }catch(error){
      try{ db.exec("ROLLBACK"); }catch{}
      throw error;
    }
    state.pulled = stats;
    state.lastPullAt = Date.now();
    return stats;
  }

  async function push(){
    for(const store of STORES){
      const rows = db.prepare(`SELECT * FROM ${store}`).all();
      for(let i = 0; i < rows.length; i += 500){
        const chunk = rows.slice(i, i + 500).map(r => ({ store, id: String(r.id), data: r }));
        await rest("mpg_rows", { method: "POST", prefer: "resolution=merge-duplicates,return=minimal", body: chunk });
      }
      // Remove remote rows that no longer exist locally (this instance is the only writer).
      const remote = await fetchAll(store, "id");
      const localIds = new Set(rows.map(r => String(r.id)));
      const vanished = remote.map(r => String(r.id)).filter(id => !localIds.has(id));
      for(let i = 0; i < vanished.length; i += 200){
        const list = vanished.slice(i, i + 200).map(id => `"${encodeURIComponent(id)}"`).join(",");
        await rest(`mpg_rows?store=eq.${encodeURIComponent(store)}&id=in.(${list})`, { method: "DELETE" });
      }
    }
    state.lastPushAt = Date.now();
    state.lastError = null;
  }

  function start(){
    if(pushTimer) return;
    pushTimer = setInterval(async () => {
      try{
        const ok = await heartbeatLock();
        if(!ok) return;
        await push();
      }catch(error){
        state.lastError = String(error.message || error).slice(0, 240);
      }
    }, PUSH_EVERY_MS);
    pushTimer.unref?.();
  }

  async function finalize(){
    if(pushTimer){ try{ clearInterval(pushTimer); }catch{} pushTimer = null; }
    const work = (async () => {
      if(stolen) { try{ await releaseLock(); }catch{} return; }
      try{ await push(); }catch(error){ state.lastError = String(error.message || error).slice(0, 240); }
      try{ await releaseLock(); }catch{}
    })();
    await Promise.race([work, new Promise(resolve => setTimeout(resolve, 8_000))]);
  }

  return {
    enabled: true,
    acquireLock,
    pull,
    push,
    start,
    finalize,
    releaseLock,
    setOnStolen(fn){ onStolen = fn; },
    status(){ return { ...state, pushEveryMs: PUSH_EVERY_MS }; }
  };
}
