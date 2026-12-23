// Cross-platform tool discovery & child environment scrubbing for Proving Ground V3.
// Discovers binaries dynamically via optional PG_*_BIN env overrides, PATH, and standard
// OS install locations. Never hardcodes machine-specific paths or leaks secret env vars.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveCybersecModule } from "./cybersec-adapter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const CACHE_TTL_MS = 60_000;

const ALLOWED_CHILD_ENV_UPPER = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "LANG",
  "LC_ALL",
  "TERM",
  "NODE_ENV",
  "NO_COLOR",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME"
]);

const FORBIDDEN_SECRET_KEY_RE =
  /(?:_API_KEY|_KEY|_SECRET|_TOKEN|SECRET|TOKEN|PASSWORD|CREDENTIAL|AUTH|^ELEVENLABS|^OPENROUTER|^PG_SUPABASE|^SUPABASE|^GOOGLE|^GROK|^QWEN|^Z_AI|^ZAI_|^STEPFUN|^ANTHROPIC|^OPENAI|^MOONSHOT|^XAI_|^GH_TOKEN$|^GITHUB_TOKEN$|^CLAUDE_CONFIG_DIR$|^CODEX_HOME$|^PI_CODING_AGENT_DIR$|^GEMINI_CONFIG_DIR$|^CURSOR_CONFIG_DIR$)/i;

/**
 * Returns a strictly allowlisted child process environment.
 * Explicitly drops all API keys, tokens, secrets, provider variables, and agent config dirs.
 * When isolatedHomeDir is provided, redirects HOME and XDG_* into that empty sandbox dir
 * (keeping CARGO_HOME/RUSTUP_HOME accessible) and disables global/system git config so
 * user configs or global instructions never leak into benchmark runs.
 */
export function scrubChildEnv(baseEnv = process.env, { isolatedHomeDir } = {}) {
  const source = baseEnv && typeof baseEnv === "object" ? baseEnv : {};
  const clean = {};
  for (const [key, value] of Object.entries(source)) {
    if (value == null) continue;
    const upper = key.toUpperCase();
    if (!ALLOWED_CHILD_ENV_UPPER.has(upper)) continue;
    if (FORBIDDEN_SECRET_KEY_RE.test(key)) continue;
    clean[key] = String(value);
  }

  clean.GIT_CONFIG_NOSYSTEM = "1";
  clean.GIT_CONFIG_GLOBAL = IS_WIN ? "NUL" : "/dev/null";

  if (isolatedHomeDir && typeof isolatedHomeDir === "string") {
    const iso = path.resolve(isolatedHomeDir);
    const xdgConfig = path.join(iso, ".config");
    const xdgCache = path.join(iso, ".cache");
    const xdgData = path.join(iso, ".local", "share");
    for (const dir of [iso, xdgConfig, xdgCache, xdgData]) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    }

    // Preserve host Cargo/Rustup toolchains before redirecting HOME.
    const hostHome = source.HOME || source.USERPROFILE || os.homedir();
    if (!clean.CARGO_HOME && hostHome) {
      const defaultCargo = path.join(hostHome, ".cargo");
      if (fs.existsSync(defaultCargo)) clean.CARGO_HOME = defaultCargo;
    }
    if (!clean.RUSTUP_HOME && hostHome) {
      const defaultRustup = path.join(hostHome, ".rustup");
      if (fs.existsSync(defaultRustup)) clean.RUSTUP_HOME = defaultRustup;
    }

    clean.HOME = iso;
    clean.XDG_CONFIG_HOME = xdgConfig;
    clean.XDG_CACHE_HOME = xdgCache;
    clean.XDG_DATA_HOME = xdgData;
    if (!IS_WIN) {
      delete clean.USERPROFILE;
      delete clean.APPDATA;
      delete clean.LOCALAPPDATA;
    }
  }
  return clean;
}

/**
 * Defense-in-depth redaction: strips any configured secret env values from
 * stdout/stderr/error text so a leaked credential cannot reach logs or models.
 */
export function redactSecretValues(text, baseEnv = process.env) {
  let out = String(text ?? "");
  if (!out) return out;
  const source = baseEnv && typeof baseEnv === "object" ? baseEnv : {};
  const secrets = [];
  for (const [key, value] of Object.entries(source)) {
    if (!value || typeof value !== "string") continue;
    if (!FORBIDDEN_SECRET_KEY_RE.test(key)) continue;
    const trimmed = value.trim();
    if (trimmed.length >= 8) secrets.push(trimmed);
  }
  secrets.sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    if (out.includes(secret)) out = out.replaceAll(secret, "[REDACTED]");
  }
  return out;
}

function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (!IS_WIN) fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getPathDirs(env = process.env) {
  const raw = env.PATH || env.Path || "";
  return raw.split(path.delimiter).map(s => s.trim()).filter(Boolean);
}

function getWinExtensions(env = process.env) {
  if (!IS_WIN) return [""];
  const raw = env.PATHEXT || ".COM;.EXE;.BAT;.CMD";
  const exts = raw.split(";").map(s => s.trim().toLowerCase()).filter(Boolean);
  return ["", ...exts];
}

function findInPath(names, env = process.env) {
  const dirs = getPathDirs(env);
  const exts = getWinExtensions(env);
  for (const name of names) {
    const hasExt = IS_WIN && Boolean(path.extname(name));
    for (const dir of dirs) {
      for (const ext of hasExt ? [""] : exts) {
        const candidate = path.join(dir, name + ext);
        if (isExecutableFile(candidate)) {
          return { command: name, path: candidate };
        }
      }
    }
  }
  return null;
}

function findMatchingFilesInDir(dir, regex, { sortDesc = false } = {}) {
  try {
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => (e.isFile() || e.isSymbolicLink()) && regex.test(e.name))
      .map(e => e.name);
    entries.sort((a, b) => sortDesc ? b.localeCompare(a, undefined, { numeric: true }) : a.localeCompare(b, undefined, { numeric: true }));
    return entries.map(name => path.join(dir, name)).filter(isExecutableFile);
  } catch {
    return [];
  }
}

function findSubdirExecutables(parentDir, dirRegex, exeName, { sortDesc = true } = {}) {
  try {
    if (!parentDir || !fs.existsSync(parentDir) || !fs.statSync(parentDir).isDirectory()) return [];
    const subdirs = fs.readdirSync(parentDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && (!dirRegex || dirRegex.test(e.name)))
      .map(e => e.name);
    subdirs.sort((a, b) => sortDesc ? b.localeCompare(a, undefined, { numeric: true }) : a.localeCompare(b, undefined, { numeric: true }));
    const found = [];
    for (const sub of subdirs) {
      const candidate = path.join(parentDir, sub, exeName);
      if (isExecutableFile(candidate)) found.push(candidate);
    }
    return found;
  } catch {
    return [];
  }
}

function probeVersion(binPath, versionArgs = ["--version"]) {
  if (!binPath) return null;
  try {
    const useShell = IS_WIN && /\.(?:cmd|bat)$/i.test(binPath);
    const out = execFileSync(binPath, versionArgs, {
      encoding: "utf8",
      timeout: 2500,
      maxBuffer: 256 * 1024,
      env: scrubChildEnv(process.env),
      windowsHide: true,
      shell: useShell,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const firstLine = String(out || "").split(/\r?\n/).map(l => l.trim()).find(Boolean);
    return firstLine ? firstLine.slice(0, 120) : null;
  } catch (err) {
    // Some binaries (e.g. older python) print version to stderr even on exit 0, or emit output before failing.
    const combined = `${err?.stdout || ""}\n${err?.stderr || ""}`;
    const firstLine = combined.split(/\r?\n/).map(l => l.trim()).find(Boolean);
    if (err?.status === 0 && firstLine) return firstLine.slice(0, 120);
    return null;
  }
}

function unavailableTool() {
  return { available: false, command: null, path: null, version: null, source: null };
}

function resolveBinary({
  envVar,
  pathNames = [],
  standardCandidates = [],
  versionArgs = ["--version"]
}) {
  const envVal = envVar ? String(process.env[envVar] || "").trim() : "";
  if (envVal) {
    if (isExecutableFile(envVal)) {
      return {
        available: true,
        command: envVal,
        path: path.resolve(envVal),
        version: probeVersion(envVal, versionArgs),
        source: "env"
      };
    }
    const viaPath = findInPath([envVal]);
    if (viaPath) {
      return {
        available: true,
        command: viaPath.command,
        path: viaPath.path,
        version: probeVersion(viaPath.path, versionArgs),
        source: "env"
      };
    }
  }

  const fromPath = findInPath(pathNames);
  if (fromPath) {
    return {
      available: true,
      command: fromPath.command,
      path: fromPath.path,
      version: probeVersion(fromPath.path, versionArgs),
      source: "path"
    };
  }

  for (const candidate of standardCandidates) {
    if (candidate && isExecutableFile(candidate)) {
      return {
        available: true,
        command: candidate,
        path: path.resolve(candidate),
        version: probeVersion(candidate, versionArgs),
        source: "standard"
      };
    }
  }

  return unavailableTool();
}

function detectBlender() {
  const home = os.homedir();
  const standard = [];
  if (IS_WIN) {
    const roots = [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : null
    ].filter(Boolean);
    for (const root of roots) {
      standard.push(...findSubdirExecutables(path.join(root, "Blender Foundation"), null, "blender.exe", { sortDesc: true }));
    }
  } else if (IS_MAC) {
    standard.push(
      "/Applications/Blender.app/Contents/MacOS/Blender",
      path.join(home, "Applications", "Blender.app", "Contents", "MacOS", "Blender")
    );
  } else {
    standard.push(
      path.join(home, ".local", "bin", "blender"),
      "/usr/bin/blender",
      "/usr/local/bin/blender",
      "/snap/bin/blender"
    );
  }
  return resolveBinary({
    envVar: "PG_BLENDER_BIN",
    pathNames: ["blender"],
    standardCandidates: standard,
    versionArgs: ["--version"]
  });
}

function detectGodot() {
  const home = os.homedir();
  const standard = [];
  if (IS_WIN) {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      standard.push(...findMatchingFilesInDir(path.join(localAppData, "Microsoft", "WinGet", "Links"), /^godot.*\.exe$/i, { sortDesc: true }));
      standard.push(...findSubdirExecutables(path.join(localAppData, "Programs"), /^godot/i, "godot.exe", { sortDesc: true }));
    }
    if (process.env.ProgramFiles) {
      standard.push(...findMatchingFilesInDir(path.join(process.env.ProgramFiles, "Godot"), /^godot.*\.exe$/i, { sortDesc: true }));
    }
    standard.push(...findMatchingFilesInDir(path.join(home, "scoop", "shims"), /^godot.*\.exe$/i, { sortDesc: true }));
  } else if (IS_MAC) {
    standard.push(
      "/Applications/Godot.app/Contents/MacOS/Godot",
      "/Applications/Godot_mono.app/Contents/MacOS/Godot",
      path.join(home, "Applications", "Godot.app", "Contents", "MacOS", "Godot")
    );
  } else {
    standard.push(
      path.join(home, ".local", "bin", "godot4"),
      path.join(home, ".local", "bin", "godot"),
      ...findMatchingFilesInDir(path.join(home, ".local", "bin"), /^godot/i, { sortDesc: true }),
      "/usr/bin/godot4",
      "/usr/bin/godot",
      ...findMatchingFilesInDir("/usr/bin", /^godot/i, { sortDesc: true }),
      "/usr/local/bin/godot4",
      "/usr/local/bin/godot",
      "/snap/bin/godot"
    );
  }
  return resolveBinary({
    envVar: "PG_GODOT_BIN",
    pathNames: ["godot4", "godot"],
    standardCandidates: standard,
    versionArgs: ["--version"]
  });
}

function detectCargoAndRustc() {
  const home = os.homedir();
  const cargoBinDir = path.join(process.env.CARGO_HOME || path.join(home, ".cargo"), "bin");
  const cargoExe = IS_WIN ? "cargo.exe" : "cargo";
  const rustcExe = IS_WIN ? "rustc.exe" : "rustc";

  const cargo = resolveBinary({
    envVar: "PG_CARGO_BIN",
    pathNames: ["cargo"],
    standardCandidates: [path.join(cargoBinDir, cargoExe)],
    versionArgs: ["--version"]
  });

  // Check sibling rustc alongside PG_CARGO_BIN first when cargo came from env.
  const rustcCandidates = [];
  if (cargo.available && cargo.source === "env" && cargo.path) {
    const sibling = path.join(path.dirname(cargo.path), rustcExe);
    if (isExecutableFile(sibling)) {
      return {
        cargo,
        rustc: {
          available: true,
          command: sibling,
          path: path.resolve(sibling),
          version: probeVersion(sibling, ["--version"]),
          source: "env"
        }
      };
    }
  }
  rustcCandidates.push(path.join(cargoBinDir, rustcExe));

  const rustc = resolveBinary({
    envVar: null,
    pathNames: ["rustc"],
    standardCandidates: rustcCandidates,
    versionArgs: ["--version"]
  });

  return { cargo, rustc };
}

function detectFfmpeg() {
  const home = os.homedir();
  const standard = [];
  if (IS_WIN) {
    if (process.env.LOCALAPPDATA) {
      standard.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffmpeg.exe"));
    }
    if (process.env.ProgramFiles) {
      standard.push(path.join(process.env.ProgramFiles, "ffmpeg", "bin", "ffmpeg.exe"));
    }
  } else if (IS_MAC) {
    standard.push("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg");
  } else {
    standard.push(path.join(home, ".local", "bin", "ffmpeg"), "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg");
  }
  return resolveBinary({
    envVar: "PG_FFMPEG_BIN",
    pathNames: ["ffmpeg"],
    standardCandidates: standard,
    versionArgs: ["-version"]
  });
}

function detectHyperframes(rootDir) {
  const envVal = String(process.env.PG_HYPERFRAMES_BIN || "").trim();
  if (envVal) {
    if (isExecutableFile(envVal)) {
      return {
        available: true,
        command: envVal,
        path: path.resolve(envVal),
        version: probeVersion(envVal, ["--version"]),
        source: "env",
        viaNpx: false
      };
    }
    const viaPath = findInPath([envVal]);
    if (viaPath) {
      return {
        available: true,
        command: viaPath.command,
        path: viaPath.path,
        version: probeVersion(viaPath.path, ["--version"]),
        source: "env",
        viaNpx: false
      };
    }
  }

  const localBinNames = IS_WIN ? ["hyperframes.cmd", "hyperframes.exe", "hyperframes"] : ["hyperframes"];
  for (const name of localBinNames) {
    const candidate = path.join(rootDir, "node_modules", ".bin", name);
    if (isExecutableFile(candidate)) {
      return {
        available: true,
        command: candidate,
        path: path.resolve(candidate),
        version: probeVersion(candidate, ["--version"]),
        source: "standard",
        viaNpx: false
      };
    }
  }

  const fromPath = findInPath(["hyperframes"]);
  if (fromPath) {
    return {
      available: true,
      command: fromPath.command,
      path: fromPath.path,
      version: probeVersion(fromPath.path, ["--version"]),
      source: "path",
      viaNpx: false
    };
  }

  const npx = findInPath(["npx"]);
  if (npx) {
    return {
      available: true,
      command: "npx",
      argsPrefix: ["hyperframes"],
      path: npx.path,
      version: null,
      source: "npx",
      viaNpx: true
    };
  }

  return { ...unavailableTool(), viaNpx: false };
}

function detectPython() {
  const standard = [];
  if (IS_WIN) {
    if (process.env.LOCALAPPDATA) {
      standard.push(...findSubdirExecutables(path.join(process.env.LOCALAPPDATA, "Programs", "Python"), /^Python/i, "python.exe", { sortDesc: true }));
    }
  } else {
    standard.push("/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3");
  }
  return resolveBinary({
    envVar: null,
    pathNames: ["python3", "python"],
    standardCandidates: standard,
    versionArgs: ["--version"]
  });
}

function detectNode() {
  return {
    available: true,
    command: "node",
    path: process.execPath,
    version: process.version,
    source: "path"
  };
}

let cachedEntry = null;

function cacheKey(rootDir) {
  return [
    rootDir,
    process.env.PG_BLENDER_BIN || "",
    process.env.PG_GODOT_BIN || "",
    process.env.PG_CARGO_BIN || "",
    process.env.PG_FFMPEG_BIN || "",
    process.env.PG_HYPERFRAMES_BIN || "",
    process.env.PG_CYBERSEC_DIR || ""
  ].join("|");
}

export function detectTools({ refresh = false, rootDir = __dirname } = {}) {
  const resolvedRoot = path.resolve(rootDir || __dirname);
  const key = cacheKey(resolvedRoot);
  const now = Date.now();

  let base;
  if (!refresh && cachedEntry && cachedEntry.key === key && (now - cachedEntry.at) < CACHE_TTL_MS) {
    base = cachedEntry.data;
  } else {
    const blender = detectBlender();
    const godot = detectGodot();
    const { cargo, rustc } = detectCargoAndRustc();
    const ffmpeg = detectFfmpeg();
    const hyperframes = detectHyperframes(resolvedRoot);
    const node = detectNode();
    const python = detectPython();
    base = {
      blender,
      godot,
      cargo,
      rustc,
      ffmpeg,
      hyperframes,
      node,
      python,
      detectedAt: new Date(now).toISOString()
    };
    cachedEntry = { key, at: now, data: base };
  }

  // Always compute secret-presence boolean and cybersec module probe live (zero-cost checks).
  const elevenlabsConfigured = Boolean((process.env.ELEVENLABS_API_KEY || "").trim());
  const cybersecRaw = resolveCybersecModule();
  const cybersec = {
    available: Boolean(cybersecRaw.available),
    dir: cybersecRaw.dir,
    hasRunner: Boolean(cybersecRaw.hasRunner),
    hasGrader: Boolean(cybersecRaw.hasGrader),
    hasChallenges: Boolean(cybersecRaw.hasChallenges),
    hasVisualizer: Boolean(cybersecRaw.hasVisualizer),
    reason: cybersecRaw.reason || null
  };

  return {
    ...base,
    elevenlabsConfigured,
    cybersec
  };
}

function sanitizeBinaryEntry(entry, includePaths) {
  const out = {
    available: Boolean(entry?.available),
    version: entry?.version || null,
    source: entry?.source || null
  };
  if (entry?.viaNpx) out.viaNpx = true;
  if (includePaths) {
    out.command = entry?.command || null;
    out.path = entry?.path || null;
  }
  return out;
}

/**
 * Returns a sanitized tool status object safe for /api/tools and /api/health.
 * Never includes secret values; optional paths only when includePaths is true.
 */
export function publicToolStatus(tools, { includePaths = false } = {}) {
  const src = tools || detectTools();
  const cybersec = {
    available: Boolean(src?.cybersec?.available),
    hasRunner: Boolean(src?.cybersec?.hasRunner),
    hasGrader: Boolean(src?.cybersec?.hasGrader),
    hasChallenges: Boolean(src?.cybersec?.hasChallenges),
    hasVisualizer: Boolean(src?.cybersec?.hasVisualizer),
    reason: src?.cybersec?.reason || null
  };
  if (includePaths) cybersec.dir = src?.cybersec?.dir || null;

  return {
    blender: sanitizeBinaryEntry(src?.blender, includePaths),
    godot: sanitizeBinaryEntry(src?.godot, includePaths),
    cargo: sanitizeBinaryEntry(src?.cargo, includePaths),
    rustc: sanitizeBinaryEntry(src?.rustc, includePaths),
    ffmpeg: sanitizeBinaryEntry(src?.ffmpeg, includePaths),
    hyperframes: sanitizeBinaryEntry(src?.hyperframes, includePaths),
    node: sanitizeBinaryEntry(src?.node, includePaths),
    python: sanitizeBinaryEntry(src?.python, includePaths),
    elevenlabsConfigured: Boolean(src?.elevenlabsConfigured),
    cybersec,
    detectedAt: src?.detectedAt || new Date().toISOString()
  };
}
