import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initSupabaseSync } from "../supabase-sync.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close((e) => (e ? reject(e) : resolve(port)));
    });
  });
}

async function startServer(dbPath, extraEnv = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let stderr = "";
  let exited = null;
  const proc = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PG_PORT: String(port),
      PG_DB_PATH: dbPath,
      PG_NO_OPEN: "1",
      PG_PAUSE_QUEUE: "1",
      PG_SUPABASE_SYNC: "0",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr.on("data", (d) => { stderr += d.toString(); });
  proc.on("exit", (code, sig) => { exited = { code, sig }; });
  let ready = false;
  for (let i = 0; i < 240; i++) {
    if (exited) throw new Error(`server exited (${exited.code}/${exited.sig}): ${stderr}`);
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok && (await r.json())?.processId === proc.pid) { ready = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 125));
  }
  if (!ready) { proc.kill(); throw new Error(`server not ready on ${base}: ${stderr}`); }
  const req = async (p, init) => {
    const res = await fetch(`${base}${p}`, {
      headers: { "content-type": "application/json", ...(init?.headers || {}) },
      ...init,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  };
  return {
    base,
    req,
    async stop() {
      if (!exited) proc.kill();
      await new Promise((r) => setTimeout(r, 250));
    },
  };
}

test("B14/B18/M14: NULL-preserving updates, direct result_outputs writes, expectedOutputVersion 409, and M14 target parity", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-r11-core-"));
  const dbPath = path.join(dir, "results.db");
  const srv = await startServer(dbPath);
  try {
    const mod = (await srv.req("/api/models", {
      method: "POST",
      body: JSON.stringify({ source: "manual", displayName: "R11 Core", provider: "Test" }),
    })).json;

    // Seed HTML run and verify B14 NULL-to-NULL preservation + direct result_outputs write/delete + sync_clock behavior.
    const r1 = (await srv.req("/api/results", {
      method: "POST",
      body: JSON.stringify({ modelId: mod.id, testId: "gorilla-turtle", benchmarkVersion: "v3.0", output: "<html>V1</html>", autoScore: false }),
    })).json;

    const db = new DatabaseSync(dbPath);
    try {
      // Install sync triggers against this DB via initSupabaseSync (local stub fetch, triggers live)
      const envPath = path.join(dir, ".env.local");
      fs.writeFileSync(envPath, "PG_SUPABASE_URL=http://127.0.0.1:1\nPG_SUPABASE_KEY=k\n", { mode: 0o600 });
      const prevSyncEnv = process.env.PG_SUPABASE_SYNC;
      delete process.env.PG_SUPABASE_SYNC;
      let sync;
      try {
        sync = await initSupabaseSync({
          db,
          rootDir: dir,
          instanceId: "r11-test",
          host: "r11-host",
          fetchImpl: async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } }),
        });
      } finally {
        if (prevSyncEnv !== undefined) process.env.PG_SUPABASE_SYNC = prevSyncEnv;
      }
      assert.equal(sync.enabled, true);
      db.exec("DELETE FROM sync_dirty");
      const mtimeBefore = db.prepare("SELECT mtime FROM sync_clock WHERE store='results' AND id=?").get(String(r1.id))?.mtime || 0;
      const riBefore = db.prepare("SELECT meta_version,output_version,output_length,has_output FROM result_index WHERE id=?").get(r1.id);

      // Ordinary SQL no-op (`SET output=output` or `COALESCE(NULL, output)` on externalized row) must NOT erase output or bump sync_clock/output_version.
      db.prepare("UPDATE results SET output=COALESCE(?, output) WHERE id=?").run(null, r1.id);
      assert.equal(db.prepare("SELECT output FROM result_outputs WHERE result_id=?").get(r1.id)?.output, "<html>V1</html>");
      const riAfterNoop = db.prepare("SELECT meta_version,output_version,output_length,has_output FROM result_index WHERE id=?").get(r1.id);
      assert.deepEqual(riAfterNoop, riBefore);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sync_dirty WHERE store='results' AND id=?").get(String(r1.id)).c, 0);
      assert.equal(db.prepare("SELECT mtime FROM sync_clock WHERE store='results' AND id=?").get(String(r1.id))?.mtime || 0, mtimeBefore);

      // Direct UPDATE on result_outputs keeps result_index AND sync_dirty synchronized.
      db.prepare("UPDATE result_outputs SET output='<html>V2_EXT</html>' WHERE result_id=?").run(r1.id);
      const riAfterExt = db.prepare("SELECT meta_version,output_version,output_length,has_output FROM result_index WHERE id=?").get(r1.id);
      assert.equal(riAfterExt.output_version, riBefore.output_version + 1);
      assert.equal(riAfterExt.output_length, "<html>V2_EXT</html>".length);
      assert.equal(riAfterExt.has_output, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sync_dirty WHERE store='results' AND id=?").get(String(r1.id)).c, 1);

      // Direct DELETE FROM result_outputs clears index and marks results dirty (NOT tombstoned).
      db.exec("DELETE FROM sync_dirty");
      db.prepare("DELETE FROM result_outputs WHERE result_id=?").run(r1.id);
      const riAfterDel = db.prepare("SELECT output_version,output_length,has_output FROM result_index WHERE id=?").get(r1.id);
      assert.equal(riAfterDel.output_length, 0);
      assert.equal(riAfterDel.has_output, 0);
      assert.equal(riAfterDel.output_version, riAfterExt.output_version + 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sync_dirty WHERE store='results' AND id=?").get(String(r1.id)).c, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM sync_tombstone WHERE store='results' AND id=?").get(String(r1.id)).c, 0);

      // Direct INSERT into result_outputs restores output and bumps output_version.
      db.prepare("INSERT INTO result_outputs(result_id, output) VALUES(?, ?)").run(r1.id, "<html>V3_INS</html>");
      const riAfterIns = db.prepare("SELECT output_version,output_length,has_output FROM result_index WHERE id=?").get(r1.id);
      assert.equal(riAfterIns.output_version, riAfterDel.output_version + 1);
      assert.equal(riAfterIns.output_length, "<html>V3_INS</html>".length);
      assert.equal(riAfterIns.has_output, 1);
      await sync.finalize();

      // B18: expectedOutputVersion rejects stale-artifact score PATCH with 409, accepts current output_version, rejects invalid value with 400.
      const badOv = await srv.req(`/api/results/${r1.id}?view=score`, {
        method: "PATCH",
        body: JSON.stringify({ expectedRowGen: r1.row_gen, expectedOutputVersion: "zero", score: 80 }),
      });
      assert.equal(badOv.status, 400);
      const staleOv = await srv.req(`/api/results/${r1.id}?view=score`, {
        method: "PATCH",
        body: JSON.stringify({ expectedRowGen: r1.row_gen, expectedOutputVersion: r1.output_version, score: 80 }),
      });
      assert.equal(staleOv.status, 409);
      assert.match(staleOv.json.error, /artifact changed/i);
      const okOv = await srv.req(`/api/results/${r1.id}?view=score`, {
        method: "PATCH",
        body: JSON.stringify({ expectedRowGen: r1.row_gen, expectedOutputVersion: riAfterIns.output_version, score: 84 }),
      });
      assert.equal(okOv.status, 200);
      assert.equal(String(okOv.json.score), "84");

      // M14: (1) complete run with output='' and correctness='' is NOT covered; (2) newer unscored completed rerun beats older scored run for requireLatestForTest.
      const scoredOld = (await srv.req("/api/results", {
        method: "POST",
        body: JSON.stringify({ modelId: mod.id, testId: "tesla-app", benchmarkVersion: "v3.0", output: "<html>OLD</html>", score: 70, autoScore: false }),
      })).json;
      await new Promise((r) => setTimeout(r, 15));
      const emptyNewId = Number(db.prepare(
        "INSERT INTO results(model,test,test_id,type,output,date,created,model_id,status,score,scored,correctness,notes,benchmark_version,source,rubric_json) VALUES('R11 Core','Tesla','tesla-app','html','','2026-12-29',?,?,'complete','',0,'','','v3.0','manual','{}')"
      ).run(Date.now(), mod.id).lastInsertRowid);
      assert.ok(emptyNewId > 0);
      // Empty complete run with correctness='' is NOT covered -> scoredOld is still current target.
      const patchStillOld = await srv.req(`/api/results/${scoredOld.id}?view=score`, {
        method: "PATCH",
        body: JSON.stringify({ expectedRowGen: scoredOld.row_gen, requireLatestForTest: true, score: 72 }),
      });
      assert.equal(patchStillOld.status, 200);
      await new Promise((r) => setTimeout(r, 15));
      const rerunNew = (await srv.req("/api/results", {
        method: "POST",
        body: JSON.stringify({ modelId: mod.id, testId: "tesla-app", benchmarkVersion: "v3.0", output: "<html>RERUN</html>", autoScore: false }),
      })).json;
      // Now newer completed rerun IS covered -> patching older scoredOld with requireLatestForTest MUST fail 409, patching rerunNew MUST succeed 200.
      const rejectOld = await srv.req(`/api/results/${scoredOld.id}?view=score`, {
        method: "PATCH",
        body: JSON.stringify({ expectedRowGen: scoredOld.row_gen, requireLatestForTest: true, score: 75 }),
      });
      assert.equal(rejectOld.status, 409);
      const acceptRerun = await srv.req(`/api/results/${rerunNew.id}?view=score`, {
        method: "PATCH",
        body: JSON.stringify({ expectedRowGen: rerunNew.row_gen, requireLatestForTest: true, score: 88 }),
      });
      assert.equal(acceptRerun.status, 200);
      assert.equal(String(acceptRerun.json.score), "88");
    } finally {
      db.close();
    }
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M16: 10 MB embedded-NUL output write completes in linear time with exact code-point length", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-r11-m16-"));
  const dbPath = path.join(dir, "results.db");
  const srv = await startServer(dbPath);
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("INSERT INTO models(id,openrouter_id,display_name,provider,color,source,created) VALUES(1,'m1','M1','P','#fff','manual',1000)").run();
      // 10 MB text with 10,000 embedded NUL bytes + emoji surrogate pair + backslashes
      const chunk = "a".repeat(997) + "\\\0" + "😀"; // 997 + 1 + 1 + 1 = 1000 code points
      const huge = chunk.repeat(10_000);
      const expectedCodePoints = 10_000_000;
      const t0 = performance.now();
      db.prepare("INSERT INTO results(id,model,test,test_id,type,output,date,created,model_id,status,score,scored,notes,benchmark_version,source,rubric_json) VALUES(1,'M1','T','gorilla-turtle','html',?,'2026-12-29',2000,1,'complete','',0,'','v3.0','manual','{}')").run(huge);
      const elapsedMs = performance.now() - t0;
      const ri = db.prepare("SELECT output_length,has_output FROM result_index WHERE id=1").get();
      assert.equal(ri.has_output, 1);
      assert.equal(ri.output_length, expectedCodePoints);
      assert.ok(elapsedMs < 2000, `10 MB NUL-heavy insert took ${elapsedMs.toFixed(1)}ms (expected < 2000ms)`);
    } finally {
      db.close();
    }
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M15: slop-guard catches unaliased JOIN, unpinned CROSS JOIN result_outputs, and standalone .sql files", () => {
  const jsProbe = path.join(REPO_ROOT, "slop-m15-probe.mjs");
  const sqlProbe = path.join(REPO_ROOT, "slop-m15-probe.sql");
  fs.writeFileSync(jsProbe, [
    `const bad1 = "SELECT ro.output FROM results JOIN result_outputs ro ON ro.result_id = results.id";`,
    `const bad2 = "SELECT r.id, ro.output FROM results r CROSS JOIN result_outputs ro WHERE r.id = ?";`,
    `const bad3 = "SELECT r.id, ro.output FROM results r, result_outputs ro WHERE r.id = ?";`,
    `const ok1 = "SELECT ro.output FROM results JOIN result_outputs ro ON ro.result_id = results.id WHERE results.id = ?";`,
    `const ok2 = "SELECT r.id, ro.output FROM results r LEFT JOIN result_outputs ro ON ro.result_id = r.id WHERE r.id = ?";`,
    `const ok3 = "SELECT r.output FROM results r JOIN models m ON m.id = r.model_id WHERE r.id = ?";`,
    `export { bad1, bad2, bad3, ok1, ok2, ok3 };`,
  ].join("\n"));
  fs.writeFileSync(sqlProbe, [
    "-- Standalone SQL probe",
    "SELECT * FROM result_outputs;",
    "SELECT ro.output FROM results JOIN result_outputs ro ON ro.result_id = results.id;",
    "SELECT r.id, ro.output FROM results r LEFT JOIN result_outputs ro ON ro.result_id = r.id WHERE r.id = 42;",
  ].join("\n"));
  try {
    const res = spawnSync(process.execPath, ["scripts/slop-guard.mjs", "--full"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const combined = `${res.stdout}\n${res.stderr}`;
    const jsHits = combined.split("\n").filter((l) => l.includes("full-result-list") && l.includes("slop-m15-probe.mjs"));
    const sqlHits = combined.split("\n").filter((l) => l.includes("full-result-list") && l.includes("slop-m15-probe.sql"));
    assert.equal(jsHits.length, 3, `expected 3 JS hits, got ${jsHits.length}:\n${jsHits.join("\n")}`);
    for (const ln of [1, 2, 3]) assert.ok(jsHits.some((h) => h.includes(`slop-m15-probe.mjs:${ln}`)), `missing JS hit line ${ln}`);
    assert.equal(sqlHits.length, 2, `expected 2 SQL hits, got ${sqlHits.length}:\n${sqlHits.join("\n")}`);
    for (const ln of [2, 3]) assert.ok(sqlHits.some((h) => h.includes(`slop-m15-probe.sql:${ln}`)), `missing SQL hit line ${ln}`);
  } finally {
    fs.rmSync(jsProbe, { force: true });
    fs.rmSync(sqlProbe, { force: true });
  }
});
