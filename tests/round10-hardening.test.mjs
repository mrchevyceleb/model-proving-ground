import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initSupabaseSync } from "../supabase-sync.mjs";
import { detectTools } from "../tool-discovery.mjs";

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
  if (!ready) { proc.kill(); throw new Error(`server did not become ready on ${base}: ${stderr}`); }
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
  const stop = async () => {
    if (!exited) proc.kill();
    await new Promise((r) => setTimeout(r, 300));
  };
  return { base, port, proc, req, stop };
}

test("B9: Supabase UPSERT logical replacement advances row_gen and blocks stale PATCH", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-r10-b9-"));
  const dbPath = path.join(dir, "results.db");
  const srv = await startServer(dbPath);
  try {
    const mod = await srv.req("/api/models", {
      method: "POST",
      body: JSON.stringify({ source: "manual", displayName: "B9 Model", provider: "Test" }),
    });
    assert.equal(mod.status, 201);
    const created = await srv.req("/api/results", {
      method: "POST",
      body: JSON.stringify({
        modelId: mod.json.id, testId: "gorilla-turtle", benchmarkVersion: "v3.0",
        output: "<html>LOCAL_V1</html>", score: 50, autoScore: false,
      }),
    });
    assert.equal(created.status, 201);
    const id = created.json.id;
    const gen1 = created.json.row_gen;
    assert.ok(gen1 >= 1);

    // Mount real supabase-sync against the live SQLite DB and pull a remote logical replacement
    // with the SAME id but different created timestamp, output, and score.
    const envDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-r10-env-"));
    const envPath = path.join(envDir, ".env.local");
    fs.writeFileSync(envPath, "PG_SUPABASE_URL=https://utokdmfvfbmrcezsszcr.supabase.co\nPG_SUPABASE_KEY=test-key\n", { mode: 0o600 });
    fs.chmodSync(envPath, 0o600);
    const prevUrl = process.env.PG_SUPABASE_URL;
    const prevKey = process.env.PG_SUPABASE_KEY;
    delete process.env.PG_SUPABASE_URL;
    delete process.env.PG_SUPABASE_KEY;

    const sdb = new DatabaseSync(dbPath);
    try {
      const localRow = sdb.prepare("SELECT * FROM results WHERE id=?").get(id);
      const replacement = {
        ...localRow,
        created: Number(localRow.created) + 5000,
        output: "<html>REMOTE_REPLACEMENT_V2</html>",
        score: "12",
        scored: 1,
        notes: "remote winner",
      };
      const remoteIso = new Date(Date.now() + 60_000).toISOString();
      const sync = await initSupabaseSync({
        db: sdb,
        rootDir: envDir,
        instanceId: "r10-b9-test",
        host: "test",
        enabled: true,
        reconcileEveryMs: 999999,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes("select=store")) {
            return new Response(JSON.stringify([{ store: "results", id: String(id), updated_at: remoteIso, synced_at: remoteIso }]), { status: 200 });
          }
          if (u.includes("store=eq.results")) {
            return new Response(JSON.stringify([{ store: "results", id: String(id), data: replacement, updated_at: remoteIso, synced_at: remoteIso }]), { status: 200 });
          }
          return new Response("[]", { status: 200 });
        },
      });
      await sync.pull();
      await sync.finalize();

      // Generation MUST advance on logical replacement even via ON CONFLICT DO UPDATE!
      const meta = await srv.req(`/api/results/${id}?view=meta`);
      assert.equal(meta.status, 200);
      assert.ok(meta.json.row_gen > gen1, `expected row_gen (${meta.json.row_gen}) > gen1 (${gen1})`);
      assert.equal(String(meta.json.score), "12");

      // Stale editor submitting old gen1 MUST get 409 and leave remote score 12 untouched.
      const stalePatch = await srv.req(`/api/results/${id}?view=score`, {
        method: "PATCH",
        body: JSON.stringify({ expectedRowGen: gen1, score: 96, notes: "stale overwrite" }),
      });
      assert.equal(stalePatch.status, 409);
      assert.match(stalePatch.json.error, /deleted and replaced/i);
      const after = await srv.req(`/api/results/${id}?view=meta`);
      assert.equal(String(after.json.score), "12");
      const outRes = await srv.req(`/api/results/${id}?view=output`);
      assert.equal(outRes.text, "<html>REMOTE_REPLACEMENT_V2</html>");
    } finally {
      sdb.close();
      if (prevUrl !== undefined) process.env.PG_SUPABASE_URL = prevUrl;
      if (prevKey !== undefined) process.env.PG_SUPABASE_KEY = prevKey;
      fs.rmSync(envDir, { recursive: true, force: true });
    }
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("B12, B13, M8, M11, N2: atomic createIfMissing, requireLatestForTest, X-PG-Max-Row-Gen, SQL NULL clear, NUL bytes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-r10-core-"));
  const dbPath = path.join(dir, "results.db");
  const srv = await startServer(dbPath);
  try {
    const mod = (await srv.req("/api/models", {
      method: "POST",
      body: JSON.stringify({ source: "manual", displayName: "R10 Core", provider: "Test" }),
    })).json;

    // B12: two clients racing POST createIfMissing=true -> first 201, second 409
    const first = await srv.req("/api/results", {
      method: "POST",
      body: JSON.stringify({
        modelId: mod.id, testId: "banana-coffee", benchmarkVersion: "v3.0",
        output: "", scoreOnly: true, createIfMissing: true, autoScore: false, score: 97, notes: "tab A",
      }),
    });
    assert.equal(first.status, 201);
    const second = await srv.req("/api/results", {
      method: "POST",
      body: JSON.stringify({
        modelId: mod.id, testId: "banana-coffee", benchmarkVersion: "v3.0",
        output: "", scoreOnly: true, createIfMissing: true, autoScore: false, score: 0, notes: "tab B",
      }),
    });
    assert.equal(second.status, 409);
    assert.match(second.json.error, /already exists/i);

    // M8: requireLatestForTest rejects patching an older run once a newer completed run exists
    const runA = (await srv.req("/api/results", {
      method: "POST",
      body: JSON.stringify({ modelId: mod.id, testId: "drone-nyc", benchmarkVersion: "v3.0", output: "<html>A</html>", autoScore: false }),
    })).json;
    await new Promise((r) => setTimeout(r, 15));
    const runB = (await srv.req("/api/results", {
      method: "POST",
      body: JSON.stringify({ modelId: mod.id, testId: "drone-nyc", benchmarkVersion: "v3.0", output: "<html>B</html>", autoScore: false }),
    })).json;
    const staleTarget = await srv.req(`/api/results/${runA.id}?view=score`, {
      method: "PATCH",
      body: JSON.stringify({ expectedRowGen: runA.row_gen, requireLatestForTest: true, score: 91 }),
    });
    assert.equal(staleTarget.status, 409);
    assert.match(staleTarget.json.error, /newer run exists/i);
    const freshTarget = await srv.req(`/api/results/${runB.id}?view=score`, {
      method: "PATCH",
      body: JSON.stringify({ expectedRowGen: runB.row_gen, requireLatestForTest: true, score: 93 }),
    });
    assert.equal(freshTarget.status, 200);
    assert.equal(String(freshTarget.json.score), "93");

    // B14: NULL -> NULL output no-op preserves artifact; explicit '' or DELETE FROM result_outputs clears it
    const sdb = new DatabaseSync(dbPath);
    try {
      const beforeOv = sdb.prepare("SELECT output_version FROM result_index WHERE id=?").get(runA.id).output_version;
      sdb.prepare("UPDATE results SET notes='kept', output=COALESCE(?, output) WHERE id=?").run(null, runA.id);
      assert.equal(sdb.prepare("SELECT output FROM result_outputs WHERE result_id=?").get(runA.id)?.output, "<html>A</html>");
      assert.equal(sdb.prepare("SELECT output_version FROM result_index WHERE id=?").get(runA.id).output_version, beforeOv);
      sdb.prepare("UPDATE results SET output='' WHERE id=?").run(runA.id);
      const riCleared = sdb.prepare("SELECT output_length,has_output,output_version FROM result_index WHERE id=?").get(runA.id);
      assert.equal(riCleared.output_length, 0);
      assert.equal(riCleared.has_output, 0);
      assert.equal(riCleared.output_version, beforeOv + 1);
      const outCleared = await srv.req(`/api/results/${runA.id}?view=output`);
      assert.equal(outCleared.text, "");

      // N2: embedded NUL bytes match JS length/presence across direct SQL, JSON detail, ?view=output, and meta
      sdb.prepare("UPDATE results SET output=char(0)||'abc' WHERE id=?").run(runA.id);
      const nulRi = sdb.prepare("SELECT output_length,has_output,output_version,meta_version,row_gen FROM result_index WHERE id=?").get(runA.id);
      assert.equal(nulRi.output_length, 4);
      assert.equal(nulRi.has_output, 1);
      const nulMeta = await srv.req(`/api/results/${runA.id}?view=meta`);
      assert.equal(nulMeta.json.output_length, 4);
      assert.equal(nulMeta.json.has_output, true);
      const nulJson = await srv.req(`/api/results/${runA.id}`);
      assert.equal(nulJson.json.output, "\0abc");
      const nulOutRes = await fetch(`${srv.base}/api/results/${runA.id}?view=output`);
      const nulBuf = Buffer.from(await nulOutRes.arrayBuffer());
      assert.deepEqual([...nulBuf], [0, 97, 98, 99]);
      assert.equal(Number(nulOutRes.headers.get("X-PG-Row-Gen")), nulRi.row_gen);
      assert.equal(Number(nulOutRes.headers.get("X-PG-Meta-Version")), nulRi.meta_version);
      assert.equal(Number(nulOutRes.headers.get("X-PG-Output-Version")), nulRi.output_version);

      // B13 server contract: X-PG-Max-Row-Gen strictly advances on DELETE
      const listBeforeDel = await srv.req("/api/results?version=v3.0");
      const maxBeforeDel = Number(listBeforeDel.headers.get("X-PG-Max-Row-Gen"));
      assert.ok(maxBeforeDel >= runB.row_gen);
      sdb.prepare("DELETE FROM results WHERE id=?").run(runA.id);
      const listAfterDel = await srv.req("/api/results?version=v3.0");
      const maxAfterDel = Number(listAfterDel.headers.get("X-PG-Max-Row-Gen"));
      assert.ok(maxAfterDel > maxBeforeDel, `X-PG-Max-Row-Gen must advance on DELETE (${maxBeforeDel} -> ${maxAfterDel})`);
    } finally {
      sdb.close();
    }
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M9: slop-guard catches quoted aliases, result_outputs scans, and explicit output projections", () => {
  const tmpFile = path.join(REPO_ROOT, "slop-m9-probe.mjs");
  const sample = [
    `const q1 = "SELECT DISTINCT * FROM results";`,
    `const q2 = 'SELECT * FROM "results" ORDER BY created';`,
    `const q3 = "SELECT r.*, ri.meta_version FROM results r LEFT JOIN result_index ri ON ri.id=r.id";`,
    `const q4 = 'SELECT r.* FROM "results" AS r ORDER BY r.created';`,
    `const q5 = "SELECT * FROM result_outputs";`,
    `const q6 = "SELECT ro.output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id";`,
    `const ok1 = "SELECT r.* FROM results AS r WHERE r.id=?";`,
    `const ok2 = "SELECT ro.output FROM result_outputs ro WHERE ro.result_id=?";`,
    `const ok3 = "SELECT r.id, r.score FROM results r ORDER BY r.created";`,
    `const ok4 = "SELECT COUNT(*) FROM results";`,
    `export { q1, q2, q3, q4, q5, q6, ok1, ok2, ok3, ok4 };`,
  ].join("\n");
  fs.writeFileSync(tmpFile, sample);
  try {
    const res = spawnSync(process.execPath, ["scripts/slop-guard.mjs", "--full"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const combined = `${res.stdout}\n${res.stderr}`;
    const hits = combined.split("\n").filter((l) => l.includes("full-result-list") && l.includes("slop-m9-probe.mjs"));
    assert.equal(hits.length, 6, `expected exactly 6 full-result-list hits, got ${hits.length}:\n${hits.join("\n")}`);
    for (const ln of [1, 2, 3, 4, 5, 6]) {
      assert.ok(hits.some((h) => h.includes(`slop-m9-probe.mjs:${ln}`)), `expected hit on line ${ln}`);
    }
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test("M10: v3->v4 migration handles 150,000 existing result_index rows without Math.max stack overflow", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-r10-m10-"));
  const dbPath = path.join(dir, "results.db");
  const srv1 = await startServer(dbPath);
  await srv1.stop();

  const db = new DatabaseSync(dbPath);
  for (const t of ["pg_result_index_ai","pg_result_index_au_meta","pg_result_index_au_output","pg_result_index_au_output_clear","pg_result_index_ad","pg_result_outputs_ai","pg_result_outputs_au","pg_result_outputs_ad"]) {
    db.exec(`DROP TRIGGER IF EXISTS ${t}`);
  }
  db.exec("BEGIN");
  const insR = db.prepare("INSERT INTO results(id,model,test,test_id,type,output,date,created,model_id,status,score,scored,notes,benchmark_version,source,rubric_json) VALUES(?,'m','t','gorilla-turtle','html',NULL,'2026-12-29',1000,1,'complete','',0,'','v3.0','manual','{}')");
  const insI = db.prepare("INSERT INTO result_index(id,created,model_id,test_id,status,benchmark_version,source,row_gen,meta_version,output_version) VALUES(?,1000,1,'gorilla-turtle','complete','v3.0','manual',?,1,1)");
  for (let i = 1; i <= 150_000; i++) { insR.run(i); insI.run(i, i); }
  db.prepare("UPDATE studio_meta SET value='v3' WHERE key='result_index_schema'").run();
  db.exec("COMMIT");
  db.close();

  const srv2 = await startServer(dbPath);
  try {
    const h = await srv2.req("/api/health");
    assert.equal(h.status, 200);
    const chk = new DatabaseSync(dbPath);
    const seq = chk.prepare("SELECT next_gen FROM result_index_seq WHERE k=1").get().next_gen;
    const cnt = chk.prepare("SELECT COUNT(*) AS c FROM result_index").get().c;
    const ver = chk.prepare("SELECT value FROM studio_meta WHERE key='result_index_schema'").get().value;
    chk.close();
    assert.equal(cnt, 150_000);
    assert.ok(seq >= 150_000, `expected next_gen >= 150000, got ${seq}`);
    assert.equal(ver, "v5");
  } finally {
    await srv2.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M6 latency bound: cold background tool discovery returns immediately without blocking on probes", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-r10-tools-"));
  try {
    const t0 = performance.now();
    const res = detectTools({ refresh: true, rootDir: tmpRoot, versions: "background" });
    const elapsedMs = performance.now() - t0;
    assert.ok(res && typeof res === "object" && "blender" in res && "ffmpeg" in res && "versionsPending" in res);
    assert.ok(elapsedMs < 500, `background detectTools took ${elapsedMs.toFixed(1)}ms (expected < 500ms)`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
