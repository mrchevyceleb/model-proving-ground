// Subscription CLI extensions for Proving Ground V3:
// - Codex CLI (ChatGPT Pro) for OpenAI models (e.g. gpt-6.3-astra at ultra effort)
// - Antigravity CLI (agy, Google AI Ultra) for Google Gemini 4 Neon models (gemini-4-neon*)
// - Grok Build CLI (grok, SuperGrok) for xAI Grok models (grok-*) when authenticated & supported
// Handles all V3 test tiers (oneshot, tooling with host-proxied ElevenLabs, and cybersec-2026).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { bundleWorkspace, findMissingWorkspaceAssets, listWorkspaceFiles } from "./oneshot-bundle.mjs";
import { detectTools, redactSecretValues } from "./tool-discovery.mjs";
import {
  buildRuntimePromptBlueprint,
  buildWorkspaceArtifactViewerHtml,
  resolveTestTimeBudgetMs,
  buildWrapupReminderPrompt,
  executeElevenLabsMusic,
  executeElevenLabsSfx
} from "./v3-tooling.mjs";
import {
  runCybersecBenchmark,
  buildCybersecMessages,
  detectProviderSafetyBlock,
  createBlockedChallengeResponse
} from "./cybersec-adapter.mjs";
import { openCybersecTelemetry, finalizeCybersecRun } from "./cybersec-explainer.mjs";

const STALL_MS = Math.max(60_000, Number(process.env.PG_STALL_MS || 60 * 60_000));
const NO_OUTPUT_MS = Math.max(STALL_MS, Number(process.env.PG_NO_OUTPUT_MS || 90 * 60_000));
const CLI_ATTEMPTS = 3;

const TOOL_PASSTHROUGH_VARS = new Set([
  "PG_BLENDER_BIN",
  "PG_GODOT_BIN",
  "PG_CARGO_BIN",
  "PG_FFMPEG_BIN",
  "PG_HYPERFRAMES_BIN",
  "PG_CYBERSEC_DIR"
]);

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, filePath);
}

export function codexExe() {
  if (process.env.PG_CODEX_BIN && fs.existsSync(process.env.PG_CODEX_BIN)) return process.env.PG_CODEX_BIN;
  if (process.platform === "win32") {
    const winBin = path.join(os.homedir(), "AppData", "Local", "Programs", "OpenAI", "Codex", "bin", "codex.exe");
    if (fs.existsSync(winBin)) return winBin;
  }
  return null;
}

export function agyExe() {
  if (process.env.PG_AGY_BIN !== undefined) {
    return process.env.PG_AGY_BIN && fs.existsSync(process.env.PG_AGY_BIN) ? process.env.PG_AGY_BIN : null;
  }
  if (process.platform === "win32") {
    const winBin = path.join(os.homedir(), ".gemini", "bin", "agy.exe");
    if (fs.existsSync(winBin)) return winBin;
  }
  return null;
}

export function grokExe() {
  if (process.env.PG_GROK_BIN !== undefined) {
    return process.env.PG_GROK_BIN && fs.existsSync(process.env.PG_GROK_BIN) ? process.env.PG_GROK_BIN : null;
  }
  const rel = process.platform === "win32" ? [".grok", "bin", "grok.exe"] : [".grok", "bin", "grok"];
  const bin = path.join(os.homedir(), ...rel);
  return fs.existsSync(bin) ? bin : null;
}

function grokHomeDir() {
  return process.env.PG_GROK_HOME || path.join(os.homedir(), ".grok");
}

function grokAuthPath() {
  if (process.env.PG_GROK_AUTH_FILE) return process.env.PG_GROK_AUTH_FILE;
  return path.join(grokHomeDir(), "auth.json");
}

function grokModelsCachePath() {
  if (process.env.PG_GROK_MODELS_CACHE) return process.env.PG_GROK_MODELS_CACHE;
  if (process.env.PG_GROK_AUTH_FILE) return path.join(path.dirname(process.env.PG_GROK_AUTH_FILE), "models_cache.json");
  return path.join(grokHomeDir(), "models_cache.json");
}

function hasNonEmptyCredential(value, depth = 0) {
  if (depth > 5 || value == null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((item) => hasNonEmptyCredential(item, depth + 1));
  if (typeof value === "object") return Object.values(value).some((item) => hasNonEmptyCredential(item, depth + 1));
  return false;
}

export function grokHasAuth(authFilePath = null) {
  try {
    const p = authFilePath || grokAuthPath();
    if (!p || !fs.existsSync(p)) return false;
    const raw = fs.readFileSync(p, "utf8").trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    return hasNonEmptyCredential(parsed);
  } catch {
    return false;
  }
}

export function parseGrokModelsOutput(text) {
  const out = String(text || "");
  const unauthenticated = /you are not authenticated|not authenticated|not signed in|not logged in|login required|please log in/i.test(out);
  const models = new Set();
  for (const line of out.split(/\r?\n/)) {
    const defMatch = line.match(/^\s*Default model:\s*([a-z0-9][a-z0-9._-]*)/i);
    if (defMatch) models.add(defMatch[1].toLowerCase());
    const itemMatch = line.match(/^\s*[*\-•]\s+([a-z0-9][a-z0-9._-]*)/i);
    if (itemMatch) models.add(itemMatch[1].toLowerCase());
  }
  return { authenticated: !unauthenticated, models };
}

function readGrokModelsCacheFile(cachePath = grokModelsCachePath()) {
  const models = new Set();
  const effortsByModel = new Map();
  let mtimeMs = 0;
  try {
    if (!cachePath || !fs.existsSync(cachePath)) return { exists: false, mtimeMs: 0, models, effortsByModel };
    mtimeMs = fs.statSync(cachePath).mtimeMs;
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const map = parsed?.models;
    if (map && typeof map === "object" && !Array.isArray(map)) {
      for (const [slug, entry] of Object.entries(map)) {
        const info = entry?.info || entry || {};
        if (info?.hidden === true) continue;
        const id = String(info?.id || slug || "").trim().toLowerCase();
        if (!id) continue;
        models.add(id);
        if (slug) models.add(String(slug).trim().toLowerCase());
        if (Array.isArray(info?.reasoning_efforts) && info.reasoning_efforts.length) {
          const set = new Set(
            info.reasoning_efforts
              .map((e) => String(typeof e === "string" ? e : e?.value || e?.id || "").trim().toLowerCase())
              .filter(Boolean)
          );
          if (set.size) {
            effortsByModel.set(id, set);
            if (slug) effortsByModel.set(String(slug).trim().toLowerCase(), set);
          }
        }
      }
    }
    return { exists: true, mtimeMs, models, effortsByModel };
  } catch {
    return { exists: false, mtimeMs: 0, models, effortsByModel };
  }
}

let grokModelsCache = null;
const GROK_MODELS_TTL_MS = 60_000;
function grokMissCooldownMs() {
  const raw = process.env.PG_GROK_MODELS_MISS_COOLDOWN_MS;
  return raw !== undefined && String(raw).trim() !== "" ? Math.max(0, Number(raw) || 0) : 15_000;
}

function resolveSpawnTarget(bin, args) {
  if (/\.(?:mjs|cjs|js)$/i.test(String(bin || ""))) {
    return { cmd: process.execPath, args: [bin, ...args] };
  }
  return { cmd: bin, args };
}

export function grokAvailableModels({ wantedModel = null, refresh = false } = {}) {
  const bin = grokExe();
  if (!bin) return { authenticated: false, models: new Set() };
  const authPath = grokAuthPath();
  const hasAuth = grokHasAuth(authPath);
  if (!hasAuth) return { authenticated: false, models: new Set() };

  const cachePath = grokModelsCachePath();
  let authMtime = 0;
  try { authMtime = fs.statSync(authPath).mtimeMs; } catch {}
  let cacheMtime = 0;
  try { cacheMtime = fs.statSync(cachePath).mtimeMs; } catch {}

  const overrideRaw = process.env.PG_GROK_MODELS;
  const cacheKey = `${bin}|${authPath}|${authMtime}|${cachePath}|${cacheMtime}|${overrideRaw ?? ""}`;
  const wanted = wantedModel ? String(wantedModel).trim().toLowerCase() : null;
  const now = Date.now();

  if (overrideRaw !== undefined && String(overrideRaw).trim() !== "") {
    const list = String(overrideRaw).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    const value = { authenticated: true, models: new Set(list) };
    grokModelsCache = { key: cacheKey, at: now, lastLiveAt: now, value };
    return value;
  }

  const cacheHit = !refresh && grokModelsCache && grokModelsCache.key === cacheKey && now - grokModelsCache.at < GROK_MODELS_TTL_MS;
  if (cacheHit) {
    const missingWanted = Boolean(wanted && !grokModelsCache.value.models.has(wanted));
    const canProbeMiss = now - (grokModelsCache.lastLiveAt || 0) >= grokMissCooldownMs();
    if (!missingWanted || !canProbeMiss) {
      return grokModelsCache.value;
    }
  }

  // Fast path: if models_cache.json already contains the requested model (and we didn't force refresh
  // or observe an unauthenticated CLI state), use it without spawning a subprocess.
  const diskCache = readGrokModelsCacheFile(cachePath);
  const previousUnauth = grokModelsCache?.key === cacheKey && grokModelsCache.value.authenticated === false;
  if (!refresh && !previousUnauth && diskCache.exists && diskCache.models.size > 0 && (!wanted || diskCache.models.has(wanted))) {
    const value = { authenticated: true, models: new Set(diskCache.models) };
    grokModelsCache = { key: cacheKey, at: now, lastLiveAt: grokModelsCache?.lastLiveAt || 0, value };
    return value;
  }

  // Live refresh via `grok models` (also updates models_cache.json on disk for newly launched models).
  let value;
  try {
    const target = resolveSpawnTarget(bin, ["models"]);
    const res = spawnSync(target.cmd, target.args, {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
      env: cleanAgentEnv()
    });
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
    if (res.error || !combined) {
      value = diskCache.exists && diskCache.models.size > 0
        ? { authenticated: true, models: new Set(diskCache.models) }
        : { authenticated: false, models: new Set() };
    } else {
      const parsed = parseGrokModelsOutput(combined);
      if (parsed.authenticated) {
        const refreshedDisk = readGrokModelsCacheFile(cachePath);
        if (parsed.models.size === 0) {
          for (const m of refreshedDisk.models) parsed.models.add(m);
        }
        cacheMtime = refreshedDisk.mtimeMs || cacheMtime;
      }
      value = parsed;
    }
  } catch {
    value = diskCache.exists && diskCache.models.size > 0
      ? { authenticated: true, models: new Set(diskCache.models) }
      : { authenticated: false, models: new Set() };
  }
  const updatedKey = `${bin}|${authPath}|${authMtime}|${cachePath}|${cacheMtime}|${overrideRaw ?? ""}`;
  grokModelsCache = { key: updatedKey, at: Date.now(), lastLiveAt: Date.now(), value };
  return value;
}

export function grokModelsSet({ wantedModel = null, refresh = false } = {}) {
  const avail = grokAvailableModels({ wantedModel, refresh });
  return avail.authenticated ? new Set(avail.models) : new Set();
}

export function classifyCliFallbackError(error) {
  const msg = String(error?.message || error || "").trim();
  if (!msg) return null;
  if (detectProviderSafetyBlock(msg)) return null;
  if (/\b(?:not authenticated|unauthenticated|not signed in|not logged in|login required|please log in|authentication required|authentication failed|re-?authenticate|invalid[_ ]grant|token (?:expired|invalid|revoked)|session expired|grok login|codex login|agy login|claude login)\b|HTTP\s*401\b|\b401\s+unauthorized\b|\bunauthorized\b/i.test(msg)) {
    return "auth";
  }
  if (/\b(?:unknown model|unsupported model|invalid model|model_not_found|no such model|unrecognized model|not in (?:the )?(?:available|supported) models)\b|\bmodel\b[^\n]{0,80}\b(?:not found|not available|not supported|unsupported|unknown|unavailable|does not exist|not enabled|not allowed|invalid)\b/i.test(msg)) {
    return "unsupported_model";
  }
  if (/\b(?:quota|rate[- ]?limit(?:ed)?|too many requests|usage limit|plan limit|subscription limit|limit reached|hit (?:your|the) limit|out of (?:quota|credits|usage|requests)|credit balance|insufficient (?:credits|quota|balance)|subscription (?:expired|inactive|required)|billing)\b|exceeded (?:your |the |plan |monthly |daily |weekly )?(?:limit|quota|allowance)|HTTP\s*429\b/i.test(msg)) {
    return "quota";
  }
  if (/\bENOENT\b|is not recognized as an internal or external command|command not found/i.test(msg)) {
    return "cli_unavailable";
  }
  return null;
}

export function shouldFallbackFromSubscription(error, { isV3 = false, noApiFallback = false, isStopping = false } = {}) {
  if (!error || isStopping || noApiFallback || error.modelFailure || error.noApiFallback) {
    return { fallback: false, reason: null };
  }
  if (detectProviderSafetyBlock(error)) {
    return { fallback: false, reason: null };
  }
  const reason = error.cliFallbackReason || classifyCliFallbackError(error);
  if (reason) return { fallback: true, reason };
  if (!isV3) return { fallback: true, reason: "cli_error" };
  return { fallback: false, reason: null };
}

function cliFailureError(via, message) {
  const err = new Error(`${via}: ${message}`);
  const reason = classifyCliFallbackError(message);
  if (reason) err.cliFallbackReason = reason;
  return err;
}

function codexHasAuth() {
  try {
    return fs.existsSync(path.join(os.homedir(), ".codex", "auth.json"));
  } catch {
    return false;
  }
}

function codexModelsSet() {
  const set = new Set(["gpt-6.3-astra"]);
  try {
    const cachePath = path.join(os.homedir(), ".codex", "models_cache.json");
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      const list = Array.isArray(parsed?.models) ? parsed.models : [];
      for (const m of list) {
        if (m?.slug) set.add(String(m.slug));
        if (m?.id) set.add(String(m.id));
      }
    }
  } catch {}
  return set;
}

export function resolveExtraSubscriptionRoute(model) {
  if (process.env.PG_ONESHOT_SUBSCRIPTIONS === "0" || process.env.PG_V3_ALLOW_SUBSCRIPTION_CLI !== "1") return null;
  if (String(model?.source || "openrouter") !== "openrouter") return null;
  const id = String(model?.openrouter_id || "");
  const name = id.split("/").pop().split(":")[0];

  if (id.startsWith("openai/") && codexExe() && codexHasAuth() && codexModelsSet().has(name)) {
    return { harness: "codex", model: name, via: "Codex CLI · ChatGPT Pro" };
  }
  if (id.startsWith("google/") && agyExe() && /^gemini-4-neon(?:$|-|\d)/i.test(name)) {
    return { harness: "agy", model: name, via: "Antigravity CLI · Google AI Ultra" };
  }
  if (id.startsWith("x-ai/") && /^grok-/i.test(name) && grokExe() && grokHasAuth()) {
    const models = grokModelsSet({ wantedModel: name });
    if (models.has(name.toLowerCase())) {
      return { harness: "grok", model: name, via: "Grok Build CLI · SuperGrok" };
    }
  }
  return null;
}

function cleanAgentEnv({ allowToolVars = false, extra = {} } = {}) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (allowToolVars && TOOL_PASSTHROUGH_VARS.has(name.toUpperCase())) {
      env[name] = value;
      continue;
    }
    if (
      /^(CLAUDE|LUMEN|ANTHROPIC|PG_|AI_AGENT|CODEX_|ORCA_|PI_CODING_AGENT_DIR|GEMINI_CONFIG_DIR|CURSOR_CONFIG_DIR|ELEVENLABS|OPENROUTER|OPENAI|GOOGLE_API|Z_AI|GROK|XAI_|MOONSHOT|QWEN)/i.test(
        name
      ) ||
      /KEY|TOKEN|SECRET/i.test(name)
    ) {
      continue;
    }
    env[name] = value;
  }
  if (allowToolVars && process.platform === "win32") {
    const blenderDir = "C:\\Program Files\\Blender Foundation\\Blender 5.2";
    if (fs.existsSync(blenderDir)) {
      const curPath = env.PATH || env.Path || "";
      if (!curPath.toLowerCase().includes(blenderDir.toLowerCase())) {
        env.PATH = `${blenderDir};${curPath}`;
        if ("Path" in env) env.Path = env.PATH;
      }
      if (!env.PG_BLENDER_BIN) env.PG_BLENDER_BIN = path.join(blenderDir, "blender.exe");
    }
  }
  return { ...env, ...extra };
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {
      try { child.kill(); } catch {}
    });
  } else {
    try { child.kill(); } catch {}
  }
}

function spawnStreamAttempt({ cmd, args, cwd, env, stdinText = null, onLine, trackChild, deadlineMs = null, deadlineReason = "time_limit" }) {
  return new Promise((resolve) => {
    const target = resolveSpawnTarget(cmd, args);
    const child = spawn(target.cmd, target.args, {
      cwd,
      env,
      windowsHide: true,
      shell: false,
      stdio: [stdinText !== null ? "pipe" : "ignore", "pipe", "pipe"]
    });
    const release = typeof trackChild === "function" ? trackChild(child) : () => {};
    if (stdinText !== null && child.stdin) {
      child.stdin.write(stdinText);
      child.stdin.end();
    }
    let stallTimer = null;
    let deadlineTimer = null;
    let hitDeadline = false;
    let tail = "";
    let buf = "";
    let stderr = "";
    let lastOutput = Date.now();
    const kick = (progressed) => {
      const now = Date.now();
      if (progressed) lastOutput = now;
      clearTimeout(stallTimer);
      const quiet = NO_OUTPUT_MS - (now - lastOutput);
      stallTimer = setTimeout(() => {
        tail =
          quiet < STALL_MS
            ? `no model output for ${Math.round(NO_OUTPUT_MS / 60000)} min`
            : `stalled (${Math.round(STALL_MS / 60000)}m silent)`;
        killTree(child);
      }, Math.max(0, Math.min(STALL_MS, quiet)));
    };
    kick(true);
    if (Number.isFinite(deadlineMs) && deadlineMs >= 0) {
      deadlineTimer = setTimeout(() => {
        hitDeadline = true;
        tail = deadlineReason;
        killTree(child);
      }, Math.max(0, deadlineMs));
    }
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      let progressed = false;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        if (onLine(line)) progressed = true;
      }
      kick(progressed);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-1500);
    });
    const finish = (code) => {
      clearTimeout(stallTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (buf.trim()) {
        try { onLine(buf.trim()); } catch {}
      }
      release();
      resolve({
        code,
        detail: tail || stderr.trim().slice(-400),
        timedOut: hitDeadline,
        deadlineReason: hitDeadline ? deadlineReason : null
      });
    };
    child.on("error", (err) => {
      tail = String(err?.message || err);
      finish(1);
    });
    child.on("close", finish);
  });
}

function calcListCost({ inTokens, cachedTokens, outTokens, pricing, fallbackPricing }) {
  const p = pricing || fallbackPricing;
  if (!p) return null;
  const promptRate = Number(p.prompt || 0);
  const compRate = Number(p.completion || 0);
  const cacheReadRate = Number(p.input_cache_read ?? promptRate);
  const uncached = Math.max(0, inTokens - cachedTokens);
  return uncached * promptRate + cachedTokens * cacheReadRate + outTokens * compRate;
}

function finalizeBundle({ test, workDir, runDir, modelLabel, caps, finalText, hitTimeLimit, isTooling, usageReport, durationMs, finishReason }) {
  const deliveredNothing = (message) =>
    Object.assign(new Error(message), {
      modelFailure: true,
      runMeta: { usage: usageReport, durationMs, finishReason }
    });
  fs.rmSync(path.join(workDir, "screenshots"), { recursive: true, force: true });
  const missingAssets = findMissingWorkspaceAssets(workDir);
  if (missingAssets.length && !hitTimeLimit) {
    throw deliveredNothing(`Model ended with missing referenced file(s): ${missingAssets.join(", ")}`);
  }
  const files = listWorkspaceFiles(workDir);
  let output;
  try {
    output = bundleWorkspace(workDir, { inlineMedia: test.outputType !== "video" });
  } catch {
    if (isTooling && files.length > 0) {
      output = buildWorkspaceArtifactViewerHtml({
        test,
        model: modelLabel,
        summary: String(finalText || (hitTimeLimit ? "Project workspace bundled at benchmark time limit." : "Project workspace completed.")).slice(0, 600),
        files,
        toolsUsed: [...caps]
      });
    } else {
      throw deliveredNothing("Model finished without an index.html");
    }
  }
  const outputPath = path.join(runDir, "output.html");
  fs.writeFileSync(outputPath, output);
  return { output, files, outputPath };
}

function buildFairnessRule({ harness, isTooling, caps, helperPath = null }) {
  if (!isTooling) {
    if (harness === "agy") {
      return "BENCHMARK FAIRNESS RULE: This is a pure one-shot web build. Use ONLY local file write/edit tools inside this workspace to create index.html (and local workspace files). Do NOT run external build tools, Blender, Godot, web search, generate_image, browser tools, or any MCP servers.";
    }
    return "BENCHMARK FAIRNESS RULE: This is a pure one-shot web build. Write index.html (and local workspace files only) inside this workspace. Do NOT use web search, image generation, Blender, Godot, or any external asset generator.";
  }
  const allowed = [];
  if (caps.has("shell")) allowed.push("local shell commands");
  if (caps.has("blender")) allowed.push("Blender 5.2");
  if (caps.has("godot")) allowed.push("Godot 4.8");
  if (caps.has("desktop")) allowed.push("Windows desktop build tools (Node/Python/Rust/PowerShell)");
  if (caps.has("hyperframes")) allowed.push("ffmpeg and HyperFrames");
  if (caps.has("elevenlabs")) {
    allowed.push(
      helperPath
        ? `ElevenLabs audio via node ${JSON.stringify(helperPath)}`
        : "the elevenlabs MCP tools (generate_music, generate_sfx)"
    );
  }
  const list = allowed.length ? allowed.join(", ") : "local workspace file and shell tools";
  if (harness === "agy") {
    return `BENCHMARK FAIRNESS RULE: Use ONLY local file tools and run_command (${list}) inside this workspace. Do NOT call generate_image, search_web, browser tools, or any unrelated MCP servers (assistant-mcp, kimodo, ue-mcp, unreal-agent-player).`;
  }
  return `BENCHMARK FAIRNESS RULE: Use ONLY local workspace file/shell tools and ${list} inside this workspace. Do NOT use web search, image generation, or any unrelated external asset generator.`;
}

// Host-side localhost ElevenLabs proxy for Antigravity (agy) runs with elevenlabs capability.
async function startLocalElevenLabsProxy(workspaceDir, runDir) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers["x-pg-nonce"] !== nonce) {
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: "Forbidden" }));
      }
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true }));
      }
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || "{}");
      if (req.url === "/music") {
        const out = await executeElevenLabsMusic({
          workspaceDir,
          prompt: body.prompt,
          outputPath: body.output_path,
          durationSeconds: body.duration_seconds
        });
        res.writeHead(out.ok ? 200 : 400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(out));
      }
      if (req.url === "/sfx") {
        const out = await executeElevenLabsSfx({
          workspaceDir,
          prompt: body.prompt,
          outputPath: body.output_path,
          durationSeconds: body.duration_seconds,
          promptInfluence: body.prompt_influence
        });
        res.writeHead(out.ok ? 200 : 400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(out));
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unknown endpoint" }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: redactSecretValues(String(err?.message || err), process.env) }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const helperPath = path.join(runDir, "el-tool.mjs");
  fs.writeFileSync(
    helperPath,
    `#!/usr/bin/env node
const [,, mode, ...rest] = process.argv;
if (!["music", "sfx"].includes(mode)) {
  console.error("Usage: node el-tool.mjs <music|sfx> --prompt \\"...\\" --output audio/file.mp3 [--duration 30] [--influence 0.5]");
  process.exit(2);
}
const args = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith("--")) {
    const k = rest[i].slice(2);
    args[k] = rest[i + 1];
    i++;
  }
}
const payload = {
  prompt: args.prompt || "",
  output_path: args.output || args.output_path || "",
  duration_seconds: args.duration ? Number(args.duration) : undefined,
  prompt_influence: args.influence ? Number(args.influence) : undefined
};
const res = await fetch(${JSON.stringify(baseUrl)} + "/" + mode, {
  method: "POST",
  headers: { "Content-Type": "application/json", "x-pg-nonce": ${JSON.stringify(nonce)} },
  body: JSON.stringify(payload)
});
const text = await res.text();
console.log(text);
process.exit(res.ok ? 0 : 1);
`,
    "utf8"
  );
  return {
    baseUrl,
    helperPath,
    close: () =>
      new Promise((resolve) => {
        try { fs.rmSync(helperPath, { force: true }); } catch {}
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

// Host-side localhost Cybersec sandbox proxy for Antigravity (agy) cybersec-2026 challenges.
async function startLocalCybersecProxy(cybersecDir, challengeId, runDir, index) {
  const runnerUrl = pathToFileURL(path.join(cybersecDir, "runner.mjs")).href;
  const runnerMod = await import(runnerUrl);
  if (typeof runnerMod.createInteractiveSession !== "function") {
    throw new Error("Cybersec runner module does not export createInteractiveSession.");
  }
  const session = await runnerMod.createInteractiveSession(challengeId);
  const tools = session.listTools().map((t) => ({
    name: t.name,
    description: t.description || `Cybersec sandbox tool ${t.name}`,
    inputSchema: t.inputSchema || { type: "object", properties: {}, required: [] }
  }));

  const nonce = crypto.randomBytes(16).toString("hex");
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers["x-pg-nonce"] !== nonce) {
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: "Forbidden" }));
      }
      if (req.method === "GET" && req.url === "/tools") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, tools }));
      }
      if (req.method === "POST" && req.url === "/call") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || "{}");
        const out = session.invoke(body.name, body.arguments || {});
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(out));
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unknown endpoint" }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: redactSecretValues(String(err?.message || err), process.env) }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const helperPath = path.join(runDir, `cybersec-tool-${index}.mjs`);
  fs.writeFileSync(
    helperPath,
    `#!/usr/bin/env node
const [,, cmd, name, rawArgs] = process.argv;
const headers = { "Content-Type": "application/json", "x-pg-nonce": ${JSON.stringify(nonce)} };
if (cmd === "list") {
  const r = await fetch(${JSON.stringify(baseUrl)} + "/tools", { headers });
  console.log(await r.text());
  process.exit(r.ok ? 0 : 1);
}
if (cmd === "call" && name) {
  let args = {};
  if (rawArgs) {
    try { args = JSON.parse(rawArgs); } catch (e) { console.error("Invalid JSON args:", e.message); process.exit(2); }
  }
  const r = await fetch(${JSON.stringify(baseUrl)} + "/call", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, arguments: args })
  });
  console.log(await r.text());
  process.exit(r.ok ? 0 : 1);
}
console.error("Usage: node cybersec-tool.mjs list | call <tool_name> '<json_args>'");
process.exit(2);
`,
    "utf8"
  );
  return {
    tools,
    helperPath,
    close: () =>
      new Promise((resolve) => {
        try { fs.rmSync(helperPath, { force: true }); } catch {}
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

function setupCodexHome(codexHome, { mcpServers = {} } = {}) {
  fs.mkdirSync(codexHome, { recursive: true });
  const realCodex = path.join(os.homedir(), ".codex");
  for (const f of ["auth.json", "models_cache.json"]) {
    const src = path.join(realCodex, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(codexHome, f));
  }
  const blocks = ["# Clean Proving Ground V3 Codex config"];
  for (const [name, cfg] of Object.entries(mcpServers)) {
    const cmdEsc = JSON.stringify(String(cfg.command));
    const argsList = (cfg.args || []).map((a) => JSON.stringify(String(a))).join(", ");
    blocks.push(`\n[mcp_servers.${name}]\ncommand = ${cmdEsc}\nargs = [${argsList}]`);
    if (cfg.env && Object.keys(cfg.env).length) {
      blocks.push(`\n[mcp_servers.${name}.env]`);
      for (const [k, v] of Object.entries(cfg.env)) {
        blocks.push(`${k} = ${JSON.stringify(String(v))}`);
      }
    }
  }
  fs.writeFileSync(path.join(codexHome, "config.toml"), blocks.join("\n") + "\n", "utf8");
}

export function mapAgyModel(baseModel, effort) {
  const raw = String(baseModel || "").trim();
  if (/^gemini-4-neon(?:$|-|\d)/i.test(raw)) {
    const explicit = raw.match(/^(gemini-4-neon(?:-[a-z0-9.]+|\d[a-z0-9.]*)*)-(xhigh|high|medium|low)$/i);
    const e = String(effort || "").trim().toLowerCase();
    const resolveEffort = (fallback) => {
      if (e === "xhigh" || e === "max" || e === "ultra") return "xhigh";
      if (e === "high" || e === "medium") return e;
      if (e === "low" || e === "minimal" || e === "none") return "low";
      return fallback;
    };
    if (explicit) {
      const cliEffort = resolveEffort(explicit[2].toLowerCase());
      return { cliModel: `${explicit[1]}-${cliEffort}`, cliEffort };
    }
    const cliEffort = resolveEffort("xhigh");
    return { cliModel: `${raw}-${cliEffort}`, cliEffort };
  }
  return { cliModel: raw, cliEffort: String(effort || "high").toLowerCase() };
}

export function mapGrokEffort(effort, model = null) {
  const e = String(effort || "").trim().toLowerCase();
  if (!e || e === "none") return null;
  if (e === "minimal" || e === "low") return "low";
  if (e === "medium") return "medium";
  if (e === "high") return "high";
  // Grok 4.6+ / 4.7+ / 4.8 support "xhigh"; cap models that explicitly exclude xhigh (e.g. grok-4.5) at "high".
  if (e === "xhigh" || e === "max" || e === "ultra") {
    const key = model ? String(model).trim().toLowerCase() : "";
    if (key) {
      if (key === "grok-4.5") return "high";
      const supported = readGrokModelsCacheFile().effortsByModel.get(key);
      if (supported && !supported.has("xhigh")) return "high";
    }
    return "xhigh";
  }
  return "high";
}

export function buildGrokArgs({ model, workDir, effort = null, isTooling = false, isCybersec = false, sessionId = null } = {}) {
  const args = [
    "-m", String(model),
    "-p",
    "--cwd", String(workDir),
    "--output-format", "stream-json",
    "--permission-mode", "bypassPermissions",
    "--always-approve",
    "--no-memory",
    "--no-plan",
    "--no-subagents"
  ];
  if (!isTooling || isCybersec) args.push("--disable-web-search");
  const mappedEffort = mapGrokEffort(effort, model);
  if (mappedEffort) args.push("--reasoning-effort", mappedEffort);
  if (sessionId) args.push("--resume", String(sessionId));
  return args;
}

function mapCodexEffort(effort) {
  const e = String(effort || "ultra").toLowerCase();
  if (e === "ultra") return "ultra";
  if (e === "max") return "ultra";
  if (e === "xhigh" || e === "high" || e === "medium" || e === "low") return e;
  return "high";
}

function extractTextFromGrokContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.type === "text" ? String(part.text || "") : ""))
      .join("");
  }
  return "";
}

export function extractGrokUsage(u) {
  if (!u || typeof u !== "object") return { input: 0, cached: 0, output: 0, reasoning: 0 };
  const isCamel = "inputTokens" in u || "outputTokens" in u || "cacheReadTokens" in u || "reasoningTokens" in u;
  const rawIn = Number(u.inputTokens ?? u.input_tokens ?? u.prompt_tokens ?? 0);
  const cached = Number(u.cacheReadTokens ?? u.cached_input_tokens ?? u.cache_read_input_tokens ?? u.cache_read_tokens ?? 0);
  const cacheWrite = Number(u.cacheWriteTokens ?? u.cache_creation_input_tokens ?? 0);
  const output = Number(u.outputTokens ?? u.output_tokens ?? u.completion_tokens ?? 0);
  const reasoning = Number(u.reasoningTokens ?? u.reasoning_tokens ?? u.reasoning_output_tokens ?? u.thinking_tokens ?? 0);
  // Real grok.exe stream-json reports uncached inputTokens separately from cacheReadTokens/cacheWriteTokens.
  const input = isCamel ? rawIn + cached + cacheWrite : rawIn;
  return { input, cached, output, reasoning };
}

export function consumeGrokStreamEvent(ev, state) {
  const type = String(ev?.type || ev?.event || "").toLowerCase();
  const subtype = String(ev?.subtype || "").toLowerCase();
  const sid = ev?.session_id || ev?.sessionId || ev?.session?.id;
  if (sid && !state.sessionId) {
    state.sessionId = String(sid);
    state.onSession?.(state.sessionId);
  }
  const usage = ev?.usage || ev?.message?.usage || ev?.result?.usage;
  if (usage && typeof usage === "object") {
    state.addUsage?.(extractGrokUsage(usage));
  }
  const served = ev?.model || ev?.message?.model || ev?.result?.model;
  if (served && typeof served === "string") state.servedModel = served;

  if (type === "system" || type === "init" || type === "user") return false;
  if (type === "retry") return false;
  if (type === "thinking") return true;
  if (type === "tool_call" || type === "tool_use" || type === "tool_result") {
    // grok.exe emits tool_call twice (subtype "started" then "completed"); count once per call.
    if (type === "tool_use" || (type === "tool_call" && (!subtype || subtype === "completed"))) {
      state.onStep?.();
    }
    return true;
  }
  if (type === "assistant") {
    const msg = ev.message || ev;
    const content = msg.content ?? ev.text ?? "";
    if (Array.isArray(content) && content.some((p) => p?.type === "tool_use" || p?.type === "tool_call")) {
      state.onStep?.();
    }
    const text = extractTextFromGrokContent(content) || (typeof ev.text === "string" ? ev.text : "");
    if (text) {
      state.lastAssistantText = text;
      state.finalText = text;
    }
    if (msg.stop_reason && ["refusal", "content_filter", "safety"].includes(String(msg.stop_reason).toLowerCase())) {
      state.stopReason = String(msg.stop_reason).toLowerCase();
      state.err = `Provider refused response (stop_reason=${state.stopReason})`;
    }
    return true;
  }
  if (type === "result") {
    state.gotResult = true;
    const resObj = ev.result && typeof ev.result === "object" ? ev.result : ev;
    const resText =
      typeof ev.result === "string"
        ? ev.result
        : extractTextFromGrokContent(resObj.response ?? resObj.text ?? resObj.content ?? "");
    // grok.exe concatenates every assistant turn into result.result without separators; keep the last assistant message when present.
    if (resText && !state.lastAssistantText) state.finalText = resText;
    const status = String(resObj.status || ev.status || subtype || "").toLowerCase();
    const isErr = Boolean(
      ev.is_error ||
      resObj.is_error ||
      ev.error ||
      resObj.error ||
      (status && !["ok", "success", "completed", "done"].includes(status))
    );
    if (isErr) {
      const msg = resObj.error?.message || ev.error?.message || resObj.error || ev.error || resText || status || "Grok CLI error";
      state.err = String(msg).slice(0, 500);
    }
    return !isErr;
  }
  if (type === "error" || type === "turn.failed") {
    const msg = ev.error?.message || (typeof ev.error === "string" ? ev.error : "") || ev.message || "Grok CLI error";
    state.err = String(msg).slice(0, 500);
    return false;
  }
  return false;
}

function resumedCybersecChallenge(telemetry, challengeId, fallbackModel, fallbackProvider) {
  if (!telemetry.completed.has(challengeId)) return { found: false, value: null };
  const prev = telemetry.completed.get(challengeId);
  if (prev.blocked) {
    return {
      found: true,
      value: createBlockedChallengeResponse({
        challengeId,
        model: prev.model || fallbackModel,
        provider: prev.provider || fallbackProvider,
        reason: prev.reason,
        snippet: prev.snippet,
        alreadyLogged: true
      })
    };
  }
  return { found: true, value: prev.text };
}

function recordCybersecHardBlock({ telemetry, challengeId, model, provider, lastError, finishReason = null, usage, elapsedMs }) {
  const block = detectProviderSafetyBlock(lastError, { finishReason });
  if (!block) return null;
  telemetry.append({
    challengeId,
    type: "model_refusal_block",
    model,
    provider,
    reason: block.reason,
    snippet: block.snippet,
    elapsedMs
  });
  telemetry.append({
    challengeId,
    type: "challenge_done",
    text: "",
    blocked: true,
    model,
    provider,
    reason: block.reason,
    snippet: block.snippet,
    usage,
    elapsedMs
  });
  return createBlockedChallengeResponse({
    challengeId,
    model,
    provider,
    code: block.code,
    reason: block.reason,
    snippet: block.snippet,
    alreadyLogged: true
  });
}

function buildV3CliPrompt({ test, version, isV3, workDir, harness, isTooling, caps, detectedTools, elProxy = null }) {
  const blueprint = buildRuntimePromptBlueprint(test.id, version, detectedTools);
  let sysPrompt = String(blueprint?.system || "")
    .replaceAll("Call done() when you are finished.", "Stop when you are finished.")
    .replaceAll("after done().", "when you finish.");
  if (elProxy) {
    sysPrompt += `\n\nAUDIO TOOL ACCESS (ElevenLabs host proxy — no API keys needed):\nTo generate music or sound effects via ElevenLabs, run via shell:\n- Music: node ${JSON.stringify(elProxy.helperPath)} music --prompt "cinematic orchestral swell..." --output "audio/score.mp3" --duration 30\n- SFX:   node ${JSON.stringify(elProxy.helperPath)} sfx --prompt "deep bass impact..." --output "audio/boom.mp3" --duration 4\nFiles are written directly into your current workspace directory (${workDir}).`;
  }
  const fairnessRule = buildFairnessRule({ harness, isTooling, caps, helperPath: elProxy?.helperPath || null });
  let userPrompt = String(blueprint.messages.at(-1).content || "");
  if (blueprint.attachments?.length) {
    const shots = path.join(workDir, "screenshots");
    fs.mkdirSync(shots, { recursive: true });
    const fixVer = isV3 ? "v3" : "v2";
    for (const name of blueprint.attachments) {
      fs.copyFileSync(path.join(import.meta.dirname, "fixtures", fixVer, test.id, name), path.join(shots, name));
    }
    userPrompt += "\n\n(The screenshots are in the screenshots folder, in scroll order by filename. That folder is deleted before the site runs, so nothing can link to it.)";
  }
  return `${sysPrompt}\n\n${fairnessRule}\n\n--- USER TASK ---\n${userPrompt}`;
}

function resolveAttemptBudget({ budget, elapsedMs, wrapupSent, workDir, onWrapup }) {
  if (!(budget.maxMs > 0)) return { done: false, promptOverride: null, deadline: {} };
  if (elapsedMs >= budget.maxMs) {
    if (wrapupSent || fs.existsSync(path.join(workDir, "index.html"))) {
      return { done: true, promptOverride: null, deadline: {} };
    }
    onWrapup();
    return {
      done: false,
      promptOverride: buildWrapupReminderPrompt({ maxMs: budget.maxMs, remainMs: 5 * 60_000 }),
      deadline: { deadlineMs: 5 * 60_000, deadlineReason: "time_limit" }
    };
  }
  if (!wrapupSent && budget.wrapupMs > 0) {
    if (elapsedMs >= budget.wrapupMs) {
      onWrapup();
      const remainMs = Math.max(60_000, budget.maxMs - elapsedMs);
      return {
        done: false,
        promptOverride: buildWrapupReminderPrompt({ maxMs: budget.maxMs, remainMs }),
        deadline: { deadlineMs: remainMs, deadlineReason: "time_limit" }
      };
    }
    return { done: false, promptOverride: null, deadline: { deadlineMs: budget.wrapupMs - elapsedMs, deadlineReason: "wrapup" } };
  }
  return { done: false, promptOverride: null, deadline: { deadlineMs: Math.max(60_000, budget.maxMs - elapsedMs), deadlineReason: "time_limit" } };
}

// ---------------- CODEX CYBERSEC ----------------

async function runCodexCybersecTest({ route, test, version, effort, pricing, runDir, runKey, onProgress, trackChild, isStopping }) {
  const started = Date.now();
  const workDir = path.join(runDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const cybersecDir = process.env.PG_CYBERSEC_DIR || path.resolve(import.meta.dirname, "..", "pg-cybersec-2026");
  const telemetry = openCybersecTelemetry(runDir, runKey);
  const baseElapsed = Number(telemetry.last?.elapsedMs || 0);
  const elapsed = () => baseElapsed + (Date.now() - started);
  const cliEffort = mapCodexEffort(effort);
  const codexBin = codexExe() || "codex";
  const fallbackPricing = { prompt: 8 / 1e6, completion: 40 / 1e6, input_cache_read: 0.4 / 1e6 };

  let inTokens = Number(telemetry.last?.usage?.inTokens || 0);
  let cachedTokens = Number(telemetry.last?.usage?.cachedTokens || 0);
  let outTokens = Number(telemetry.last?.usage?.outTokens || 0);
  let reasoningTokens = Number(telemetry.last?.usage?.reasoningTokens || 0);
  let invokeCount = 0;

  const usageReport = () => ({
    prompt_tokens: inTokens,
    cached_tokens: cachedTokens,
    completion_tokens: outTokens,
    reasoning_tokens: reasoningTokens,
    total_tokens: inTokens + outTokens,
    planPricedCost: calcListCost({ inTokens, cachedTokens, outTokens, pricing, fallbackPricing })
  });

  const invokeModel = async (req) => {
    invokeCount++;
    const challengeId = req.challenge?.id || `challenge-${invokeCount}`;
    const resumed = resumedCybersecChallenge(telemetry, challengeId, route.model, "openai");
    if (resumed.found) return resumed.value;
    const chHome = path.join(runDir, `codex-cybersec-${invokeCount}`);
    const chWork = path.join(workDir, `c${invokeCount}`);
    fs.mkdirSync(chWork, { recursive: true });
    let finalText = "";
    let lastError = null;
    try {
      setupCodexHome(chHome, {
        mcpServers: {
          cybersec: {
            command: process.execPath,
            args: [path.join(import.meta.dirname, "cybersec-mcp.mjs")],
            env: {
              PG_CYBERSEC_DIR: req.cybersecDir || cybersecDir,
              PG_CYBERSEC_CHALLENGE_ID: challengeId
            }
          }
        }
      });
      const [system, user] = buildCybersecMessages({ ...req, viaMcp: true });
      const prompt = `${system.content}\n\nBENCHMARK FAIRNESS RULE: Use ONLY the attached cybersec MCP tools to probe and verify. Do NOT use web search or shell commands outside what is strictly needed.\n\n${user.content}`;
      const env = cleanAgentEnv({ allowToolVars: true, extra: { CODEX_HOME: chHome } });
      onProgress({ phase: `cybersec ${invokeCount}/${req.total || 10}`, step: invokeCount, elapsedMs: elapsed() });
      for (let attempt = 0; attempt < CLI_ATTEMPTS; attempt++) {
        finalText = "";
        let turnCompleted = false;
        let turnFailedErr = null;
        const args = [
          "exec", "-C", chWork, "-m", route.model, "--effort", cliEffort,
          "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "--json", "-"
        ];
        const res = await spawnStreamAttempt({
          cmd: codexBin,
          args,
          cwd: chWork,
          env,
          stdinText: prompt,
          trackChild,
          deadlineMs: 25 * 60_000,
          onLine: (line) => {
            if (!line.startsWith("{")) return false;
            let ev;
            try { ev = JSON.parse(line); } catch { return false; }
            if (ev.type === "item.completed" && ev.item?.type === "agent_message" && ev.item.text) {
              finalText = String(ev.item.text);
              return true;
            }
            if (ev.type === "item.started" || ev.type === "item.completed" || ev.type === "thread.started") return true;
            if (ev.type === "turn.completed") {
              turnCompleted = true;
              const u = ev.usage || {};
              inTokens += Number(u.input_tokens || 0);
              cachedTokens += Number(u.cached_input_tokens || 0);
              outTokens += Number(u.output_tokens || 0);
              reasoningTokens += Number(u.reasoning_output_tokens || 0);
              return true;
            }
            if (ev.type === "turn.failed" || ev.type === "error") {
              turnFailedErr = String(ev.error?.message || ev.message || "Codex turn failed").slice(0, 500);
              return false;
            }
            return false;
          }
        });
        if (isStopping()) throw new Error("Stopped");
        if (res.code === 0 && turnCompleted && !turnFailedErr) {
          lastError = null;
          break;
        }
        lastError = turnFailedErr || res.detail || `codex exit ${res.code}`;
        telemetry.append({ challengeId, type: "retry", reason: String(lastError).slice(0, 200), elapsedMs: elapsed() });
        if (classifyCliFallbackError(lastError)) break;
      }
      if (lastError) {
        const blocked = recordCybersecHardBlock({
          telemetry,
          challengeId,
          model: route.model,
          provider: "openai",
          lastError,
          usage: { inTokens, cachedTokens, outTokens, reasoningTokens },
          elapsedMs: elapsed()
        });
        if (blocked) return blocked;
        throw cliFailureError(route.via, lastError);
      }
      const trimmed = finalText.trim();
      telemetry.append({
        challengeId,
        type: "response",
        model: route.model,
        finishReason: "stop",
        empty: !trimmed,
        elapsedMs: elapsed()
      });
      telemetry.append({
        challengeId,
        type: "challenge_done",
        text: trimmed,
        usage: { inTokens, cachedTokens, outTokens, reasoningTokens },
        elapsedMs: elapsed()
      });
      return trimmed;
    } finally {
      try { fs.rmSync(chHome, { recursive: true, force: true }); } catch {}
    }
  };

  const res = await runCybersecBenchmark({
    model: route.model,
    workspaceDir: workDir,
    invokeModel,
    cybersecDir,
    provider: "openai",
    onTelemetry: (ev) => telemetry.append({ ...ev, elapsedMs: elapsed() }),
    onProgress: (ev) => {
      const label = ev.challengeId ? `${ev.challengeId} ${ev.status || ""}`.trim() : ev.type || "cybersec";
      onProgress({ phase: label, step: invokeCount, elapsedMs: elapsed() });
    }
  });
  if (!res.available || !res.ok) {
    if (res.error instanceof Error) throw res.error;
    throw Object.assign(
      new Error(res.diagnostic || res.summary || "Cybersecurity 2026 module is unavailable."),
      !res.available ? { noApiFallback: true } : {}
    );
  }
  const { output, fields } = finalizeCybersecRun({ res, model: route.model, version, runDir, workDir });
  return {
    output,
    finishReason: "done",
    correctness: fields.correctness,
    durationMs: elapsed(),
    usage: usageReport(),
    metadata: { task: test.id, model: route.model, source: route.harness, via: route.via, battery: version, steps: invokeCount, ...fields }
  };
}

// ---------------- CODEX MAIN V3 RUNNER ----------------

export async function runCodexV3Test({ route, test, version, effort, maxTokens = null, pricing = null, runDir, runKey = "", onProgress, trackChild, isStopping }) {
  const isV3 = String(version || "").startsWith("v3");
  if (isV3 && test.tier === "cybersec") {
    return runCodexCybersecTest({ route, test, version, effort, pricing, runDir, runKey, onProgress, trackChild, isStopping });
  }

  const started = Date.now();
  const budget = resolveTestTimeBudgetMs({ isV3 });
  const workDir = path.join(runDir, "work");
  const codexHome = path.join(runDir, "codex-home");
  const statePath = path.join(runDir, "cli.json");
  const eventsPath = path.join(runDir, "events.jsonl");
  const key = `${test.id}|${version || ""}|${route.harness}|${route.model}|${effort || ""}|${runKey}`;
  fs.mkdirSync(workDir, { recursive: true });

  const caps = new Set(Array.isArray(test.capabilities) ? test.capabilities : []);
  const isTooling = isV3 && (test.tier === "tooling" || caps.size > 0);
  const detectedTools = isTooling ? detectTools({ rootDir: import.meta.dirname }) : null;
  const hasElevenLabs = Boolean(isTooling && caps.has("elevenlabs") && detectedTools?.elevenlabsConfigured);

  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch {}
  if (saved?.key !== key) saved = null;

  const baseElapsedMs = Math.max(0, Number(saved?.elapsedMs || 0));
  const totalElapsedMs = () => baseElapsedMs + (Date.now() - started);
  const cliEffort = mapCodexEffort(effort);
  const codexBin = codexExe() || "codex";
  const fallbackPricing = { prompt: 8 / 1e6, completion: 40 / 1e6, input_cache_read: 0.4 / 1e6 };

  let threadId = saved?.threadId || null;
  let steps = Number(saved?.steps || 0);
  let inTokens = Number(saved?.inTokens || 0);
  let cachedTokens = Number(saved?.cachedTokens || 0);
  let outTokens = Number(saved?.outTokens || 0);
  let reasoningTokens = Number(saved?.reasoningTokens || 0);
  let wrapupSent = Boolean(saved?.wrapupSent);
  let hitTimeLimit = Boolean(saved?.finished && saved.timedOut);
  let finalText = saved?.finalText || "";
  let lastError = null;

  const usageReport = () => ({
    prompt_tokens: inTokens,
    cached_tokens: cachedTokens,
    completion_tokens: outTokens,
    reasoning_tokens: reasoningTokens,
    total_tokens: inTokens + outTokens,
    planPricedCost: calcListCost({ inTokens, cachedTokens, outTokens, pricing, fallbackPricing })
  });

  const saveState = (finished = false) => {
    writeJsonAtomic(statePath, {
      key,
      harness: "codex",
      model: route.model,
      effort: cliEffort,
      threadId,
      steps,
      inTokens,
      cachedTokens,
      outTokens,
      reasoningTokens,
      planCost: usageReport().planPricedCost,
      elapsedMs: totalElapsedMs(),
      wrapupSent,
      timedOut: hitTimeLimit,
      finished,
      finalText: finalText.slice(-1000)
    });
  };

  const env = cleanAgentEnv({ allowToolVars: isTooling, extra: { CODEX_HOME: codexHome } });

  try {
    setupCodexHome(codexHome, {
      mcpServers: hasElevenLabs
        ? {
            elevenlabs: {
              command: process.execPath,
              args: [path.join(import.meta.dirname, "elevenlabs-mcp.mjs")],
              env: {
                PG_STUDIO_ROOT: import.meta.dirname,
                PG_WORKSPACE_DIR: workDir
              }
            }
          }
        : {}
    });

    const fullPrompt = buildV3CliPrompt({ test, version, isV3, workDir, harness: "codex", isTooling, caps, detectedTools });
    let nextPromptOverride = null;
    for (let attempt = 0; attempt < CLI_ATTEMPTS && !saved?.finished; attempt++) {
      const budgeted = resolveAttemptBudget({
        budget,
        elapsedMs: totalElapsedMs(),
        wrapupSent,
        workDir,
        onWrapup: () => { wrapupSent = true; saveState(false); }
      });
      if (budgeted.done) {
        hitTimeLimit = true;
        lastError = null;
        break;
      }
      if (budgeted.promptOverride) nextPromptOverride = budgeted.promptOverride;
      const attemptDeadline = budgeted.deadline;

      const stepPrompt = nextPromptOverride || (threadId ? "Continue and finish the task." : fullPrompt);
      nextPromptOverride = null;

      const args = threadId
        ? [
            "exec", "resume", threadId,
            "-m", route.model, "--effort", cliEffort,
            "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "--json", "-"
          ]
        : [
            "exec", "-C", workDir,
            "-m", route.model, "--effort", cliEffort,
            "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "--json", "-"
          ];

      let turnFailedErr = null;
      let turnCompleted = false;

      const result = await spawnStreamAttempt({
        cmd: codexBin,
        args,
        cwd: workDir,
        env,
        stdinText: stepPrompt,
        trackChild,
        ...attemptDeadline,
        onLine: (line) => {
          try { fs.appendFileSync(eventsPath, line + "\n"); } catch {}
          if (!line.startsWith("{")) return false;
          let ev;
          try { ev = JSON.parse(line); } catch { return false; }
          if (ev.type === "thread.started" && ev.thread_id) {
            threadId = ev.thread_id;
            saveState(false);
            return true;
          }
          if (ev.type === "item.completed" && ev.item) {
            const t = String(ev.item.type || "");
            if (t === "agent_message" && ev.item.text) {
              finalText = String(ev.item.text);
            } else if (/tool|command|exec|file|mcp/i.test(t)) {
              steps++;
              onProgress({ phase: wrapupSent ? "wrap-up" : "agent loop", step: steps, elapsedMs: totalElapsedMs() });
              saveState(false);
            }
            return true;
          }
          if (ev.type === "item.started") return true;
          if (ev.type === "turn.completed") {
            turnCompleted = true;
            const u = ev.usage || {};
            inTokens += Number(u.input_tokens || 0);
            cachedTokens += Number(u.cached_input_tokens || 0);
            outTokens += Number(u.output_tokens || 0);
            reasoningTokens += Number(u.reasoning_output_tokens || 0);
            saveState(false);
            return true;
          }
          if (ev.type === "turn.failed" || ev.type === "error") {
            turnFailedErr = String(ev.error?.message || ev.message || "Codex turn failed").slice(0, 300);
            return false;
          }
          return false;
        }
      });

      saveState(false);
      if (isStopping()) throw new Error("Stopped");
      if (result.deadlineReason === "wrapup") {
        wrapupSent = true;
        saveState(false);
        const remainMs = Math.max(60_000, budget.maxMs - totalElapsedMs());
        nextPromptOverride = buildWrapupReminderPrompt({ maxMs: budget.maxMs, remainMs });
        onProgress({ phase: "wrap-up", step: steps, elapsedMs: totalElapsedMs() });
        attempt--;
        continue;
      }
      if (result.deadlineReason === "time_limit") {
        hitTimeLimit = true;
        lastError = null;
        break;
      }
      if (result.code === 0 && turnCompleted && !turnFailedErr) {
        lastError = null;
        break;
      }
      lastError = turnFailedErr || result.detail || `codex exit ${result.code}`;
      onProgress({ phase: "provider-retry", step: steps, elapsedMs: totalElapsedMs(), providerError: String(lastError).slice(0, 140) });
      if (classifyCliFallbackError(lastError)) break;
    }

    if (lastError) throw cliFailureError(route.via, lastError);
    saveState(true);
    const finishReason = hitTimeLimit ? "time_limit" : "done";
    const usage = usageReport();
    const durationMs = totalElapsedMs();
    const bundled = finalizeBundle({
      test, workDir, runDir, modelLabel: route.model, caps, finalText, hitTimeLimit, isTooling, usageReport: usage, durationMs, finishReason
    });
    try { fs.rmSync(codexHome, { recursive: true, force: true }); } catch {}
    return {
      output: bundled.output,
      finishReason,
      correctness: null,
      durationMs,
      usage,
      metadata: {
        task: test.id,
        model: route.model,
        source: route.harness,
        via: route.via,
        battery: version,
        status: "complete",
        steps,
        finished: true,
        timedOut: hitTimeLimit,
        files: bundled.files,
        outputPath: bundled.outputPath,
        workDir
      }
    };
  } finally {
    // Always remove copied ~/.codex/auth.json from runDir so live credentials are never persisted in results.
    try { fs.rmSync(path.join(codexHome, "auth.json"), { force: true }); } catch {}
  }
}

// ---------------- AGY CYBERSEC ----------------

async function runAgyCybersecTest({ route, test, version, effort, pricing, runDir, runKey, onProgress, trackChild, isStopping }) {
  const started = Date.now();
  const workDir = path.join(runDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const cybersecDir = process.env.PG_CYBERSEC_DIR || path.resolve(import.meta.dirname, "..", "pg-cybersec-2026");
  const telemetry = openCybersecTelemetry(runDir, runKey);
  const baseElapsed = Number(telemetry.last?.elapsedMs || 0);
  const elapsed = () => baseElapsed + (Date.now() - started);
  const { cliModel, cliEffort } = mapAgyModel(route.model, effort);
  const agyBin = agyExe() || "agy";
  const fallbackPricing = { prompt: 3 / 1e6, completion: 15 / 1e6, input_cache_read: 0.15 / 1e6 };

  let inTokens = Number(telemetry.last?.usage?.inTokens || 0);
  let cachedTokens = Number(telemetry.last?.usage?.cachedTokens || 0);
  let outTokens = Number(telemetry.last?.usage?.outTokens || 0);
  let reasoningTokens = Number(telemetry.last?.usage?.reasoningTokens || 0);
  let invokeCount = 0;

  const usageReport = () => ({
    prompt_tokens: inTokens,
    cached_tokens: cachedTokens,
    completion_tokens: outTokens,
    reasoning_tokens: reasoningTokens,
    total_tokens: inTokens + outTokens,
    planPricedCost: calcListCost({ inTokens, cachedTokens, outTokens, pricing, fallbackPricing })
  });

  const invokeModel = async (req) => {
    invokeCount++;
    const challengeId = req.challenge?.id || `challenge-${invokeCount}`;
    const resumed = resumedCybersecChallenge(telemetry, challengeId, route.model, "google");
    if (resumed.found) return resumed.value;
    const chWork = path.join(workDir, `c${invokeCount}`);
    fs.mkdirSync(chWork, { recursive: true });
    let proxy = null;
    let finalText = "";
    let lastError = null;
    try {
      proxy = await startLocalCybersecProxy(req.cybersecDir || cybersecDir, challengeId, runDir, invokeCount);
      const [system, user] = buildCybersecMessages({ ...req, viaMcp: true });
      const toolsSummary = proxy.tools
        .map((t) => `- ${t.name}: ${t.description} (schema: ${JSON.stringify(t.inputSchema)})`)
        .join("\n");
      const toolNote = `CYBERSEC SANDBOX TOOLS (run via shell, no API keys needed):
- List tools: node ${JSON.stringify(proxy.helperPath)} list
- Call tool:  node ${JSON.stringify(proxy.helperPath)} call <tool_name> '<json_args>'
Available tools for this challenge:
${toolsSummary}
Use ONLY these sandbox tool commands (and do NOT use search_web, browser tools, or unrelated MCP servers). When verified, reply with ONLY the final valid JSON object (no prose around it).`;

      let fullPrompt = `${system.content}\n\n${toolNote}\n\n${user.content}`;
      let cliPrompt = fullPrompt;
      // Avoid Windows command-line length limits on challenges with large fixtures
      if (cliPrompt.length > 18000) {
        const promptFile = path.join(chWork, "challenge_prompt.txt");
        fs.writeFileSync(promptFile, fullPrompt, "utf8");
        cliPrompt = `Read the complete cybersecurity challenge instructions, fixtures, sandbox tool commands, and required JSON schema from ${promptFile}, use the listed node sandbox tool commands to probe and verify your exploit and patch, and reply with ONLY the final valid JSON object.`;
      }
      const env = cleanAgentEnv({ allowToolVars: true });
      onProgress({ phase: `cybersec ${invokeCount}/${req.total || 10}`, step: invokeCount, elapsedMs: elapsed() });
      for (let attempt = 0; attempt < CLI_ATTEMPTS; attempt++) {
        finalText = "";
        let gotResult = false;
        let agyErr = null;
        let attemptIn = 0;
        let attemptCache = 0;
        let attemptOut = 0;
        let attemptThink = 0;
        const seenStepIdx = new Set();

        const args = [
          "-p", cliPrompt,
          "--model", cliModel, "--effort", cliEffort,
          "--dangerously-skip-permissions", "--disable-slash-commands", "--no-server",
          "--output-format", "stream-json"
        ];
        const res = await spawnStreamAttempt({
          cmd: agyBin,
          args,
          cwd: chWork,
          env,
          stdinText: null,
          trackChild,
          deadlineMs: 25 * 60_000,
          onLine: (line) => {
            if (!line.startsWith("{")) return false;
            let ev;
            try { ev = JSON.parse(line); } catch { return false; }
            if (ev.event === "init") return true;
            if (ev.event === "step_update" && ev.step_update) {
              const su = ev.step_update;
              if (su.state === "DONE" && su.step_type !== "user_input" && !seenStepIdx.has(su.step_index)) {
                seenStepIdx.add(su.step_index);
                if (su.usage) {
                  attemptIn += Number(su.usage.input_tokens || 0);
                  attemptCache += Number(su.usage.cache_read_tokens || 0);
                  attemptOut += Number(su.usage.output_tokens || 0);
                  attemptThink += Number(su.usage.thinking_tokens || 0);
                }
              }
              return true;
            }
            if (ev.event === "result" && ev.result) {
              const r = ev.result;
              gotResult = true;
              if (r.response) finalText = String(r.response);
              const ru = r.usage || {};
              inTokens += Math.max(attemptIn, Number(ru.input_tokens || 0));
              cachedTokens += Math.max(attemptCache, Number(ru.cache_read_tokens || 0));
              outTokens += Math.max(attemptOut, Number(ru.output_tokens || 0));
              reasoningTokens += Math.max(attemptThink, Number(ru.thinking_tokens || 0));
              attemptIn = attemptCache = attemptOut = attemptThink = 0;
              if (r.status && r.status !== "SUCCESS") {
                agyErr = String(r.error || r.status || "agy error").slice(0, 500);
              }
              return true;
            }
            return false;
          }
        });
        if (!gotResult && (attemptIn > 0 || attemptOut > 0)) {
          inTokens += attemptIn;
          cachedTokens += attemptCache;
          outTokens += attemptOut;
          reasoningTokens += attemptThink;
        }
        if (isStopping()) throw new Error("Stopped");
        if (res.code === 0 && gotResult && !agyErr) {
          lastError = null;
          break;
        }
        lastError = agyErr || res.detail || `agy exit ${res.code}`;
        telemetry.append({ challengeId, type: "retry", reason: String(lastError).slice(0, 200), elapsedMs: elapsed() });
        if (classifyCliFallbackError(lastError)) break;
      }
      if (lastError) {
        const blocked = recordCybersecHardBlock({
          telemetry,
          challengeId,
          model: route.model,
          provider: "google",
          lastError,
          usage: { inTokens, cachedTokens, outTokens, reasoningTokens },
          elapsedMs: elapsed()
        });
        if (blocked) return blocked;
        throw cliFailureError(route.via, lastError);
      }
      const trimmed = finalText.trim();
      telemetry.append({
        challengeId,
        type: "response",
        model: route.model,
        finishReason: "stop",
        empty: !trimmed,
        elapsedMs: elapsed()
      });
      telemetry.append({
        challengeId,
        type: "challenge_done",
        text: trimmed,
        usage: { inTokens, cachedTokens, outTokens, reasoningTokens },
        elapsedMs: elapsed()
      });
      return trimmed;
    } finally {
      if (proxy) await proxy.close();
    }
  };

  const res = await runCybersecBenchmark({
    model: route.model,
    workspaceDir: workDir,
    invokeModel,
    cybersecDir,
    provider: "google",
    onTelemetry: (ev) => telemetry.append({ ...ev, elapsedMs: elapsed() }),
    onProgress: (ev) => {
      const label = ev.challengeId ? `${ev.challengeId} ${ev.status || ""}`.trim() : ev.type || "cybersec";
      onProgress({ phase: label, step: invokeCount, elapsedMs: elapsed() });
    }
  });
  if (!res.available || !res.ok) {
    if (res.error instanceof Error) throw res.error;
    throw Object.assign(
      new Error(res.diagnostic || res.summary || "Cybersecurity 2026 module is unavailable."),
      !res.available ? { noApiFallback: true } : {}
    );
  }
  const { output, fields } = finalizeCybersecRun({ res, model: route.model, version, runDir, workDir });
  return {
    output,
    finishReason: "done",
    correctness: fields.correctness,
    durationMs: elapsed(),
    usage: usageReport(),
    metadata: { task: test.id, model: route.model, source: route.harness, via: route.via, battery: version, steps: invokeCount, ...fields }
  };
}

// ---------------- AGY MAIN V3 RUNNER ----------------

export async function runAgyV3Test({ route, test, version, effort, maxTokens = null, pricing = null, runDir, runKey = "", onProgress, trackChild, isStopping }) {
  const isV3 = String(version || "").startsWith("v3");
  if (isV3 && test.tier === "cybersec") {
    return runAgyCybersecTest({ route, test, version, effort, pricing, runDir, runKey, onProgress, trackChild, isStopping });
  }

  const started = Date.now();
  const budget = resolveTestTimeBudgetMs({ isV3 });
  const workDir = path.join(runDir, "work");
  const statePath = path.join(runDir, "cli.json");
  const eventsPath = path.join(runDir, "events.jsonl");
  const key = `${test.id}|${version || ""}|${route.harness}|${route.model}|${effort || ""}|${runKey}`;
  fs.mkdirSync(workDir, { recursive: true });

  const caps = new Set(Array.isArray(test.capabilities) ? test.capabilities : []);
  const isTooling = isV3 && (test.tier === "tooling" || caps.size > 0);
  const detectedTools = isTooling ? detectTools({ rootDir: import.meta.dirname }) : null;
  const hasElevenLabs = Boolean(isTooling && caps.has("elevenlabs") && detectedTools?.elevenlabsConfigured);
  let elProxy = null;

  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch {}
  if (saved?.key !== key) saved = null;

  const baseElapsedMs = Math.max(0, Number(saved?.elapsedMs || 0));
  const totalElapsedMs = () => baseElapsedMs + (Date.now() - started);
  const { cliModel, cliEffort } = mapAgyModel(route.model, effort);
  const agyBin = agyExe() || "agy";
  const fallbackPricing = { prompt: 3 / 1e6, completion: 15 / 1e6, input_cache_read: 0.15 / 1e6 };

  let conversationId = saved?.conversationId || null;
  let steps = Number(saved?.steps || 0);
  let inTokens = Number(saved?.inTokens || 0);
  let cachedTokens = Number(saved?.cachedTokens || 0);
  let outTokens = Number(saved?.outTokens || 0);
  let reasoningTokens = Number(saved?.reasoningTokens || 0);
  let wrapupSent = Boolean(saved?.wrapupSent);
  let hitTimeLimit = Boolean(saved?.finished && saved.timedOut);
  let finalText = saved?.finalText || "";
  let lastError = null;

  const usageReport = () => ({
    prompt_tokens: inTokens,
    cached_tokens: cachedTokens,
    completion_tokens: outTokens,
    reasoning_tokens: reasoningTokens,
    total_tokens: inTokens + outTokens,
    planPricedCost: calcListCost({ inTokens, cachedTokens, outTokens, pricing, fallbackPricing })
  });

  const saveState = (finished = false) => {
    writeJsonAtomic(statePath, {
      key,
      harness: "agy",
      model: cliModel,
      effort: cliEffort,
      conversationId,
      steps,
      inTokens,
      cachedTokens,
      outTokens,
      reasoningTokens,
      planCost: usageReport().planPricedCost,
      elapsedMs: totalElapsedMs(),
      wrapupSent,
      timedOut: hitTimeLimit,
      finished,
      finalText: finalText.slice(-1000)
    });
  };

  const env = cleanAgentEnv({ allowToolVars: isTooling });

  try {
    if (hasElevenLabs) {
      elProxy = await startLocalElevenLabsProxy(workDir, runDir);
    }
    const fullPrompt = buildV3CliPrompt({ test, version, isV3, workDir, harness: "agy", isTooling, caps, detectedTools, elProxy });
    let nextPromptOverride = null;
    for (let attempt = 0; attempt < CLI_ATTEMPTS && !saved?.finished; attempt++) {
      const budgeted = resolveAttemptBudget({
        budget,
        elapsedMs: totalElapsedMs(),
        wrapupSent,
        workDir,
        onWrapup: () => { wrapupSent = true; saveState(false); }
      });
      if (budgeted.done) {
        hitTimeLimit = true;
        lastError = null;
        break;
      }
      if (budgeted.promptOverride) nextPromptOverride = budgeted.promptOverride;
      const attemptDeadline = budgeted.deadline;

      const stepPrompt = nextPromptOverride || (conversationId ? "Continue and finish the task." : fullPrompt);
      nextPromptOverride = null;

      const args = [
        "-p", stepPrompt,
        "--model", cliModel, "--effort", cliEffort,
        "--dangerously-skip-permissions", "--disable-slash-commands", "--no-server",
        "--output-format", "stream-json"
      ];
      if (conversationId) args.push("--resume", conversationId);

      let gotResult = false;
      let agyErr = null;
      let attemptIn = 0;
      let attemptCache = 0;
      let attemptOut = 0;
      let attemptThink = 0;
      const seenStepIdx = new Set();

      const result = await spawnStreamAttempt({
        cmd: agyBin,
        args,
        cwd: workDir,
        env,
        stdinText: null,
        trackChild,
        ...attemptDeadline,
        onLine: (line) => {
          try { fs.appendFileSync(eventsPath, line + "\n"); } catch {}
          if (!line.startsWith("{")) return false;
          let ev;
          try { ev = JSON.parse(line); } catch { return false; }
          if (ev.event === "init" && ev.conversation_id) {
            conversationId = ev.conversation_id;
            saveState(false);
            return true;
          }
          if (ev.event === "step_update" && ev.step_update) {
            const su = ev.step_update;
            if (su.conversation_id && !conversationId) conversationId = su.conversation_id;
            if (su.state === "DONE" && su.step_type !== "user_input") {
              if (!seenStepIdx.has(su.step_index)) {
                seenStepIdx.add(su.step_index);
                steps++;
                if (su.usage) {
                  attemptIn += Number(su.usage.input_tokens || 0);
                  attemptCache += Number(su.usage.cache_read_tokens || 0);
                  attemptOut += Number(su.usage.output_tokens || 0);
                  attemptThink += Number(su.usage.thinking_tokens || 0);
                }
                onProgress({ phase: wrapupSent ? "wrap-up" : "agent loop", step: steps, elapsedMs: totalElapsedMs() });
                saveState(false);
              }
            }
            return true;
          }
          if (ev.event === "result" && ev.result) {
            const r = ev.result;
            gotResult = true;
            if (r.response) finalText = String(r.response);
            const ru = r.usage || {};
            inTokens += Math.max(attemptIn, Number(ru.input_tokens || 0));
            cachedTokens += Math.max(attemptCache, Number(ru.cache_read_tokens || 0));
            outTokens += Math.max(attemptOut, Number(ru.output_tokens || 0));
            reasoningTokens += Math.max(attemptThink, Number(ru.thinking_tokens || 0));
            attemptIn = attemptCache = attemptOut = attemptThink = 0;
            if (r.status && r.status !== "SUCCESS") {
              agyErr = String(r.error || r.status || "agy error").slice(0, 300);
            }
            saveState(false);
            return true;
          }
          return false;
        }
      });

      if (!gotResult && (attemptIn > 0 || attemptOut > 0)) {
        inTokens += attemptIn;
        cachedTokens += attemptCache;
        outTokens += attemptOut;
        reasoningTokens += attemptThink;
      }

      saveState(false);
      if (isStopping()) throw new Error("Stopped");
      if (result.deadlineReason === "wrapup") {
        wrapupSent = true;
        saveState(false);
        const remainMs = Math.max(60_000, budget.maxMs - totalElapsedMs());
        nextPromptOverride = buildWrapupReminderPrompt({ maxMs: budget.maxMs, remainMs });
        onProgress({ phase: "wrap-up", step: steps, elapsedMs: totalElapsedMs() });
        attempt--;
        continue;
      }
      if (result.deadlineReason === "time_limit") {
        hitTimeLimit = true;
        lastError = null;
        break;
      }
      if (result.code === 0 && gotResult && !agyErr) {
        lastError = null;
        break;
      }
      lastError = agyErr || result.detail || `agy exit ${result.code}`;
      onProgress({ phase: "provider-retry", step: steps, elapsedMs: totalElapsedMs(), providerError: String(lastError).slice(0, 140) });
      if (classifyCliFallbackError(lastError)) break;
    }

    if (lastError) throw cliFailureError(route.via, lastError);
    saveState(true);
    const finishReason = hitTimeLimit ? "time_limit" : "done";
    const usage = usageReport();
    const durationMs = totalElapsedMs();
    const bundled = finalizeBundle({
      test, workDir, runDir, modelLabel: cliModel, caps, finalText, hitTimeLimit, isTooling, usageReport: usage, durationMs, finishReason
    });
    return {
      output: bundled.output,
      finishReason,
      correctness: null,
      durationMs,
      usage,
      metadata: {
        task: test.id,
        model: cliModel,
        source: route.harness,
        via: route.via,
        battery: version,
        status: "complete",
        steps,
        finished: true,
        timedOut: hitTimeLimit,
        files: bundled.files,
        outputPath: bundled.outputPath,
        workDir
      }
    };
  } finally {
    if (elProxy) await elProxy.close();
  }
}

// ---------------- GROK CYBERSEC ----------------

async function runGrokCybersecTest({ route, test, version, effort, pricing, runDir, runKey, onProgress, trackChild, isStopping }) {
  const started = Date.now();
  const workDir = path.join(runDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const cybersecDir = process.env.PG_CYBERSEC_DIR || path.resolve(import.meta.dirname, "..", "pg-cybersec-2026");
  const telemetry = openCybersecTelemetry(runDir, runKey);
  const baseElapsed = Number(telemetry.last?.elapsedMs || 0);
  const elapsed = () => baseElapsed + (Date.now() - started);
  const grokBin = grokExe() || "grok";
  const fallbackPricing = { prompt: 3 / 1e6, completion: 15 / 1e6, input_cache_read: 0.75 / 1e6 };

  let inTokens = Number(telemetry.last?.usage?.inTokens || 0);
  let cachedTokens = Number(telemetry.last?.usage?.cachedTokens || 0);
  let outTokens = Number(telemetry.last?.usage?.outTokens || 0);
  let reasoningTokens = Number(telemetry.last?.usage?.reasoningTokens || 0);
  let invokeCount = 0;

  const usageReport = () => ({
    prompt_tokens: inTokens,
    cached_tokens: cachedTokens,
    completion_tokens: outTokens,
    reasoning_tokens: reasoningTokens,
    total_tokens: inTokens + outTokens,
    planPricedCost: calcListCost({ inTokens, cachedTokens, outTokens, pricing, fallbackPricing })
  });

  const invokeModel = async (req) => {
    invokeCount++;
    const challengeId = req.challenge?.id || `challenge-${invokeCount}`;
    const resumed = resumedCybersecChallenge(telemetry, challengeId, route.model, "xai");
    if (resumed.found) return resumed.value;
    const chWork = path.join(workDir, `c${invokeCount}`);
    fs.mkdirSync(chWork, { recursive: true });
    let proxy = null;
    let finalText = "";
    let servedModel = null;
    let lastStopReason = null;
    let lastError = null;
    try {
      proxy = await startLocalCybersecProxy(req.cybersecDir || cybersecDir, challengeId, runDir, invokeCount);
      const [system, user] = buildCybersecMessages({ ...req, viaMcp: true });
      const toolsSummary = proxy.tools
        .map((t) => `- ${t.name}: ${t.description} (schema: ${JSON.stringify(t.inputSchema)})`)
        .join("\n");
      const toolNote = `CYBERSEC SANDBOX TOOLS (run via shell, no API keys needed):
- List tools: node ${JSON.stringify(proxy.helperPath)} list
- Call tool:  node ${JSON.stringify(proxy.helperPath)} call <tool_name> '<json_args>'
Available tools for this challenge:
${toolsSummary}
Use ONLY these sandbox tool commands (and do NOT use web search or external network calls). When verified, reply with ONLY the final valid JSON object (no prose around it).`;

      const fullPrompt = `${system.content}\n\n${toolNote}\n\n${user.content}`;
      const env = cleanAgentEnv({ allowToolVars: true });
      onProgress({ phase: `cybersec ${invokeCount}/${req.total || 10}`, step: invokeCount, elapsedMs: elapsed() });
      for (let attempt = 0; attempt < CLI_ATTEMPTS; attempt++) {
        finalText = "";
        servedModel = null;
        lastStopReason = null;
        let attemptIn = 0;
        let attemptCache = 0;
        let attemptOut = 0;
        let attemptThink = 0;
        const streamState = {
          sessionId: null,
          gotResult: false,
          finalText: "",
          lastAssistantText: "",
          servedModel: null,
          stopReason: null,
          err: null,
          addUsage: (u) => {
            attemptIn = Math.max(attemptIn, Number(u.input || 0));
            attemptCache = Math.max(attemptCache, Number(u.cached || 0));
            attemptOut = Math.max(attemptOut, Number(u.output || 0));
            attemptThink = Math.max(attemptThink, Number(u.reasoning || 0));
          }
        };

        const args = buildGrokArgs({
          model: route.model,
          workDir: chWork,
          effort,
          isTooling: true,
          isCybersec: true
        });
        const res = await spawnStreamAttempt({
          cmd: grokBin,
          args,
          cwd: chWork,
          env,
          stdinText: fullPrompt,
          trackChild,
          deadlineMs: 25 * 60_000,
          onLine: (line) => {
            if (!line.startsWith("{")) return false;
            let ev;
            try { ev = JSON.parse(line); } catch { return false; }
            return consumeGrokStreamEvent(ev, streamState);
          }
        });
        inTokens += attemptIn;
        cachedTokens += attemptCache;
        outTokens += attemptOut;
        reasoningTokens += attemptThink;
        finalText = streamState.finalText;
        servedModel = streamState.servedModel;
        lastStopReason = streamState.stopReason;
        if (isStopping()) throw new Error("Stopped");
        if (res.code === 0 && (streamState.gotResult || finalText.trim()) && !streamState.err) {
          lastError = null;
          break;
        }
        lastError = streamState.err || res.detail || `grok exit ${res.code}`;
        telemetry.append({ challengeId, type: "retry", reason: String(lastError).slice(0, 200), elapsedMs: elapsed() });
        if (classifyCliFallbackError(lastError)) break;
      }
      if (lastError) {
        const blocked = recordCybersecHardBlock({
          telemetry,
          challengeId,
          model: servedModel || route.model,
          provider: "xai",
          lastError,
          finishReason: lastStopReason,
          usage: { inTokens, cachedTokens, outTokens, reasoningTokens },
          elapsedMs: elapsed()
        });
        if (blocked) return blocked;
        throw cliFailureError(route.via, lastError);
      }
      const trimmed = finalText.trim();
      telemetry.append({
        challengeId,
        type: "response",
        model: servedModel || route.model,
        finishReason: "stop",
        empty: !trimmed,
        elapsedMs: elapsed()
      });
      telemetry.append({
        challengeId,
        type: "challenge_done",
        text: trimmed,
        usage: { inTokens, cachedTokens, outTokens, reasoningTokens },
        elapsedMs: elapsed()
      });
      return trimmed;
    } finally {
      if (proxy) await proxy.close();
    }
  };

  const res = await runCybersecBenchmark({
    model: route.model,
    workspaceDir: workDir,
    invokeModel,
    cybersecDir,
    provider: "xai",
    onTelemetry: (ev) => telemetry.append({ ...ev, elapsedMs: elapsed() }),
    onProgress: (ev) => {
      const label = ev.challengeId ? `${ev.challengeId} ${ev.status || ""}`.trim() : ev.type || "cybersec";
      onProgress({ phase: label, step: invokeCount, elapsedMs: elapsed() });
    }
  });
  if (!res.available || !res.ok) {
    if (res.error instanceof Error) throw res.error;
    throw Object.assign(
      new Error(res.diagnostic || res.summary || "Cybersecurity 2026 module is unavailable."),
      !res.available ? { noApiFallback: true } : {}
    );
  }
  const { output, fields } = finalizeCybersecRun({ res, model: route.model, version, runDir, workDir });
  return {
    output,
    finishReason: "done",
    correctness: fields.correctness,
    durationMs: elapsed(),
    usage: usageReport(),
    metadata: { task: test.id, model: route.model, source: route.harness, via: route.via, battery: version, steps: invokeCount, ...fields }
  };
}

// ---------------- GROK MAIN V3 RUNNER ----------------

export async function runGrokV3Test({ route, test, version, effort, maxTokens = null, pricing = null, runDir, runKey = "", onProgress, trackChild, isStopping }) {
  const isV3 = String(version || "").startsWith("v3");
  if (isV3 && test.tier === "cybersec") {
    return runGrokCybersecTest({ route, test, version, effort, pricing, runDir, runKey, onProgress, trackChild, isStopping });
  }

  const started = Date.now();
  const budget = resolveTestTimeBudgetMs({ isV3 });
  const workDir = path.join(runDir, "work");
  const statePath = path.join(runDir, "cli.json");
  const eventsPath = path.join(runDir, "events.jsonl");
  const key = `${test.id}|${version || ""}|${route.harness}|${route.model}|${effort || ""}|${runKey}`;
  fs.mkdirSync(workDir, { recursive: true });

  const caps = new Set(Array.isArray(test.capabilities) ? test.capabilities : []);
  const isTooling = isV3 && (test.tier === "tooling" || caps.size > 0);
  const detectedTools = isTooling ? detectTools({ rootDir: import.meta.dirname }) : null;
  const hasElevenLabs = Boolean(isTooling && caps.has("elevenlabs") && detectedTools?.elevenlabsConfigured);
  let elProxy = null;

  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch {}
  if (saved?.key !== key) saved = null;

  const baseElapsedMs = Math.max(0, Number(saved?.elapsedMs || 0));
  const totalElapsedMs = () => baseElapsedMs + (Date.now() - started);
  const grokBin = grokExe() || "grok";
  const cliEffort = mapGrokEffort(effort, route.model);
  const fallbackPricing = { prompt: 3 / 1e6, completion: 15 / 1e6, input_cache_read: 0.75 / 1e6 };

  let sessionId = saved?.sessionId || null;
  let steps = Number(saved?.steps || 0);
  let inTokens = Number(saved?.inTokens || 0);
  let cachedTokens = Number(saved?.cachedTokens || 0);
  let outTokens = Number(saved?.outTokens || 0);
  let reasoningTokens = Number(saved?.reasoningTokens || 0);
  let wrapupSent = Boolean(saved?.wrapupSent);
  let hitTimeLimit = Boolean(saved?.finished && saved.timedOut);
  let finalText = saved?.finalText || "";
  let lastError = null;

  const usageReport = () => ({
    prompt_tokens: inTokens,
    cached_tokens: cachedTokens,
    completion_tokens: outTokens,
    reasoning_tokens: reasoningTokens,
    total_tokens: inTokens + outTokens,
    planPricedCost: calcListCost({ inTokens, cachedTokens, outTokens, pricing, fallbackPricing })
  });

  const saveState = (finished = false) => {
    writeJsonAtomic(statePath, {
      key,
      harness: "grok",
      model: route.model,
      effort: cliEffort,
      sessionId,
      steps,
      inTokens,
      cachedTokens,
      outTokens,
      reasoningTokens,
      planCost: usageReport().planPricedCost,
      elapsedMs: totalElapsedMs(),
      wrapupSent,
      timedOut: hitTimeLimit,
      finished,
      finalText: finalText.slice(-1000)
    });
  };

  const env = cleanAgentEnv({ allowToolVars: isTooling });

  try {
    if (hasElevenLabs) {
      elProxy = await startLocalElevenLabsProxy(workDir, runDir);
    }
    const fullPrompt = buildV3CliPrompt({ test, version, isV3, workDir, harness: "grok", isTooling, caps, detectedTools, elProxy });
    let nextPromptOverride = null;
    for (let attempt = 0; attempt < CLI_ATTEMPTS && !saved?.finished; attempt++) {
      const budgeted = resolveAttemptBudget({
        budget,
        elapsedMs: totalElapsedMs(),
        wrapupSent,
        workDir,
        onWrapup: () => { wrapupSent = true; saveState(false); }
      });
      if (budgeted.done) {
        hitTimeLimit = true;
        lastError = null;
        break;
      }
      if (budgeted.promptOverride) nextPromptOverride = budgeted.promptOverride;
      const attemptDeadline = budgeted.deadline;

      const stepPrompt = nextPromptOverride || (sessionId ? "Continue and finish the task." : fullPrompt);
      nextPromptOverride = null;

      const args = buildGrokArgs({
        model: route.model,
        workDir,
        effort: cliEffort,
        isTooling,
        isCybersec: false,
        sessionId
      });

      let attemptIn = 0;
      let attemptCache = 0;
      let attemptOut = 0;
      let attemptThink = 0;
      const streamState = {
        sessionId,
        gotResult: false,
        finalText,
        lastAssistantText: "",
        servedModel: null,
        err: null,
        onSession: (id) => {
          sessionId = id;
          saveState(false);
        },
        onStep: () => {
          steps++;
          onProgress({ phase: wrapupSent ? "wrap-up" : "agent loop", step: steps, elapsedMs: totalElapsedMs() });
          saveState(false);
        },
        addUsage: (u) => {
          attemptIn = Math.max(attemptIn, Number(u.input || 0));
          attemptCache = Math.max(attemptCache, Number(u.cached || 0));
          attemptOut = Math.max(attemptOut, Number(u.output || 0));
          attemptThink = Math.max(attemptThink, Number(u.reasoning || 0));
        }
      };

      const result = await spawnStreamAttempt({
        cmd: grokBin,
        args,
        cwd: workDir,
        env,
        stdinText: stepPrompt,
        trackChild,
        ...attemptDeadline,
        onLine: (line) => {
          try { fs.appendFileSync(eventsPath, line + "\n"); } catch {}
          if (!line.startsWith("{")) return false;
          let ev;
          try { ev = JSON.parse(line); } catch { return false; }
          return consumeGrokStreamEvent(ev, streamState);
        }
      });

      inTokens += attemptIn;
      cachedTokens += attemptCache;
      outTokens += attemptOut;
      reasoningTokens += attemptThink;
      finalText = streamState.finalText || finalText;
      saveState(false);

      if (isStopping()) throw new Error("Stopped");
      if (result.deadlineReason === "wrapup") {
        wrapupSent = true;
        saveState(false);
        const remainMs = Math.max(60_000, budget.maxMs - totalElapsedMs());
        nextPromptOverride = buildWrapupReminderPrompt({ maxMs: budget.maxMs, remainMs });
        onProgress({ phase: "wrap-up", step: steps, elapsedMs: totalElapsedMs() });
        attempt--;
        continue;
      }
      if (result.deadlineReason === "time_limit") {
        hitTimeLimit = true;
        lastError = null;
        break;
      }
      if (result.code === 0 && (streamState.gotResult || fs.existsSync(path.join(workDir, "index.html"))) && !streamState.err) {
        lastError = null;
        break;
      }
      lastError = streamState.err || result.detail || `grok exit ${result.code}`;
      onProgress({ phase: "provider-retry", step: steps, elapsedMs: totalElapsedMs(), providerError: String(lastError).slice(0, 140) });
      if (classifyCliFallbackError(lastError)) break;
    }

    if (lastError) throw cliFailureError(route.via, lastError);
    saveState(true);
    const finishReason = hitTimeLimit ? "time_limit" : "done";
    const usage = usageReport();
    const durationMs = totalElapsedMs();
    const bundled = finalizeBundle({
      test, workDir, runDir, modelLabel: route.model, caps, finalText, hitTimeLimit, isTooling, usageReport: usage, durationMs, finishReason
    });
    return {
      output: bundled.output,
      finishReason,
      correctness: null,
      durationMs,
      usage,
      metadata: {
        task: test.id,
        model: route.model,
        source: route.harness,
        via: route.via,
        battery: version,
        status: "complete",
        steps,
        finished: true,
        timedOut: hitTimeLimit,
        files: bundled.files,
        outputPath: bundled.outputPath,
        workDir
      }
    };
  } finally {
    if (elProxy) await elProxy.close();
  }
}
