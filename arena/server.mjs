// Open Arena routes for the studio server, plus the artifact server.
//
// Artifacts are served from a separate port AND a per-job hostname
// (<test>.<model>.<run>.localhost:8778), so every model's work is its own
// browser origin: absolute asset paths and localStorage just work, and nothing a
// model wrote can share an origin with the studio API on 8777.
import http from "http";
import net from "net";
import fs from "fs";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { ARENA_TESTS, ARENA_TEST_BY_ID, ARENA_SEASON } from "./tests.mjs";
import { seasonEntries, readSeason, patchSeasonModel, setCompare, addTag, deleteTag, purgeModel, previewModels, startRun, addModels, deleteJob, deleteModel, deleteRun } from "./manage.mjs";
import { ARENA_ROOT, listRuns, listJobs, runDir, jobDir, workDir, readJson, writeJson, isSafeId, parseJobKey, discoverArtifacts, retryJob, freePort, freePortFromDir, reapStrays, pruneAttempts, isAlive, seasonSlug, modelEffort } from "./core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ARTIFACT_PORT = Number(process.env.PG_ARENA_ARTIFACT_PORT || 8778);
const MIME = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".mp4": "video/mp4", ".webm": "video/webm",
  ".mov": "video/quicktime", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".csv": "text/plain; charset=utf-8",
  ".tsv": "text/plain; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8", ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json", ".wasm": "application/wasm", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".xml": "application/xml", ".map": "application/json",
};

const send = (res, code, body, type = "application/json; charset=utf-8") => {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve, reject) => {
  let data = "";
  req.on("data", (c) => { data += c; if (data.length > 100_000) reject(new Error("body too large")); });
  req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error("bad json")); } });
});

export const artifactHost = (runId, key) => {
  const { model, test } = parseJobKey(key);
  return `${test}.${model}.${runId}.localhost:${ARTIFACT_PORT}`;
};

// Last few events of a job, for the live ticker, without reading whole files.
function tailEvents(file, n = 4) {
  try {
    const fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 6000);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return buf.toString("utf8").split("\n").filter(Boolean).slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// Heartbeat for a building job: the newest write to its event log, raw stream
// or job file, and whether its worker process is still alive.
const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
function heartbeat(runId, j) {
  if (!["running", "handoff"].includes(j.status)) return {};
  const dir = jobDir(runId, j.key);
  const beat = Math.max(...["events.jsonl", "raw.jsonl", "job.json"].map((f) => mtime(path.join(dir, f))));
  return { beat, dead: !!j.pid && !isAlive(j.pid) };
}
function runSnapshot(runId) {
  const run = readJson(path.join(runDir(runId), "run.json"));
  if (!run) return null;
  const scores = readJson(path.join(runDir(runId), "scores.json"), {});
  for (const m of run.models) m.season = seasonSlug(m, run);
  // The run board reads the same rules as the season board: a retired test is
  // out of the battery, and a score only counts on the revision it was built for.
  const live = new Set(ARENA_TESTS.map((t) => t.id));
  const jobs = listJobs(runId).filter((j) => live.has(j.test)).map((j) => {
    const { prompt, ...rest } = j;
    const launched = launches.get(`${runId}/${j.key}`);
    const graded = scores[j.key];
    const jobRev = j.testRev || 1;
    const curRev = ARENA_TEST_BY_ID[j.test]?.rev || 1;
    return {
      ...rest,
      recent: tailEvents(path.join(jobDir(runId, j.key), "events.jsonl")),
      origin: `http://${artifactHost(runId, j.key)}`,
      launch: launched ? { url: launched.url, status: launched.status, error: launched.error } : null,
      testRev: jobRev, stale: jobRev !== curRev,
      score: graded && jobRev === curRev && (graded.rev || 1) === jobRev ? graded : null,
      ...heartbeat(runId, j),
    };
  });
  return { run, jobs, now: Date.now() };
}

// The season field: every model seen in any run, with season preferences
// applied (name, colour, tags, hidden, order) and, per test, the newest job and
// the newest scored job. Roster, model page, compare and ranks all read this.
const FIELD_COLORS = ["#e8ff65", "#42d7c8", "#8b7cff", "#ff7890", "#ffb65c", "#72b7ff", "#6bdc8b", "#f4d35e", "#c792ea", "#ff9e64"];
function seasonField() {
  const prefs = readSeason();
  const models = new Map();
  // A retired test keeps its old jobs and scores on disk, but it is no longer
  // part of the battery: it must not count toward an average or coverage.
  const live = new Set(ARENA_TESTS.map((t) => t.id));
  let active = 0;
  for (const run of listRuns().slice().reverse()) { // oldest first, so newer runs overwrite
    const scores = readJson(path.join(runDir(run.id), "scores.json"), {});
    const jobs = listJobs(run.id);
    const canon = new Map();
    for (const info of run.models) {
      const slug = seasonSlug(info, run);
      canon.set(info.slug, slug);
      const row = models.get(slug) || { slug, first: models.size, runs: [], runSlugs: [], tests: {} };
      Object.assign(row, { display: info.display, effort: modelEffort(info, run), via: info.via, provider: info.provider, model: info.model, harness: info.harness, query: info.query });
      row.runs.push(run.id);
      if (!row.runSlugs.includes(info.slug)) row.runSlugs.push(info.slug);
      models.set(slug, row);
    }
    for (const j of jobs) {
      const row = models.get(canon.get(j.model));
      if (!row || !live.has(j.test)) continue;
      if (["queued", "running", "handoff"].includes(j.status)) active++;
      // A score counts only if it was graded on the revision the job was built
      // against, and that revision is still the current one. Jobs from before
      // revisions existed count as rev 1. Re-saving an old build cannot promote it.
      const graded = scores[j.key];
      const jobRev = j.testRev || 1;
      const curRev = ARENA_TEST_BY_ID[j.test]?.rev || 1;
      const s = graded && jobRev === curRev && (graded.rev || 1) === jobRev ? graded : null;
      const launched = launches.get(`${run.id}/${j.key}`);
      const entry = {
        runId: run.id, key: j.key, status: j.status, created: j.created || 0, started: j.started || 0, ended: j.ended || 0,
        duration: j.started ? (j.ended || Date.now()) - j.started : 0, cost: j.cost || 0, tokensOut: j.tokensOut || 0, tools: j.tools || 0,
        via: j.modelInfo?.via || null, fallbackFrom: j.fallbackFrom || null, attempt: j.attempt || 1, continued: j.continued || 0,
        hero: j.hero || null, error: j.error || null, origin: `http://${artifactHost(run.id, j.key)}`,
        launch: launched ? { url: launched.url, status: launched.status, error: launched.error } : null,
        testRev: jobRev, stale: jobRev !== curRev,
        score: typeof s?.score === "number" ? s : null,
      };
      const t = row.tests[j.test] || (row.tests[j.test] = { latest: null, scored: null, attempts: 0 });
      t.attempts++;
      t.latest = entry;
      if (entry.score) t.scored = entry;
    }
  }
  const rows = [...models.values()].map((r) => {
    const p = prefs.models[r.slug] || {};
    const scored = Object.values(r.tests).map((t) => t.scored).filter(Boolean);
    const avg = scored.length ? scored.reduce((a, e) => a + e.score.score, 0) / scored.length : null;
    // Cost, time and speed cover every finished test (scored or not): the
    // scored attempt where there is one, else the newest finished attempt.
    const spent = Object.values(r.tests).map((t) => t.scored || (t.latest?.ended ? t.latest : null)).filter(Boolean);
    const sum = (f) => spent.reduce((a, e) => a + f(e), 0);
    const time = sum((e) => e.duration);
    return {
      ...r, baseDisplay: r.display, display: p.display || `${r.display} · ${r.effort}`, color: p.color || FIELD_COLORS[r.first % FIELD_COLORS.length], tags: p.tags || [],
      hidden: !!p.hidden, order: Number.isFinite(p.order) ? p.order : 1000 + r.first,
      avg, n: scored.length, tasks: spent.length, cost: sum((e) => e.cost), tokensOut: sum((e) => e.tokensOut), time, tokPerSec: time ? sum((e) => e.tokensOut) / (time / 1000) : 0,
    };
  }).sort((a, b) => a.order - b.order);
  return { tests: ARENA_TESTS.map(({ id, title, tag }) => ({ id, title, tag })), models: rows, tags: prefs.tags, compare: prefs.compare, active, now: Date.now() };
}

// ---------- launch manager: runs a model's own server when its work needs one ----------
const launches = new Map();
function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true });
  else try { process.kill(-pid, "SIGKILL"); } catch {}
}
const portOpen = (port, host = "127.0.0.1") => new Promise((resolve) => {
  const s = net.connect({ port, host });
  s.once("connect", () => { s.destroy(); resolve(true); });
  s.once("error", () => resolve(false));
  s.setTimeout(800, () => { s.destroy(); resolve(false); });
});
async function launchJob(runId, key) {
  const id = `${runId}/${key}`;
  const existing = launches.get(id);
  if (existing && existing.status !== "stopped" && existing.status !== "error") return existing;
  // Reserve the slot before any await so a double click cannot spawn two servers.
  const entry = { status: "starting", pid: null, port: null, url: null, error: null, started: Date.now(), seen: Date.now() };
  launches.set(id, entry);
  try { return await startLaunch(runId, key, entry); }
  catch (e) { entry.status = "error"; entry.error = e.message; throw e; }
}
// Dev servers like Vite ignore PORT and read their port from config. When the command
// (or the npm script it runs) is one of them and names no port, pass one on the CLI.
const DEV_SERVER = /\b(vite|next\s+(dev|start)|astro\s+(dev|preview)|nuxi?\s+dev|webpack(-dev-server|\s+serve))\b/;
function withPortFlag(command, port, cwd) {
  if (/--port\b|\bPORT\b/.test(command)) return command;
  const m = command.match(/^\s*(npm|pnpm|yarn)\s+(?:run\s+)?([\w:.-]+)\s*$/);
  if (m) {
    const script = readJson(path.join(cwd, "package.json"))?.scripts?.[m[2]] || "";
    if (!DEV_SERVER.test(script) || /--port\b|\$PORT|%PORT%/.test(script)) return command;
    return `${command}${m[1] === "npm" ? " --" : ""} --port ${port}`;
  }
  return DEV_SERVER.test(command) ? `${command} --port ${port}` : command;
}
async function startLaunch(runId, key, entry) {
  const job = readJson(path.join(jobDir(runId, key), "job.json"));
  const art = readJson(path.join(jobDir(runId, key), "artifacts.json"));
  const hero = art?.hero || job?.hero;
  if (!hero || hero.kind !== "command") throw new Error("This job has no start command");
  // The worker still owns the folder and the port until it finishes.
  if (["queued", "running", "handoff"].includes(job?.status)) throw new Error("Wait for the job to finish before launching it");
  let port = Number(job.port) || 41000;
  // The job's own port is ours to reclaim (often the model's leftover test server).
  if (await portOpen(port)) freePort(port);
  // Something we cannot stop (e.g. an elevated leftover) still holds it: use any free port.
  if (await portOpen(port)) port = await new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  // Models often hardcode a common port (5173, 3000) that another app holds. Run on the
  // job's own port instead: PORT is set and a literal port in the command is rewritten.
  // A model's own leftover server on its declared port is stopped; anyone else's is left
  // alone, and that port is only watched if it is free.
  const heroPort = Number(hero.port) || null;
  if (heroPort && heroPort !== port && (await portOpen(heroPort))) freePortFromDir(heroPort, workDir(runId, key));
  const heroBusy = heroPort && heroPort !== port && (await portOpen(heroPort));
  const ports = heroPort && heroPort !== port && !heroBusy ? [port, heroPort] : [port];
  const env = { ...process.env, PORT: String(port) };
  for (const k of Object.keys(env)) if (/^(CLAUDE|LUMEN|PG_|OPENROUTER_API_KEY)/i.test(k)) delete env[k];
  // Commands are often written for bash ($PORT); the Windows shell will not expand that.
  // Includes bash defaults like ${PORT:-5173}, which cmd would pass through literally.
  let command = hero.command.replace(/\$\{PORT(?::?[-=+?][^}]*)?\}|\$env:PORT|\$PORT\b|%PORT%/g, String(port));
  if (heroPort) command = command.replace(new RegExp(`((?:--port|-p|--listen|-l)[= ]["']?|:)${heroPort}\\b`, "g"), (_, pre) => `${pre}${port}`);
  command = withPortFlag(command, port, workDir(runId, key));
  if (entry.status !== "starting") return entry; // stopped while we were probing ports
  const log = fs.openSync(path.join(jobDir(runId, key), "launch.log"), "a");
  const child = spawn(command, { cwd: workDir(runId, key), env, shell: true, windowsHide: true, stdio: ["ignore", log, log], detached: process.platform !== "win32" });
  fs.closeSync(log);
  Object.assign(entry, { pid: child.pid, port });
  child.on("exit", (code) => {
    entry.relay?.close();
    if (entry.status === "starting" || entry.status === "running") { entry.status = "error"; entry.error = `exited (${code}) · see launch.log`; entry.url = null; }
  });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && entry.status === "starting") {
    for (const p of ports) {
      // Dev servers that bind "localhost" (Vite) often listen on IPv6 only on Windows.
      const v6 = !(await portOpen(p)) && (await portOpen(p, "::1"));
      if (v6 || (await portOpen(p))) {
        const base = v6 ? `http://[::1]:${p}` : `http://127.0.0.1:${p}`;
        // Servers usually mount their page at "/"; fall back to the entry file if "/" is a 404.
        const entryPath = (hero.entry || "").replace(/^\.?\/+/, "");
        const root = await httpStatus(`${base}/`);
        const useEntry = entryPath && root === 404 && (await httpStatus(`${base}/${entryPath}`)) < 400;
        if (entry.status !== "starting") break;
        // Apps that refuse to be framed, or that only listen on IPv6, are shown through a
        // relay on 127.0.0.1 (which also drops the framing headers).
        let shown = p;
        if (v6 || (await framingBlocked(`${base}/${useEntry ? entryPath : ""}`))) {
          entry.relay = await frameRelay(p, v6 ? "::1" : "127.0.0.1");
          shown = entry.relay.address().port;
        }
        if (entry.status !== "starting") { entry.relay?.close(); break; }
        entry.url = `http://127.0.0.1:${shown}/${useEntry ? entryPath : ""}`;
        entry.port = p;
        entry.status = "running";
        return entry;
      }
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  if (entry.status === "starting") { entry.status = "error"; entry.error = heroBusy ? `The app wants port ${heroPort}, which another app is using · see launch.log` : "No server came up within 90 s · see launch.log"; killTree(child.pid); }
  else if (entry.status === "stopped") { killTree(child.pid); freePort(entry.port); }
  return entry;
}
const httpStatus = (url) => new Promise((resolve) => {
  const req = http.get(url, (res) => { res.resume(); resolve(res.statusCode); });
  req.on("error", () => resolve(0));
  req.setTimeout(4000, () => { req.destroy(); resolve(0); });
});
// Stops every launched app (running or still starting) whose "<run>/<key>" id matches.
function stopLaunches(match) {
  for (const [id, e] of launches) if ((e.status === "running" || e.status === "starting") && match(id)) { const [rid, key] = id.split("/"); stopJob(rid, key); }
}
function stopJob(runId, key) {
  const entry = launches.get(`${runId}/${key}`);
  if (!entry) return;
  entry.status = "stopped";
  entry.relay?.close();
  killTree(entry.pid);
  freePort(entry.port);
}
// ---------- housekeeping: results are kept, leftovers are not ----------
// An app nobody has looked at for LAUNCH_IDLE_MS is stopped (it relaunches when shown
// again). Processes left in the work tree by a finished build, a crashed studio or an
// old attempt are killed, and retry archives of finished jobs are pruned after a day.
const LAUNCH_IDLE_MS = 10 * 60_000;
const launchLive = (e) => e && (e.status === "running" || e.status === "starting");
function stopIdleLaunches() {
  for (const [id, e] of launches) if (launchLive(e) && Date.now() - (e.seen || e.started) > LAUNCH_IDLE_MS) { const [r, k] = id.split("/"); stopJob(r, k); }
}
function sweepWorkTree() {
  try {
    reapStrays((id) => {
      if (launchLive(launches.get(id))) return true;
      const [r, k] = id.split("/");
      if (!isSafeId(r) || !parseJobKey(k)) return false;
      const job = readJson(path.join(jobDir(r, k), "job.json"));
      return ["queued", "running", "handoff"].includes(job?.status) || isAlive(job?.pid);
    });
    pruneAttempts();
  } catch (e) { console.error("arena housekeeping:", e.message); }
}
function startHousekeeping() {
  setInterval(stopIdleLaunches, 60_000).unref();
  setTimeout(sweepWorkTree, 15_000).unref();
  setInterval(sweepWorkTree, 10 * 60_000).unref();
}
export function stopAllLaunches() {
  for (const e of launches.values()) if (e.status === "running" || e.status === "starting") { e.status = "stopped"; e.relay?.close(); killTree(e.pid); }
}
const framingBlocked = (url) => new Promise((resolve) => {
  const req = http.get(url, (res) => {
    res.resume();
    resolve(Boolean(res.headers["x-frame-options"]) || /frame-ancestors/i.test(String(res.headers["content-security-policy"] || "")));
  });
  req.on("error", () => resolve(false));
  req.setTimeout(4000, () => { req.destroy(); resolve(false); });
});
// Forwards everything to the app as if the browser were talking to it directly (Host and
// Origin rewritten, WebSockets piped), minus X-Frame-Options and CSP frame-ancestors.
async function frameRelay(target, host = "127.0.0.1") {
  // IPv6-only dev servers check Host against "localhost".
  const self = `${host === "::1" ? "localhost" : "127.0.0.1"}:${target}`;
  const unframe = (headers) => {
    const out = { ...headers };
    delete out["x-frame-options"];
    // Keep absolute redirects inside the relay.
    if (out.location) out.location = String(out.location).replace(new RegExp(`^http://(127[.]0[.]0[.]1|localhost):${target}(?=/|$)`), `http://127.0.0.1:${server.address().port}`);
    if (out["content-security-policy"]) out["content-security-policy"] = String(out["content-security-policy"]).split(";").filter((d) => !/^\s*frame-ancestors/i.test(d)).join(";");
    return out;
  };
  // Rewriting Origin would let any website reach the app, so cross-site requests stop here.
  // localhost and 127.0.0.1 count as different sites, so only refuse cross-site requests from non-loopback pages.
  const loopback = /^http:\/\/(127\.0\.0\.1|([a-z0-9-]+\.)*localhost)(:\d+)?(\/|$)/i;
  const crossSite = (req) => req.headers["sec-fetch-site"] === "cross-site" && !loopback.test(req.headers.origin || req.headers.referer || "");
  const server = http.createServer((req, res) => {
    if (crossSite(req)) { res.writeHead(403); res.end(); return; }
    const headers = { ...req.headers, host: self };
    if (headers.origin) headers.origin = `http://${self}`;
    if (headers.referer) headers.referer = headers.referer.replace(/^https?:\/\/[^/]+/, `http://${self}`);
    const up = http.request({ host, port: target, method: req.method, path: req.url, headers }, (r) => { res.writeHead(r.statusCode, unframe(r.headers)); r.pipe(res); });
    up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  server.on("upgrade", (req, sock, head) => {
    if (crossSite(req) || (req.headers.origin && !loopback.test(req.headers.origin))) { sock.destroy(); return; }
    const up = net.connect(target, host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        lines.push(`${k}: ${/^host$/i.test(k) ? self : /^origin$/i.test(k) ? `http://${self}` : req.rawHeaders[i + 1]}`);
      }
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head?.length) up.write(head);
      sock.pipe(up).pipe(sock);
    });
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

// ---------- API ----------
export async function handleArena(req, res, url) {
  const p = url.pathname;
  if (req.method === "GET" && (p === "/arena" || p === "/arena/")) {
    const html = fs.readFileSync(path.join(__dirname, "..", "arena.html"));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "X-Frame-Options": "SAMEORIGIN", "Referrer-Policy": "no-referrer" });
    res.end(html);
    return true;
  }
  if (!p.startsWith("/api/arena/")) return false;
  // Every mutating call must carry x-arena. Browsers will not send a custom
  // header cross-origin without a CORS preflight we never answer, so a model's
  // page cannot trigger launches, cancels or scores.
  if (req.method !== "GET" && req.headers["x-arena"] !== "1") { send(res, 403, { error: "missing x-arena header" }); return true; }
  try {
    if (req.method === "GET" && p === "/api/arena/config") {
      send(res, 200, { season: ARENA_SEASON, tests: ARENA_TESTS, artifactPort: ARTIFACT_PORT, root: ARENA_ROOT });
      return true;
    }
    // The viewer reports which launched apps are on screen; the rest get stopped when idle.
    if (req.method === "POST" && p === "/api/arena/launches/seen") {
      const { ids } = await readBody(req);
      for (const id of Array.isArray(ids) ? ids : []) { const e = launches.get(String(id)); if (e) e.seen = Date.now(); }
      send(res, 200, { ok: true });
      return true;
    }
    // The original a test asks models to recreate, streamed with Range so the video can seek.
    const tm = req.method === "GET" && p.match(/^\/api\/arena\/target\/([a-z0-9-]+)$/);
    if (tm) {
      const rel = ARENA_TESTS.find((t) => t.id === tm[1])?.target;
      const file = rel && path.join(ARENA_ROOT, rel);
      if (!file || !fs.existsSync(file)) { send(res, 404, { error: "no target for this test" }); return true; }
      const size = fs.statSync(file).size;
      const type = { ".mp4": "video/mp4", ".webm": "video/webm", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" }[path.extname(file).toLowerCase()] || "application/octet-stream";
      const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
      if (r && (r[1] || r[2])) {
        let start = r[1] ? Number(r[1]) : Math.max(0, size - Number(r[2]));
        let end = r[1] && r[2] ? Math.min(Number(r[2]), size - 1) : size - 1;
        if (start >= size || start > end) { res.writeHead(416, { "Content-Range": `bytes */${size}` }); res.end(); return true; }
        res.writeHead(206, { "Content-Type": type, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes" });
        fs.createReadStream(file, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes" });
        fs.createReadStream(file).pipe(res);
      }
      return true;
    }
    if (req.method === "GET" && p === "/api/arena/runs") {
      send(res, 200, listRuns().map((r) => ({ id: r.id, title: r.title, created: r.created, models: r.models.length, tests: r.tests.length })));
      return true;
    }
    if (req.method === "GET" && (p === "/api/arena/field" || p === "/api/arena/leaderboard")) {
      send(res, 200, seasonField());
      return true;
    }
    // ---- roster / run management ----
    if (req.method === "GET" && p === "/api/arena/season") { send(res, 200, readSeason()); return true; }
    if (req.method === "POST" && p === "/api/arena/season/compare") { send(res, 200, { compare: setCompare((await readBody(req)).slugs) }); return true; }
    if (req.method === "POST" && p === "/api/arena/season/tags") {
      const b = await readBody(req);
      send(res, 200, { tags: b.delete ? deleteTag(String(b.tag || "")) : addTag(b.tag) });
      return true;
    }
    let mm = p.match(/^\/api\/arena\/season\/models\/([a-z0-9-]+)(\/purge)?$/);
    if (mm && req.method === "POST") {
      if (mm[2]) {
        for (const h of seasonEntries(mm[1])) stopLaunches((id) => id.startsWith(`${h.runId}/${h.runSlug}.`));
        send(res, 200, { runs: purgeModel(mm[1]) });
      } else send(res, 200, { model: patchSeasonModel(mm[1], await readBody(req)) });
      return true;
    }
    if (req.method === "POST" && p === "/api/arena/preview") { send(res, 200, await previewModels((await readBody(req)).models)); return true; }
    if (req.method === "POST" && p === "/api/arena/runs") { send(res, 200, await startRun(await readBody(req))); return true; }
    mm = p.match(/^\/api\/arena\/runs\/([a-z0-9-]+)\/(add|delete)$/);
    if (mm && req.method === "POST") {
      if (!isSafeId(mm[1])) { send(res, 400, { error: "bad run" }); return true; }
      if (mm[2] === "add") send(res, 200, await addModels(mm[1], (await readBody(req)).models));
      else { stopLaunches((id) => id.startsWith(`${mm[1]}/`)); deleteRun(mm[1]); send(res, 200, { ok: true }); }
      return true;
    }
    mm = p.match(/^\/api\/arena\/runs\/([a-z0-9-]+)\/models\/([a-z0-9-]+)\/delete$/);
    if (mm && req.method === "POST") {
      if (!isSafeId(mm[1])) { send(res, 400, { error: "bad run" }); return true; }
      stopLaunches((id) => id.startsWith(`${mm[1]}/${mm[2]}.`));
      deleteModel(mm[1], mm[2]); send(res, 200, { ok: true }); return true;
    }
    let m = p.match(/^\/api\/arena\/runs\/([a-z0-9-]+)$/);
    if (m && req.method === "GET") {
      if (!isSafeId(m[1])) { send(res, 400, { error: "bad run" }); return true; }
      const snap = runSnapshot(m[1]);
      send(res, snap ? 200 : 404, snap || { error: "no such run" });
      return true;
    }
    m = p.match(/^\/api\/arena\/runs\/([a-z0-9-]+)\/jobs\/([a-z0-9.-]+)\/(events|files|prompt|score|cancel|retry|launch|stop|delete)$/);
    if (!m) { send(res, 404, { error: "not found" }); return true; }
    const [, runId, key, action] = m;
    if (!isSafeId(runId) || !parseJobKey(key)) { send(res, 400, { error: "bad id" }); return true; }
    const dir = jobDir(runId, key);
    if (!fs.existsSync(path.join(dir, "job.json"))) { send(res, 404, { error: "no such job" }); return true; }

    if (action === "events" && req.method === "GET") {
      // Byte-offset paging so the feed streams without re-sending history.
      const file = path.join(dir, "events.jsonl");
      const from = Math.max(0, Number(url.searchParams.get("from")) || 0);
      let size = 0; try { size = fs.statSync(file).size; } catch {}
      if (from >= size) { send(res, 200, { events: [], next: size }); return true; }
      const start = Math.max(from, size - 400_000);
      const fd = fs.openSync(file, "r");
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      const text = buf.toString("utf8");
      const lastNl = text.lastIndexOf("\n");
      const body = lastNl >= 0 ? text.slice(0, lastNl) : "";
      const events = body.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      send(res, 200, { events, next: start + Buffer.byteLength(body, "utf8") + (lastNl >= 0 ? 1 : 0) });
      return true;
    }
    if (action === "files" && req.method === "GET") {
      const job = readJson(path.join(dir, "job.json"));
      const { ARENA_TEST_BY_ID } = await import("./tests.mjs");
      const live = ["running", "handoff", "queued"].includes(job.status);
      const art = live ? discoverArtifacts(workDir(runId, key), ARENA_TEST_BY_ID[job.test]) : (readJson(path.join(dir, "artifacts.json")) || discoverArtifacts(workDir(runId, key), ARENA_TEST_BY_ID[job.test]));
      send(res, 200, { ...art, origin: `http://${artifactHost(runId, key)}`, workDir: workDir(runId, key) });
      return true;
    }
    if (action === "prompt" && req.method === "GET") {
      send(res, 200, { prompt: readJson(path.join(dir, "job.json")).prompt });
      return true;
    }
    if (action === "score" && req.method === "POST") {
      const body = await readBody(req);
      const file = path.join(runDir(runId), "scores.json");
      const scores = readJson(file, {});
      if (body.score === null) delete scores[key];
      else {
        // One number, 0-100. No split rubric: Matt grades the artifact, once.
        const score = Math.round(Number(body.score));
        if (!(score >= 0 && score <= 100)) { send(res, 400, { error: "score 0-100" }); return true; }
        // Stamp the job's own revision, never the current one: grading an old
        // build must not relabel it as a result for the new task.
        const jobRev = readJson(path.join(dir, "job.json"))?.testRev || 1;
        if (jobRev !== (ARENA_TEST_BY_ID[parseJobKey(key).test]?.rev || 1)) {
          send(res, 409, { error: "This build was made against an older version of the test; re-run it before scoring." });
          return true;
        }
        scores[key] = { score, rev: jobRev, note: String(body.note || "").slice(0, 2000), at: Date.now() };
      }
      writeJson(file, scores);
      send(res, 200, { ok: true, score: scores[key] || null });
      return true;
    }
    if (action === "cancel" && req.method === "POST") {
      fs.writeFileSync(path.join(dir, "cancel"), String(Date.now()));
      send(res, 200, { ok: true });
      return true;
    }
    if (action === "retry" && req.method === "POST") {
      stopJob(runId, key);
      retryJob(runId, key);
      send(res, 200, { ok: true });
      return true;
    }
    if (action === "launch" && req.method === "POST") {
      const entry = await launchJob(runId, key);
      send(res, entry.status === "running" ? 200 : 500, { url: entry.url, status: entry.status, error: entry.error });
      return true;
    }
    if (action === "stop" && req.method === "POST") {
      stopJob(runId, key);
      send(res, 200, { ok: true });
      return true;
    }
    if (action === "delete" && req.method === "POST") {
      stopJob(runId, key);
      deleteJob(runId, key);
      send(res, 200, { ok: true });
      return true;
    }
    send(res, 405, { error: "method not allowed" });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
  return true;
}

// ---------- artifact server ----------
export function startArtifactServer() {
  startHousekeeping();
  const handler = (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed", "text/plain");
    const host = String(req.headers.host || "").split(":")[0].toLowerCase();
    const labels = host.split(".");
    if (labels.length !== 4 || labels[3] !== "localhost") return send(res, 404, "Open Arena artifact server", "text/plain");
    const [test, model, runId] = labels;
    const key = `${model}.${test}`;
    if (!isSafeId(runId) || !parseJobKey(key)) return send(res, 400, "bad host", "text/plain");
    const root = workDir(runId, key);
    let rel;
    try { rel = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { return send(res, 400, "bad path", "text/plain"); }
    if (rel === "/__pg/svg") {
      // Fit an SVG to the pane. <object> keeps any script or SMIL inside it running.
      const p = new URL(req.url, "http://x").searchParams.get("path") || "";
      const src = "/" + p.split("/").map(encodeURIComponent).join("/");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "Content-Security-Policy": "sandbox allow-scripts allow-same-origin" });
      return res.end(`<!doctype html><html><body style="margin:0;height:100vh;background:#fff;overflow:hidden"><object type="image/svg+xml" data="${src.replace(/"/g, "&quot;")}" style="display:block;width:100vw;height:100vh"></object></body></html>`);
    }
    let file = path.resolve(root, `.${rel}`);
    if (file !== root && !file.startsWith(root + path.sep)) return send(res, 403, "forbidden", "text/plain");
    try {
      let st = fs.statSync(file);
      if (st.isDirectory()) { file = path.join(file, "index.html"); st = fs.statSync(file); }
      // Never follow a link out of the job folder.
      const real = fs.realpathSync(file);
      const realRoot = fs.realpathSync(root);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return send(res, 403, "forbidden", "text/plain");
      const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
      const headers = {
        "Content-Type": type, "Cache-Control": "no-cache", "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff",
        // Even opened directly in a tab, model output runs sandboxed.
        "Content-Security-Policy": "sandbox allow-scripts allow-same-origin allow-pointer-lock allow-forms allow-modals allow-popups allow-downloads",
      };
      const range = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      if (range) {
        let start = range[1] === "" ? st.size - Number(range[2]) : Number(range[1]);
        let end = range[1] !== "" && range[2] !== "" ? Number(range[2]) : st.size - 1;
        start = Math.max(0, start); end = Math.min(st.size - 1, end);
        if (start > end) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); return res.end(); }
        res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 });
        if (req.method === "HEAD") return res.end();
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { ...headers, "Content-Length": st.size });
      if (req.method === "HEAD") return res.end();
      fs.createReadStream(file).pipe(res);
    } catch {
      send(res, 404, "not found", "text/plain");
    }
  };
  // *.localhost resolves to both loopbacks; listen on each so neither stalls.
  return ["127.0.0.1", "::1"].map((host) => {
    const server = http.createServer(handler);
    server.on("error", (e) => { if (host === "127.0.0.1") console.warn(`  Arena artifact server: ${e.code === "EADDRINUSE" ? `port ${ARTIFACT_PORT} in use` : e.message}`); });
    server.listen(ARTIFACT_PORT, host);
    return server;
  });
}
