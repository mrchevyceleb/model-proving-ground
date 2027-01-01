import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const scans = [
  "SELECT r.* FROM results r ORDER BY r.created DESC",
  "SELECT DISTINCT * FROM results",
  'SELECT * FROM "results" ORDER BY created',
  "SELECT r.*, ri.meta_version FROM results r LEFT JOIN result_index ri ON ri.id=r.id",
  'SELECT r.* FROM "results" AS r ORDER BY r.created',
  "SELECT * FROM result_outputs",
  "SELECT ro.output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id",
  "SELECT r.*, ro.output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id WHERE ro.output IS NOT NULL",
  "SELECT ro.output FROM results JOIN result_outputs ro ON ro.result_id=results.id",
  "SELECT r.id, ro.output FROM results r CROSS JOIN result_outputs ro WHERE r.id=?",
  "SELECT r.id, ro.output FROM results r, result_outputs ro WHERE r.id=?",
  "SELECT ro.output FROM result_outputs ro WHERE ro.result_id=? AND length(ro.output)>0 OR ro.result_id>0",
  "SELECT * FROM (result_outputs)",
  "SELECT ro.output FROM ((result_outputs)) AS ro",
  "SELECT ro.output FROM models m JOIN (result_outputs ro) ON ro.result_id=m.id",
  "SELECT output FROM results WHERE (id=?) AND (length(trim(output))>0) OR id>0",
  "SELECT * FROM (SELECT r.output FROM results r WHERE length(r.output)>0) LIMIT 1",
  "SELECT (SELECT count(*) FROM models), r.output FROM results r",
  "SELECT * FROM results WHERE EXISTS (SELECT 1 FROM models LIMIT 1)",
  `SELECT ${"r.id, ".repeat(120)} r.output FROM results r`,
  `SELECT ro.output FROM models m ${" ".repeat(650)}JOIN result_outputs ro ON ro.result_id=m.id`,
  `SELECT r.output FROM results r WHERE r.id=? AND length(r.output)>0 ${" ".repeat(650)} OR 1`,
];
const safe = [
  "SELECT r.*, COALESCE(r.output, ro.output, '') AS output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id WHERE r.id=?",
  "SELECT * FROM results WHERE id=?",
  "SELECT * FROM results LIMIT 1",
  "SELECT r.* FROM results AS r WHERE r.id=?",
  "SELECT ro.output FROM result_outputs ro WHERE ro.result_id=?",
  "SELECT r.id, r.score FROM results r ORDER BY r.created",
  "SELECT COUNT(*) FROM results",
  "SELECT ro.output FROM results JOIN result_outputs ro ON ro.result_id=results.id WHERE results.id=?",
  "SELECT r.id, ro.output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id WHERE r.id=42",
  "SELECT r.output FROM results r JOIN models m ON m.id=r.model_id WHERE r.id=?",
  "SELECT length(trim(output)) FROM (result_outputs) WHERE (result_id=?) AND length(trim(output))>0",
  "SELECT (SELECT output FROM results WHERE id=?) FROM models",
  "SELECT output FROM results WHERE id=? AND notes='OR )' /* OR 1 */",
];

for (const ext of ["mjs", "sql"]) {
  test(`SQL guard checks complete SELECT scopes and primary-key predicates in .${ext}`, t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pg-guard-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q"], { cwd });
    const lines = [...scans, ...safe].map((sql, i) => ext === "sql" ? sql + ";" : `const q${i} = db.prepare(${JSON.stringify(sql)});`);
    fs.writeFileSync(path.join(cwd, "sample." + ext), lines.join("\n"));
    const guard = path.resolve(import.meta.dirname, "../scripts/slop-guard.mjs");
    const run = spawnSync(process.execPath, [guard, "--full", "--json"], { cwd, encoding: "utf8" });
    assert.equal(run.status, 1, run.stderr);
    const { errors } = JSON.parse(run.stdout);
    assert.deepEqual(errors.map(e => [e.rule, e.line]), scans.map((_, i) => ["full-result-list", i + 1]));
  });
}

test("rule-file-bloat enforces 500-word AGENTS.md and 50-word CLAUDE.md limits while ignoring archive/", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pg-rule-guard-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  const words = n => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
  fs.mkdirSync(path.join(cwd, "archive"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "AGENTS.md"), words(500));
  fs.writeFileSync(path.join(cwd, "CLAUDE.md"), words(50));
  fs.writeFileSync(path.join(cwd, "archive", "AGENTS.md"), words(700));
  const guard = path.resolve(import.meta.dirname, "../scripts/slop-guard.mjs");
  const passRun = spawnSync(process.execPath, [guard, "--json"], { cwd, encoding: "utf8" });
  assert.equal(passRun.status, 0, passRun.stdout + passRun.stderr);

  fs.writeFileSync(path.join(cwd, "AGENTS.md"), words(501));
  fs.writeFileSync(path.join(cwd, "CLAUDE.md"), words(51));
  const failRun = spawnSync(process.execPath, [guard, "--json"], { cwd, encoding: "utf8" });
  assert.equal(failRun.status, 1, failRun.stdout + failRun.stderr);
  const { errors } = JSON.parse(failRun.stdout);
  assert.deepEqual(
    errors.map(e => [e.rule, e.file]).sort(),
    [["rule-file-bloat", "AGENTS.md"], ["rule-file-bloat", "CLAUDE.md"]],
  );
});
