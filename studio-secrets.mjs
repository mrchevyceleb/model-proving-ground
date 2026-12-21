import fs from "node:fs";
import path from "node:path";
import util from "node:util";

const LEGACY_PROVIDERS = {
  OPENROUTER_API_KEY: /(sk-or-[A-Za-z0-9_-]+)/,
  QWEN_API_KEY: /(sk-sp-[A-Za-z0-9_.-]+)/,
  Z_AI_API_KEY: /(sk-zai-[A-Za-z0-9_.-]+)/,
  GROK_API_KEY: /(xai-[A-Za-z0-9_.-]+)/,
  STEPFUN_API_KEY: /STEPFUN_API_KEY\s*=\s*"([^"]+)"/,
  GOOGLE_API_KEY: /GOOGLE_API_KEY\s*=\s*"([^"]+)"/,
  ELEVENLABS_API_KEY: /ELEVENLABS_API_KEY\s*=\s*["']([^"']+)["']/,
};

export function readStudioKeyFile(rootDir) {
  return readPrivateFile(rootDir, "key.local.js") ?? "";
}

export function readStudioLocalEnv(rootDir) {
  const text = readPrivateFile(rootDir, ".env.local");
  return text === null ? null : util.parseEnv(text);
}

export function loadStudioProviderKeys(rootDir) {
  const local = readStudioLocalEnv(rootDir);
  const archive = process.env.PG_LEGACY_PROVIDER_FILE;
  let legacy;
  for (const [name, pattern] of Object.entries(LEGACY_PROVIDERS)) {
    const configured = local?.[name] || process.env[name];
    if (configured) {
      process.env[name] = configured;
      continue;
    }
    // An owner-only legacy file can supply provider keys when the environment has none.
    // Supabase configuration never reads this archive.
    legacy ??= archive ? readPrivateFile(path.dirname(archive), path.basename(archive)) ?? "" : readStudioKeyFile(rootDir);
    const fallback = legacy.match(pattern)?.[1];
    if (fallback) process.env[name] = fallback;
  }
}

function readPrivateFile(rootDir, name) {
  const file = path.join(rootDir, name);
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600))) {
        throw new Error(`${name} must be an owner-only (0600) regular file`);
      }
      return fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function supabaseAdminHeaders(key) {
  return key.startsWith("sb_secret_") || key.startsWith("sb_publishable_")
    ? { apikey: key }
    : { apikey: key, Authorization: `Bearer ${key}` };
}
