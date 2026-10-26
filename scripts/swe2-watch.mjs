#!/usr/bin/env node
// SWE-2 manual loader: ONE-SHOT scan of Matt's Devin output folder on the
// Desktop, loading finished artifacts into the studio board under the SWE-2
// manual model so a hand-run battery looks identical to any other specimen.
//
//   node scripts/swe2-watch.mjs [--dry]
//
// Intended to be invoked repeatedly (e.g. every 3 minutes by the Pi loop):
// each invocation re-scans, so files younger than the stability window are
// simply picked up by the next pass. Guards:
// - Exclusive lockfile: overlapping invocations exit instead of racing.
// - Idempotency is SERVER-RECONCILED: before any POST we ask the studio what
//   results already exist for model 9100002 + testId, so a crashed run, a
//   lost ledger, or an ambiguous POST timeout can never duplicate a row.
// - Local sha1 ledger (manual-runs/swe-2/loaded.json) + one result per test,
//   saved atomically (tmp+rename) after every successful POST.
// - Only loads files that look finished (mtime >= 15s old, unchanged size and
//   mtime between pick and read).
// - HTML tests load automatically. Agent tests (datatool/fake-bug) are only
//   REPORTED: their real grading needs the runner; Matt scores those by hand.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const WATCH_DIR = path.resolve(process.env.PG_SWE2_WATCH_DIR || "manual-runs/swe-2");
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE_FILE = path.join(REPO_ROOT, "manual-runs", "swe-2", "loaded.json");
const LOCK_FILE = STATE_FILE + ".lock";
const API = "http://127.0.0.1:8777";
const MODEL_ID = 9100002; // manual SWE-2 roster row
const DRY = process.argv.includes("--dry");
const STABLE_MS = 15_000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_ARTIFACT_BYTES = 4_000_000; // server rejects output > 4 MB
const MAX_BODY_BYTES = 4_900_000;     // readBody cap is 5 MB; leave escape headroom
const LOCK_STALE_MS = 10 * 60_000;

// Distinctive aliases only — generic words (arena, grid, data, close, flight)
// collide across tests. Matching is token-boundary-safe: the alias must match
// the START of a separator-delimited token, so "print" never matches "sprint"
// and "roi" never matches "android". A folder matching 2+ tests is flagged.
const TESTS = [
  { id: "halo",       aliases: ["halo", "masterchief"],                     kind: "html" },
  { id: "xcom",       aliases: ["xcom", "tactical"],                    kind: "html" },
  { id: "print3d",    aliases: ["print", "tardis", "printable"],            kind: "scad" },
  { id: "salespage",  aliases: ["sales", "roi"],                            kind: "html" },
  { id: "diablo",     aliases: ["diablo", "arpg"],                          kind: "html" },
  { id: "drone-nyc",  aliases: ["drone", "fifthavenue", "manhattan"],       kind: "html" },
  { id: "penguinsvg", aliases: ["penguin", "meltdown"],                     kind: "html" },
  { id: "datatool",   aliases: ["q3", "datatool", "quarterclose"],          kind: "agent" },
  { id: "fake-bug",   aliases: ["skeptic", "audit", "fakebug"],             kind: "agent" },
];

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const sha1 = (b) => crypto.createHash("sha1").update(b).digest("hex");
const isPlainObject = (v) => v && typeof v === "object" && !Array.isArray(v);

// ---- exclusive single-instance lock (stale locks are reclaimed) ----
function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true }); // first run: dir may not exist
  try {
    const st = fs.statSync(LOCK_FILE);
    if (Date.now() - st.mtimeMs < LOCK_STALE_MS) return null; // live lock held
    fs.rmSync(LOCK_FILE, { force: true }); // stale -> reclaim
  } catch { /* no lock yet */ }
  const fd = fs.openSync(LOCK_FILE, "wx");
  fs.writeSync(fd, String(process.pid));
  fs.closeSync(fd);
  return true;
}

// ---- ledger: normalize shape, quarantine unrecoverable files ----
function loadState() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { raw = null; }
  if (isPlainObject(raw) && isPlainObject(raw.files) && isPlainObject(raw.tests)) return raw;
  try { fs.renameSync(STATE_FILE, STATE_FILE + ".corrupt-" + Date.now()); } catch { /* best effort */ }
  return { files: {}, tests: {} };
}
function saveState(s) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const tmp = STATE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, STATE_FILE); // atomic on same volume
}

// ---- alias matching (whole-token, boundary-safe) ----
function matchTests(folderName) {
  const tokens = new Set(folderName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  return TESTS.filter((t) => t.aliases.some((a) => tokens.has(norm(a))));
}

function pickArtifact(dir, kind) {
  const files = fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => {
      const full = path.join(dir, d.name);
      const st = fs.statSync(full);
      return { full, name: d.name, size: st.size, mtime: st.mtimeMs };
    })
    .filter((f) => {
      if (kind === "scad") return f.name.toLowerCase().endsWith(".scad");
      return f.name.toLowerCase().endsWith(".html");
    })
    .filter((f) => f.size >= (kind === "scad" ? 500 : 2000) && f.size <= MAX_ARTIFACT_BYTES)
    .filter((f) => Date.now() - f.mtime >= STABLE_MS);
  if (!files.length) return null;
  if (kind === "html") {
    const index = files.find((f) => /^index\.html?$/i.test(f.name));
    return index || files.sort((a, b) => b.size - a.size)[0];
  }
  return files.sort((a, b) => b.size - a.size)[0];
}

async function fetchJson(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

// Ask the studio whether this model+test already has a complete result.
// This is the real idempotency boundary: even a lost/corrupt ledger or an
// ambiguous POST outcome cannot produce a duplicate board row. A failed GET
// THROWS (never treated as "no result"), because only a verified empty list
// authorizes creating a new row.
async function serverResultFor(testId) {
  const { ok, status, body } = await fetchJson(`${API}/api/results?modelId=${MODEL_ID}&testId=${encodeURIComponent(testId)}&limit=1`);
  if (!ok || !Array.isArray(body)) throw new Error(`reconciliation GET failed (HTTP ${status})`);
  if (body.length === 0) return null;
  const row = body[0];
  return row && row.status === "complete" ? row.id : null;
}

async function post(testId, output) {
  const payload = JSON.stringify({
    modelId: MODEL_ID,
    testId,
    output,
    notes: "Manual run: Devin session (SWE-2), loaded from Desktop/swe2 watcher",
  });
  if (Buffer.byteLength(payload, "utf8") > MAX_BODY_BYTES) {
    throw new Error(`serialized payload ${Buffer.byteLength(payload, "utf8")} bytes exceeds API body cap`);
  }
  const { ok, status, body } = await fetchJson(`${API}/api/results`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: payload,
  });
  if (!ok) throw new Error(`HTTP ${status}: ${body.error || JSON.stringify(body).slice(0, 200)}`);
  const id = body?.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) throw new Error("API accepted the result but returned no usable result id");
  return body;
}

const report = { loaded: [], flagged: [], skipped: [], errors: [] };
if (!fs.existsSync(WATCH_DIR)) { console.log(JSON.stringify({ ...report, watchDir: WATCH_DIR, exists: false })); process.exit(0); }
if (!acquireLock()) { console.log(JSON.stringify({ ...report, locked: true, reason: "another scan is running" })); process.exit(0); }

try {
  const state = loadState();
  for (const entry of fs.readdirSync(WATCH_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(WATCH_DIR, entry.name);
    try {
      const matches = matchTests(entry.name);
      if (matches.length === 0) { report.flagged.push({ folder: entry.name, reason: "no test match", files: fs.readdirSync(dir).slice(0, 12) }); continue; }
      if (matches.length > 1) { report.flagged.push({ folder: entry.name, reason: "ambiguous: matches " + matches.map((m) => m.id).join(", "), files: fs.readdirSync(dir).slice(0, 12) }); continue; }
      const test = matches[0];
      if (test.kind === "agent") { report.flagged.push({ folder: entry.name, test: test.id, reason: "agent test — load manually, grading needs judgment", files: fs.readdirSync(dir).slice(0, 12) }); continue; }
      if (state.tests[test.id] != null) { report.skipped.push({ folder: entry.name, test: test.id, reason: "test already loaded", resultId: state.tests[test.id] }); continue; }
      const art = pickArtifact(dir, test.kind);
      if (!art) { report.skipped.push({ folder: entry.name, test: test.id, reason: "no stable artifact yet" }); continue; }
      const bytes = fs.readFileSync(art.full);
      const after = fs.statSync(art.full); // second observation: unchanged size+mtime
      if (after.size !== art.size || after.mtimeMs !== art.mtime) { report.skipped.push({ folder: entry.name, test: test.id, reason: "file changed during read" }); continue; }
      const hash = sha1(bytes);
      if (state.files[art.full]?.hash === hash) { report.skipped.push({ folder: entry.name, test: test.id, reason: "already loaded", resultId: state.files[art.full].resultId }); continue; }
      // Server reconciliation: a result may already exist even if the ledger
      // does not know (crash between POST and save, ambiguous timeout, etc).
      const existingId = await serverResultFor(test.id);
      if (existingId != null) {
        state.files[art.full] = { hash, resultId: existingId, testId: test.id, at: Date.now(), reconciled: true };
        state.tests[test.id] = existingId;
        if (!DRY) saveState(state);
        report.skipped.push({ folder: entry.name, test: test.id, reason: "already on board (reconciled)", resultId: existingId });
        continue;
      }
      if (DRY) { report.loaded.push({ folder: entry.name, test: test.id, file: art.name, size: art.size, dryRun: true }); continue; }
      const created = await post(test.id, bytes.toString("utf8"));
      state.files[art.full] = { hash, resultId: created.id, testId: test.id, at: Date.now() };
      state.tests[test.id] = created.id;
      saveState(state); // crash-safe: persist immediately after each POST
      report.loaded.push({ folder: entry.name, test: test.id, file: art.name, size: art.size, resultId: created.id, scored: created.scored ?? 0 });
    } catch (e) {
      report.errors.push({ folder: entry.name, error: String(e.message || e) });
    }
  }
} finally {
  try { fs.rmSync(LOCK_FILE, { force: true }); } catch { /* best effort */ }
}
console.log(JSON.stringify(report, null, 2));
