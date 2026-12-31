// Zero-dependency safe workspace ZIP packager for V3 desktop & tooling runs.
// Walks a run's isolated work/ directory (or run dir fallback), enforces strict
// symlink containment and secret-filename exclusions, skips build caches, and
// emits a standard PKZIP 2.0 archive compatible with Windows Explorer, PowerShell
// Expand-Archive, macOS Archive Utility, and Python/Linux unzip.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { listWorkspaceFiles, resolveLocalFile } from "./oneshot-bundle.mjs";

export const WORKSPACE_ZIP_SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".grok",
  "node_modules",
  ".next",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "venv",
  ".scratch",
  ".tmp",
  ".temp",
  ".build",
  ".cache",
  ".browser-profile",
  ".chrome-profile",
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GrShaderCache",
  "ShaderCache",
  "OptimizationGuideModelsManifest",
  "Service Worker",
  "obj",
  ".vs",
  ".gradle"
]);

const WORKSPACE_ZIP_SKIP_DIR_RE =
  /^\.?(?:(?:tmp|temp)[-_.]?(?:profile|browser|chrome|chromium|pw|playwright|user[-_]?data)|(?:chrome|chromium|browser)[-_.]?(?:profile|cache|user[-_]?data|\d+))$/i;

// Intermediate Rust build caches inside target/ (keeps compiled target/release/*.exe).
const TARGET_SKIP_SUBDIRS = new Set(["incremental", "deps", "build", ".fingerprint", "examples"]);

// Harness metadata files kept out of downloadable workspace bundles.
const HARNESS_META_FILES = new Set([
  "cli.json",
  "cli-collab.json",
  "cybersec-telemetry.jsonl",
  "mcp.json",
  "events.jsonl",
  "prompt.txt",
  "stdout.log",
  "stderr.log",
  "trailer.mp4"
]);

// Only exempt model vocabulary names from the token check. Key extensions and
// other credential markers still win, even on a file named bpe_tokens.*.
export const WORKSPACE_SECRET_NAME_RE =
  /^\.env|^key\.local\.js$|^id_(?:rsa|ed25519|ecdsa)|\.(?:pem|key|p12|pfx)$|secret|api[_-]?key|credential|^(?!tokens\.(?:txt|json)$|tokenizer(?:_config)?\.json$|bpe_tokens\.(?!.*token).+$).*token/i;

const ALREADY_COMPRESSED_EXTS = new Set([
  ".zip", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar", ".zst",
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".ico",
  ".mp3", ".mp4", ".m4a", ".ogg", ".opus", ".webm", ".wav", ".flac",
  ".woff", ".woff2", ".glb", ".asar", ".exe", ".dll", ".pyd", ".so", ".dylib"
]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function isSafeWorkspacePath(rootDir, candidate) {
  const rel = path.relative(rootDir, candidate);
  // Also check the resolved path so a harmless-looking link cannot expose credentials.
  return !rel.startsWith("..") && !path.isAbsolute(rel) &&
    !rel.split(path.sep).some(part => WORKSPACE_SECRET_NAME_RE.test(part));
}

function toDosDateTime(mtimeMs) {
  const d = new Date(Number.isFinite(mtimeMs) ? mtimeMs : Date.now());
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function sanitizeRootFolder(name) {
  const cleaned = String(name || "workspace")
    .replace(/[^a-zA-Z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || "workspace";
}

/**
 * Resolves the safe root directory to package for a run.
 * Prefers `<runDir>/work` when present so the downloaded zip contains the
 * model's clean workspace instead of harness metadata.
 */
export function resolveWorkspaceRoot(runDir) {
  if (!runDir || typeof runDir !== "string" || !fs.existsSync(runDir)) {
    return { exists: false, rootDir: null, isWorkSubdir: false };
  }
  let realRunDir;
  try {
    realRunDir = fs.realpathSync(runDir);
    if (!fs.statSync(realRunDir).isDirectory()) return { exists: false, rootDir: null, isWorkSubdir: false };
  } catch {
    return { exists: false, rootDir: null, isWorkSubdir: false };
  }
  const workCandidate = path.join(realRunDir, "work");
  if (fs.existsSync(workCandidate)) {
    try {
      const realWork = fs.realpathSync(workCandidate);
      if (isSafeWorkspacePath(realRunDir, realWork) && fs.statSync(realWork).isDirectory()) {
        return { exists: true, rootDir: realWork, isWorkSubdir: true };
      }
    } catch {}
  }
  return { exists: true, rootDir: realRunDir, isWorkSubdir: false };
}

/**
 * Lists safe downloadable workspace files from a run directory.
 */
export function collectWorkspaceZipFiles(
  runDir,
  {
    maxFiles = 2500,
    maxDepth = 10,
    maxFileBytes = 250 * 1024 * 1024,
    maxTotalBytes = 400 * 1024 * 1024
  } = {}
) {
  const resolved = resolveWorkspaceRoot(runDir);
  if (!resolved.exists || !resolved.rootDir) {
    return { exists: false, isWorkSubdir: false, files: [], totalBytes: 0, truncated: false };
  }
  const realRoot = resolved.rootDir;
  const files = [];
  let totalBytes = 0;
  let truncated = false;

  function walk(dir, depth, insideTargetDir) {
    if (depth > maxDepth || truncated) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (WORKSPACE_SECRET_NAME_RE.test(entry.name)) continue;
      if (!resolved.isWorkSubdir && depth === 0 && HARNESS_META_FILES.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      let realFull;
      try {
        realFull = fs.realpathSync(full);
      } catch {
        continue;
      }
      if (!isSafeWorkspacePath(realRoot, realFull)) continue;
      let stat;
      try {
        stat = fs.statSync(realFull);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (WORKSPACE_ZIP_SKIP_DIRS.has(entry.name) || WORKSPACE_ZIP_SKIP_DIR_RE.test(entry.name)) continue;
        if (insideTargetDir && TARGET_SKIP_SUBDIRS.has(entry.name)) continue;
        walk(realFull, depth + 1, insideTargetDir || entry.name === "target");
      } else if (stat.isFile()) {
        if (stat.size > maxFileBytes) {
          truncated = true;
          continue;
        }
        if (files.length >= maxFiles || totalBytes + stat.size > maxTotalBytes) {
          truncated = true;
          return;
        }
        const rel = path.relative(realRoot, realFull).split(path.sep).join("/");
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
        files.push({
          rel,
          absPath: realFull,
          size: stat.size,
          mtimeMs: stat.mtimeMs
        });
        totalBytes += stat.size;
      }
    }
  }

  walk(realRoot, 0, false);
  return {
    exists: true,
    isWorkSubdir: resolved.isWorkSubdir,
    files,
    totalBytes,
    truncated
  };
}

/**
 * Quick check for whether a run has at least one safe downloadable workspace file.
 */
export function hasDownloadableWorkspace(runDir) {
  const result = collectWorkspaceZipFiles(runDir, { maxFiles: 1 });
  return Boolean(result.exists && result.files.length > 0);
}

/**
 * Builds a standard PKZIP 2.0 Buffer containing all safe workspace files
 * wrapped cleanly inside `<rootFolderName>/`.
 */
export function buildWorkspaceZip(
  runDir,
  {
    rootFolderName = "workspace",
    maxFiles = 2500,
    maxDepth = 10,
    maxFileBytes = 100 * 1024 * 1024,
    maxTotalBytes = 250 * 1024 * 1024
  } = {}
) {
  const scan = collectWorkspaceZipFiles(runDir, { maxFiles, maxDepth, maxFileBytes, maxTotalBytes });
  if (!scan.exists || !scan.files.length) {
    return { ok: false, fileCount: 0, totalBytes: 0, truncated: false, buffer: null };
  }

  const prefix = sanitizeRootFolder(rootFolderName);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let includedCount = 0;

  for (const item of scan.files) {
    if (includedCount >= 0xffff) {
      scan.truncated = true;
      break;
    }
    let raw;
    try {
      raw = fs.readFileSync(item.absPath);
    } catch {
      continue;
    }

    const entryName = `${prefix}/${item.rel}`;
    const nameBuf = Buffer.from(entryName, "utf8");
    const crc = computeCrc32(raw);
    const ext = path.extname(item.rel).toLowerCase();
    const skipDeflate = raw.length < 128 || ALREADY_COMPRESSED_EXTS.has(ext);
    let method = 0;
    let payload = raw;
    if (!skipDeflate) {
      const deflated = zlib.deflateRawSync(raw, { level: 6 });
      if (deflated.length < raw.length) {
        method = 8;
        payload = deflated;
      }
    }

    const { dosTime, dosDate } = toDosDateTime(item.mtimeMs);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central file header signature
    centralHeader.writeUInt16LE(0x0014, 4); // version made by (MS-DOS / 2.0)
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(0, 38); // external file attributes
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    localParts.push(localHeader, nameBuf, payload);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
    includedCount++;
  }

  if (!includedCount) {
    return { ok: false, fileCount: 0, totalBytes: 0, truncated: false, buffer: null };
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(includedCount, 8);
  eocd.writeUInt16LE(includedCount, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  const buffer = Buffer.concat([...localParts, centralDirBuf, eocd]);
  return {
    ok: true,
    fileCount: includedCount,
    totalBytes: scan.totalBytes,
    zipBytes: buffer.length,
    truncated: scan.truncated,
    isWorkSubdir: scan.isWorkSubdir,
    buffer
  };
}

const MULTI_FILE_WEB_RUNTIME_EXTS = new Set([".wasm", ".pck"]);

// Code that only works when the page has a real URL. Inside srcdoc the location is about:srcdoc,
// so relative URLs built at runtime throw or never load.
const NEEDS_PAGE_URL_RE = /\bimport\.meta\.url\b|\bnew\s+URL\s*\(\s*(?!["'`][a-z][a-z0-9+.-]*:)[^;]*?,\s*(?:(?:window|document|self|globalThis)\s*\.\s*)?(?:location\b|baseURI\b)/i;
const RUNTIME_SCRIPT_RE = /createElement\s*\(\s*["'`]script["'`]\s*\)|document\.write\s*\([^)]*<script|\b(?:Shared)?Worker\s*\(|\bimportScripts\s*\(|\baddModule\s*\(/i;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*([^)]*)/g;
const RUNTIME_LOADER_RE = /\b(?:(?:Shared)?Worker|importScripts|addModule)\s*\(\s*([^,)]+)/g;
const LOCAL_EXT_PAT = "(?:m?js|json|glb|gltf|fbx|hdr|exr|ktx2|mp3|wav|ogg|m4a|flac|webm|mp4|png|jpe?g|webp|gif|svg|woff2?|ttf|otf|bin|wasm)";
const LOCAL_LITERAL_RE = new RegExp(
  ['"', "'", "`"].map(q => `${q}([^${q}\\n]+\\.${LOCAL_EXT_PAT})(?:[?#][^${q}\\n]*)?${q}`).join("|"),
  "gi"
);
const PROJECT_MANIFEST_RE = /^(?:package(?:-lock)?|tsconfig|jsconfig)\.json$/i;
const STATIC_IMPORT_RE = /(?:\bfrom\s*|\bimport\s+)["']([^"'\n]+)["']/g;

function templateToPattern(raw) {
  const s = String(raw || "").trim();
  if (!s || s.includes("\0") || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(s)) return null;
  let out = "", hasWild = false;
  for (let i = 0; i < s.length; ) {
    if (s[i] === "\\" && i + 1 < s.length) {
      out += s[i + 1];
      i += 2;
      continue;
    }
    if (s[i] === "$" && s[i + 1] === "{") {
      let depth = 1, j = i + 2, q = "";
      while (j < s.length && depth > 0) {
        const ch = s[j++];
        if (q) {
          if (ch === "\\") j++;
          else if (ch === q) q = "";
        } else if (ch === '"' || ch === "'") {
          q = ch;
        } else if (ch === "{") depth++;
        else if (ch === "}") depth--;
      }
      if (depth !== 0) return null;
      out += "\0";
      hasWild = true;
      i = j;
    } else {
      out += s[i++];
    }
  }
  // Ignore bare `${name}.ext` strings (e.g. download filenames) with no static prefix or path slash.
  if (!hasWild || (out.startsWith("\0") && !out.includes("/"))) return null;
  return out;
}

/**
 * Follows index.html through its local scripts and reports whether any of them load more local
 * files at runtime. Only reachable scripts count: a Node server file in the folder says nothing
 * about how the page runs.
 */
function loadsLocalFilesAtRuntime(workDir) {
  // A lone index.html has nothing else to load.
  const workspaceFiles = listWorkspaceFiles(workDir).map(f => f.path);
  if (workspaceFiles.length < 2) return false;
  const read = rel => fs.readFileSync(path.join(workDir, rel), "utf8");
  const html = read("index.html");
  const seen = new Set();
  const queue = [];
  const enqueue = (ref, from) => {
    const rel = resolveLocalFile(workDir, ref, from);
    if (rel && !seen.has(rel)) { seen.add(rel); queue.push(rel); }
  };
  const matchesLocalTemplate = (ref, from) => {
    const pattern = templateToPattern(ref);
    if (!pattern) return false;
    const isRoot = pattern.startsWith("/");
    const bases = isRoot || from === "index.html" ? [""] : ["", path.posix.dirname(from)];
    for (const base of bases) {
      const joined = isRoot ? pattern.replace(/^\/+/, "") : (base && base !== "." ? `${base}/${pattern}` : pattern);
      const norm = path.posix.normalize(joined);
      if (!norm || norm === "." || norm.startsWith("..")) continue;
      const re = new RegExp(`^${norm.replace(/\0+/g, "\0").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\0/g, ".+")}$`);
      if (workspaceFiles.some(f => !PROJECT_MANIFEST_RE.test(f) && re.test(f))) return true;
    }
    return false;
  };
  const needsServer = (code, from) => {
    if (NEEDS_PAGE_URL_RE.test(code)) return true;
    for (const [, arg] of code.matchAll(DYNAMIC_IMPORT_RE)) {
      const literal = arg.match(/^["'`]([^"'`$]+)["'`]/)?.[1];
      // A computed path can only point at files in this folder; a literal has to exist here.
      if (literal ? resolveLocalFile(workDir, literal, from) : arg.trim() && !/^["'`][a-z][a-z0-9+.-]*:/i.test(arg)) return true;
    }
    for (const [, arg] of code.matchAll(RUNTIME_LOADER_RE)) {
      const trimmed = arg.trim();
      if (!trimmed || /^(?:URL\s*\.\s*createObjectURL\b|["'`](?:blob|data|[a-z][a-z0-9+.-]*):)/i.test(trimmed)) continue;
      const literal = trimmed.match(/^["'`]([^"'`$]+)["'`]/)?.[1];
      if (literal ? (resolveLocalFile(workDir, literal) || resolveLocalFile(workDir, literal, from)) : true) return true;
    }
    const injectsScripts = RUNTIME_SCRIPT_RE.test(code);
    for (const match of code.matchAll(LOCAL_LITERAL_RE)) {
      const ref = match[1] ?? match[2] ?? match[3];
      if (/\.m?js$/i.test(ref) && !injectsScripts) continue;
      if (match[3] && ref.includes("${")) {
        if (matchesLocalTemplate(ref, from)) return true;
        continue;
      }
      if (/\.json$/i.test(ref)) continue;
      // Loaders resolve against the page, imports against the script.
      if ((resolveLocalFile(workDir, ref) || resolveLocalFile(workDir, ref, from)) && !new RegExp(`(?:from|import)\\s*["']${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(code)) return true;
    }
    for (const [, ref] of code.matchAll(STATIC_IMPORT_RE)) if (/^\.{0,2}\//.test(ref)) enqueue(ref, from);
    return false;
  };
  for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const src = attrs.match(/(?:^|\s)src\s*=\s*["']?([^"'\s>]+)/i)?.[1];
    if (src) enqueue(src, "index.html");
    else if (/type\s*=\s*["']?importmap/i.test(attrs)) {
      try { for (const target of Object.values(JSON.parse(body).imports || {})) enqueue(target, "index.html"); } catch {}
    } else if (needsServer(body, "index.html")) return true;
  }
  while (queue.length) {
    const rel = queue.shift();
    if (needsServer(read(rel), rel)) return true;
  }
  return false;
}

/**
 * Returns true when `<runDir>/work/index.html` is a build that only runs from real URLs:
 * WebAssembly / Godot `.pck` runtimes, or pages that load more local files while running.
 * The single-file opaque `srcdoc` player would hang on these.
 */
export function hasMultiFileWorkWebApp(runDir) {
  const resolved = resolveWorkspaceRoot(runDir);
  if (!resolved.exists || !resolved.isWorkSubdir || !resolved.rootDir) return false;
  const workDir = resolved.rootDir;
  const indexPath = path.join(workDir, "index.html");
  try {
    const realIndex = fs.realpathSync(indexPath);
    if (!isSafeWorkspacePath(workDir, realIndex) || !fs.statSync(realIndex).isFile()) return false;
  } catch {
    return false;
  }
  const scanDir = (dir, depth) => {
    if (depth > 2) return false;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || WORKSPACE_ZIP_SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile()) {
        if (MULTI_FILE_WEB_RUNTIME_EXTS.has(path.extname(entry.name).toLowerCase())) return true;
      } else if (entry.isDirectory() && depth < 2) {
        if (scanDir(full, depth + 1)) return true;
      }
    }
    return false;
  };
  return scanDir(workDir, 0) || loadsLocalFilesAtRuntime(workDir);
}

/**
 * Resolves a URL subpath inside `<runDir>/work/` for the multi-file web player,
 * blocking traversal, symlinks outside `work/`, dotfiles, caches, and secrets.
 */
export function resolveWorkPlayFile(runDir, rawSubpath = "") {
  const resolved = resolveWorkspaceRoot(runDir);
  if (!resolved.exists || !resolved.isWorkSubdir || !resolved.rootDir) {
    return { ok: false, status: 404 };
  }
  const workDir = resolved.rootDir;
  let decoded;
  try {
    decoded = decodeURIComponent(String(rawSubpath || ""));
  } catch {
    return { ok: false, status: 400 };
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return { ok: false, status: 400 };
  }
  const cleanRel = decoded.replace(/^\/+/, "") || "index.html";
  const segments = cleanRel.split("/").filter(Boolean);
  if (!segments.length) segments.push("index.html");
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.startsWith(".") || WORKSPACE_ZIP_SKIP_DIRS.has(seg)) {
      return { ok: false, status: 403 };
    }
  }
  const candidate = path.join(workDir, ...segments);
  if (!isSafeWorkspacePath(workDir, candidate)) {
    return { ok: false, status: 403 };
  }
  try {
    const realTarget = fs.realpathSync(candidate);
    if (!isSafeWorkspacePath(workDir, realTarget)) return { ok: false, status: 403 };
    const st = fs.statSync(realTarget);
    if (!st.isFile()) return { ok: false, status: 404 };
    return {
      ok: true,
      fullPath: realTarget,
      ext: path.extname(realTarget).toLowerCase(),
      size: st.size
    };
  } catch {
    return { ok: false, status: 404 };
  }
}

