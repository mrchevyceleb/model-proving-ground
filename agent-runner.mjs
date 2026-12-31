#!/usr/bin/env node
/**
 * Stone Labs Proving Ground - benchmark runner (V2 one-shot & V3 tooling/collab/cybersec)
 *
 *   node agent-runner.mjs elden-ring --model moonshotai/kimi-k2 [--version v3.0|v2.0]
 *
 * Needs Node 22+ and OPENROUTER_API_KEY in the environment (or the matching
 * direct-provider key for --source).
 * - V2 (v2.0) and V3 oneshot tests: empty folder and list/read/write/append/done file tools
 *   only (zero shell, zero network, zero repair).
 * - V3 tooling tests: isolated workspace with workspace-jailed run_command (scrubbed env)
 *   and host-proxied ElevenLabs audio tools when enabled by test capabilities.
 * - V3 collab-chat: Phase 1 raw 5-turn Slack chat (zero tools) + Phase 2 HyperFrames 30s video.
 * - V3 cybersec-2026: autograded 10-part synthetic defensive gauntlet via cybersec-adapter.mjs.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import https from "https";
import http from "http";
import { BENCHMARK_VERSION, V2_VERSION, getTestById, normalizeVersion, resolveCollabTurnPrompt } from "./benchmark-config.mjs";
import { bundleWorkspace, findMissingWorkspaceAssets, listWorkspaceFiles, isIgnoredWorkspaceDir } from "./oneshot-bundle.mjs";
import { IMAGE_READ_LIMIT, IMAGE_MAX_INLINE_BYTES, prepareInlineImage, inlineImageBytes, pruneInlineImages, isPayloadTooLargeError, isImageInputUnsupportedError } from "./oneshot-images.mjs";
import { loadStudioProviderKeys } from "./studio-secrets.mjs";
import { detectTools, redactSecretValues } from "./tool-discovery.mjs";
import {
  buildV3ToolSchema,
  buildRuntimePromptBlueprint,
  buildFollowUpPrompts,
  executeWorkspaceCommand,
  executeElevenLabsMusic,
  executeElevenLabsSfx,
  buildWorkspaceArtifactViewerHtml,
  resolveTestTimeBudgetMs,
  buildWrapupReminderPrompt
} from "./v3-tooling.mjs";
import { runCybersecBenchmark, buildCybersecMessages, detectProviderSafetyBlock, createBlockedChallengeResponse } from "./cybersec-adapter.mjs";
import { openCybersecTelemetry, finalizeCybersecRun } from "./cybersec-explainer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadStudioProviderKeys(__dirname);
const OPENROUTER_API = "https://openrouter.ai/api/v1/chat/completions";
const KEY = process.env.OPENROUTER_API_KEY || "";
// Qwen Token Plan key for preview models not on OpenRouter yet.
const QWEN_KEY = process.env.QWEN_API_KEY || "";


/* ---------------- args ---------------- */
const argv = process.argv.slice(2);
const task = argv[0];
function flag(name, def){ const i = argv.indexOf("--"+name); return i>=0 ? argv[i+1] : def; }
let model = flag("model", "z-ai/glm-4.6");
const endpointArg = flag("endpoint", null);
const sourceArg = flag("source", null);
// Resolve endpoint: explicit --endpoint wins; a qwen source without --endpoint
// defaults to the Qwen Token Plan base so a bare `--source qwen` direct run never
// sends the Qwen bearer token to OpenRouter by accident.
const QWEN_DEFAULT_API = (process.env.QWEN_BASE_URL || "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1").replace(new RegExp("/+$"), "") + "/chat/completions";
const ZAI_DEFAULT_API = (process.env.ZAI_BASE_URL || "https://api.z.ai/api/coding/paas/v4").replace(new RegExp("/+$"), "") + "/chat/completions";
const XAI_DEFAULT_API = (process.env.XAI_BASE_URL || "https://api.x.ai/v1").replace(new RegExp("/+$"), "") + "/chat/completions";
const GOOGLE_DEFAULT_API = (process.env.GOOGLE_API_BASE || "https://generativelanguage.googleapis.com/v1beta/openai").replace(new RegExp("/+$"), "") + "/chat/completions";
const MOONSHOT_DEFAULT_API = (process.env.MOONSHOT_BASE_URL || "https://api.moonshot.ai/v1").replace(new RegExp("/+$"), "") + "/chat/completions";
let API = endpointArg || (sourceArg === "qwen" ? QWEN_DEFAULT_API : (sourceArg === "zai" ? ZAI_DEFAULT_API : (sourceArg === "xai" ? XAI_DEFAULT_API : (sourceArg === "google" ? GOOGLE_DEFAULT_API : (sourceArg === "moonshot" ? MOONSHOT_DEFAULT_API : (process.env.PG_MODEL_ENDPOINT || OPENROUTER_API))))));
let localEndpoint = argv.includes("--local") || /^https?:\/\/(localhost|127\.0\.0\.1)(?::\d+)?\//i.test(API);
let SOURCE = sourceArg || (localEndpoint ? "lm-studio" : "openrouter");
let isQwenSource = SOURCE === "qwen";
let isZaiSource = SOURCE === "zai";
let isXaiSource = SOURCE === "xai";
let isGoogleSource = SOURCE === "google";
let isMoonshotSource = SOURCE === "moonshot";
let moonshotMode = isMoonshotSource || isMoonshotEndpoint();
const ZAI_KEY = process.env.ZAI_GLM_CODING_API_KEY || process.env.Z_AI_API_KEY || process.env.ZAI_CODING_CN_API_KEY || "";
const XAI_KEY = process.env.GROK_API_KEY || process.env.XAI_API_KEY || "";
const GOOGLE_KEY = process.env.GOOGLE_API_KEY || "";
const MOONSHOT_KEY = process.env.MOONSHOT_API_KEY || "";
// Auth is provider-driven, not hostname-driven: an LM Studio source never sends a
// bearer token, even when reached over a LAN or Docker hostname.
let isNoAuth = SOURCE === "lm-studio" || localEndpoint;
// Resolve benchmark battery version (--version v2.0|v3.0, defaulting to BENCHMARK_VERSION).
const versionArg = flag("version", null);
const normalizedVersion = versionArg ? normalizeVersion(versionArg) : BENCHMARK_VERSION;
if(!normalizedVersion){
  console.error(`Unknown benchmark version: ${versionArg} (expected v2.0 or v3.0)`);
  process.exit(1);
}
let BENCHMARK_VER = normalizedVersion;
let TEST = getTestById(task, BENCHMARK_VER);
if(!TEST && !versionArg){
  const v2Match = getTestById(task, V2_VERSION);
  if(v2Match){
    TEST = v2Match;
    BENCHMARK_VER = V2_VERSION;
  }
}
if(!TEST){
  console.error("Usage: node agent-runner.mjs <test id> --model <id> [--version v3.0|v2.0] [--max-steps N]");
  process.exit(1);
}
// One-shot tests have no step cap unless --max-steps asks for one.
const MAX_STEPS = flag("max-steps", null) ? parseInt(flag("max-steps")) : TEST?.maxSteps || Infinity;
const REASONING_LEVEL = flag("reasoning", null);
const IS_TOOLING_TEST = TEST.tier === "tooling";
const IS_V3_COLLAB_VIDEO = TEST.tier === "collab" && Boolean(TEST.videoAddendum);
const IS_CYBERSEC_TEST = TEST.tier === "cybersec";
const DETECTED_TOOLS = (IS_TOOLING_TEST || IS_V3_COLLAB_VIDEO) ? detectTools({ rootDir: __dirname }) : null;
const toolsUsed = new Set();
const toolInvocations = [];
let lastDoneSummary = "";
// One-shot runs have no clock. A stream only counts as dead after this long with no
// bytes at all, and the provider only after this long without one good response.
const STALL_MS = Math.max(60_000, Number(process.env.PG_STALL_MS || 15*60_000));
const NO_OUTPUT_MS = Math.max(STALL_MS, Number(process.env.PG_NO_OUTPUT_MS || 60*60_000));
const DEAD_PROVIDER_MS = Math.max(60_000, Number(process.env.PG_DEAD_PROVIDER_MS || 4*60*60_000));
const PROVIDER_STEP_RETRY_MS = Math.max(1_000, Number(process.env.PG_AGENT_PROVIDER_RETRY_MS || 20_000));
const ROUTE_SWITCH_AFTER = 3;
// Same model on another provider, used when the primary route is dead or keeps failing.
const ROUTES = [{ API, SOURCE, model }];
if(flag("fallback-endpoint", null)) ROUTES.push({ API:flag("fallback-endpoint"), SOURCE:flag("fallback-source"), model:flag("fallback-model") });
let routeIndex = 0;
function useRoute(route){
  API = route.API; SOURCE = route.SOURCE; model = route.model;
  localEndpoint = /^https?:\/\/(localhost|127\.0\.0\.1)(?::\d+)?\//i.test(API);
  isQwenSource = SOURCE === "qwen"; isZaiSource = SOURCE === "zai"; isXaiSource = SOURCE === "xai";
  isGoogleSource = SOURCE === "google"; isMoonshotSource = SOURCE === "moonshot";
  moonshotMode = isMoonshotSource || isMoonshotEndpoint();
  isNoAuth = SOURCE === "lm-studio" || localEndpoint;
}
const requiredKey = isQwenSource ? QWEN_KEY : (isZaiSource ? ZAI_KEY : (isXaiSource ? XAI_KEY : (isGoogleSource ? GOOGLE_KEY : (moonshotMode ? MOONSHOT_KEY : KEY))));
if(!isNoAuth && !requiredKey){
  console.error("Set " + (isQwenSource ? "QWEN_API_KEY" : (isZaiSource ? "Z_AI_API_KEY" : (isXaiSource ? "GROK_API_KEY" : (isGoogleSource ? "GOOGLE_API_KEY" : (moonshotMode ? "MOONSHOT_API_KEY" : "OPENROUTER_API_KEY"))))) + " in your environment first.");
  process.exit(1);
}

/* ---------------- sandbox setup ---------------- */
const fixtureDir = path.join(__dirname,"fixtures","v2",task);
const runId = task + "-" + Date.now();
// One-shot runs keep a stable folder per result so a retry or restart picks up where it stopped.
const RUN_DIR = path.resolve(flag("run-dir", path.join(__dirname, ".runs", runId)));
const SANDBOX = path.join(RUN_DIR, "work");
const ISOLATED_HOME = path.join(RUN_DIR, "isolated-home");
const STATE_PATH = path.join(RUN_DIR, "state.json");
fs.mkdirSync(SANDBOX, { recursive:true });
fs.mkdirSync(ISOLATED_HOME, { recursive:true });
const SANDBOX_REAL = fs.realpathSync(SANDBOX);
console.log("== sandbox: " + SANDBOX);

/* ---------------- sandboxed tools ---------------- */
const PROMPT_REPO_PATH = TEST?.repoPath || "";
const READ_DIR = (() => {
  const raw = flag("read-dir", PROMPT_REPO_PATH ? (process.env.PG_PENGI_REPO_DIR || PROMPT_REPO_PATH) : "");
  if(!raw){
    if(PROMPT_REPO_PATH){ console.error("Required repository directory is missing."); process.exit(1); }
    return null;
  }
  try{
    const resolved = path.resolve(raw);
    if(!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()){
      console.error("Required repository directory is missing: " + resolved);
      process.exit(1);
    }
    return fs.realpathSync(resolved);
  }catch(e){
    console.error("Required repository directory is unreadable: " + raw + " (" + e.message + ")");
    process.exit(1);
  }
})();
const REPO_SKIP_DIRS = new Set([".git", ".claude", ".codex", ".grok", ".agents", ".playwright-mcp", "Intermediate", "DerivedDataCache", "Binaries", "Saved", "node_modules"]);
const BINARY_EXTS = new Set([".uasset", ".umap", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".bmp", ".wav", ".mp3", ".ogg", ".mp4", ".webm", ".mov", ".glb", ".gltf", ".fbx", ".obj", ".exe", ".dll", ".pdb", ".lib", ".zip", ".7z", ".woff", ".woff2", ".ttf", ".otf"]);
const IMAGE_MIME = { ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".webp":"image/webp", ".gif":"image/gif" };
const COPY_FILE_LIMIT = 50_000_000;
const SANDBOX_TOTAL_LIMIT = 250_000_000;

function isInsideDir(base, candidate){
  const rel = path.relative(base, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".."+path.sep) && !path.isAbsolute(rel));
}
function realAncestorInside(baseReal, target){
  let cur = target;
  while(!fs.existsSync(cur)){
    const parent = path.dirname(cur);
    if(parent === cur) return false;
    cur = parent;
  }
  return isInsideDir(baseReal, fs.realpathSync(cur));
}
function resolveRepoSubpath(raw){
  if(!READ_DIR) return null;
  const input = String(raw || "").trim();
  if(!input) return null;
  const normInput = input.replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  for(const root of [READ_DIR, PROMPT_REPO_PATH].filter(Boolean)){
    const normRoot = root.replace(/[\\/]+/g, "/").replace(/\/+$/, "");
    const ci = process.platform === "win32" || root === PROMPT_REPO_PATH;
    const matchRoot = ci ? normInput.toLowerCase() === normRoot.toLowerCase() : normInput === normRoot;
    if(matchRoot) return READ_DIR;
    const prefix = normRoot + "/";
    const starts = ci ? normInput.toLowerCase().startsWith(prefix.toLowerCase()) : normInput.startsWith(prefix);
    if(starts){
      const target = path.resolve(READ_DIR, normInput.slice(prefix.length));
      if(isInsideDir(READ_DIR, target)) return target;
    }
  }
  return null;
}
function safe(p){
  if(process.platform!=="win32" && /^[A-Za-z]:[\\/]/.test(String(p || "").trim())) throw new Error("path escapes sandbox: "+p);
  const base = path.resolve(SANDBOX);
  const abs = path.resolve(base, p);
  // rel === "" means the sandbox dir itself; anything starting with ".." or
  // an absolute path has escaped. (startsWith was unsafe: a sibling dir whose
  // name merely begins with the sandbox path would have passed.)
  if(!isInsideDir(base, abs) || !realAncestorInside(SANDBOX_REAL, abs))
    throw new Error("path escapes sandbox: "+p);
  return abs;
}
function resolveRead(p){
  const repoTarget = resolveRepoSubpath(p);
  if(repoTarget){
    const realTarget = fs.realpathSync(repoTarget);
    if(!isInsideDir(READ_DIR, realTarget)) throw new Error("path escapes repo: "+p);
    return { abs: realTarget, inRepo: true };
  }
  const abs = safe(p);
  if(fs.existsSync(abs)){
    const realTarget = fs.realpathSync(abs);
    if(!isInsideDir(SANDBOX_REAL, realTarget)) throw new Error("path escapes sandbox: "+p);
    return { abs: realTarget, inRepo: false };
  }
  const clean = String(p || "").trim().replace(/\\/g, "/");
  if(READ_DIR && clean && !clean.startsWith("~") && !path.isAbsolute(clean) && !/^[A-Za-z]:[\\/]/.test(clean)){
    const candidate = path.resolve(READ_DIR, clean);
    if(isInsideDir(READ_DIR, candidate) && fs.existsSync(candidate)){
      const realTarget = fs.realpathSync(candidate);
      if(!isInsideDir(READ_DIR, realTarget)) throw new Error("path escapes repo: "+p);
      return { abs: realTarget, inRepo: true };
    }
  }
  return { abs, inRepo: false };
}
function sandboxTotalBytes(dir = SANDBOX_REAL){
  let total = 0;
  for(const entry of fs.readdirSync(dir, { withFileTypes:true })){
    const full = path.join(dir, entry.name);
    if(entry.isDirectory()) total += sandboxTotalBytes(full);
    else if(entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}
function isBinaryFile(abs){
  if(BINARY_EXTS.has(path.extname(abs).toLowerCase())) return true;
  const fd = fs.openSync(abs, "r");
  try{
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  }finally{ fs.closeSync(fd); }
}
const READ_MAX_BYTES = 240_000;
function readTextBounded(abs){
  const fd = fs.openSync(abs, "r");
  try{
    const buf = Buffer.allocUnsafe(READ_MAX_BYTES);
    const n = fs.readSync(fd, buf, 0, READ_MAX_BYTES, 0);
    return buf.subarray(0, n).toString("utf8").slice(0, 60000);
  }finally{ fs.closeSync(fd); }
}
const FILE_LIMIT = 8_000_000;
const TOOLS = {
  list_files({ dir = "." } = {}){
    const { abs, inRepo } = resolveRead(dir);
    if(!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error("not a directory: "+dir);
    return fs.readdirSync(abs, { withFileTypes:true })
             .filter(e => !inRepo || !REPO_SKIP_DIRS.has(e.name))
             .map(e => e.isDirectory() ? e.name+"/" : e.name).join("\n") || "(empty)";
  },
  read_file({ path:p }){
    const { abs } = resolveRead(p);
    const st = fs.statSync(abs);
    if(st.isDirectory()) throw new Error("path is a directory; use list_files: "+p);
    const ext = path.extname(abs).toLowerCase();
    const mime = IMAGE_MIME[ext];
    if(mime){
      if(visionUnsupported){
        return `Image ${ext} (${st.size} bytes); this model is text-only so inline image preview is unavailable.` + (READ_DIR ? " You can still copy it into your project folder with copy_file." : "");
      }
      const img = prepareInlineImage(abs, ext, mime, st.size);
      if(img.skipped){
        return `Image ${ext} (${st.size} bytes) exceeds inline preview limit (${IMAGE_READ_LIMIT} bytes).` + (READ_DIR ? " You can still copy it into your project folder with copy_file." : "");
      }
      return { __image:true, path:p, mime:img.mime, bytes:img.bytes, previewBytes:img.previewBytes, compressed:img.compressed, url:img.dataUrl };
    }
    if(isBinaryFile(abs)){
      return `Binary ${ext || "file"} (${st.size} bytes); read_file reads text and images only.` + (READ_DIR ? " Use copy_file to copy video, audio, font, or 3D assets into your project folder." : "");
    }
    return readTextBounded(abs);
  },
  copy_file({ from, to }){
    if(!READ_DIR) throw new Error("copy_file is only available when a repo directory is attached");
    const { abs } = resolveRead(from);
    const st = fs.statSync(abs);
    if(!st.isFile()) throw new Error("source is not a file: "+from);
    if(st.size > COPY_FILE_LIMIT) throw new Error(`file exceeds asset size limit (${st.size} > ${COPY_FILE_LIMIT} bytes): `+from);
    const target = safe(to);
    if(fs.existsSync(target)){
      const lst = fs.lstatSync(target);
      if(lst.isSymbolicLink() || lst.isDirectory()) throw new Error("invalid destination: "+to);
    }
    const existingBytes = fs.existsSync(target) ? fs.statSync(target).size : 0;
    if(sandboxTotalBytes() - existingBytes + st.size > SANDBOX_TOTAL_LIMIT){
      throw new Error(`project folder exceeds ${SANDBOX_TOTAL_LIMIT} byte limit`);
    }
    fs.mkdirSync(path.dirname(target), { recursive:true });
    fs.copyFileSync(abs, target);
    return `copied ${from} to ${to} (${st.size} bytes)`;
  },
  write_file({ path:p, content }){
    if(typeof content!=="string") throw new Error("content must be text");
    if(Buffer.byteLength(content,"utf8")>FILE_LIMIT) throw new Error("file exceeds the sandbox limit");
    const target=safe(p);
    fs.mkdirSync(path.dirname(target), { recursive:true });
    fs.writeFileSync(target, content);
    return "wrote "+p+" ("+Buffer.byteLength(content,"utf8")+" bytes)";
  },
  append_file({ path:p, content }){
    if(typeof content!=="string") throw new Error("content must be text");
    const target=safe(p);
    const size=fs.existsSync(target)?fs.statSync(target).size:0;
    if(size+Buffer.byteLength(content,"utf8")>FILE_LIMIT) throw new Error("file exceeds the sandbox limit");
    fs.mkdirSync(path.dirname(target), { recursive:true });
    fs.appendFileSync(target, content);
    return "appended to "+p+" (now "+fs.statSync(target).size+" bytes)";
  },
  async run_command(args = {}){
    const res = await executeWorkspaceCommand({
      workspaceDir: SANDBOX,
      command: args.command,
      args: args.args,
      cwd: args.cwd,
      timeoutMs: args.timeoutMs ?? args.timeout_ms,
      detectedTools: DETECTED_TOOLS,
      isolatedHomeDir: ISOLATED_HOME
    });
    toolsUsed.add("run_command");
    if(toolInvocations.length < 200){
      toolInvocations.push({
        tool: "run_command",
        command: String(args.command || "").slice(0, 80),
        cwd: res.cwd || ".",
        ok: Boolean(res.ok),
        exitCode: res.exitCode ?? null,
        timedOut: Boolean(res.timedOut),
        durationMs: res.durationMs || 0
      });
    }
    return JSON.stringify(res);
  },
  async generate_music(args = {}){
    const res = await executeElevenLabsMusic({
      workspaceDir: SANDBOX,
      prompt: args.prompt,
      durationSeconds: args.durationSeconds ?? args.duration_seconds,
      outputPath: args.outputPath ?? args.output_path
    });
    toolsUsed.add("generate_music");
    if(toolInvocations.length < 200){
      toolInvocations.push({
        tool: "generate_music",
        ok: Boolean(res.ok),
        path: res.path || null,
        bytes: res.bytes || 0,
        durationSeconds: res.durationSeconds ?? null
      });
    }
    return JSON.stringify(res);
  },
  async generate_sfx(args = {}){
    const res = await executeElevenLabsSfx({
      workspaceDir: SANDBOX,
      prompt: args.prompt,
      durationSeconds: args.durationSeconds ?? args.duration_seconds,
      outputPath: args.outputPath ?? args.output_path,
      promptInfluence: args.promptInfluence ?? args.prompt_influence
    });
    toolsUsed.add("generate_sfx");
    if(toolInvocations.length < 200){
      toolInvocations.push({
        tool: "generate_sfx",
        ok: Boolean(res.ok),
        path: res.path || null,
        bytes: res.bytes || 0,
        durationSeconds: res.durationSeconds ?? null
      });
    }
    return JSON.stringify(res);
  },
  done({ summary = "" } = {}){
    lastDoneSummary = String(summary || "");
    return "DONE:" + lastDoneSummary;
  }
};
// The tool schema comes from benchmark-config.mjs (single source of truth) for oneshot,
// and from v3-tooling.mjs for V3 tooling tests. V2 oneshot tests stay strictly file-tools only.
const BLUEPRINT = buildRuntimePromptBlueprint(task, BENCHMARK_VER, DETECTED_TOOLS);
let ACTIVE_TOOLS = BLUEPRINT?.tools || [];

/* ---------------- agent loop ---------------- */
// The seed messages come from v3-tooling.mjs (buildRuntimePromptBlueprint),
// so the studio's prompt viewer shows literally the same bytes this runner sends.
const usage = { prompt_tokens:0, completion_tokens:0, total_tokens:0, cost:null };
const EMPTY_STEP_RETRIES = Math.max(0, Number(process.env.PG_AGENT_EMPTY_RETRIES || 2));
const EMPTY_STEP_RETRY_MS = Math.max(250, Number(process.env.PG_AGENT_EMPTY_RETRY_MS || 1_500));
// Provider rate limits (esp. Moonshot via OpenRouter) used to zero whole runs
// after a single 429. oneShotChatWithRetry backs off so a transient limit is
// not a capability score.

function sleep(ms){ return new Promise(resolve=>setTimeout(resolve, ms)); }

function accumulateUsage(u={}){
  const promptTok = Number(u.prompt_tokens || 0);
  const rawCompletion = Number(u.completion_tokens || 0);
  const totalTok = Number(u.total_tokens || 0);
  let reasoningTokens = Number(u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? 0);
  let completionTok = rawCompletion;
  // Direct Google OpenAI-compat omits thought tokens from completion_tokens and
  // completion_tokens_details, reporting them only in total_tokens. Fold them in for
  // OpenRouter parity on thinking counts and list-price cost estimates.
  if(isGoogleSource && reasoningTokens === 0 && totalTok > promptTok + rawCompletion){
    reasoningTokens = totalTok - promptTok - rawCompletion;
    completionTok = rawCompletion + reasoningTokens;
  }
  usage.prompt_tokens += promptTok;
  usage.completion_tokens += completionTok;
  usage.total_tokens += totalTok || (promptTok + completionTok);
  if(u.cost != null && Number.isFinite(Number(u.cost)) && Number(u.cost) > 0){
    usage.cost = Number(usage.cost || 0) + Number(u.cost);
  }
  if(reasoningTokens>0){
    usage.reasoning_tokens=Number(usage.reasoning_tokens||0)+reasoningTokens;
    usage.completion_tokens_details={ reasoning_tokens:usage.reasoning_tokens };
  }
}

// Gemini/OpenRouter sometimes returns content:null + tool_calls, or buries calls under
// function_call / reasoning-only empties. Normalize before the loop decides to die.
function normalizeAssistantMessage(raw){
  if(!raw || typeof raw!=="object") return null;
  const msg={ ...raw, role: raw.role || "assistant" };
  if(msg.content==null) msg.content="";
  let calls=Array.isArray(msg.tool_calls)?msg.tool_calls.slice():[];
  // Legacy single function_call shape
  if(!calls.length && msg.function_call && typeof msg.function_call==="object"){
    calls=[{ id:msg.function_call.id||"call_0", type:"function", function:msg.function_call }];
  }
  // Some providers nest tool calls under reasoning/toolRequest blobs.
  if(!calls.length && Array.isArray(msg.reasoning_details)){
    for(const detail of msg.reasoning_details){
      const fn=detail?.function||detail?.tool_call?.function||detail?.toolCall?.function;
      if(fn?.name){
        calls.push({
          id:detail.id||detail.tool_call?.id||`call_${calls.length}`,
          type:"function",
          function:{ name:fn.name, arguments:typeof fn.arguments==="string"?fn.arguments:JSON.stringify(fn.arguments||{}) }
        });
      }
    }
  }
  if(calls.length)msg.tool_calls=calls;
  else delete msg.tool_calls;
  return msg;
}

function describeEmptyPayload(data){
  try{
    const choice=data?.choices?.[0];
    return JSON.stringify({
      error:data?.error||null,
      choiceCount:Array.isArray(data?.choices)?data.choices.length:null,
      finish:choice?.finish_reason||null,
      nativeFinish:choice?.native_finish_reason||null,
      messageKeys:choice?.message?Object.keys(choice.message):null,
      usage:data?.usage||null
    });
  }catch{ return "(unprintable empty payload)"; }
}

function isRetryableProviderError(error){
  const msg=String(error?.message||error||"");
  if(/HTTP\s*5\d\d|"(?:code|status)"\s*:\s*(?:5\d\d|429)\b/i.test(msg)) return true;
  if(/provider returned error/i.test(msg) && !/"(?:code|status)"\s*:\s*4(?:0\d|1\d|2[0-8])\b/i.test(msg)) return true;
  if(/HTTP\s*429|\b429\b|rate[- ]?limit|temporar(?:y|ily)|unavailable|overloaded|bad gateway|gateway timeout|cloudflare/i.test(msg)) return true;
  if(/ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|fetch failed|network|socket hang up|UND_ERR|other side closed|terminated|timeout|aborted/i.test(msg)) return true;
  return false;
}
function retryAfterMsFromError(error, attempt){
  const msg=String(error?.message||"");
  const header=msg.match(/"[Rr]etry-[Aa]fter"\s*:\s*"?(\d+)/);
  const body=msg.match(/retry_after_seconds(?:_raw)?"\s*:\s*(\d+)/);
  const hinted=Number(header?.[1]||body?.[1]||0);
  // Prefer the provider's Retry-After when present, but never wait less than our backoff floor.
  const backoff=PROVIDER_STEP_RETRY_MS*Math.pow(2, Math.min(attempt, 5));
  return Math.max(hinted>0?hinted*1000:0, backoff, 5_000);
}
function isMoonshotEndpoint(){ return /api\.moonshot\.(ai|cn)/i.test(API); }
function reasoningRequestFields(){
  if(!REASONING_LEVEL) return {};
  // Z.ai Coding Plan: GLM 5.3/5.4 accept thinking.type + reasoning_effort (low|high|max).
  if(isZaiSource){
    const lv=String(REASONING_LEVEL).toLowerCase();
    if(lv==="none"||lv==="off") return { thinking:{ type:"disabled" } };
    const map={minimal:"low",low:"low",medium:"high",high:"high",xhigh:"max",max:"max"};
    return { thinking:{ type:"enabled" }, reasoning_effort: map[lv] || "max" };
  }
  // xAI: reasoning_effort is low|medium|high. No xhigh.
  if(isXaiSource){
    const map={none:"low",minimal:"low",low:"low",medium:"medium",high:"high",xhigh:"high",max:"high"};
    return { reasoning_effort: map[String(REASONING_LEVEL).toLowerCase()] || "high" };
  }
  // Google Gemini OpenAI-compatible surface: Hydrogen adds xhigh; earlier
  // Gemini models still top out at high. Max means the model's real ceiling.
  if(isGoogleSource){
    // include_thoughts returns the thought text in content, which goes back in history
    // so the model keeps its own plan across tool turns (OpenRouter parity: Gemini 3.1 Pro
    // scored 8 on Q3 Close without it vs 100 via OpenRouter).
    const top=/^gemini-(?:4-(?:hydrogen|helium|neon)|helium)$/.test(String(model).replace(/^google\//,""))?"xhigh":"high";
    const lv={none:"low",minimal:"low",low:"low",medium:"medium",high:"high",xhigh:top,max:top};
    return { extra_body:{ google:{ thinking_config:{ thinking_level: lv[String(REASONING_LEVEL).toLowerCase()] || "high", include_thoughts:true } } } };
  }
  // Qwen Token Plan (DashScope compatible-mode) toggles thinking with a boolean
  // and streams reasoning under delta.reasoning_content (already captured upstream).
  if(isQwenSource){
    if(REASONING_LEVEL==="none") throw new Error("Qwen Token Plan requires thinking enabled; choose minimal or higher");
    return { enable_thinking:true };
  }
  // Moonshot direct API uses reasoning_effort (minimal|low|medium|high|max),
  // not OpenRouter's reasoning:{effort} envelope. Map xhigh -> max for max thinking.
  if(moonshotMode){
    const map={none:"minimal",minimal:"low",low:"low",medium:"medium",high:"high",xhigh:"max",max:"max"};
    return { reasoning_effort: map[String(REASONING_LEVEL).toLowerCase()] || "max" };
  }
  // OpenRouter accepts only one of effort / max_tokens, never both.
  return { reasoning:{ effort:REASONING_LEVEL } };
}
// Moonshot can think for longer than undici's five-minute headers timeout.
// Stream the response and preserve native tool calls; dropping those calls used
// to look like an empty answer and triggered an invalid no-reasoning fallback.
async function readChatSse(source,onChunk=()=>{}){
  const decoder=new TextDecoder();
  let buffer="",content="",reasoning="",reasoningText="",finishReason=null,usage=null,usageSeen=0,servedModel=null;
  const details=[];
  let extraContent=null;
  const toolCalls=new Map();
  // Returns true for real model output, so keepalive comments can't hold a dead stream open forever.
  const consume=line=>{
    if(!line.startsWith("data:"))return false;
    const payload=line.slice(5).trim();
    if(!payload||payload==="[DONE]")return false;
    let chunk;
    try{ chunk=JSON.parse(payload); }catch{ return false; }
    if(chunk.error)throw new Error("Provider error: "+JSON.stringify(chunk.error).slice(0,500));
    if(chunk.usage)usage=chunk.usage;
    if(chunk.model)servedModel=chunk.model;
    const choice=chunk.choices?.[0];
    if(choice?.usage)usage=choice.usage;
    // Usage counts only when its output total grows, so repeated snapshots stay heartbeats.
    const generated=Number((chunk.usage||choice?.usage)?.completion_tokens||(chunk.usage||choice?.usage)?.output_tokens||0);
    const usageGrew=generated>usageSeen; if(usageGrew) usageSeen=generated;
    if(!choice)return usageGrew;
    const delta=choice.delta||{};
    if(typeof delta.content==="string")content+=delta.content;
    if(typeof delta.reasoning_content==="string")reasoning+=delta.reasoning_content;
    if(typeof delta.reasoning==="string")reasoningText+=delta.reasoning;
    if(delta.extra_content?.google?.thought_signature)extraContent=delta.extra_content;
    // Thinking signatures have to go back unchanged or the next tool turn is rejected.
    for(const part of delta.reasoning_details||[]){
      const index=Number.isInteger(part.index)?part.index:details.length;
      const found=details.find(item=>item.index===index&&item.type===part.type);
      if(!found){details.push({...part,index});continue}
      for(const key of ["text","summary","data"]) if(typeof part[key]==="string") found[key]=(found[key]||"")+part[key];
      if(part.signature)found.signature=part.signature;
    }
    for(const part of delta.tool_calls||[]){
      const indexes=[...toolCalls.keys()];
      const fallback=indexes.length?Math.max(...indexes):-1;
      const index=Number.isInteger(part.index)?part.index:(part.id?fallback+1:Math.max(0,fallback));
      const call=toolCalls.get(index)||{id:"",type:"function",function:{name:"",arguments:""}};
      if(part.id)call.id=part.id;
      if(part.type)call.type=part.type;
      if(part.extra_content)call.extra_content=part.extra_content;
      if(part.function?.name)call.function.name+=part.function.name;
      if(part.function?.arguments)call.function.arguments+=part.function.arguments;
      toolCalls.set(index,call);
    }
    if(choice.finish_reason)finishReason=choice.finish_reason;
    // Empty deltas are heartbeats too; only real text, thinking, tool calls or an end count.
    return Boolean(usageGrew||delta.content||delta.reasoning_content||delta.reasoning||delta.reasoning_details?.length||delta.extra_content||delta.tool_calls?.length||choice.finish_reason);
  };
  for await(const value of source){
    buffer+=decoder.decode(value,{stream:true});
    let newline, progressed=false;
    while((newline=buffer.indexOf("\n"))>=0){
      if(consume(buffer.slice(0,newline).trim()))progressed=true;
      buffer=buffer.slice(newline+1);
    }
    onChunk(progressed);
  }
  buffer+=decoder.decode();
  if(buffer.trim())consume(buffer.trim());
  if(!finishReason)throw new Error("network: stream ended without finish_reason");
  const message={role:"assistant",content,tool_calls:[...toolCalls.entries()].sort((a,b)=>a[0]-b[0]).map(([,call])=>call)};
  if(reasoning)message.reasoning_content=reasoning;
  if(reasoningText)message.reasoning=reasoningText;
  if(details.length)message.reasoning_details=details;
  if(extraContent)message.extra_content=extraContent;
  return {choices:[{message,finish_reason:finishReason}],usage:usage||{},model:servedModel};
}
// Raw http so a long silent think can't hit fetch's five-minute body timeout. A stall
// aborts only this request; the step is then retried from the last checkpoint.
function streamOneShotChat(messages, temperature, activeKey, { tools = ACTIVE_TOOLS } = {}){
  return new Promise((resolve, reject)=>{
    const url=new URL(API);
    const hasTools=Array.isArray(tools)&&tools.length>0;
    const payload=JSON.stringify({ model, messages, ...(hasTools?{tools, tool_choice:"auto"}:{}), temperature, max_tokens:tokenCap, stream:true, ...(SOURCE==="lm-studio"?{}:{stream_options:{include_usage:true}}), ...reasoningRequestFields() });
    let stall=null, settled=false;
    const finish=(fn,value)=>{ if(settled) return; settled=true; clearTimeout(stall); fn(value); };
    const req=(url.protocol==="http:"?http:https).request(url,{
      method:"POST",
      headers:{ ...(activeKey&&!isNoAuth?{"Authorization":"Bearer "+activeKey}:{}), "Content-Type":"application/json", "Content-Length":Buffer.byteLength(payload) }
    },res=>{
      if((res.statusCode||0)<200||(res.statusCode||0)>=300){
        let body="";
        res.on("data",chunk=>{ body+=chunk; });
        res.on("end",()=>finish(reject,new Error("HTTP "+res.statusCode+" "+body.slice(0,500))));
        return;
      }
      readChatSse(res,kick).then(data=>{ accumulateUsage(data.usage||{}); finish(resolve,data); },error=>finish(reject,error));
    });
    // The studio's elapsed clock only moves on output, and one step can stream for many minutes.
    // Silence trips after STALL_MS; keepalives with no model output trip after NO_OUTPUT_MS.
    let lastPulse=Date.now(), lastOutput=Date.now();
    const kick=(progressed=false)=>{
      const now=Date.now();
      if(progressed) lastOutput=now;
      if(now-lastPulse>30_000){ lastPulse=now; console.log("[stream] still receiving"); }
      clearTimeout(stall);
      const quiet=NO_OUTPUT_MS-(now-lastOutput);
      stall=setTimeout(()=>req.destroy(new Error(quiet<STALL_MS
        ? "network: stalled, only keepalives for "+Math.round(NO_OUTPUT_MS/60000)+" min"
        : "network: stalled, no data for "+Math.round(STALL_MS/60000)+" min")),Math.max(0,Math.min(STALL_MS,quiet)));
    };
    req.on("error",error=>finish(reject,error));
    kick(true);
    req.end(payload);
  });
}
async function chatOnce(messages, opts){
  // Kimi K3 on Moonshot direct rejects temperature!=1 ("only 1 is allowed for this model").
  // Keep temperature 0 for every other provider so the battery stays deterministic there.
  // Google Gemini 3+ (incl. Argon): Google says keep temperature at the default 1.0;
  // lower values cause looping in multi-step reasoning (Argon looped 40 steps at 0).
  // Tencent Hy4 loops in its thinking at 0 (proved on Banana Drama and Elden Ring).
  const temperature = temperatureOverride ?? ((moonshotMode || isGoogleSource || String(model).toLowerCase().startsWith("tencent/")) ? 1 : 0);
  const activeKey = isQwenSource ? QWEN_KEY : (isZaiSource ? ZAI_KEY : (isXaiSource ? XAI_KEY : (isGoogleSource ? GOOGLE_KEY : (moonshotMode ? MOONSHOT_KEY : KEY))));
  return streamOneShotChat(messages, temperature, activeKey, opts);
}
// How the last chat() call died at the transport layer, so error rows can say
// "after N retries" only when retries actually happened.
const lastProviderCall={ retries:0, exhausted:false };
let tokenCap = Math.min(TEST?.maxTokens || 0, Number(flag("max-tokens", 0)) || Infinity);
// Reasoning models can loop at temperature 0: Hy4 repeated "Need maybe use ..."
// for 65536/65536 thinking tokens and never called a tool. At temperature 1 it
// wrote files after ~20k tokens at the same max thinking. Set when a turn's
// thinking eats the whole budget; thinking is never reduced.
let temperatureOverride = null;
function retryWait(error, attempt){ return Math.min(retryAfterMsFromError(error, attempt), 5*60_000); }
// Never let the old provider's thinking blocks reach a new one.
function stripProviderReasoning(messages){
  for(const message of messages){
    delete message.reasoning_details; delete message.reasoning; delete message.reasoning_content; delete message.extra_content;
    if(Array.isArray(message.tool_calls)) for(const call of message.tool_calls) delete call.extra_content;
  }
}
function switchRoute(messages, dead){
  if(dead) ROUTES[routeIndex].dead=true;
  for(let offset=1;offset<ROUTES.length;offset++){
    const next=(routeIndex+offset)%ROUTES.length;
    if(ROUTES[next].dead) continue;
    routeIndex=next; useRoute(ROUTES[next]); stripProviderReasoning(messages);
    console.log("[route] switched to "+SOURCE+" · "+model);
    return true;
  }
  return false;
}
function isCredentialOrBillingError(error){
  if(detectProviderSafetyBlock(error)) return false;
  const msg=String(error?.message||error||"");
  return !isRetryableProviderError(error) && /HTTP\s*(?:401|402|403)\b|"code"\s*:\s*(?:401|402|403)\b/i.test(msg);
}
const HARD_RETRIES=3;
const CYBERSEC_BLOCK_RETRIES=Math.max(0, Number(process.env.PG_CYBERSEC_BLOCK_RETRIES ?? 2));
const HARD_RETRY_MS=Math.max(50, Number(process.env.PG_AGENT_HARD_RETRY_MS || 20_000));
let visionUnsupported=false;
let lastProviderSuccess=Date.now();
async function oneShotChatWithRetry(messages, opts){
  let failures=0, hardFailures=0, primaryErrorMsg=null;
  const initialPrune=pruneInlineImages(messages, IMAGE_MAX_INLINE_BYTES);
  if(initialPrune.dropped){
    console.log(`[images] pruned ${initialPrune.dropped} older inline preview(s) before request (${initialPrune.totalBytes} bytes)`);
  }
  const withPrimaryContext=(error)=>{
    if(primaryErrorMsg) return new Error(`${SOURCE} fallback failed (${String(error?.message||error)}); primary error: ${primaryErrorMsg}`);
    return error;
  };
  for(;;){
    try{ const reply=await chatOnce(messages, opts); lastProviderSuccess=Date.now(); return reply; }
    catch(error){
      onProviderEvent({ type:"retry", reason:redactSecretValues(String(error?.message||error)).slice(0,200) });
      if(!TEST?.needsVision && isImageInputUnsupportedError(error)){
        const cur=inlineImageBytes(messages);
        if(cur>0){
          visionUnsupported=true;
          const { dropped }=pruneInlineImages(messages, 0, { minDrop:1, reason:"unsupported" });
          if(dropped>0){
            console.log(`[retry] model is text-only — stripped ${dropped} inline image preview(s), retrying same route`);
            continue;
          }
        }
      }
      if(isPayloadTooLargeError(error)){
        const cur=inlineImageBytes(messages);
        if(cur>0){
          const { dropped, totalBytes }=pruneInlineImages(messages, Math.floor(cur/2), { minDrop:1 });
          if(dropped>0){
            console.log(`[retry] provider rejected image/payload size (${cur} bytes) — pruned ${dropped} older preview(s) to ${totalBytes} bytes, retrying same route`);
            continue;
          }
        }
      }
      const retryable=isRetryableProviderError(error);
      // Models cap output differently, so a too-high limit is a harness problem, not a failed run.
      if(!retryable && !/reasoning\.max_tokens|only one of/i.test(String(error.message)) && /max[_ ]?(?:completion[_ ]?)?tokens|maximum.*tokens|context length/i.test(String(error.message)) && tokenCap>8192){
        tokenCap=Math.max(8192,Math.floor(tokenCap/2));
        console.log("[retry] lowering max_tokens to "+tokenCap);
        continue;
      }
      if(!retryable){
        const safetyBlock=detectProviderSafetyBlock(error);
        if(safetyBlock && IS_CYBERSEC_TEST){
          // Never poison the primary route when one cybersec challenge hits a provider safety filter.
          if(++hardFailures>CYBERSEC_BLOCK_RETRIES) throw withPrimaryContext(error);
          const wait=Math.min(HARD_RETRY_MS, 5_000)*hardFailures;
          console.log(`[retry] provider safety block (${hardFailures}/${CYBERSEC_BLOCK_RETRIES}) · ${String(error.message||error).slice(0,180)}`);
          await sleep(wait);
          continue;
        }
        const prevSource=SOURCE;
        if(switchRoute(messages,true)){
          if(routeIndex===0) primaryErrorMsg=null;
          else if(!primaryErrorMsg) primaryErrorMsg=`${prevSource}: ${String(error?.message||error)}`;
          continue;
        }
        if(isCredentialOrBillingError(error)) throw withPrimaryContext(error);
        // An unfamiliar error with no other route gets a few spaced tries before the run ends.
        if(++hardFailures>HARD_RETRIES) throw withPrimaryContext(error);
        console.log(`[retry] provider refused (${hardFailures}/${HARD_RETRIES}) · ${String(error.message||error).slice(0,180)}`);
        await sleep(HARD_RETRY_MS*hardFailures);
        continue;
      }
      if(Date.now()-lastProviderSuccess>=DEAD_PROVIDER_MS){ lastProviderCall.exhausted=true; throw withPrimaryContext(error); }
      failures++;
      if(failures%ROUTE_SWITCH_AFTER===0){
        const prevSource=SOURCE;
        if(switchRoute(messages,false) && !primaryErrorMsg) primaryErrorMsg=`${prevSource}: ${String(error?.message||error)}`;
      }
      const wait=retryWait(error, failures-1);
      console.log(`[retry] provider error (${failures}) · ${String(error.message||error).slice(0,180)} · waiting ${Math.round(wait/1000)}s`);
      await sleep(wait);
    }
  }
}

// The cybersec audit listens here for which model answered and what had to be retried.
let onProviderEvent = () => {};
async function chat(messages, opts){
  // Retry empty/malformed provider replies. Gemini Pro Preview intermittently returns
  // a 200 with no choices/message after a successful first tool turn; dying immediately
  // made strong tool models look like 0/100 failures.
  // Provider 429/5xx retries live in oneShotChatWithRetry so a rate limit mid-loop
  // does not zero the whole run.
  let lastData=null;
  for(let attempt=0; attempt<=EMPTY_STEP_RETRIES; attempt++){
    lastData=await oneShotChatWithRetry(messages, opts);
    const msg=normalizeAssistantMessage(lastData?.choices?.[0]?.message);
    const answerText=String(msg?.content||"").replace(/<thought>[\s\S]*?<\/thought>\s*/g,"").replace(/^<thought>[\s\S]*$/g,"").trim();
    const hasReply=Boolean(msg && (answerText || msg.tool_calls?.length));
    const hasReasoning=Boolean(msg && (msg.reasoning_content || msg.reasoning || msg.reasoning_details?.length || /<thought>/i.test(String(msg.content||""))));
    onProviderEvent({ type:"response", model:lastData?.model, finishReason:lastData?.choices?.[0]?.finish_reason, empty:!hasReply });
    if(msg && (hasReply || hasReasoning)) return { data:lastData, message:msg, emptyRetries:attempt };
    if(attempt<EMPTY_STEP_RETRIES){
      const wait=EMPTY_STEP_RETRY_MS*Math.pow(2, attempt);
      onProviderEvent({ type:"retry", reason:"empty reply" });
      console.log(`[retry] empty provider reply (attempt ${attempt+1}/${EMPTY_STEP_RETRIES}) · ${describeEmptyPayload(lastData)} · waiting ${wait}ms`);
      await sleep(wait);
    }
  }
  return { data:lastData, message:null, emptyRetries:EMPTY_STEP_RETRIES };
}

// Website Remake sends its screenshots as image parts on the user message.
function seedMessages(){
  const messages=BLUEPRINT.messages.map(message=>({...message}));
  if(BLUEPRINT.attachments?.length){
    const user=messages.at(-1);
    user.content=[
      { type:"text", text:user.content },
      ...BLUEPRINT.attachments.map(name=>({ type:"image_url", image_url:{ url:"data:image/jpeg;base64,"+fs.readFileSync(path.join(fixtureDir,name)).toString("base64") } }))
    ];
  }
  return messages;
}
const checkpointKey = BENCHMARK_VER === V2_VERSION
  ? [task,ROUTES[0].model,flag("run-key","")].join("|")
  : [BENCHMARK_VER,task,ROUTES[0].model,flag("run-key","")].join("|");
// Tools change the folder before a step is saved, so each checkpoint keeps its own copy.
// Otherwise a crash between the two would replay an append onto a file that already has it.
function saveCheckpoint(messages, step, finished, extra = {}){
  const temp=STATE_PATH+".tmp", snapshot=`snapshot-${step}`;
  fs.rmSync(path.join(RUN_DIR,snapshot),{recursive:true,force:true});
  fs.cpSync(SANDBOX, path.join(RUN_DIR,snapshot), {
    recursive:true,
    filter: src => src === SANDBOX || !isIgnoredWorkspaceDir(path.basename(src))
  });
  fs.writeFileSync(temp, JSON.stringify({
    key:checkpointKey,
    version:BENCHMARK_VER,
    messages,
    step,
    usage,
    routeIndex,
    snapshot,
    finished,
    toolsUsed:[...toolsUsed],
    toolInvocations,
    ...extra
  }));
  fs.renameSync(temp, STATE_PATH);
  for(const name of fs.readdirSync(RUN_DIR)) if(name.startsWith("snapshot-") && name!==snapshot) fs.rmSync(path.join(RUN_DIR,name),{recursive:true,force:true});
}

async function runToolLoop({
  messages,
  toolsSchema,
  startStep = 0,
  initialFinished = false,
  baseElapsedMs = 0,
  initialWrapupSent = false,
  checkpointExtra = () => ({})
}){
  const allowedTools = new Set((toolsSchema || []).map(t => t.function?.name).filter(Boolean));
  const budget = resolveTestTimeBudgetMs({ isV3: BENCHMARK_VER !== V2_VERSION });
  const loopStarted = Date.now();
  const totalElapsedMs = () => Math.max(0, Number(baseElapsedMs || 0)) + (Date.now() - loopStarted);
  let wrapupSent = Boolean(initialWrapupSent);
  let hitTimeLimit = false;
  let step = startStep, finished = !!initialFinished, deathStep = null;
  let deathCause = null;     // "api" = transport/provider failure, null = model behavior
  let deathError = null;
  let idleStall = 0;         // consecutive turns with no tool calls
  let starvedStall = 0;      // turns where thinking ate the whole token budget
  let wroteOnce = false;     // has the model attempted any write/tool action yet?
  let liveSteps = 0;         // steps where the model actually responded

  const nudges = buildFollowUpPrompts(toolsSchema);
  while(step < MAX_STEPS && !finished){
    if(budget.maxMs > 0){
      const elapsed = totalElapsedMs();
      if(elapsed >= budget.maxMs){
        console.log(`[clock] reached ${Math.round(budget.maxMs / 60_000)}m benchmark limit at step ${step} · finalizing cleanly`);
        hitTimeLimit = true;
        finished = true;
        break;
      }
      if(!wrapupSent && budget.wrapupMs > 0 && elapsed >= budget.wrapupMs){
        wrapupSent = true;
        const remainMs = Math.max(60_000, budget.maxMs - elapsed);
        console.log(`[clock] wrap-up reminder at ${Math.round(elapsed / 60_000)}m (${Math.round(remainMs / 60_000)}m left)`);
        messages.push({ role: "user", content: buildWrapupReminderPrompt({ maxMs: budget.maxMs, remainMs }) });
      }
    }
    step++;
    let data, msg, emptyRetries=0;
    const usageBefore={ completion:Number(usage.completion_tokens||0), reasoning:Number(usage.reasoning_tokens||0) };
    try{
      const turn=await chat(messages, { tools: toolsSchema });
      data=turn.data; msg=turn.message; emptyRetries=turn.emptyRetries||0;
    }catch(e){
      console.log("[step "+step+"] API error: "+redactSecretValues(e.message));
      deathStep = step; deathCause = "api"; deathError = redactSecretValues(String(e?.message ?? e ?? "Unknown error")).slice(0,300); break;
    }

    if(!msg){
      // After retries, still empty: nudge once instead of instantly dying so a single
      // flaky OpenRouter/Gemini blank does not zero a strong tool model.
      console.log("[step "+step+"] empty response after retries · "+describeEmptyPayload(data));
      if(++idleStall > 1){ deathStep = step; break; }
      messages.push({ role:"user", content:nudges.emptyReply });
      continue;
    }
    if(emptyRetries) console.log(`[step ${step}] recovered after ${emptyRetries} empty-provider retr${emptyRetries===1?"y":"ies"}`);
    liveSteps++;
    // Keep the full provider message (incl. reasoning_details) so Gemini encrypted
    // reasoning can continue across tool turns.
    messages.push(msg);

    const calls = msg.tool_calls || [];
    if(calls.length === 0){
      // model spoke without acting - nudge once, else treat as finished
      console.log("[step "+step+"] (no tool call) "+String(msg.content||"").slice(0,120));
      // Thinking that fills the whole budget with no tool call is a degenerate
      // loop (temperature 0) or overlong planning, not a finished model. Drop the
      // dead turn, move to temperature 1 and retry at full thinking.
      const completionDelta=Number(usage.completion_tokens||0)-usageBefore.completion;
      const reasoningDelta=Number(usage.reasoning_tokens||0)-usageBefore.reasoning;
      const starved=Number.isFinite(tokenCap)&&tokenCap>0&&completionDelta>=tokenCap*0.95&&(reasoningDelta>=completionDelta*0.9||!String(msg.content||"").trim());
      if(starved && ++starvedStall<=3){
        messages.pop();
        temperatureOverride=1;
        console.log("[step "+step+"] thinking used the whole token budget with no tool call · retrying at temperature 1, thinking unchanged ("+starvedStall+"/3)");
        if(starvedStall===2) messages.push({ role:"user", content:nudges.starved });
        continue;
      }
      if(++idleStall > 1){ finished = true; break; }
      messages.push({ role:"user", content:nudges.noToolCall });
      continue;
    }
    idleStall = 0;

    let wroteThisStep = false;
    const pendingImages = [];
    for(const call of calls){
      const name = call.function?.name;
      let args = {};
      try{
        const rawArgs=call.function?.arguments;
        if(rawArgs && typeof rawArgs==="object") args=rawArgs;
        else args=JSON.parse(rawArgs || "{}");
      }catch(e){
        // A call cut off at the token limit leaves broken JSON in history, which providers reject.
        if(call.function) call.function.arguments="{}";
        messages.push({ role:"tool", tool_call_id:call.id||`call_${name||"unknown"}`, content:"That call was cut off before it finished, so nothing was saved. Split it into smaller write_file and append_file calls." });
        continue;
      }
      if(!call.id) call.id=`call_${name||"tool"}_${step}_${Math.random().toString(36).slice(2,8)}`;

      let result = "";
      try{
        if(!allowedTools.has(name) || !TOOLS[name]){
          result = "unknown tool: " + name;
        }else{
          result = await TOOLS[name](args);
        }
      }catch(e){
        result = "ERROR: " + redactSecretValues(e.message);
      }

      const short = redactSecretValues(name + " " + JSON.stringify(args).slice(0,80));
      console.log("[step "+step+"] "+short);

      if(result && typeof result === "object" && result.__image){
        const sizeNote=result.compressed ? `${result.bytes} bytes; compressed visual preview ${result.previewBytes} bytes` : `${result.bytes} bytes`;
        messages.push({
          role:"tool",
          tool_call_id:call.id,
          content:`Loaded image ${result.path} (${sizeNote}). Visual content is attached immediately after this turn's tool responses.`
        });
        pendingImages.push(result);
      }else{
        const safeResult = redactSecretValues(String(result)).slice(0,24000);
        messages.push({ role:"tool", tool_call_id:call.id, content:safeResult });
      }
      if(name === "write_file" || name === "copy_file" || name === "generate_music" || name === "generate_sfx" || name === "run_command"){
        wroteOnce = true; wroteThisStep = true;
      }
      if(name === "done"){ finished = true; }
    }
    if(pendingImages.length && !finished){
      messages.push({
        role:"user",
        content:[
          { type:"text", text:"Attached image(s) from read_file for visual inspection:" },
          ...pendingImages.flatMap(img => [
            { type:"text", text:img.path },
            { type:"image_url", image_url:{ url:img.url } }
          ])
        ]
      });
      const pruned=pruneInlineImages(messages, IMAGE_MAX_INLINE_BYTES);
      if(pruned.dropped){
        console.log(`[images] pruned ${pruned.dropped} older inline preview(s) to ${pruned.totalBytes} bytes (budget ${IMAGE_MAX_INLINE_BYTES})`);
      }
    }

    if(wroteThisStep){
      wroteOnce = true;
    }
    saveCheckpoint(messages, step, finished, {
      ...checkpointExtra(),
      elapsedMs: totalElapsedMs(),
      wrapupSent
    });
  }
  if(!finished && !deathStep) deathStep = step; // hit cap
  return { step, finished, deathStep, deathCause, deathError, liveSteps, wroteOnce, timedOut: hitTimeLimit, durationMs: totalElapsedMs() };
}

async function runCollabTest(){
  const started = Date.now();
  let saved = null;
  if(fs.existsSync(STATE_PATH)){
    try{ saved = JSON.parse(fs.readFileSync(STATE_PATH,"utf8")); }catch{ saved = null; }
  }
  if(saved && saved.key !== checkpointKey) saved = null;
  const totalElapsedMs = () => Number(saved?.elapsedMs || 0) + Date.now() - started;
  const messages = saved?.chatMessages || (saved?.phase !== "video" ? saved?.messages : null) || [{ role: "system", content: TEST.systemPrompt }];
  const turns = Array.isArray(saved?.turns) ? saved.turns : [];
  if(saved){
    Object.assign(usage, saved.usage || {});
    if(saved.routeIndex && ROUTES[saved.routeIndex]){ routeIndex = saved.routeIndex; useRoute(ROUTES[routeIndex]); }
    if(Array.isArray(saved.toolsUsed)) for(const t of saved.toolsUsed) toolsUsed.add(t);
    if(Array.isArray(saved.toolInvocations)) toolInvocations.push(...saved.toolInvocations);
    console.log("[resume] continuing collab from " + (saved.phase === "video" ? `video step ${saved.step || 0}` : `turn ${turns.length + 1}`));
  }

  // Phase 1: exact 5 raw Slack turns verbatim with zero tools (identical in V2 and V3).
  for(let i = turns.length; i < TEST.turns.length; i++){
    const t = TEST.turns[i];
    const userPrompt = resolveCollabTurnPrompt(t);
    messages.push({ role: "user", content: userPrompt });
    let msg = null, replyText = "", starvedRetries = 0;
    const t0 = Date.now();
    const usageBefore = {
      prompt: Number(usage.prompt_tokens || 0),
      completion: Number(usage.completion_tokens || 0),
      reasoning: Number(usage.reasoning_tokens || 0),
      cost: Number(usage.cost || 0)
    };
    while(true){
      const turn = await chat(messages, { tools: [] });
      msg = turn.message;
      replyText = String(msg?.content || "").replace(/<thought>[\s\S]*?<\/thought>\s*/g, "").replace(/^<thought>[\s\S]*$/g, "").trim();
      const completionDelta = Number(usage.completion_tokens || 0) - usageBefore.completion;
      const reasoningDelta = Number(usage.reasoning_tokens || 0) - usageBefore.reasoning;
      const starved = !replyText && Number.isFinite(tokenCap) && tokenCap > 0 && completionDelta >= tokenCap * 0.9 && reasoningDelta >= completionDelta * 0.85;
      if(starved && ++starvedRetries <= 2){
        temperatureOverride = 1;
        console.log("[collab turn " + t.turn + "] thinking filled token budget with empty reply · retrying at temperature 1 (" + starvedRetries + "/2)");
        continue;
      }
      break;
    }
    const elapsedMs = Date.now() - t0;
    if(!msg || !replyText){
      throw new Error("Model returned an empty reply on Turn " + t.turn + " (" + t.label + ")");
    }
    messages.push(msg);
    const turnRecord = {
      turn: t.turn,
      clock: t.clock,
      label: t.label,
      trap: t.trap,
      user: userPrompt,
      reply: replyText,
      elapsedMs,
      promptTokens: Math.max(0, Number(usage.prompt_tokens || 0) - usageBefore.prompt),
      completionTokens: Math.max(0, Number(usage.completion_tokens || 0) - usageBefore.completion),
      costUsd: Math.max(0, Number(usage.cost || 0) - usageBefore.cost)
    };
    turns.push(turnRecord);
    console.log("[collab turn " + t.turn + "/" + TEST.turns.length + "] " + replyText.split(/\s+/).filter(Boolean).length + " words in " + (elapsedMs / 1000).toFixed(1) + "s");
    const temp = STATE_PATH + ".tmp";
    fs.writeFileSync(temp, JSON.stringify({
      key: checkpointKey,
      version: BENCHMARK_VER,
      phase: "chat",
      messages,
      chatMessages: messages,
      turns,
      usage,
      elapsedMs: totalElapsedMs(),
      routeIndex,
      finished: !IS_V3_COLLAB_VIDEO && turns.length >= TEST.turns.length
    }));
    fs.renameSync(temp, STATE_PATH);
  }

  // V2 collab-chat ends right after the 5 raw Slack turns (100% identical to V2).
  if(!IS_V3_COLLAB_VIDEO){
    const outputPath = path.join(RUN_DIR, "output.json");
    const artifact = {
      kind: "collab-v1",
      channel: TEST.channel || "#checkout-fire",
      title: TEST.scenarioTitle || TEST.name,
      systemPrompt: TEST.systemPrompt,
      turns
    };
    fs.writeFileSync(outputPath, JSON.stringify(artifact, null, 2));
    return { task, model, source: SOURCE, battery: BENCHMARK_VER, status: "complete", steps: turns.length, finished: true, usage, durationMs: totalElapsedMs(), files: ["output.json"], outputPath, workDir: SANDBOX, routeSwitched: routeIndex > 0 };
  }

  // V3 Phase 2: seed workspace with transcript.json and build the 30s kinetic HyperFrames video + self-grade.
  const transcriptPayload = {
    channel: TEST.channel || "#checkout-fire",
    title: TEST.scenarioTitle || TEST.name,
    systemPrompt: TEST.systemPrompt,
    turns
  };
  if(saved?.phase === "video" && saved.snapshot){
    const snapshotDir = path.join(RUN_DIR, saved.snapshot);
    if(fs.existsSync(snapshotDir)){
      fs.rmSync(SANDBOX, { recursive:true, force:true });
      fs.cpSync(snapshotDir, SANDBOX, { recursive:true });
    }
  }
  fs.writeFileSync(path.join(SANDBOX, "transcript.json"), JSON.stringify(transcriptPayload, null, 2));

  const videoTools = buildV3ToolSchema(TEST, DETECTED_TOOLS);
  ACTIVE_TOOLS = videoTools;
  tokenCap = Math.min(TEST.videoMaxTokens || 131072, Number(flag("max-tokens", 0)) || Infinity);

  const transcriptLines = turns.map(t =>
    `Turn ${t.turn} (${t.clock} · ${t.label}):\nFounder: ${t.user}\nEngineer (your exact response): ${t.reply}`
  ).join("\n\n");
  const videoPrompt = [
    "Here is the exact 5-turn Slack transcript from Phase 1 (also saved as transcript.json in your workspace):",
    transcriptLines,
    TEST.videoAddendum,
    TEST.harnessNote
  ].filter(Boolean).join("\n\n");

  const videoMessages = (saved?.phase === "video" && Array.isArray(saved.messages))
    ? saved.messages
    : [
        { role: "system", content: BLUEPRINT.videoSystem },
        { role: "user", content: videoPrompt }
      ];

  console.log("[collab phase 2] building 30s kinetic HyperFrames video + self-grade");
  const loopRes = await runToolLoop({
    messages: videoMessages,
    toolsSchema: videoTools,
    startStep: saved?.phase === "video" ? (saved.step || 0) : 0,
    initialFinished: saved?.phase === "video" ? !!saved.finished : false,
    baseElapsedMs: totalElapsedMs(),
    initialWrapupSent: Boolean(saved?.wrapupSent),
    checkpointExtra: () => ({ phase: "video", chatMessages: messages, turns })
  });

  const videoFiles = listWorkspaceFiles(SANDBOX);
  const indexPath = path.join(SANDBOX, "index.html");
  let workspaceReady = false;
  let videoError = null;
  if(fs.existsSync(indexPath)){
    try{
      const indexHtml = fs.readFileSync(indexPath, "utf8");
      workspaceReady = /<[a-z]+\b[^>]*\bdata-composition-id\b[^>]*>/i.test(indexHtml);
      const bundled = bundleWorkspace(SANDBOX, { inlineMedia: false });
      fs.writeFileSync(path.join(RUN_DIR, "video-source.html"), bundled);
      if(!workspaceReady) videoError = "index.html was written without a data-composition-id HyperFrames root.";
    }catch(err){
      videoError = String(err?.message || err);
    }
  }else{
    videoError = loopRes.deathCause === "api"
      ? `Video phase API error at step ${loopRes.deathStep}: ${loopRes.deathError}`
      : "Model finished video phase without writing index.html.";
  }

  const outputPath = path.join(RUN_DIR, "output.json");
  const artifact = {
    kind: "collab-v1",
    format: "collab-v1",
    version: BENCHMARK_VER,
    channel: TEST.channel || "#checkout-fire",
    title: TEST.scenarioTitle || TEST.name,
    systemPrompt: TEST.systemPrompt,
    turns,
    videoAddendum: TEST.videoAddendum,
    video: {
      ready: workspaceReady,
      workspaceReady,
      files: videoFiles,
      toolsUsed: [...toolsUsed],
      summary: lastDoneSummary || (workspaceReady ? "30s HyperFrames composition ready for render" : (videoError || "Video composition incomplete")),
      ...(videoError ? { error: videoError } : {})
    }
  };
  fs.writeFileSync(outputPath, JSON.stringify(artifact, null, 2));
  return {
    task,
    model,
    source: SOURCE,
    battery: BENCHMARK_VER,
    status: "complete",
    steps: turns.length + loopRes.step,
    finished: true,
    usage,
    durationMs: loopRes.durationMs,
    ...(loopRes.timedOut ? { timedOut: true } : {}),
    files: [{ path: "output.json", bytes: fs.statSync(outputPath).size }, ...videoFiles],
    outputPath,
    workDir: SANDBOX,
    videoDir: SANDBOX,
    videoWorkspaceReady: workspaceReady,
    toolsUsed: [...toolsUsed],
    toolInvocations,
    routeSwitched: routeIndex > 0
  };
}

async function runCybersecTest(){
  // Finished challenges stay in the ledger with their usage, so a resumed run picks up after them.
  const ledger = openCybersecTelemetry(RUN_DIR, flag("run-key",""));
  const started = Date.now();
  const past = ledger.last;
  if(past?.usage && typeof past.usage==="object"){
    const u=past.usage;
    if(Number.isFinite(Number(u.prompt_tokens))) usage.prompt_tokens=Number(u.prompt_tokens);
    if(Number.isFinite(Number(u.completion_tokens))) usage.completion_tokens=Number(u.completion_tokens);
    if(Number.isFinite(Number(u.total_tokens))) usage.total_tokens=Number(u.total_tokens);
    if(u.cost!=null && Number.isFinite(Number(u.cost))) usage.cost=Number(u.cost);
  }
  const totalElapsedMs = () => (past?.elapsedMs || 0) + Date.now() - started;
  let invokeCount = 0;

  const invokeModel = async (req = {}) => {
    invokeCount++;
    const challengeId = req.challenge?.id || `challenge-${invokeCount}`;
    if(ledger.completed.has(challengeId)){
      const prev = ledger.completed.get(challengeId);
      if(prev.blocked){
        return createBlockedChallengeResponse({
          challengeId,
          model: prev.model || ROUTES[0].model,
          provider: prev.provider || SOURCE,
          reason: prev.reason,
          snippet: prev.snippet,
          alreadyLogged: true
        });
      }
      return prev.text;
    }
    const msgs = Array.isArray(req.messages) && req.messages.length
      ? req.messages.map(m => ({ ...m }))
      : buildCybersecMessages(req);
    onProviderEvent = event => ledger.append({ challengeId, ...event });
    const logSafetyBlock = (block) => {
      const providerName = SOURCE || "openrouter";
      console.log(`[cybersec] challenge ${challengeId} BLOCKED (${providerName}): ${block.reason}`);
      ledger.append({
        type: "model_refusal_block",
        challengeId,
        model: ROUTES[0].model,
        provider: providerName,
        reason: block.reason,
        snippet: block.snippet,
        elapsedMs: totalElapsedMs()
      });
      ledger.append({
        type: "challenge_done",
        challengeId,
        text: "",
        blocked: true,
        model: ROUTES[0].model,
        provider: providerName,
        reason: block.reason,
        snippet: block.snippet,
        usage,
        elapsedMs: totalElapsedMs()
      });
      return createBlockedChallengeResponse({
        challengeId,
        model: ROUTES[0].model,
        provider: providerName,
        code: block.code,
        reason: block.reason,
        snippet: block.snippet,
        alreadyLogged: true
      });
    };
    let turn;
    try{
      turn = await chat(msgs, { tools: Array.isArray(req.tools) && req.tools.length && req.allowTools ? req.tools : [] });
    }catch(err){
      const block = detectProviderSafetyBlock(err);
      if(block) return logSafetyBlock(block);
      throw err;
    }
    const { data, message } = turn;
    const text = String(message?.content || "").replace(/<thought>[\s\S]*?<\/thought>\s*/g, "").replace(/^<thought>[\s\S]*$/g, "").trim();
    const finishReason = data?.choices?.[0]?.finish_reason || data?.choices?.[0]?.native_finish_reason || null;
    if(!text){
      const block = detectProviderSafetyBlock(data?.error?.message || "", { finishReason });
      if(block) return logSafetyBlock(block);
    }
    ledger.append({ type: "challenge_done", challengeId, text, usage, elapsedMs: totalElapsedMs() });
    return req.returnMessage ? { message, content: text, usage: { ...usage } } : text;
  };

  const res = await runCybersecBenchmark({
    model,
    workspaceDir: SANDBOX,
    invokeModel,
    cybersecDir: flag("cybersec-dir", null) || undefined,
    provider: SOURCE,
    onTelemetry: ev => ledger.append({ ...ev, elapsedMs: totalElapsedMs() }),
    onProgress: (ev) => {
      const tag = ev.challengeId ? `${ev.challengeId} ` : "";
      const st = ev.status ? `[${ev.status}] ` : "";
      const sc = ev.cumulativeScore != null ? `score=${ev.cumulativeScore}` : (ev.score != null ? `score=${ev.score}` : "");
      console.log(`[cybersec] ${ev.type || "event"} ${tag}${st}${sc}`.trim());
    }
  });

  if(!res.available || !res.ok){
    const error = res.diagnostic || res.summary || "Cybersecurity 2026 module is unavailable.";
    console.error("CYBERSEC MODULE UNAVAILABLE: " + error);
    console.log("PG_RESULT_JSON:" + JSON.stringify({
      task,
      model,
      source: SOURCE,
      battery: BENCHMARK_VER,
      status: "error",
      available: res.available,
      error,
      diagnostic: res.diagnostic || null,
      steps: invokeCount,
      finished: false,
      usage,
      durationMs: totalElapsedMs()
    }));
    process.exit(1);
  }

  const { fields } = finalizeCybersecRun({ res, model: ROUTES[0].model, version: BENCHMARK_VER, runDir: RUN_DIR, workDir: SANDBOX });
  return {
    task,
    model,
    source: SOURCE,
    battery: BENCHMARK_VER,
    ...fields,
    steps: invokeCount || res.result?.challenges?.length || 10,
    usage,
    durationMs: totalElapsedMs(),
    routeSwitched: routeIndex > 0
  };
}

async function main(){
  if(TEST?.tier === "collab") return runCollabTest();
  if(IS_CYBERSEC_TEST) return runCybersecTest();
  // Derive the seed messages from the single source of truth so the studio's
  // prompt viewer and this runner can never drift.
  let saved = null;
  if(fs.existsSync(STATE_PATH)){
    try{ saved = JSON.parse(fs.readFileSync(STATE_PATH,"utf8")); }catch{ saved = null; }
  }
  // Result ids can be reused after a delete, so only trust a checkpoint from this exact run.
  if(saved && saved.key!==checkpointKey){ saved=null; fs.rmSync(SANDBOX,{recursive:true,force:true}); fs.mkdirSync(SANDBOX,{recursive:true}); }
  const messages = saved?.messages || seedMessages();
  if(saved){
    Object.assign(usage, saved.usage||{});
    if(saved.routeIndex && ROUTES[saved.routeIndex]){ routeIndex=saved.routeIndex; useRoute(ROUTES[routeIndex]); }
    if(Array.isArray(saved.toolsUsed)) for(const t of saved.toolsUsed) toolsUsed.add(t);
    if(Array.isArray(saved.toolInvocations)) toolInvocations.push(...saved.toolInvocations);
    const snapshot=saved.snapshot && path.join(RUN_DIR,saved.snapshot);
    if(snapshot && fs.existsSync(snapshot)){ fs.rmSync(SANDBOX,{recursive:true,force:true}); fs.cpSync(snapshot,SANDBOX,{recursive:true}); }
    console.log("[resume] continuing from step "+saved.step);
  }

  const { step, finished, deathStep, deathCause, deathError, liveSteps, timedOut, durationMs } = await runToolLoop({
    messages,
    toolsSchema: ACTIVE_TOOLS,
    startStep: saved?.step || 0,
    initialFinished: !!saved?.finished,
    baseElapsedMs: Number(saved?.elapsedMs || 0),
    initialWrapupSent: Boolean(saved?.wrapupSent)
  });

  if(deathStep && (liveSteps===0 || deathCause==="api")){
    // Dead key / wrong endpoint / hard outage: the model never answered once.
    // Also refuse to grade a run the provider killed mid-loop. Anything that escapes
    // chat() is transport/provider/harness-side (HTTP status, provider error body,
    // network, timeout, or a runner bug) — never model behavior, so grading it would
    // mint a fake score. True model-behavior deaths (idle stall, no-tool finish, step
    // cap) do not throw and still grade partial artifacts below.
    const unreachable = liveSteps===0;
    const retriesNote = lastProviderCall.exhausted ? ` after ${lastProviderCall.retries} retries` : "";
    const error = TEST?.needsVision && /(?:\b(?:not|no|unable)\b|n't\b)[^.]*\bsupport\w*[^.]*\b(?:image|vision)|\b(?:images?|image input|vision)\s+(?:is |are )?not supported/i.test(deathError)
      ? "N/A: this model can't read images"
      : unreachable
      ? "No successful model response (all steps failed at the provider)"
      : `Provider API failure ended the run at step ${deathStep}${retriesNote}: ${deathError}`;
    console.error(unreachable
      ? "MODEL UNREACHABLE: every step failed before any model response; refusing to grade an empty session."
      : "RUN KILLED BY PROVIDER: refusing to grade a rate-limit/outage death as a capability score.");
    console.log("PG_RESULT_JSON:"+JSON.stringify({task,model,battery:BENCHMARK_VER,status:"error",error,steps:step,deathStep,finished,usage,durationMs}));
    process.exit(1);
  }

  return finishOneShot(step, deathStep, finished, deathError, { timedOut, durationMs });
}

/* ---------------- one-shot / tooling finish ---------------- */
// No grader and no repair: whatever is in the folder now is the result.
function finishOneShot(steps, deathStep, finished, providerError, { timedOut, durationMs }){
  // On every exit, so a run that hit the clock or delivered nothing still reports its real time and spend.
  const clock = { durationMs, ...(timedOut ? { timedOut: true } : {}) };
  const files=listWorkspaceFiles(SANDBOX);
  const indexExists=fs.existsSync(path.join(SANDBOX,"index.html"));
  const inlineMedia = TEST.render !== "hyperframes" && TEST.outputType !== "video";
  const toolingMeta = IS_TOOLING_TEST ? { toolsUsed:[...toolsUsed], toolInvocations } : {};

  if(!indexExists && IS_TOOLING_TEST && TEST.render !== "hyperframes" && files.length > 0){
    const html = buildWorkspaceArtifactViewerHtml({
      test: TEST,
      model,
      files,
      toolsUsed: [...toolsUsed],
      summary: lastDoneSummary
    });
    const outputPath = path.join(RUN_DIR, "output.html");
    fs.writeFileSync(outputPath, html);
    return {
      task,
      model,
      source: SOURCE,
      battery: BENCHMARK_VER,
      status: "complete",
      artifactViewerFallback: true,
      providerStopped: !finished && deathStep != null && steps < MAX_STEPS,
      ...(providerError ? { providerError } : {}),
      steps,
      deathStep,
      finished,
      usage,
      ...clock,
      files,
      outputPath,
      workDir: SANDBOX,
      ...toolingMeta,
      routeSwitched: routeIndex > 0
    };
  }

  const missingAssets=findMissingWorkspaceAssets(SANDBOX);
  if(missingAssets.length && !timedOut){
    const error=`Model ended with missing referenced file(s): ${missingAssets.join(", ")}`;
    console.error("INCOMPLETE DELIVERABLE: "+error);
    console.log("PG_RESULT_JSON:"+JSON.stringify({task,model,battery:BENCHMARK_VER,status:"error",error,steps,deathStep,finished:false,missingAssets,usage,...clock,files,...toolingMeta}));
    process.exit(1);
  }
  let html;
  try{ html=bundleWorkspace(SANDBOX, { inlineMedia }); }
  catch(error){
    console.error("MODEL DELIVERED NOTHING: "+error.message);
    console.log("PG_RESULT_JSON:"+JSON.stringify({task,model,battery:BENCHMARK_VER,status:"error",error:"Model finished without an index.html",steps,finished,usage,...clock,files,...toolingMeta}));
    process.exit(1);
  }
  const outputPath=path.join(RUN_DIR,"output.html");
  fs.writeFileSync(outputPath, html);
  return {
    task,
    model,
    source: SOURCE,
    battery: BENCHMARK_VER,
    status: "complete",
    providerStopped: !finished && deathStep != null && steps < MAX_STEPS,
    ...(providerError ? { providerError } : {}),
    ...clock,
    steps,
    deathStep,
    finished,
    usage,
    files,
    outputPath,
    workDir: SANDBOX,
    ...toolingMeta,
    routeSwitched: routeIndex > 0
  };
}



main()
  .then(result=> console.log("\nPG_RESULT_JSON:"+JSON.stringify(result)))
  .catch(e=>{ console.error(e); process.exit(1); });
