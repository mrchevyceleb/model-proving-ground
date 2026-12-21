import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initSupabaseSync } from "../supabase-sync.mjs";

function makeLocalDb(){
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE studio_meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE models(id INTEGER PRIMARY KEY AUTOINCREMENT, openrouter_id TEXT UNIQUE, display_name TEXT);
    CREATE TABLE results(id INTEGER PRIMARY KEY AUTOINCREMENT, model_id INTEGER, batch_id TEXT, output TEXT);
    CREATE TABLE jobs(id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE job_items(id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT, model_id INTEGER, status TEXT);
  `);
  return db;
}

function makeFakeSupabase({ supportSyncedAt = true, startNowMs = Date.parse("2026-11-30T12:00:00.000Z") } = {}){
  const rows = new Map(); // `${store}:${id}` -> { store, id, data, updated_at, synced_at }
  const requests = [];
  let serverNowMs = startNowMs;
  let seq = 0;
  let onFetch = null;

  function setRow(store, id, data, updatedAtIso, syncedAtIso){
    const syncedAt = syncedAtIso || new Date(serverNowMs + (++seq)).toISOString();
    rows.set(`${store}:${id}`, { store, id: String(id), data, updated_at: updatedAtIso, synced_at: syncedAt });
  }

  function parseInFilter(raw){
    const m = raw.match(/^in\.\((.*)\)$/);
    assert.ok(m, `unexpected in filter: ${raw}`);
    const vals = [];
    const re = /"((?:\\.|[^"])*)"/g;
    let hit;
    while((hit = re.exec(m[1])) !== null){
      vals.push(hit[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
    }
    return new Set(vals);
  }

  function parseKeysetOr(raw){
    // Matches (synced_at.gt."...",and(synced_at.eq."...",store.gt."..."),and(synced_at.eq."...",store.eq."...",id.gt."..."))
    const m = raw.match(/synced_at\.gt\."([^"]+)"[\s\S]*store\.gt\."([^"]+)"[\s\S]*id\.gt\."([^"]+)"/);
    assert.ok(m, `unexpected keyset or filter: ${raw}`);
    return { ts: Date.parse(m[1]), store: m[2], id: m[3] };
  }

  async function fetchImpl(urlStr, opts = {}){
    const u = new URL(urlStr);
    const method = (opts.method || "GET").toUpperCase();
    const select = u.searchParams.get("select") || "";
    const reqInfo = { method, path: u.pathname, query: u.search, select, hasData: select.split(",").includes("data") };
    requests.push(reqInfo);
    if(onFetch) await onFetch(reqInfo, u);
    const headers = new Headers({ Date: new Date(serverNowMs).toUTCString() });

    if(method === "POST"){
      const body = JSON.parse(opts.body);
      for(const item of body){
        setRow(item.store, item.id, item.data, item.updated_at);
      }
      return new Response("", { status: 201, headers });
    }

    if(!supportSyncedAt && (select.includes("synced_at") || u.searchParams.has("synced_at"))){
      return new Response(JSON.stringify({ message: "column mpg_rows.synced_at does not exist" }), { status: 400, headers });
    }

    let list = [...rows.values()];
    const storeFilter = u.searchParams.get("store");
    if(storeFilter?.startsWith("eq.")){
      const s = storeFilter.slice(3);
      list = list.filter(r => r.store === s);
    }
    const idFilter = u.searchParams.get("id");
    if(idFilter?.startsWith("in.")){
      const idSet = parseInFilter(idFilter);
      list = list.filter(r => idSet.has(r.id));
    }else if(idFilter?.startsWith("gt.")){
      const cutId = idFilter.slice(3);
      list = list.filter(r => r.id > cutId);
    }
    const syncedFilter = u.searchParams.get("synced_at");
    if(syncedFilter?.startsWith("gt.")){
      const cut = Date.parse(syncedFilter.slice(3));
      list = list.filter(r => Date.parse(r.synced_at) > cut);
    }else if(syncedFilter?.startsWith("gte.")){
      const cut = Date.parse(syncedFilter.slice(4));
      list = list.filter(r => Date.parse(r.synced_at) >= cut);
    }
    const orFilter = u.searchParams.get("or");
    if(orFilter){
      const k = parseKeysetOr(orFilter);
      list = list.filter(r => {
        const ts = Date.parse(r.synced_at);
        if(ts !== k.ts) return ts > k.ts;
        if(r.store !== k.store) return r.store > k.store;
        return r.id > k.id;
      });
    }

    const order = u.searchParams.get("order") || "";
    if(order.startsWith("synced_at")){
      list.sort((a, b) => Date.parse(a.synced_at) - Date.parse(b.synced_at) || a.store.localeCompare(b.store) || a.id.localeCompare(b.id));
    }else{
      list.sort((a, b) => a.id.localeCompare(b.id));
    }

    const limit = Number(u.searchParams.get("limit") || 1000);
    const page = list.slice(0, limit);
    const cols = select ? select.split(",") : ["store", "id", "data", "updated_at", "synced_at"];
    const projected = page.map(r => {
      const obj = {};
      for(const c of cols) if(c in r) obj[c] = r[c];
      return obj;
    });
    return new Response(JSON.stringify(projected), { status: 200, headers });
  }

  return {
    rows,
    requests,
    fetchImpl,
    setRow,
    setOnFetch(fn){ onFetch = fn; },
    advanceClock(ms){ serverNowMs += ms; },
    clearRequests(){ requests.length = 0; }
  };
}

function makeTempRoot(){
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-sync-test-"));
  const envFile = path.join(dir, ".env.local");
  fs.writeFileSync(envFile, 'PG_SUPABASE_URL="https://example.supabase.co"\nPG_SUPABASE_KEY="sb_secret_test"\n', { mode: 0o600 });
  return dir;
}

test("incremental pull fetches zero data when idle and push makes zero requests when clean", async () => {
  const rootDir = makeTempRoot();
  const db = makeLocalDb();
  const remote = makeFakeSupabase();
  remote.setRow("models", 10, { id: 10, openrouter_id: "z-ai/glm-5.4", display_name: "GLM 5.4" }, "2026-11-26T10:00:00.000Z", "2026-11-26T10:00:01.000Z");
  remote.setRow("results", 500, { id: 500, model_id: 10, batch_id: "b1", output: "<html>big</html>" }, "2026-11-26T10:05:00.000Z", "2026-11-26T10:05:01.000Z");

  const sync = await initSupabaseSync({ db, rootDir, fetchImpl: remote.fetchImpl });
  const p1 = await sync.pull();
  assert.equal(p1.rowsMerged, 2);
  assert.equal(sync.remoteMaxId("results"), 500);

  // Idle tick past overlap window: pull makes 1 tiny metadata query (no `data`), push makes 0 calls.
  remote.clearRequests();
  remote.advanceClock(60_000);
  const p2 = await sync.pull();
  const push2 = await sync.push();
  assert.equal(p2.rowsMerged, 0);
  assert.equal(push2.rowsPushed, 0);
  assert.equal(remote.requests.length, 1);
  assert.equal(remote.requests[0].hasData, false);
  assert.match(remote.requests[0].query, /synced_at=gt\./);

  // Remote peer pushes a row with a backdated LWW updated_at (clock skew) but fresh synced_at.
  remote.clearRequests();
  remote.setRow("results", 501, { id: 501, model_id: 10, batch_id: "b2", output: "<html>new</html>" }, "2026-11-25T00:00:00.000Z");
  const p3 = await sync.pull();
  assert.equal(p3.rowsMerged, 1);
  assert.equal(db.prepare("SELECT output FROM results WHERE id=501").get().output, "<html>new</html>");
  const dataReqs = remote.requests.filter(r => r.hasData);
  assert.equal(dataReqs.length, 1);
  assert.match(dataReqs[0].query, /501/);
  assert.doesNotMatch(dataReqs[0].query, /500/);

  // Restart with the same DB stays incremental (0 data fetched) and preserves remoteMaxId.
  remote.clearRequests();
  remote.advanceClock(60_000);
  const sync2 = await initSupabaseSync({ db, rootDir, fetchImpl: remote.fetchImpl });
  assert.equal(sync2.remoteMaxId("results"), 501);
  const p4 = await sync2.pull();
  assert.equal(p4.rowsMerged, 0);
  assert.equal(remote.requests.filter(r => r.hasData).length, 0);
});

test("keyset pagination never skips rows during concurrent updates and Phase 2 never advances watermark", async () => {
  const rootDir = makeTempRoot();
  const db = makeLocalDb();
  const remote = makeFakeSupabase();
  remote.setRow("models", 1, { id: 1, openrouter_id: "a/1", display_name: "One" }, "2026-11-26T10:00:00.000Z", "2026-11-26T10:00:01.000Z");
  remote.setRow("models", 2, { id: 2, openrouter_id: "a/2", display_name: "Two" }, "2026-11-26T10:00:00.000Z", "2026-11-26T10:00:02.000Z");
  remote.setRow("models", 3, { id: 3, openrouter_id: "a/3", display_name: "Three" }, "2026-11-26T10:00:00.000Z", "2026-11-26T10:00:03.000Z");

  let page1Seen = false;
  remote.setOnFetch((req) => {
    // Between page 1 and page 2 of Phase 1, row 1 is updated and jumps to the end of synced_at order.
    if(!page1Seen && !req.hasData){
      page1Seen = true;
      remote.advanceClock(10_000);
      remote.setRow("models", 1, { id: 1, openrouter_id: "a/1", display_name: "One-Updated" }, "2026-11-26T10:05:00.000Z", "2026-11-26T10:05:00.000Z");
    }
    // Right before Phase 2 fetches data, an unrelated row 4 arrives at T+5s and row 2 jumps to T+60s.
    if(req.hasData){
      remote.setRow("models", 4, { id: 4, openrouter_id: "a/4", display_name: "Four" }, "2026-11-26T10:05:05.000Z", "2026-11-26T10:05:05.000Z");
      remote.setRow("models", 2, { id: 2, openrouter_id: "a/2", display_name: "Two-Later" }, "2026-11-26T10:06:30.000Z", "2026-11-26T10:06:30.000Z");
      remote.setOnFetch(null);
    }
  });

  // pageSize=2 forces multi-page keyset scan.
  const sync = await initSupabaseSync({ db, rootDir, fetchImpl: remote.fetchImpl, pageSize: 2 });
  await sync.pull();
  // Row 3 was NOT skipped even though row 1 moved during pagination.
  assert.equal(db.prepare("SELECT display_name FROM models WHERE id=3").get().display_name, "Three");
  // Next pull MUST still discover row 4 because Phase 2 did not advance the watermark to row 2's 10:06:30.
  remote.advanceClock(120_000);
  await sync.pull();
  assert.equal(db.prepare("SELECT display_name FROM models WHERE id=4").get().display_name, "Four");
});

test("dirty-only push syncs only modified rows, repairs stale remote overwrites, and propagates deletes", async () => {
  const rootDir = makeTempRoot();
  const db = makeLocalDb();
  const remote = makeFakeSupabase();
  remote.setRow("models", 1, { id: 1, openrouter_id: "a/m1", display_name: "M1" }, "2026-11-26T10:00:00.000Z", "2026-11-26T10:00:01.000Z");
  remote.setRow("models", 2, { id: 2, openrouter_id: "a/m2", display_name: "M2" }, "2026-11-26T10:00:00.000Z", "2026-11-26T10:00:02.000Z");

  const sync = await initSupabaseSync({ db, rootDir, fetchImpl: remote.fetchImpl });
  await sync.pull();

  // Edit only model 2 locally.
  db.prepare("UPDATE models SET display_name='M2 Edited' WHERE id=2").run();
  remote.clearRequests();
  const ps1 = await sync.push();
  assert.equal(ps1.rowsPushed, 1);
  assert.equal(remote.rows.get("models:2").data.display_name, "M2 Edited");
  const gets = remote.requests.filter(r => r.method === "GET");
  assert.equal(gets.length, 1);
  assert.match(gets[0].query, /in\./);
  assert.match(gets[0].query, /2/);
  assert.doesNotMatch(gets[0].query, /"1"/);

  // Subsequent idle push makes ZERO HTTP calls.
  remote.clearRequests();
  const ps2 = await sync.push();
  assert.equal(ps2.rowsPushed, 0);
  assert.equal(remote.requests.length, 0);

  // Simulate another peer overwriting remote model 2 with an older stale version.
  remote.advanceClock(60_000);
  remote.setRow("models", 2, { id: 2, openrouter_id: "a/m2", display_name: "Stale Peer" }, "2026-11-26T10:00:05.000Z");
  await sync.pull();
  // Pull detected ru < localVersion and re-marked model 2 dirty so push heals remote!
  const psRepair = await sync.push();
  assert.equal(psRepair.rowsPushed, 1);
  assert.equal(remote.rows.get("models:2").data.display_name, "M2 Edited");

  // Delete model 1 locally -> tombstone pushes and retires cleanly.
  db.prepare("DELETE FROM models WHERE id=1").run();
  remote.clearRequests();
  const ps3 = await sync.push();
  assert.equal(ps3.tombstonesPushed, 1);
  assert.ok(typeof remote.rows.get("models:1").data.__tombstone === "number");
  assert.equal(db.prepare("SELECT count(*) AS c FROM sync_tombstone").get().c, 0);

  // Next idle push makes ZERO HTTP calls again.
  remote.clearRequests();
  await sync.push();
  assert.equal(remote.requests.length, 0);
});

test("upgrade path reconciles pre-existing unpushed rows once and falls back cleanly without synced_at", async () => {
  const rootDir = makeTempRoot();
  const db = makeLocalDb();
  const remote = makeFakeSupabase({ supportSyncedAt: false });
  remote.setRow("models", 1, { id: 1, openrouter_id: "a/m1", display_name: "Old" }, "2026-11-26T10:00:00.000Z");

  // Simulate an existing upgraded DB with clocks_seeded='1' and an unpushed edit (no sync_dirty yet).
  db.exec(`
    CREATE TABLE sync_meta(k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE sync_clock(store TEXT NOT NULL, id TEXT NOT NULL, mtime REAL NOT NULL, PRIMARY KEY(store,id));
    INSERT INTO sync_meta VALUES('clocks_seeded','1');
    INSERT INTO models(id, openrouter_id, display_name) VALUES(1, 'a/m1', 'Local Newer');
    INSERT INTO sync_clock VALUES('models', '1', ${Date.parse("2026-11-26T12:00:00.000Z")});
  `);

  const sync = await initSupabaseSync({ db, rootDir, fetchImpl: remote.fetchImpl });
  const pullRes = await sync.pull();
  assert.equal(pullRes.rowsMerged, 0);
  assert.equal(remote.requests.filter(r => r.hasData).length, 0);

  // First push reconciles and pushes the pre-upgrade edit, then marks dirty_seeded='1'.
  const push1 = await sync.push();
  assert.equal(push1.rowsPushed, 1);
  assert.equal(remote.rows.get("models:1").data.display_name, "Local Newer");

  // Second push makes ZERO HTTP calls.
  remote.clearRequests();
  const push2 = await sync.push();
  assert.equal(push2.rowsPushed, 0);
  assert.equal(remote.requests.length, 0);
});

test("jobs and job_items stay local by default and legacy queue triggers are removed", async () => {
  const rootDir = makeTempRoot();
  const db = makeLocalDb();
  const remote = makeFakeSupabase();
  remote.setRow("models", 1, { id: 1, openrouter_id: "a/m1", display_name: "M1" }, "2026-11-26T10:00:00.000Z", "2026-11-26T10:00:01.000Z");
  remote.setRow("jobs", "v2-job-1", { id: "v2-job-1", status: "running" }, "2026-11-26T10:00:05.000Z", "2026-11-26T10:00:02.000Z");
  remote.setRow("job_items", 77, { id: 77, job_id: "v2-job-1", model_id: 1, status: "running" }, "2026-11-26T10:00:05.000Z", "2026-11-26T10:00:03.000Z");

  // Simulate legacy triggers/dirty queue rows left over from an older version.
  db.exec(`
    CREATE TABLE sync_meta(k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE sync_dirty(store TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(store,id));
    CREATE TABLE sync_tombstone(store TEXT NOT NULL, id TEXT NOT NULL, deleted_at REAL NOT NULL, PRIMARY KEY(store,id));
    CREATE TRIGGER pg_sync_jobs_ai AFTER INSERT ON jobs BEGIN SELECT 1; END;
    INSERT INTO sync_dirty VALUES('jobs', 'old-job');
    INSERT INTO sync_tombstone VALUES('job_items', '99', 12345);
  `);

  const sync = await initSupabaseSync({ db, rootDir, fetchImpl: remote.fetchImpl });
  assert.equal(sync.status().syncJobs, false);
  assert.deepEqual(sync.status().stores, ["models", "results"]);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='pg_sync_jobs_ai'").get(), undefined);
  assert.equal(db.prepare("SELECT count(*) AS c FROM sync_dirty WHERE store IN ('jobs','job_items')").get().c, 0);
  assert.equal(db.prepare("SELECT count(*) AS c FROM sync_tombstone WHERE store IN ('jobs','job_items')").get().c, 0);

  // Pull merges models, ignores remote jobs/job_items.
  const p = await sync.pull();
  assert.equal(p.rowsMerged, 1);
  assert.equal(db.prepare("SELECT count(*) AS c FROM models").get().c, 1);
  assert.equal(db.prepare("SELECT count(*) AS c FROM jobs").get().c, 0);
  assert.equal(db.prepare("SELECT count(*) AS c FROM job_items").get().c, 0);

  // Local job writes stay local and push makes zero HTTP calls.
  db.prepare("INSERT INTO jobs(id, status) VALUES('v3-local-job', 'queued')").run();
  db.prepare("INSERT INTO job_items(id, job_id, model_id, status) VALUES(1, 'v3-local-job', 1, 'queued')").run();
  remote.clearRequests();
  const push = await sync.push();
  assert.equal(push.rowsPushed, 0);
  assert.equal(remote.requests.length, 0);
  assert.equal(remote.rows.has("jobs:v3-local-job"), false);

  // Explicit opt-in syncJobs=true reconciles and pulls remote jobs/job_items.
  const optIn = await initSupabaseSync({ db, rootDir, fetchImpl: remote.fetchImpl, syncJobs: true });
  assert.equal(optIn.status().syncJobs, true);
  assert.deepEqual(optIn.status().stores, ["models", "results", "jobs", "job_items"]);
  await optIn.pull();
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='v2-job-1'").get().status, "running");
  assert.equal(db.prepare("SELECT status FROM job_items WHERE id=77").get().status, "running");
});
