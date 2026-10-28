// Resolves a fuzzy model name to the harness that should drive it.
// Anthropic models run in Claude Code on Matt's subscription. Everything else
// runs in Pi, on a subscription provider when Pi has one for that model,
// otherwise on OpenRouter.
import { spawn, spawnSync } from "child_process";
import os from "os";
import fs from "fs";
import path from "path";

// Pi providers that bill against a plan Matt already pays for, best first.
export const SUBSCRIPTION_PROVIDERS = [
  "openai-codex",
  "google-gemini",
  "kimi-coding",
  "xai-oauth",
  "zai",
  "xiaomi-token-plan-sgp",
];
const VIA_LABEL = {
  "claude-code": "Claude Code · Claude Max",
  "openai-codex": "Pi · ChatGPT plan",
  "google-gemini": "Pi · Gemini plan",
  "kimi-coding": "Pi · Kimi plan",
  "xai-oauth": "Pi · SuperGrok",
  "zai": "Pi · GLM coding plan",
  "xiaomi-token-plan-sgp": "Pi · MiMo plan",
  "github-copilot": "Pi · Copilot plan",
  "google": "Pi · Gemini API",
  "openrouter": "Pi · OpenRouter",
};
const ANTHROPIC_HINT = /\b(claude|opus|sonnet|haiku|fable|anthropic)\b/i;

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

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
function tokens(q) {
  // "opus 5.5" and "opus-5-5" should both match "claude-opus-5-5".
  return norm(q).split(/\s+/).filter(Boolean).flatMap((t) => (/^\d+(\.\d+)+$/.test(t) ? [t, t.replace(/\./g, " ")] : [t]));
}
function matches(entry, q) {
  const hay = ` ${norm(`${entry.provider} ${entry.id}`)} `;
  const hayDash = ` ${norm(`${entry.provider} ${entry.id}`.replace(/(\d)-(?=\d)/g, "$1."))} `;
  const parts = norm(q).split(/\s+/).filter(Boolean);
  return parts.every((t) => hay.includes(t) || hayDash.includes(t) || hay.includes(t.replace(/\./g, " ")));
}
function versionKey(id) {
  // Model generation numbers only: skip sizes (256k, 27b) and date stamps (0902, 20251101).
  const base = id.split("/").pop();
  return (base.match(/\d+(?:\.\d+)?(?![\d.]*[kbm]\b)/gi) || []).filter((n) => !/^\d{4,}$/.test(n)).map(Number);
}
function newerFirst(a, b) {
  const va = versionKey(a.id), vb = versionKey(b.id);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] ?? -1) - (va[i] ?? -1);
    if (d) return d;
  }
  // Plain ids beat dated/variant suffixes ("claude-opus-5-5" over "...-20261101").
  return a.id.length - b.id.length;
}

export function humanName(id) {
  const base = id.split("/").pop();
  return base
    .replace(/^claude-/, "Claude ")
    .replace(/(\d)-(\d)(?!\d{3})/g, "$1.$2")
    .split(/[-_ ]+/)
    .map((w) => (/^(gpt|glm|grok|mimo)/i.test(w) || /^k\d/i.test(w) ? w.toUpperCase().replace("GROK", "Grok").replace("MIMO", "MiMo") : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
export function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
}

// Returns the ranked candidates for a query (best first).
export function candidates(query) {
  const q = String(query).trim();
  const cat = piCatalog();
  const exact = cat.filter((e) => `${e.provider}/${e.id}`.toLowerCase() === q.toLowerCase());
  if (exact.length) return exact;
  const forceOpenRouter = /^or[:/ ]|openrouter/i.test(q);
  const cleaned = q.replace(/^or[:/ ]\s*|openrouter\/?/i, "");
  const hits = cat.filter((e) => matches(e, cleaned));
  const anthropic = ANTHROPIC_HINT.test(q) || hits.some((h) => h.provider === "anthropic");
  const rank = (e) => {
    if (forceOpenRouter) return e.provider === "openrouter" ? 1 : 99;
    if (anthropic && e.provider === "anthropic") return 0;
    const sub = SUBSCRIPTION_PROVIDERS.indexOf(e.provider);
    if (sub >= 0) return 1 + sub;
    if (e.provider === "openrouter") return 50;
    return 99; // pay-per-token direct keys, Copilot, local: not used by default
  };
  // Variant ids ("-highspeed", "-256k", dates) only win when nothing plainer matches.
  const variant = (e) => (/-(\d{3,}k|\d{4,}|highspeed|turbo|fast|preview|non-reasoning|lite|air)\b|:/i.test(e.id) ? 1 : 0);
  return hits.filter((e) => rank(e) < 99).sort((a, b) => rank(a) - rank(b) || variant(a) - variant(b) || newerFirst(a, b));
}

export function resolveModel(query, display) {
  const top = candidates(query)[0];
  if (!top) throw new Error(`No model matches "${query}". Try a provider/id like openrouter/qwen/qwen3.6-max.`);
  const harness = top.provider === "anthropic" ? "claude-code" : "pi";
  let name = display || humanName(top.id);
  if (!display && top.provider === "kimi-coding" && !/kimi/i.test(name)) name = `Kimi ${name}`;
  return {
    query,
    display: name,
    slug: slugify(name),
    harness,
    provider: top.provider,
    model: top.id,
    via: VIA_LABEL[harness === "claude-code" ? "claude-code" : top.provider] || `Pi · ${top.provider}`,
  };
}

// A plan can be expired, out of quota, or mis-keyed. Ping it once with the same
// flags the job uses; a dead plan falls back to OpenRouter.
export function pingPi(provider, model, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    const pi = resolvePiCommand();
    const args = [...pi.pre, "-ne", ...piProviderExtensions().flatMap((e) => ["-e", e]), "-nc", "-ns", "-np", "--no-mcp", "-p", "--mode", "json", "--no-session", "--provider", provider, "--model", model, "--thinking", "low", "--", "Reply with exactly: OK"];
    const child = spawn(pi.cmd, args, { cwd: os.tmpdir(), windowsHide: true, shell: pi.shell, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("close", () => {
      clearTimeout(timer);
      const ends = out.split("\n").filter((l) => l.includes('"message_end"') && l.includes('"assistant"'));
      if (!ends.length) return resolve({ ok: false, error: "no reply" });
      try {
        const m = JSON.parse(ends.at(-1)).message;
        if (m.stopReason === "error" || m.errorMessage) return resolve({ ok: false, error: String(m.errorMessage || "provider error").split("\n")[0].slice(0, 160) });
        resolve({ ok: true });
      } catch { resolve({ ok: false, error: "unreadable reply" }); }
    });
  });
}

export function openRouterFallback(model, display) {
  // Same model first ("k3" -> "moonshotai/kimi-k3"), then a fuzzy match on the query.
  const id = model.model.split("/").pop().toLowerCase();
  const same = piCatalog().filter((e) => e.provider === "openrouter").map((e) => ({ e, last: e.id.split("/").pop().toLowerCase() }))
    .filter(({ last }) => last === id || last.endsWith(`-${id}`) || last === `${id}-preview`).sort((a, b) => a.last.length - b.last.length)[0]?.e;
  const query = model.query.includes("/") ? id : model.query;
  const top = same || candidates(`or:${query}`)[0];
  if (!top) return null;
  return { ...model, provider: top.provider, model: top.id, via: VIA_LABEL.openrouter, display: display || model.display };
}
