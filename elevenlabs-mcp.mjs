#!/usr/bin/env node
// Minimal zero-dependency stdio MCP server exposing host-proxied ElevenLabs tools
// (generate_music, generate_sfx) to CLI agents without leaking ELEVENLABS_API_KEY
// into the agent shell environment or workspace files.

import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadStudioProviderKeys } from "./studio-secrets.mjs";
import { executeElevenLabsMusic, executeElevenLabsSfx } from "./v3-tooling.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const studioRoot = process.env.PG_STUDIO_ROOT || __dirname;
const workspaceDir = process.env.PG_WORKSPACE_DIR || process.cwd();
loadStudioProviderKeys(studioRoot);

const TOOLS = [
  {
    name: "generate_music",
    description:
      "Generate a music track with ElevenLabs and save it inside your project workspace (e.g. audio/theme.mp3). Returns relative path and byte count.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Musical style, mood, instruments, tempo, and structure." },
        output_path: { type: "string", description: "Relative output path inside the workspace (e.g. audio/music.mp3)." },
        duration_seconds: { type: "number", description: "Target duration in seconds (3 to 300)." }
      },
      required: ["prompt", "output_path"]
    }
  },
  {
    name: "generate_sfx",
    description:
      "Generate a sound effect with ElevenLabs and save it inside your project workspace (e.g. audio/hit.mp3). Returns relative path and byte count.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Clear description of the sound effect." },
        output_path: { type: "string", description: "Relative output path inside the workspace (e.g. audio/sfx-hit.mp3)." },
        duration_seconds: { type: "number", description: "Optional duration in seconds (0.5 to 22)." },
        prompt_influence: { type: "number", description: "Optional adherence 0..1." }
      },
      required: ["prompt", "output_path"]
    }
  }
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message: String(message || "Error") } });
}

async function handleCall(name, args = {}) {
  if (name === "generate_music") {
    const res = await executeElevenLabsMusic({
      workspaceDir,
      prompt: args.prompt,
      outputPath: args.output_path,
      durationSeconds: args.duration_seconds
    });
    return {
      isError: !res.ok,
      content: [{ type: "text", text: JSON.stringify(res) }]
    };
  }
  if (name === "generate_sfx") {
    const res = await executeElevenLabsSfx({
      workspaceDir,
      prompt: args.prompt,
      outputPath: args.output_path,
      durationSeconds: args.duration_seconds,
      promptInfluence: args.prompt_influence
    });
    return {
      isError: !res.ok,
      content: [{ type: "text", text: JSON.stringify(res) }]
    };
  }
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: `Unknown tool: ${name}` }) }]
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id === undefined || req.id === null) return; // notification
  try {
    switch (req.method) {
      case "initialize":
        return reply(req.id, {
          protocolVersion: req.params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "pg-elevenlabs", version: "1.0.0" }
        });
      case "ping":
        return reply(req.id, {});
      case "tools/list":
        return reply(req.id, { tools: TOOLS });
      case "tools/call": {
        const out = await handleCall(req.params?.name, req.params?.arguments || {});
        return reply(req.id, out);
      }
      default:
        return replyError(req.id, -32601, `Method not found: ${req.method}`);
    }
  } catch (err) {
    return replyError(req.id, -32603, err?.message || err);
  }
});
