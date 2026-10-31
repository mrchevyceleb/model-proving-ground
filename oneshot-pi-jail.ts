// Pi extension for one-shot runs. Pi's file tools accept any path on the machine, so this
// holds them to the project folder the way Claude Code's permission mode already does.
import path from "node:path";

const FILE_TOOLS = new Set(["read", "write", "edit", "ls"]);

export default function (pi: any) {
  pi.on("tool_call", async (event: any, ctx: any) => {
    if (!FILE_TOOLS.has(event.toolName)) return { block: true, reason: `${event.toolName} is not available here.` };
    const asked = String(event.input?.path ?? ".").trim().replace(/^@/, "");
    const rel = path.relative(ctx.cwd, path.resolve(ctx.cwd, asked));
    if (asked.startsWith("~") || rel.startsWith("..") || path.isAbsolute(rel)) {
      return { block: true, reason: `"${asked}" is outside the project folder.` };
    }
    return undefined;
  });
}
