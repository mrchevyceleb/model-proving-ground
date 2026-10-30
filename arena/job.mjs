// One Open Arena job: one model, one prompt, its own folder, its own harness.
// Usage (spawned by core.startJob): node arena/job.mjs <runId> <model.test>
//
// Anthropic models run in Claude Code on the subscription; everything else runs
// in Pi. The model gets the exact prompt and nothing else, with full tools in its
// own working directory. When it stops, a short handoff turn asks it to write
// PG_LAUNCH.json so the viewer knows what to open.
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";
import { spawn, spawnSync } from "child_process";
import { ARENA_TEST_BY_ID, HANDOFF_PROMPT } from "./tests.mjs";
import { jobDir, workDir, readJson, writeJson, discoverArtifacts, parseJobKey, isSafeId, freePort, reapStrays, claudeResultTotals, ARENA_ROOT } from "./core.mjs";
import { resolvePiCommand, piProviderExtensions, openRouterFallback } from "./router.mjs";

const [runId, key] = process.argv.slice(2);
if (!isSafeId(runId) || !parseJobKey(key)) {
  console.error("usage: node arena/job.mjs <runId> <model.test>");
  process.exit(2);
}
const DIR = jobDir(runId, key);
const WORK = workDir(runId, key);
const JOB_FILE = path.join(DIR, "job.json");
const job = readJson(JOB_FILE);
if (!job) { console.error(`missing ${JOB_FILE}`); process.exit(2); }
const test = ARENA_TEST_BY_ID[job.test];
const run = readJson(path.join(DIR, "..", "..", "run.json")) || {};
// No wall clock unless the run asks for one: slow models get to finish. A job
// only gets nudged when it stalls (no output and no file writes for STALL_MS).
const TIMEOUT_MS = Number(run.timeoutMin) > 0 ? Math.max(5, Number(run.timeoutMin)) * 60_000 : Infinity;
const STALL_MS = 60 * 60_000;
const HANDOFF_TIMEOUT_MS = 10 * 60_000;
const THINKING = job.modelInfo?.effort || run.thinking || "xhigh";

fs.mkdirSync(WORK, { recursive: true });
// Test assets (e.g. a reference video) go in before the prompt; a missing source is a setup error, not a model failure.
for (const f of test?.files || []) {
  const dst = path.join(WORK, f.to);
  if (fs.existsSync(dst)) continue;
  const src = path.join(ARENA_ROOT, f.from);
  if (!fs.existsSync(src)) { Object.assign(job, { status: "error", error: `Test asset missing: ${src}`, ended: Date.now() }); writeJson(JOB_FILE, job); process.exit(1); }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
const rawOut = fs.createWriteStream(path.join(DIR, "raw.jsonl"), { flags: "a" });
const evOut = fs.createWriteStream(path.join(DIR, "events.jsonl"), { flags: "a" });
const errOut = fs.createWriteStream(path.join(DIR, "stderr.log"), { flags: "a" });

const t0 = Date.now();
// A continued job (cut off by a wall clock or a crash) picks its session back up
// with the same "Continue." used after provider errors, and keeps its counters.
const continuing = !!job.continueRequested;
delete job.continueRequested;
Object.assign(job, continuing
  ? { status: "running", phase: "build", pid: process.pid, ended: null, error: null, activity: "resuming", lastAction: "Resuming", continued: (job.continued || 0) + 1 }
  : {
    status: "running", phase: "build", pid: process.pid, started: t0, ended: null, error: null,
    tools: 0, turns: 0, tokensIn: 0, tokensOut: 0, cost: 0, streamChars: 0, activity: "starting", files: [], lastAction: "Starting", attempt: (job.attempt || 0) + 1,
  });
let dirty = true;
const save = () => { dirty = false; writeJson(JOB_FILE, job); };
save();
const saver = setInterval(() => { if (dirty) save(); }, 1500);

// Show paths relative to the model's folder so the feed reads cleanly on screen.
// Matches C:\pg-arena\..., C:/pg-arena/... and Git Bash's /c/pg-arena/...
const WORK_RE = new RegExp(
  "(?:[a-z]:|/[a-z])" + WORK.split(/[\\/]+/).slice(1).map((part) => "[\\\\/]+" + part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("") + "[\\\\/]*",
  "gi",
);
function emit(k, s, extra = {}) {
  const text = String(s ?? "").replace(WORK_RE, "./").replace(/\s+/g, " ").trim().slice(0, 280);
  if (!text && k !== "status") return;
  evOut.write(`${JSON.stringify({ t: Date.now() - t0, k, s: text, ...extra })}\n`);
  if (k !== "think") job.lastAction = text.slice(0, 160);
  dirty = true;
}
function noteFile(p) {
  if (!p) return;
  let rel = String(p);
  try { if (path.isAbsolute(rel)) rel = path.relative(WORK, rel); } catch {}
  rel = rel.replace(/\\/g, "/");
  if (!job.files.includes(rel)) job.files.push(rel);
}
function toolSummary(name, input = {}) {
  const n = String(name || "tool");
  const lower = n.toLowerCase();
  if (lower === "bash") return `$ ${String(input.command || "").split("\n")[0]}`;
  if (["write", "edit", "multiedit", "notebookedit"].includes(lower)) return `${lower === "write" ? "write" : "edit"} ${input.path || input.file_path || input.notebook_path || ""}`;
  if (lower === "read") return `read ${input.path || input.file_path || ""}`;
  if (lower === "websearch") return `search "${input.query || ""}"`;
  if (lower === "webfetch") return `fetch ${input.url || ""}`;
  if (lower === "todowrite") return `plan · ${(input.todos || []).length} steps`;
  if (lower === "glob" || lower === "grep") return `${lower} ${input.pattern || ""}`;
  return `${n} ${JSON.stringify(input).slice(0, 120)}`;
}
function onTool(name, input) {
  job.tools++;
  const lower = String(name).toLowerCase();
  if (["write", "edit", "multiedit", "notebookedit"].includes(lower)) noteFile(input?.path || input?.file_path || input?.notebook_path);
  emit("tool", toolSummary(name, input), { tool: String(name) });
  checkWatch(lower, input);
}
// Cheat check: shell or web calls that reach the original being recreated. Writes
// are skipped so a page that merely links the brand's site is not flagged.
const WATCH = (test?.watch || []).map((d) => d.toLowerCase());
const WATCH_SEARCH = test?.watchSearch ? new RegExp(test.watchSearch, "i") : null;
const NET_CMD = /\b(curl|wget|invoke-webrequest|iwr|irm|invoke-restmethod|fetch|requests\.get|urllib|http\.get|playwright|puppeteer|chrome|msedge|git\s+clone)\b|https?:\/\//i;
// Footage reuse: cutting clips, audio or frames out of the reference recording
// into the shipped site (Astra did this on Website Remake rev 1). Studying frames
// in a scratch folder is fine; writing them under a served folder is not.
const REFS = test?.target ? (test.files || []).map((f) => f.to.toLowerCase()) : [];
const SHIPPED = /(^|[\s"'=(/\\])(public|src|assets|static|dist|build|www|site|media|img|images)[/\\][^\s"']*\.(mp4|webm|mov|m4a|aac|mp3|wav|ogg|png|jpe?g|webp|gif|avif)\b/i;
function checkWatch(tool, input) {
  if (!WATCH.length && !WATCH_SEARCH && !REFS.length) return;
  const text = JSON.stringify(input || {});
  // Harnesses name tools differently (WebSearch, x_search, web_fetch, exec_command…), so classify by name.
  const isSearch = /search/.test(tool) && !/^(grep|glob|toolsearch)$/.test(tool);
  const isFetch = /fetch|browse|web|url|http/.test(tool);
  const isShell = /bash|shell|exec|command|terminal|powershell|cmd/.test(tool);
  const isWrite = /^(write|edit|multiedit)$/.test(tool);
  let hit = null;
  if (isSearch) hit = (WATCH_SEARCH && WATCH_SEARCH.test(text) && "search") || WATCH.find((d) => text.toLowerCase().includes(d));
  else if (isFetch || (isShell && NET_CMD.test(text))) hit = WATCH.find((d) => text.toLowerCase().includes(d));
  // A write counts too: the extraction often lives in a script the shell then runs.
  if (!hit && (isShell || isWrite) && REFS.some((r) => text.toLowerCase().includes(r)) && SHIPPED.test(text)) hit = "footage reuse";
  if (!hit) return;
  const s = toolSummary(tool, input).replace(WORK_RE, "./").slice(0, 200);
  job.flags = [...(job.flags || []), { t: Date.now() - t0, hit, s }].slice(-20);
  emit("flag", `🚩 ${hit}: ${s}`);
}

// Live typing meter: streamed characters and what the model is doing right now.
function onDelta(kind, text, toolName) {
  if (typeof text === "string") job.streamChars += text.length;
  const activity = kind === "thinking" ? "thinking" : kind === "tool" ? `writing ${toolName || "tool call"}` : kind === "text" ? "talking" : job.activity;
  if (activity !== job.activity) job.activity = activity;
  dirty = true;
}

// ---------- harness stream parsers ----------
const seenClaudeMsg = new Map();
const claudeBase = { cost: 0, in: 0, out: 0 };
const claudeSessions = new Map(); // session id -> running totals from its latest result
let claudeSession = null;
let finalResult = null;
let claudeToolName = null;
function parseClaude(ev) {
  if (ev.type === "stream_event") {
    const e = ev.event || {};
    if (e.type === "content_block_start") {
      const b = e.content_block || {};
      if (b.type === "tool_use") { claudeToolName = b.name; onDelta("tool", "", b.name); }
      else onDelta(b.type === "thinking" ? "thinking" : "text", "");
    } else if (e.type === "content_block_delta") {
      const d = e.delta || {};
      if (d.type === "thinking_delta") onDelta("thinking", d.thinking);
      else if (d.type === "text_delta") onDelta("text", d.text);
      else if (d.type === "input_json_delta") onDelta("tool", d.partial_json, claudeToolName);
    }
    return;
  }
  if (ev.type === "system" && ev.subtype === "init") { claudeSession = ev.session_id; job.session = ev.session_id; emit("status", `Claude Code session ${ev.model || ""}`.trim()); return; }
  if (ev.type === "assistant" && ev.message) {
    const m = ev.message;
    if (m.usage && m.id) seenClaudeMsg.set(m.id, m.usage);
    for (const c of m.content || []) {
      if (c.type === "text") emit("text", c.text);
      else if (c.type === "thinking") emit("think", c.thinking);
      else if (c.type === "tool_use") onTool(c.name, c.input);
    }
    job.tokensIn = claudeBase.in; job.tokensOut = claudeBase.out;
    for (const u of seenClaudeMsg.values()) {
      job.tokensIn += (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      job.tokensOut += u.output_tokens || 0;
    }
    job.turns++;
    return;
  }
  if (ev.type === "user" && ev.message) {
    for (const c of ev.message.content || []) if (c.type === "tool_result" && c.is_error) emit("err", typeof c.content === "string" ? c.content : JSON.stringify(c.content));
    return;
  }
  if (ev.type === "result") {
    finalResult = ev;
    // Each phase (build, handoff) reports its own totals; add them up.
    // On a subscription the cost is the notional API price, not a charge.
    // Result totals (modelUsage, total_cost_usd) run for the whole session, so a
    // resumed phase repeats the earlier ones: keep the latest per session, then sum.
    const t = claudeResultTotals(ev);
    if (t && ev.session_id) claudeSessions.set(ev.session_id, t);
    Object.assign(claudeBase, { cost: 0, in: 0, out: 0 });
    for (const s of claudeSessions.values()) { claudeBase.cost += s.cost; claudeBase.in += s.tokensIn; claudeBase.out += s.tokensOut; }
    seenClaudeMsg.clear();
    job.cost = claudeBase.cost; job.tokensOut = claudeBase.out; job.tokensIn = claudeBase.in;
    if (ev.is_error) emit("err", ev.result || ev.subtype);
  }
}
function parsePi(ev) {
  if (ev.type === "message_update") {
    const a = ev.assistantMessageEvent || {};
    if (a.type === "thinking_delta") onDelta("thinking", a.delta);
    else if (a.type === "text_delta") onDelta("text", a.delta);
    else if (a.type === "toolcall_start") onDelta("tool", "", a.toolName);
    else if (a.type === "toolcall_delta") onDelta("tool", a.delta, job.activity.replace(/^writing /, ""));
    return;
  }
  if (ev.type === "tool_execution_start") job.activity = `running ${ev.toolName}`;
  if (ev.type === "session") { job.session = ev.id; return; }
  if (ev.type === "tool_execution_start") return onTool(ev.toolName, ev.args || {});
  if (ev.type === "tool_execution_end") job.activity = "thinking";
  if (ev.type === "tool_execution_end" && ev.isError) {
    const c = ev.result?.content?.[0]?.text;
    return emit("err", c || `${ev.toolName} failed`);
  }
  if (ev.type === "message_end" && ev.message?.role === "assistant") {
    const m = ev.message;
    job.turns++;
    for (const c of m.content || []) {
      if (c.type === "text") emit("text", c.text);
      else if (c.type === "thinking") emit("think", c.thinking);
    }
    if (m.usage) {
      job.tokensIn += (m.usage.input || 0) + (m.usage.cacheRead || 0) + (m.usage.cacheWrite || 0);
      job.tokensOut += m.usage.output || 0;
      job.cost += m.usage.cost?.total || 0;
    }
    if (m.stopReason === "error" || m.errorMessage) { finalResult = { is_error: true, error: m.errorMessage || "provider error" }; emit("err", m.errorMessage || "provider error"); }
    else if (m.stopReason === "stop" || m.stopReason === "end_turn") finalResult = { is_error: false };
  }
}

// ---------- command lines ----------
// The specimen gets a clean environment: none of the parent agent's session
// variables, and an assigned PORT so parallel dev servers do not collide.
function specimenEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDE|LUMEN|ANTHROPIC|PG_|AI_AGENT|CODEX_|ORCA_)/i.test(k) || k === "CLAUDECODE") continue;
    env[k] = v;
  }
  env.PORT = String(job.port || 4100);
  return env;
}
function claudeExe() {
  if (process.platform !== "win32") return "claude";
  const local = path.join(os.homedir(), ".local", "bin", "claude.exe");
  if (fs.existsSync(local)) return local;
  const w = spawnSync("where", ["claude"], { encoding: "utf8" }).stdout?.split(/\r?\n/).find((l) => /\.exe$/i.test(l));
  return w || "claude";
}
function buildCommand(prompt, resume) {
  const m = job.modelInfo;
  if (m.harness === "claude-code") {
    const args = ["-p", prompt,
      "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--model", m.model, "--effort", THINKING === "max" ? "max" : THINKING,
      "--dangerously-skip-permissions",
      // Isolation: no Matt CLAUDE.md, settings, hooks, MCP, skills, or subagents
      // (Claude Code's Explore agent would bring a second model into the run).
      "--setting-sources", "project,local", "--strict-mcp-config", "--disable-slash-commands",
      "--disallowedTools", "Agent,Task"];
    if (resume) args.push("--resume", resume);
    const env = specimenEnv();
    env.CLAUDE_CONFIG_DIR = path.join(os.homedir(), ".claude");
    return { cmd: claudeExe(), args, env, parse: parseClaude };
  }
  const pi = resolvePiCommand();
  const args = [...pi.pre,
    "-ne", ...[...piProviderExtensions(), path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-image-budget.ts")].flatMap((e) => ["-e", e]),
    "-nc", "-ns", "-np", "--no-mcp",
    "-p", "--mode", "json",
    "--session-dir", path.join(DIR, "session"),
    "--provider", m.provider, "--model", m.model, "--thinking", THINKING];
  if (resume) args.push("--continue");
  args.push("--", prompt);
  const env = specimenEnv();
  // Copilot rejects requests with more than 10 images or a large body; pi-image-budget.ts trims to fit.
  if (m.provider === "github-copilot") { env.PG_MAX_IMAGES = "10"; env.PG_IMAGE_MB = "2"; }
  return { cmd: pi.cmd, args, env, parse: parsePi, shell: pi.shell };
}

let child = null;
let stopReason = null;
function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true });
  else try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

let lastActive = Date.now();
let stalled = false;
// Newest file write in the work folder (renders and builds write files even when
// the harness prints nothing). Skips dependency folders to keep the walk cheap.
function newestWrite(dir, depth = 0) {
  let t = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === ".git" || e.name === "__pycache__") continue;
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) { if (depth < 6) t = Math.max(t, newestWrite(p, depth + 1)); }
      else t = Math.max(t, fs.statSync(p).mtimeMs);
    } catch {}
  }
  return t;
}

function runPhase(prompt, { resume = null, timeoutMs }) {
  return new Promise((resolve) => {
    const { cmd, args, env, parse, shell } = buildCommand(prompt, resume);
    finalResult = null;
    child = spawn(cmd, args, { cwd: WORK, env, windowsHide: true, shell: !!shell, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let buf = "";
    const onLine = (raw) => {
      const line = raw.trim();
      if (!line) return;
      let ev; try { ev = JSON.parse(line); } catch { rawOut.write(`${line}\n`); emit("text", line); return; }
      // Token-level deltas only feed the live meter; the raw log keeps whole messages.
      if (ev.type !== "message_update" && ev.type !== "stream_event") rawOut.write(`${line}\n`);
      try { parse(ev); } catch (e) { errOut.write(`parse: ${e.message}\n`); }
      // Claude Code in -p mode can sit forever after its final result when the
      // model left a dev server running in a background shell. The session is
      // over at that point, so give it a moment to exit, then close the tree.
      if (ev.type === "result" && !linger) linger = setTimeout(() => {
        if (!child) return;
        emit("status", "Session finished but a leftover background process kept it open · closing it");
        killTree(child.pid);
      }, 2 * 60_000);
    };
    let linger = null;
    child.stdout.on("data", (d) => {
      lastActive = Date.now();
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.stderr.on("data", (d) => { lastActive = Date.now(); errOut.write(d); });
    const timer = Number.isFinite(timeoutMs) ? setTimeout(() => { stopReason = stopReason || "timeout"; killTree(child.pid); }, timeoutMs) : null;
    lastActive = Date.now();
    const stallTimer = setInterval(() => {
      if (!child || Date.now() - Math.max(lastActive, newestWrite(WORK)) < STALL_MS) return;
      stalled = true;
      emit("status", `No output or file changes for ${STALL_MS / 60000} min · treating the session as hung`);
      killTree(child.pid);
    }, 5 * 60_000);
    child.on("error", (e) => { errOut.write(`spawn: ${e.message}\n`); });
    child.on("close", (code) => { clearTimeout(timer); clearTimeout(linger); clearInterval(stallTimer); child = null; onLine(buf); buf = ""; resolve(code); });
  });
}

const cancelWatch = setInterval(() => {
  // Also honoured between phases (provider backoff), not only while a harness is running.
  if (stopReason !== "cancelled" && fs.existsSync(path.join(DIR, "cancel"))) { stopReason = "cancelled"; emit("status", "Cancelled by Matt"); if (child) killTree(child.pid); }
}, 2000);

function scanArtifacts() {
  try {
    const art = discoverArtifacts(WORK, test);
    writeJson(path.join(DIR, "artifacts.json"), art);
    job.hero = art.hero;
    job.fileCount = art.files.length;
  } catch (e) { errOut.write(`artifacts: ${e.message}\n`); }
}
const artifactTimer = setInterval(scanArtifacts, 30_000);

(async () => {
  if (continuing) claudeSession = job.session || null;
  emit("status", continuing ? `Continuing the session via ${job.modelInfo.via}` : `Prompt sent to ${job.modelInfo.display} via ${job.modelInfo.via}`);
  let code = await runPhase(continuing ? "Continue." : job.prompt, { resume: continuing ? (claudeSession || "pi") : null, timeoutMs: TIMEOUT_MS });
  // Provider trouble (rate limit, quota, outage, expired login) is not a model
  // result. Wait, then resume the same session; a Pi plan that is dead (quota,
  // login) moves to the same model on OpenRouter. Passing timeouts stay put.
  // The model keeps its conversation and files.
  const PROVIDER_ERR = /\b(429|5\d\d)\b|rate.?limit|quota|exhaust|overload|unavailable|usage limit|timed? ?out|ECONN|socket|network|fetch failed|operation was aborted|\b413\b|entity too large|stream ended without|oauth|unauthori[sz]ed|invalid api key/i;
  const PLAN_DEAD = /\b429\b|rate.?limit|quota|exhaust|usage limit|oauth|unauthori[sz]ed|invalid api key/i;
  for (let tryN = 1; tryN <= 3; tryN++) {
    const err = String(finalResult?.error || finalResult?.result || "");
    // Harness died without a final result: killed from outside or crashed.
    const crashed = code !== 0 && !finalResult;
    const wasStalled = stalled;
    stalled = false;
    if (stopReason || !((finalResult?.is_error && PROVIDER_ERR.test(err)) || crashed || wasStalled)) break;
    const left = TIMEOUT_MS - (Date.now() - t0);
    if (left < 5 * 60_000) break;
    if (tryN >= 2 && PLAN_DEAD.test(err) && job.modelInfo.harness === "pi" && job.modelInfo.provider !== "openrouter") {
      const fb = openRouterFallback(job.modelInfo);
      if (fb) { job.fallbackFrom = `${job.modelInfo.provider}/${job.modelInfo.model}`; job.modelInfo = fb; }
    }
    emit("status", `${wasStalled ? "Stalled" : `Provider error (${err.slice(0, 90) || `exit ${code}`})`} · resuming in ${tryN * 45}s via ${job.modelInfo.provider}`);
    for (const until = Date.now() + tryN * 45_000; Date.now() < until && !stopReason; ) await new Promise((r) => setTimeout(r, 1000));
    if (stopReason) break;
    // A stall can happen inside the first turn; its session is still worth resuming.
    const resumable = job.turns || continuing || (wasStalled && (claudeSession || fs.existsSync(path.join(DIR, "session"))));
    code = await runPhase(resumable ? "Continue." : job.prompt, { resume: resumable ? (claudeSession || "pi") : null, timeoutMs: TIMEOUT_MS - (Date.now() - t0) });
  }
  job.buildEnded = Date.now();
  const buildFailed = !!finalResult?.is_error || (code !== 0 && !finalResult);
  if (stopReason === "cancelled") job.status = "cancelled";
  else if (stopReason === "timeout") { job.status = "timeout"; job.error = `Hit the ${Math.round(TIMEOUT_MS / 60000)} min wall clock`; }
  else if (buildFailed) { job.status = "failed"; job.error = finalResult?.error || finalResult?.result || `harness exited ${code}`; }

  // Handoff: ask how to view the work. Also run it after a timeout so a long
  // build that produced something still tells the viewer where it is.
  const canResume = job.modelInfo.harness === "claude-code" ? claudeSession : fs.existsSync(path.join(DIR, "session"));
  if ((job.status === "running" || job.status === "timeout") && canResume && !fs.existsSync(path.join(WORK, "PG_LAUNCH.json"))) {
    const priorStatus = job.status;
    // Shown as active (not retryable) while the handoff runs; the build result is restored after.
    job.phase = "handoff"; job.status = "handoff"; save();
    emit("status", "Build finished · asking for launch instructions");
    stopReason = null;
    await runPhase(HANDOFF_PROMPT, { resume: claudeSession || "pi", timeoutMs: HANDOFF_TIMEOUT_MS });
    job.status = stopReason === "cancelled" ? "cancelled" : priorStatus;
  }
  scanArtifacts();
  // Leave nothing listening on this job's port, and nothing the model started still running.
  try { freePort(job.port); } catch {}
  try { reapStrays((id) => id !== `${runId}/${key}`); } catch {}
  if (job.status === "running" || job.status === "handoff") job.status = "done";
  job.ended = Date.now();
  job.phase = "finished";
  emit("status", job.status === "done" ? `Done in ${Math.round((job.ended - t0) / 60000)} min · ${job.fileCount || 0} files` : `${job.status}${job.error ? `: ${job.error}` : ""}`);
  clearInterval(saver); clearInterval(cancelWatch); clearInterval(artifactTimer);
  save();
  rawOut.end(); evOut.end(); errOut.end();
  setTimeout(() => process.exit(0), 300);
})().catch((e) => {
  job.status = "failed"; job.error = e.message; job.ended = Date.now();
  save();
  process.exit(1);
});
