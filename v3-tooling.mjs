// V3 tool-enabled workspace harness: tool schema selection, host-aware system prompts,
// workspace-jailed command execution with secret scrubbing, and host-proxied ElevenLabs audio tools.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  ONESHOT_TOOL_SCHEMA,
  RUN_COMMAND_TOOL_SCHEMA,
  ELEVENLABS_TOOL_SCHEMA,
  TOOLING_SYSTEM_PROMPT,
  V3_VERSION,
  buildPromptBlueprint,
  getTestById
} from "./benchmark-config.mjs";
import { detectTools, scrubChildEnv, redactSecretValues } from "./tool-discovery.mjs";

const IS_WIN = process.platform === "win32";
const SHELL_CAPABILITIES = new Set(["shell", "desktop", "blender", "godot", "rust", "hyperframes"]);
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_STREAM_BYTES = 16 * 1024;
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const SAFE_AUDIO_EXTS = new Set([".mp3", ".wav", ".ogg", ".m4a"]);

const ELEVENLABS_MUSIC_URL = "https://api.elevenlabs.io/v1/music";
const ELEVENLABS_SFX_URL = "https://api.elevenlabs.io/v1/sound-generation";
export const DEFAULT_V3_TEST_MAX_MS = 180 * 60_000;
export const DEFAULT_V3_TEST_WRAPUP_MS = 150 * 60_000;

/**
 * Resolves the fair per-test wall-clock budget and wrap-up reminder time.
 * V3 defaults to 180 min max with a wrap-up reminder at 150 min; V2 stays unbounded
 * unless PG_TEST_MAX_MS is explicitly set. Set PG_TEST_MAX_MS=0 to disable.
 */
export function resolveTestTimeBudgetMs({ isV3 = true } = {}) {
  const rawMax = process.env.PG_TEST_MAX_MS;
  let maxMs;
  if (rawMax !== undefined && String(rawMax).trim() !== "") {
    const cleaned = String(rawMax).trim().toLowerCase();
    if (cleaned === "0" || cleaned === "off" || cleaned === "none" || cleaned === "false") {
      return { maxMs: 0, wrapupMs: 0 };
    }
    const parsed = Number(cleaned);
    maxMs = Number.isFinite(parsed) && parsed > 0 ? Math.max(60_000, Math.round(parsed)) : (isV3 ? DEFAULT_V3_TEST_MAX_MS : 0);
  } else {
    maxMs = isV3 ? DEFAULT_V3_TEST_MAX_MS : 0;
  }
  if (maxMs <= 0) return { maxMs: 0, wrapupMs: 0 };

  const rawWrap = process.env.PG_TEST_WRAPUP_MS;
  let wrapupMs;
  if (rawWrap !== undefined && String(rawWrap).trim() !== "") {
    const cleaned = String(rawWrap).trim().toLowerCase();
    if (cleaned === "0" || cleaned === "off" || cleaned === "none" || cleaned === "false") {
      wrapupMs = 0;
    } else {
      const parsed = Number(cleaned);
      wrapupMs = Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.round(parsed), Math.max(0, maxMs - 60_000)) : 0;
    }
  } else {
    const defaultLead = Math.min(30 * 60_000, Math.round(maxMs * 0.2));
    wrapupMs = Math.max(60_000, maxMs - defaultLead);
    if (wrapupMs >= maxMs) wrapupMs = 0;
  }
  return { maxMs, wrapupMs };
}

export function buildWrapupReminderPrompt({ maxMs, remainMs }) {
  const totalMin = Math.max(1, Math.round(Number(maxMs || DEFAULT_V3_TEST_MAX_MS) / 60_000));
  const remainMin = Math.max(1, Math.round(Number(remainMs || 15 * 60_000) / 60_000));
  return (
    `TIME WARNING: You have about ${remainMin} minute${remainMin === 1 ? "" : "s"} left on the ${totalMin}-minute benchmark clock. ` +
    `Stop adding new features right now. Verify your main deliverable (index.html and all referenced assets) loads cleanly, ` +
    `clean up any temporary build or browser caches, and finish cleanly.`
  );
}

function isInsideDir(base, candidate) {
  const rel = path.relative(base, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function realAncestorInside(baseReal, target) {
  let cur = target;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  try {
    return isInsideDir(baseReal, fs.realpathSync(cur));
  } catch {
    return false;
  }
}

function toPosix(p) {
  return String(p || "").split(path.sep).join("/");
}

function redactAll(text, extraSecret = "") {
  let out = redactSecretValues(String(text ?? ""), process.env);
  if (extraSecret && out.includes(extraSecret)) {
    out = out.replaceAll(extraSecret, "[REDACTED]");
  }
  return out;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Builds the exact tool schema for a V3 tooling test based on its capabilities.
 */
export function buildV3ToolSchema(test, _detectedTools) {
  const caps = new Set(Array.isArray(test?.capabilities) ? test.capabilities : []);
  const fileTools = ONESHOT_TOOL_SCHEMA.slice(0, 4);
  const doneTool = ONESHOT_TOOL_SCHEMA[4];
  const tools = [...fileTools];

  const needsShell = [...caps].some(cap => SHELL_CAPABILITIES.has(cap));
  if (needsShell) tools.push(RUN_COMMAND_TOOL_SCHEMA);
  if (caps.has("elevenlabs")) tools.push(...ELEVENLABS_TOOL_SCHEMA);

  tools.push(doneTool);
  return tools;
}

/** What the runner says when a model stalls mid-run. The prompt viewer lists these too. */
export function buildFollowUpPrompts(tools) {
  const hint = (tools || []).map(tool => tool.function.name).filter(name => name !== "done").join("/");
  return {
    emptyReply: `Your previous reply was empty. Continue using the tools (${hint}), or call done() if finished.`,
    noToolCall: `Keep going using the tools (${hint}), or call done() if finished.`,
    starved: "Your last reply spent the whole token budget thinking and saved nothing. Write the project in pieces: call write_file with the first file now, then keep going with write_file and append_file."
  };
}

/** The one time-budget line every clocked V3 prompt carries. Empty when the clock is off. */
export function buildTimeBudgetLine() {
  const { maxMs, wrapupMs } = resolveTestTimeBudgetMs({ isV3: true });
  if (maxMs <= 0) return "";
  const reminder = wrapupMs > 0 ? `, with a wrap-up reminder at ${Math.round(wrapupMs / 60_000)} minutes` : "";
  return `Time budget: ${Math.round(maxMs / 60_000)} minutes total${reminder}.`;
}

/** V3 tooling system prompt: where the model is, which host tools exist, and the clock. */
export function buildV3ToolingSystemPrompt(test, detectedTools) {
  const tools = detectedTools || detectTools();
  const caps = new Set(Array.isArray(test?.capabilities) ? test.capabilities : []);
  const needsShell = [...caps].some(cap => SHELL_CAPABILITIES.has(cap));
  const usesHyperframes = caps.has("hyperframes") || test?.render === "hyperframes";
  const describe = (label, tool) => tool?.available
    ? `- ${label}: installed (${tool.version?.replace(/ Copyright.*$/, "") || "version unknown"}). Command: ${tool.command}`
    : `- ${label}: not installed on this host.`;

  const lines = [];
  if (needsShell) {
    lines.push("- Shell: run_command runs installed programs inside the project folder. Its environment holds no API keys.");
    lines.push("- Dependencies: the shell has network access, so npm and pip can install packages into the project folder.");
  }
  if (caps.has("blender")) lines.push(describe("Blender", tools.blender));
  if (caps.has("godot")) lines.push(describe("Godot", tools.godot));
  if (caps.has("rust")) lines.push(describe("Rust / Cargo", tools.cargo));
  if (usesHyperframes) {
    lines.push(tools.hyperframes?.available && tools.hyperframes.viaNpx
      ? "- HyperFrames: available through npx. Command: npx hyperframes"
      : describe("HyperFrames", tools.hyperframes));
    lines.push("- The studio renders index.html to video with HyperFrames after done().");
  }
  if (caps.has("elevenlabs")) {
    lines.push(tools.elevenlabsConfigured
      ? "- ElevenLabs: available through generate_music and generate_sfx, which save audio files into the project folder."
      : "- ElevenLabs: not configured on this host. generate_music and generate_sfx will return an error.");
  }
  if (needsShell) {
    for (const [label, tool] of [["Node", tools.node], ["Python", tools.python], ["ffmpeg", tools.ffmpeg]]) {
      if (tool) lines.push(describe(label, tool));
    }
  }

  const budget = buildTimeBudgetLine();
  return [
    TOOLING_SYSTEM_PROMPT,
    `Host tools (detected at run start):\n${lines.join("\n")}`,
    ...(budget ? [budget] : [])
  ].join("\n\n");
}

/**
 * The exact prompts a run sends, with live host tools and the clock filled in. The runners send
 * these messages and /api/tests/prompts shows them, so the viewer can't drift from the model's view.
 * V2 blueprints pass through untouched.
 */
export function buildRuntimePromptBlueprint(testId, version, detectedTools) {
  const blueprint = buildPromptBlueprint(testId, version);
  if (!blueprint || blueprint.version !== V3_VERSION) return blueprint;
  const test = getTestById(testId, blueprint.version);
  // Cybersec challenges run without a clock, so their prompt doesn't claim one.
  if (blueprint.kind === "cybersec") return blueprint;

  const budget = buildTimeBudgetLine();
  const system = blueprint.kind === "tooling"
    ? buildV3ToolingSystemPrompt(test, detectedTools)
    : blueprint.kind === "oneshot" && budget
      ? `${blueprint.system}\n\n${budget}`
      : blueprint.system;
  const { maxMs, wrapupMs } = resolveTestTimeBudgetMs({ isV3: true });
  const followUps = [];
  if (wrapupMs > 0) followUps.push({
    when: `Once, at ${Math.round(wrapupMs / 60_000)} minutes`,
    content: buildWrapupReminderPrompt({ maxMs, remainMs: maxMs - wrapupMs })
  });
  if (blueprint.kind !== "collab") {
    const nudges = buildFollowUpPrompts(blueprint.tools);
    followUps.push(
      { when: "Only if a reply comes back empty", content: nudges.emptyReply },
      { when: "Only if a reply uses no tool", content: nudges.noToolCall },
      { when: "Only if thinking uses the whole token budget twice", content: nudges.starved }
    );
  }
  return {
    ...blueprint,
    system,
    ...(blueprint.videoSystem ? { videoSystem: buildV3ToolingSystemPrompt(test, detectedTools) } : {}),
    messages: blueprint.messages.map((message, index) => index === 0 ? { ...message, content: system } : message),
    timeBudget: { maxMs, wrapupMs },
    followUps
  };
}

function resolveLogicalCommand(command, args, detectedTools) {
  const trimmed = String(command || "").trim();
  const baseArgs = Array.isArray(args) ? args.map(a => String(a)) : [];
  if (!detectedTools || typeof detectedTools !== "object") {
    return { resolvedCommand: trimmed, finalArgs: baseArgs };
  }
  const hasSep = /[\\/]/.test(trimmed);
  if (hasSep) return { resolvedCommand: trimmed, finalArgs: baseArgs };

  const lower = trimmed.toLowerCase();
  const map = {
    blender: "blender",
    godot: "godot",
    godot4: "godot",
    cargo: "cargo",
    rustc: "rustc",
    ffmpeg: "ffmpeg",
    hyperframes: "hyperframes",
    python: "python",
    python3: "python",
    node: "node"
  };
  const key = map[lower];
  if (!key) return { resolvedCommand: trimmed, finalArgs: baseArgs };

  const entry = detectedTools[key];
  if (!entry?.available) return { resolvedCommand: trimmed, finalArgs: baseArgs };

  if (key === "hyperframes" && entry.viaNpx) {
    const prefix = Array.isArray(entry.argsPrefix) ? entry.argsPrefix : ["hyperframes"];
    return {
      resolvedCommand: entry.path || entry.command || "npx",
      finalArgs: [...prefix, ...baseArgs]
    };
  }
  return {
    resolvedCommand: entry.path || entry.command || trimmed,
    finalArgs: baseArgs
  };
}

function terminateTree(child) {
  if (!child || !child.pid) return;
  try {
    if (IS_WIN) {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        windowsHide: true,
        stdio: "ignore"
      });
      killer.unref?.();
      try { child.kill(); } catch {}
    } else {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        try { child.kill("SIGTERM"); } catch {}
      }
      const hardKill = setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch {}
        }
      }, 1500);
      hardKill.unref?.();
    }
  } catch {}
}

function makeBoundedCollector(limitBytes = MAX_STREAM_BYTES) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (bytes >= limitBytes) {
        truncated = true;
        return;
      }
      const remaining = limitBytes - bytes;
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        bytes = limitBytes;
        truncated = true;
      } else {
        chunks.push(buf);
        bytes += buf.length;
      }
    },
    text() {
      const raw = Buffer.concat(chunks).toString("utf8");
      return truncated ? `${raw}\n...[truncated at ${limitBytes} bytes]` : raw;
    },
    get truncated() {
      return truncated;
    }
  };
}

/**
 * Executes a workspace-jailed command with strict cwd validation, scrubbed child env,
 * bounded stdout/stderr, timeout tree-kill, and defense-in-depth secret redaction.
 */
export async function executeWorkspaceCommand({
  workspaceDir,
  command,
  args = [],
  cwd = ".",
  timeoutMs,
  timeout_ms,
  detectedTools,
  isolatedHomeDir
} = {}) {
  const started = Date.now();
  const baseResult = {
    ok: false,
    exitCode: null,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 0,
    error: null
  };

  if (!workspaceDir || typeof workspaceDir !== "string") {
    return { ...baseResult, error: "workspaceDir is required" };
  }
  const workspaceAbs = path.resolve(workspaceDir);
  if (!fs.existsSync(workspaceAbs) || !fs.statSync(workspaceAbs).isDirectory()) {
    return { ...baseResult, error: "workspaceDir does not exist or is not a directory" };
  }
  const workspaceReal = fs.realpathSync(workspaceAbs);

  const rawCmd = String(command ?? "").trim();
  if (!rawCmd || rawCmd.includes("\0")) {
    return { ...baseResult, error: "command must be a non-empty string" };
  }

  const rawCwd = cwd == null || cwd === "" ? "." : String(cwd);
  if (rawCwd.includes("\0")) {
    return { ...baseResult, error: "Path traversal blocked: invalid cwd" };
  }
  if (!IS_WIN && /^[A-Za-z]:[\\/]/.test(rawCwd.trim())) {
    return { ...baseResult, error: "Path traversal blocked: cwd escapes workspace directory" };
  }
  const candidateCwd = path.resolve(workspaceReal, rawCwd);
  if (!isInsideDir(workspaceReal, candidateCwd)) {
    return { ...baseResult, error: `Path traversal blocked: cwd escapes workspace directory (${rawCwd})` };
  }
  if (!fs.existsSync(candidateCwd)) {
    return { ...baseResult, error: `Working directory does not exist in workspace: ${rawCwd}` };
  }
  let realCwd;
  try {
    realCwd = fs.realpathSync(candidateCwd);
  } catch (err) {
    return { ...baseResult, error: `Unable to resolve working directory: ${redactAll(err?.message || err)}` };
  }
  if (!isInsideDir(workspaceReal, realCwd)) {
    return { ...baseResult, error: `Path traversal blocked: cwd symlink escapes workspace directory (${rawCwd})` };
  }
  if (!fs.statSync(realCwd).isDirectory()) {
    return { ...baseResult, error: `Working directory is not a directory: ${rawCwd}` };
  }

  if (args != null && !Array.isArray(args)) {
    return { ...baseResult, error: "args must be an array of strings" };
  }

  // If command is a relative path with separators (e.g. ./script.sh or ../outside), jail it inside workspace.
  const isRelPathCmd =
    !path.isAbsolute(rawCmd) &&
    (/[\\/]/.test(rawCmd) || rawCmd === "." || rawCmd === "..");
  if (isRelPathCmd) {
    const resolvedRelCmd = path.resolve(realCwd, rawCmd);
    if (!isInsideDir(workspaceReal, resolvedRelCmd)) {
      return { ...baseResult, error: `Path traversal blocked: command escapes workspace directory (${rawCmd})` };
    }
    if (fs.existsSync(resolvedRelCmd)) {
      const realCmdPath = fs.realpathSync(resolvedRelCmd);
      if (!isInsideDir(workspaceReal, realCmdPath)) {
        return { ...baseResult, error: `Path traversal blocked: command symlink escapes workspace directory (${rawCmd})` };
      }
    }
  }

  const { resolvedCommand, finalArgs } = resolveLogicalCommand(rawCmd, args || [], detectedTools);
  const requestedTimeout = timeoutMs ?? timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const clampedTimeout = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(MIN_TIMEOUT_MS, Number.isFinite(Number(requestedTimeout)) ? Number(requestedTimeout) : DEFAULT_TIMEOUT_MS)
  );
  const env = scrubChildEnv(process.env, { isolatedHomeDir });
  const useShell = IS_WIN && (/\.(?:cmd|bat)$/i.test(resolvedCommand) || resolvedCommand.toLowerCase() === "npx");

  return new Promise((resolve) => {
    const stdoutCol = makeBoundedCollector(MAX_STREAM_BYTES);
    const stderrCol = makeBoundedCollector(MAX_STREAM_BYTES);
    let timedOut = false;
    let settled = false;
    let timer = null;

    const finish = (patch) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = redactAll(stdoutCol.text());
      const stderr = redactAll(stderrCol.text());
      const error = patch.error ? redactAll(patch.error) : null;
      resolve({
        ...baseResult,
        command: resolvedCommand,
        args: finalArgs,
        cwd: toPosix(path.relative(workspaceReal, realCwd)) || ".",
        stdout,
        stderr,
        stdoutTruncated: stdoutCol.truncated,
        stderrTruncated: stderrCol.truncated,
        durationMs: Date.now() - started,
        ...patch,
        error
      });
    };

    let child;
    try {
      child = spawn(resolvedCommand, finalArgs, {
        cwd: realCwd,
        env,
        shell: useShell,
        detached: !IS_WIN,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (err) {
      const msg = err?.code === "ENOENT"
        ? `Executable not found: ${resolvedCommand}`
        : `Failed to launch command: ${err?.message || err}`;
      return finish({ ok: false, exitCode: null, timedOut: false, error: msg });
    }

    timer = setTimeout(() => {
      timedOut = true;
      terminateTree(child);
    }, clampedTimeout);

    child.stdout?.on("data", chunk => stdoutCol.push(chunk));
    child.stderr?.on("data", chunk => stderrCol.push(chunk));

    child.on("error", (err) => {
      const msg = err?.code === "ENOENT"
        ? `Executable not found: ${resolvedCommand}`
        : `Command failed to start (${err?.code || "ERR"}): ${err?.message || err}`;
      finish({ ok: false, exitCode: null, timedOut, error: msg });
    });

    child.on("close", (code, signal) => {
      if (timedOut) {
        return finish({
          ok: false,
          exitCode: code,
          signal: signal || null,
          timedOut: true,
          error: `Command timed out after ${clampedTimeout}ms`
        });
      }
      const ok = code === 0;
      finish({
        ok,
        exitCode: code,
        signal: signal || null,
        timedOut: false,
        error: ok ? null : `Command exited with code ${code}${signal ? ` (signal ${signal})` : ""}`
      });
    });
  });
}

function resolveSafeAudioTarget(workspaceDir, rawOutputPath, fallbackPath) {
  if (!workspaceDir || typeof workspaceDir !== "string") {
    return { error: "workspaceDir is required" };
  }
  const workspaceAbs = path.resolve(workspaceDir);
  if (!fs.existsSync(workspaceAbs) || !fs.statSync(workspaceAbs).isDirectory()) {
    return { error: "workspaceDir does not exist or is not a directory" };
  }
  const workspaceReal = fs.realpathSync(workspaceAbs);

  let relInput = String(rawOutputPath || fallbackPath || "").trim();
  if (!relInput) relInput = fallbackPath;
  if (relInput.includes("\0") || /[\r\n]/.test(relInput)) {
    return { error: "Invalid outputPath" };
  }
  if (path.isAbsolute(relInput) || /^[A-Za-z]:[\\/]/.test(relInput)) {
    return { error: `Path traversal blocked: outputPath must be relative to workspace (${relInput})` };
  }

  let ext = path.extname(relInput).toLowerCase();
  if (!ext) {
    relInput += ".mp3";
    ext = ".mp3";
  }
  if (!SAFE_AUDIO_EXTS.has(ext)) {
    return { error: `outputPath must use a safe audio extension (.mp3, .wav, .ogg, .m4a): ${relInput}` };
  }

  const targetAbs = path.resolve(workspaceReal, relInput);
  if (!isInsideDir(workspaceReal, targetAbs) || !realAncestorInside(workspaceReal, targetAbs)) {
    return { error: `Path traversal blocked: outputPath escapes workspace (${relInput})` };
  }
  if (fs.existsSync(targetAbs)) {
    const lst = fs.lstatSync(targetAbs);
    if (lst.isSymbolicLink() || lst.isDirectory()) {
      return { error: `Invalid destination path: ${relInput}` };
    }
  }

  return {
    workspaceReal,
    targetAbs,
    relPath: toPosix(path.relative(workspaceReal, targetAbs))
  };
}

async function runElevenLabsProxy({
  workspaceDir,
  endpointUrl,
  payload,
  outputPath,
  defaultOutputPath,
  durationSeconds,
  fetchImpl = fetch
}) {
  const apiKey = String(process.env.ELEVENLABS_API_KEY || "").trim();
  if (!apiKey) {
    return { ok: false, error: "ELEVENLABS_API_KEY is not configured on this host." };
  }

  const resolved = resolveSafeAudioTarget(workspaceDir, outputPath, defaultOutputPath);
  if (resolved.error) {
    return { ok: false, error: resolved.error };
  }

  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "fetch implementation is unavailable on this host." };
  }

  try {
    const response = await fetchImpl(endpointUrl, {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg"
      },
      body: JSON.stringify(payload),
      signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(120_000)
        : undefined
    });

    if (!response.ok) {
      let errBody = "";
      try {
        errBody = (await response.text()).slice(0, 500);
      } catch {}
      const cleanBody = redactAll(errBody, apiKey).trim();
      return {
        ok: false,
        status: response.status,
        error: redactAll(
          `ElevenLabs API error (HTTP ${response.status})${cleanBody ? `: ${cleanBody}` : ""}`,
          apiKey
        )
      };
    }

    const arrayBuf = await response.arrayBuffer();
    const buf = Buffer.isBuffer(arrayBuf)
      ? arrayBuf
      : (ArrayBuffer.isView(arrayBuf)
        ? Buffer.from(arrayBuf.buffer, arrayBuf.byteOffset, arrayBuf.byteLength)
        : Buffer.from(arrayBuf));
    if (buf.length === 0) {
      return { ok: false, error: "ElevenLabs API returned an empty audio file." };
    }
    if (buf.length > MAX_AUDIO_BYTES) {
      return { ok: false, error: `Generated audio exceeds maximum size limit (${MAX_AUDIO_BYTES} bytes).` };
    }

    fs.mkdirSync(path.dirname(resolved.targetAbs), { recursive: true });
    if (!realAncestorInside(resolved.workspaceReal, resolved.targetAbs)) {
      return { ok: false, error: "Path traversal blocked while creating audio output directory." };
    }
    fs.writeFileSync(resolved.targetAbs, buf);

    return {
      ok: true,
      path: resolved.relPath,
      bytes: buf.length,
      durationSeconds
    };
  } catch (err) {
    return {
      ok: false,
      error: redactAll(`ElevenLabs request failed: ${err?.message || err}`, apiKey)
    };
  }
}

/**
 * Host-proxied ElevenLabs music generator. Reads ELEVENLABS_API_KEY inside host Node only,
 * writes the binary audio directly into workspaceDir, and never exposes the key.
 */
export async function executeElevenLabsMusic({
  workspaceDir,
  prompt,
  durationSeconds,
  duration_seconds,
  outputPath,
  output_path,
  fetchImpl = fetch
} = {}) {
  const cleanPrompt = String(prompt ?? "").trim();
  if (!cleanPrompt) {
    return { ok: false, error: "prompt is required for generate_music." };
  }
  const rawDur = durationSeconds ?? duration_seconds ?? 30;
  const clampedDuration = Math.min(300, Math.max(3, Number.isFinite(Number(rawDur)) ? Number(rawDur) : 30));

  return runElevenLabsProxy({
    workspaceDir,
    endpointUrl: ELEVENLABS_MUSIC_URL,
    payload: {
      prompt: cleanPrompt,
      music_length_ms: Math.round(clampedDuration * 1000)
    },
    outputPath: outputPath ?? output_path ?? "audio/music.mp3",
    defaultOutputPath: "audio/music.mp3",
    durationSeconds: clampedDuration,
    fetchImpl
  });
}

/**
 * Host-proxied ElevenLabs sound-effect generator. Reads ELEVENLABS_API_KEY inside host Node only,
 * writes the binary audio directly into workspaceDir, and never exposes the key.
 */
export async function executeElevenLabsSfx({
  workspaceDir,
  prompt,
  durationSeconds,
  duration_seconds,
  outputPath,
  output_path,
  promptInfluence,
  prompt_influence,
  fetchImpl = fetch
} = {}) {
  const cleanPrompt = String(prompt ?? "").trim();
  if (!cleanPrompt) {
    return { ok: false, error: "prompt is required for generate_sfx." };
  }
  const rawDur = durationSeconds ?? duration_seconds ?? 5;
  const clampedDuration = Math.min(22, Math.max(0.5, Number.isFinite(Number(rawDur)) ? Number(rawDur) : 5));
  const rawInfluence = promptInfluence ?? prompt_influence ?? 0.3;
  const clampedInfluence = Math.min(1, Math.max(0, Number.isFinite(Number(rawInfluence)) ? Number(rawInfluence) : 0.3));

  return runElevenLabsProxy({
    workspaceDir,
    endpointUrl: ELEVENLABS_SFX_URL,
    payload: {
      text: cleanPrompt,
      duration_seconds: clampedDuration,
      prompt_influence: clampedInfluence
    },
    outputPath: outputPath ?? output_path ?? "audio/sfx.mp3",
    defaultOutputPath: "audio/sfx.mp3",
    durationSeconds: clampedDuration,
    fetchImpl
  });
}

/**
 * Builds a clean self-contained HTML artifact card when a V3 tooling run produces
 * Godot, Rust, Blender, or multi-file workspace artifacts without an index.html entry point.
 */
export function buildWorkspaceArtifactViewerHtml({
  test,
  model,
  files = [],
  toolsUsed = [],
  summary = ""
} = {}) {
  const fileNames = files.map(f => String(f?.path || f));
  const hasGodot = fileNames.some(p => p === "project.godot" || p.endsWith("/project.godot") || p.endsWith(".tscn"));
  const hasRust = fileNames.some(p => p === "Cargo.toml" || p.endsWith("/Cargo.toml"));
  const hasBlender = fileNames.some(p => /\.(?:blend|glb|gltf|py)$/i.test(p));

  const projectBadges = [];
  if (hasGodot) projectBadges.push("Godot Project");
  if (hasRust) projectBadges.push("Rust / Cargo Project");
  if (hasBlender) projectBadges.push("Blender / 3D Assets");
  if (!projectBadges.length) projectBadges.push("V3 Tooling Workspace");

  const instructions = [];
  if (hasRust) instructions.push("Run <code>cargo run</code> inside the workspace folder to launch the Rust web UI server.");
  if (hasGodot) instructions.push("Open <code>project.godot</code> in Godot 4 or launch with <code>godot --path .</code>.");
  if (hasBlender) instructions.push("Inspect exported 3D assets or Blender scripts directly in the workspace folder.");
  if (!instructions.length) instructions.push("Inspect the generated project files listed below inside the run workspace folder.");

  const formatBytes = (n) => {
    const num = Number(n || 0);
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
    return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  };

  const rowsHtml = files.slice(0, 200).map(f => {
    const p = escapeHtml(f?.path || String(f));
    const sz = escapeHtml(formatBytes(f?.bytes));
    return `<tr><td class="file-path">${p}</td><td class="file-size">${sz}</td></tr>`;
  }).join("");

  const toolChips = toolsUsed.length
    ? toolsUsed.map(t => `<span class="chip">${escapeHtml(t)}</span>`).join("")
    : `<span class="chip muted">No external tools recorded</span>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(test?.name || "V3 Workspace Output")}</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background: #0b0e14;
    color: #e6edf7;
    font: 14px/1.55 system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    padding: 28px;
  }
  .card {
    max-width: 900px;
    margin: 0 auto;
    background: #121722;
    border: 1px solid #242d3f;
    border-radius: 14px;
    padding: 24px 28px;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
  }
  .badges { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
  .badge {
    font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    padding: 5px 10px;
    border-radius: 999px;
    background: rgba(68, 216, 255, 0.12);
    border: 1px solid rgba(68, 216, 255, 0.35);
    color: #7ee3ff;
  }
  h1 { margin: 0 0 6px; font-size: 22px; }
  .sub { color: #8c9bb3; margin: 0 0 18px; }
  .section { margin-top: 20px; }
  .section h2 {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: #9bb0cf;
    margin: 0 0 10px;
  }
  .box {
    background: #0d121b;
    border: 1px solid #20293a;
    border-radius: 10px;
    padding: 14px 16px;
  }
  .box ul { margin: 0; padding-left: 18px; }
  .box li { margin: 4px 0; }
  code {
    background: #161e2e;
    border: 1px solid #28344b;
    border-radius: 4px;
    padding: 1px 6px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #b8ff3c;
  }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    background: #172033;
    border: 1px solid #2a3954;
    border-radius: 6px;
    padding: 4px 9px;
    font: 12px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #d6e4ff;
  }
  .chip.muted { color: #7e8da6; }
  table {
    width: 100%;
    border-collapse: collapse;
    font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  td {
    padding: 7px 10px;
    border-bottom: 1px solid #1c2434;
  }
  tr:last-child td { border-bottom: none; }
  .file-path { color: #e2ecff; word-break: break-all; }
  .file-size { color: #8c9bb3; text-align: right; white-space: nowrap; }
</style>
</head>
<body>
  <div class="card">
    <div class="badges">
      <span class="badge">Proving Ground V3</span>
      ${projectBadges.map(b => `<span class="badge">${escapeHtml(b)}</span>`).join("")}
    </div>
    <h1>${escapeHtml(test?.name || "Workspace Artifact Summary")}</h1>
    <p class="sub">Model: ${escapeHtml(model || "unknown")} · ${files.length} workspace file${files.length === 1 ? "" : "s"} produced (no root index.html)</p>
    ${summary ? `<div class="section"><h2>Model Summary</h2><div class="box">${escapeHtml(summary)}</div></div>` : ""}
    <div class="section">
      <h2>How To Run / Inspect</h2>
      <div class="box"><ul>${instructions.map(i => `<li>${i}</li>`).join("")}</ul></div>
    </div>
    <div class="section">
      <h2>Tools Used</h2>
      <div class="chips">${toolChips}</div>
    </div>
    <div class="section">
      <h2>Workspace Files (${files.length})</h2>
      <div class="box">
        <table><tbody>${rowsHtml || `<tr><td class="file-path">(no files)</td><td class="file-size">0 B</td></tr>`}</tbody></table>
      </div>
    </div>
  </div>
</body>
</html>
`;
}
