// Pi extension for one-shot runs. Pi's file tools accept any path on the machine, so this
// holds them to the project folder the way Claude Code's permission mode already does.
import fs from "node:fs";
import path from "node:path";

const FILE_TOOLS = new Set(["read", "write", "edit", "ls"]);
const READ_ONLY_TOOLS = new Set(["read", "ls"]);

function isInside(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function realAncestorInside(baseReal: string, target: string): boolean {
  let cur = target;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return isInside(baseReal, fs.realpathSync(cur));
}

export default function (pi: any) {
  const readDirRaw = process.env.ONESHOT_READ_DIR ? path.resolve(process.env.ONESHOT_READ_DIR) : null;
  const readDirReal = readDirRaw && fs.existsSync(readDirRaw) ? fs.realpathSync(readDirRaw) : null;
  pi.on("tool_call", async (event: any, ctx: any) => {
    if (!FILE_TOOLS.has(event.toolName)) return { block: true, reason: `${event.toolName} is not available here.` };
    const asked = String(event.input?.path ?? ".").trim().replace(/^@/, "");
    if (asked.startsWith("~")) return { block: true, reason: `"${asked}" is outside the project folder.` };
    const cwdReal = fs.realpathSync(ctx.cwd);
    const resolved = path.resolve(ctx.cwd, asked);
    if (!/^[A-Za-z]:[\\/]/.test(asked) || process.platform === "win32") {
      if (isInside(ctx.cwd, resolved) && realAncestorInside(cwdReal, resolved)) return undefined;
    }
    if (readDirReal && READ_ONLY_TOOLS.has(event.toolName) && isInside(readDirReal, resolved)) {
      if (!fs.existsSync(resolved) || isInside(readDirReal, fs.realpathSync(resolved))) return undefined;
    }
    return { block: true, reason: `"${asked}" is outside the project folder.` };
  });
}
