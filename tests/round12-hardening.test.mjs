import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startServer } from "./ui-server-helper.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-r12-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, "results.db") };
}

test("B21/M19: v5 migration distinguishes equal-length bytes and locks both ownership keys", async t => {
  const { file } = fixture(t);
  const initial = await startServer(file);
  await initial.stop();
  const seed = new DatabaseSync(file);
  const inline = "a\0🌿c";
  const insert = seed.prepare("INSERT INTO results(id,model_id,test_id,benchmark_version,created,output) VALUES(?,1,'nba-2k','v3.0',123,?)");
  insert.run(1, "a\0🌿b");
  insert.run(2, inline);
  const before = seed.prepare("SELECT row_gen, output_version FROM result_index WHERE id=1").get();
  // Simulate an older DB with a partially migrated inline write and external bytes.
  seed.exec(`DROP TRIGGER pg_result_index_au_output;
    DROP TRIGGER pg_result_index_owner;
    DROP TRIGGER pg_result_outputs_owner;
    UPDATE studio_meta SET value='v5' WHERE key='result_index_schema'`);
  seed.prepare("UPDATE results SET output=?").run(inline);
  seed.close();

  const srv = await startServer(file);
  try {
    const db = new DatabaseSync(file);
    try {
      const index = db.prepare("SELECT row_gen, output_version FROM result_index WHERE id=?");
      assert.equal(index.get(1).row_gen, before.row_gen);
      assert.equal(index.get(1).output_version, before.output_version + 1);
      assert.equal(index.get(2).output_version, 1, "byte-identical migration preserves its version");
      for (const [table, key] of [["results", "id"], ["result_outputs", "result_id"]]) {
        for (const column of [key, "rowid"]) {
          assert.throws(() => db.exec(`UPDATE ${table} SET ${column}=42 WHERE ${key}=1`), /immutable/);
        }
        db.exec(`UPDATE ${table} SET ${key}=${key} WHERE ${key}=1`);
        assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${key}=1`).get().n, 1);
      }
      assert.equal(index.get(1).output_version, before.output_version + 1);
    } finally { db.close(); }
    assert.equal((await srv.req("/api/results/1?view=output")).text, inline);
    const patch = await srv.req("/api/results/1", { method: "PATCH", body: JSON.stringify({
      score: 91, expectedRowGen: before.row_gen, expectedOutputVersion: before.output_version,
    }) });
    assert.equal(patch.status, 409);
    assert.match(patch.json.error, /artifact changed/);
  } finally { await srv.stop(); }
});

test("A rubric battery switch at player read advances membership and invalidates V3 grading", async t => {
  const { file, dir } = fixture(t);
  // Switch batteries at the actual output SELECT, after any separate ownership preflight.
  const hook = path.join(dir, "move.cjs");
  fs.writeFileSync(hook, `
    const { DatabaseSync, StatementSync } = require("node:sqlite");
    const get = StatementSync.prototype.get;
    StatementSync.prototype.get = function(...args) {
      if (args[0] === 23 && this.sourceSQL.includes("JOIN result_outputs")) {
        StatementSync.prototype.get = get;
        const peer = new DatabaseSync(process.env.PG_DB_PATH);
        peer.exec(\`UPDATE results SET rubric_json='{"battery":"v2.0"}' WHERE id=23\`);
        peer.close();
      }
      return get.apply(this, args);
    };
  `);
  const srv = await startServer(file, { NODE_OPTIONS: `--require="${hook}"` });
  try {
    const db = new DatabaseSync(file);
    db.exec(`INSERT INTO results(id,model_id,test_id,type,created,benchmark_version,status,output)
      VALUES(23,1,'nba-2k','html',${Date.UTC(2027, 0, 1)},'v3.0','complete','<html>original</html>')`);
    db.close();
    const before = await srv.req("/api/results?version=v3.0");
    const gen = before.json[0].row_gen;
    assert.equal((await srv.req("/api/results/23/play?row_gen=" + gen)).status, 409);
    const after = await srv.req("/api/results?version=v3.0");
    assert.deepEqual(after.json, []);
    assert.ok(Number(after.headers.get("X-PG-Max-Row-Gen")) > gen);
    const stale = await srv.req("/api/results/23?view=score", { method: "PATCH", body: JSON.stringify({
      score: 99, requireLatestForTest: true, expectedRowGen: gen, rubric: { scoreOverride: true },
    }) });
    assert.equal(stale.status, 409);
    assert.equal((await srv.req("/api/results?version=v2.0")).json[0].scored, 0);
  } finally { await srv.stop(); }
});

test("M20: a replaced generation cannot join an explainer read or an active job", { timeout: 20_000 }, async t => {
  const { file, dir } = fixture(t);
  const reading = Promise.withResolvers(), dispatched = Promise.withResolvers();
  const requests = [];
  // Gate the actual disk read and keep the local provider request in flight.
  const local = createServer(async (req, res) => {
    if (req.url === "/reading") return reading.resolve(res);
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    dispatched.resolve(res);
  });
  local.listen(0, "127.0.0.1");
  await once(local, "listening");
  t.after(() => { local.closeAllConnections(); local.close(); });
  const base = `http://127.0.0.1:${local.address().port}`;
  const preload = path.join(dir, "hold-read.cjs");
  fs.writeFileSync(preload, `
    const originalFetch = fetch;
    global.fetch = (url, opts) => String(url).startsWith("https://api.elevenlabs.io/")
      ? originalFetch("${base}/voice", {method:"POST", body:opts.body}) : originalFetch(url, opts);
    const fs = require("node:fs"), original = fs.promises.readFile;
    fs.promises.readFile = async function(file, ...args) {
      const data = await original(file, ...args);
      if (require("node:path").basename(file) === "result.json") {
        fs.promises.readFile = original;
        await fetch("${base}/reading");
      }
      return data;
    };
  `);
  const srv = await startServer(file, {
    NODE_OPTIONS: `--require="${preload}"`, PG_ONESHOT_DIR: dir,
    ELEVENLABS_API_KEY: "voice-test", GOOGLE_API_KEY: "local-test", GOOGLE_API_BASE: base, OPENROUTER_API_KEY: "",
  });
  const db = new DatabaseSync(file);
  try {
    const replace = (model, challenges) => {
      db.exec("DELETE FROM results WHERE id=7");
      db.prepare(`INSERT INTO results(id,model,test_id,type,status,benchmark_version,created,rubric_json)
        VALUES(7,?,'cybersec-2026','cybersec','complete','v3.0',123,?)`)
        .run(model, JSON.stringify({ cybersec: { score: 24, challenges, audit: { challenges, totals: {} } } }));
      return db.prepare("SELECT row_gen FROM result_index WHERE id=7").get().row_gen;
    };
    const url = "/api/results/7/cybersec";
    const post = () => srv.req(url + "/explainer", { method: "POST", body: "{}", signal: AbortSignal.timeout(6000) });
    fs.mkdirSync(path.join(dir, "r7"), { recursive: true });
    fs.writeFileSync(path.join(dir, "r7", "result.json"), "{}");
    const first = replace("obsolete-run", [{ id: "one" }]);
    const legacy = path.join(dir, "r7", "explainer");
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, "status.json"), '{"status":"ready","video":{"bytes":3,"audio":"aac"}}');
    fs.writeFileSync(path.join(legacy, "explainer.mp4"), "mp4");
    assert.equal((await srv.req(url + "/video?row_gen=" + first)).text, "mp4");
    fs.writeFileSync(path.join(legacy, "status.json"), JSON.stringify({ status: "ready", video: { bytes: 3, audio: "aac" }, row_gen: first }));
    const old = post();
    const held = await reading.promise;
    const generation = replace("current-run", [{ id: "two" }]);
    assert.equal((await srv.req(url + "/video?row_gen=" + generation)).status, 404);
    for (const suffix of ["", "/video", "/explainer"]) {
      const method = suffix === "/explainer" ? "POST" : "GET";
      assert.equal((await srv.req(url + suffix + "?row_gen=" + first, { method })).status, 409);
    }
    const fresh = await post();
    assert.equal(fresh.status, 202);
    assert.equal(fresh.json.row_gen, generation);
    const provider = await dispatched.promise;
    assert.match(requests[0], /current run/);
    held.end();
    const stale = await old;
    assert.equal(stale.status, 409);
    assert.match(stale.json.error, /replaced/);
    assert.equal((await post()).json.startedAt, fresh.json.startedAt);
    const third = replace("third-run", []);
    const info = (await srv.req(url)).json;
    assert.equal(info.row_gen, third);
    assert.equal(info.explainer.status, "none");
    assert.equal((await post()).status, 409);
    assert.equal(requests.length, 1);
    provider.writeHead(400).end();
  } finally {
    db.close();
    await srv.stop();
  }
});
