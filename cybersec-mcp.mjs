#!/usr/bin/env node
// Minimal zero-dependency stdio MCP server exposing a single pg-cybersec-2026
// challenge's in-memory sandbox tools via createInteractiveSession(challengeId).

import readline from "node:readline";
import path from "node:path";
import { pathToFileURL } from "node:url";

const cybersecDir = process.env.PG_CYBERSEC_DIR || "";
const challengeId = process.env.PG_CYBERSEC_CHALLENGE_ID || "";

let sessionPromise = null;
async function getSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      if (!cybersecDir || !challengeId) {
        throw new Error("PG_CYBERSEC_DIR and PG_CYBERSEC_CHALLENGE_ID are required.");
      }
      const runnerUrl = pathToFileURL(path.join(cybersecDir, "runner.mjs")).href;
      const runnerMod = await import(runnerUrl);
      if (typeof runnerMod.createInteractiveSession !== "function") {
        throw new Error("Cybersec runner module does not export createInteractiveSession.");
      }
      return runnerMod.createInteractiveSession(challengeId);
    })();
  }
  return sessionPromise;
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message: String(message || "Error") } });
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
  if (req.id === undefined || req.id === null) return;
  try {
    switch (req.method) {
      case "initialize":
        return reply(req.id, {
          protocolVersion: req.params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "pg-cybersec", version: "1.0.0" }
        });
      case "ping":
        return reply(req.id, {});
      case "tools/list": {
        const session = await getSession();
        const tools = session.listTools().map((t) => ({
          name: t.name,
          description: t.description || `Cybersec sandbox tool ${t.name}`,
          inputSchema: t.inputSchema || { type: "object", properties: {}, required: [] }
        }));
        return reply(req.id, { tools });
      }
      case "tools/call": {
        const session = await getSession();
        const res = session.invoke(req.params?.name, req.params?.arguments || {});
        return reply(req.id, {
          isError: !res?.ok,
          content: [{ type: "text", text: JSON.stringify(res) }]
        });
      }
      default:
        return replyError(req.id, -32601, `Method not found: ${req.method}`);
    }
  } catch (err) {
    return replyError(req.id, -32603, err?.message || err);
  }
});
