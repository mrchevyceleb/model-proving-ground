// Subscription-CLI helpers for the one-shot harness (oneshot-cli.mjs).
// Extracted verbatim from the retired Arena router/core when Season 4 was
// retired, so V2 subscription runs keep working without the Arena tree.
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";

// Pi's own provider extensions. Every other extension (subagents, MCP, loops,
// skills) stays off so a specimen only has Pi's built-in tools.
export function piProviderExtensions() {
  const dir = path.join(process.env.USERPROFILE || process.env.HOME || "", ".pi", "agent", "extensions");
  return [
    "auto-provider-models.ts",
    "google-codeassist/index.ts",
    "gemini-thinking-level.ts",
    "kimi-code-oauth.ts",
    "pi-grok/index.ts",
    "zz-zai-coding-plan-login.ts",
  ].map((f) => path.join(dir, f)).filter((f) => fs.existsSync(f));
}

// Find Pi's real cli.js so we can spawn it with node directly (no cmd.exe
// quoting of long prompts).
export function resolvePiCommand() {
  const dirs = (process.env.PATH || "").split(path.delimiter);
  for (const dir of dirs) {
    const shim = path.join(dir, "pi.cmd");
    if (!fs.existsSync(shim)) continue;
    const m = fs.readFileSync(shim, "utf8").match(/%dp0%\\([^"]+cli\.js)/i);
    if (m) {
      const cli = path.join(dir, m[1]);
      if (fs.existsSync(cli)) return { cmd: process.execPath, pre: [cli] };
    }
  }
  return { cmd: "pi", pre: [], shell: process.platform === "win32" };
}

let catalogCache = null;
export function piCatalog() {
  if (catalogCache) return catalogCache;
  const pi = resolvePiCommand();
  const args = [...pi.pre, "-ne", ...piProviderExtensions().flatMap((e) => ["-e", e]), "--offline", "--list-models"];
  let out = spawnSync(pi.cmd, args, { encoding: "utf8", shell: pi.shell, windowsHide: true, timeout: 60_000 }).stdout || "";
  if (!/openrouter\s/.test(out)) {
    // --offline skips the live OpenRouter catalog on some builds; retry online.
    out = spawnSync(pi.cmd, args.filter((a) => a !== "--offline"), { encoding: "utf8", shell: pi.shell, windowsHide: true, timeout: 90_000 }).stdout || "";
  }
  catalogCache = out.split(/\r?\n/).map((line) => line.trim().split(/\s+/)).filter((p) => p.length >= 2 && p[0] !== "provider" && /^[a-z0-9-]+$/i.test(p[0])).map(([provider, id]) => ({ provider, id }));
  return catalogCache;
}

// Claude Code result events: modelUsage and total_cost_usd are running totals
// for the session (a resumed handoff phase includes the build phase).
export function claudeResultTotals(ev) {
  const mu = ev?.modelUsage && Object.values(ev.modelUsage);
  if (mu?.length) return {
    cost: mu.reduce((a, m) => a + (m.costUSD || 0), 0),
    tokensOut: mu.reduce((a, m) => a + (m.outputTokens || 0), 0),
    tokensIn: mu.reduce((a, m) => a + (m.inputTokens || 0) + (m.cacheReadInputTokens || 0) + (m.cacheCreationInputTokens || 0), 0),
  };
  if (typeof ev?.total_cost_usd !== "number") return null;
  const u = ev.usage || {};
  return { cost: ev.total_cost_usd, tokensOut: u.output_tokens || 0, tokensIn: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) };
}
