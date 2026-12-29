import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

async function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export async function startIsolatedUiServer(prefix) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmpDir, "results.db");
  const port = await allocateFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderr = "";
  let exited = null;
  const server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, PG_PORT: String(port), PG_DB_PATH: dbPath, PG_NO_OPEN: "1", PG_PAUSE_QUEUE: "1", PG_SUPABASE_SYNC: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  server.on("exit", (code, signal) => { exited = { code, signal }; });

  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (exited) {
      throw new Error(`UI test server exited early (code=${exited.code}, signal=${exited.signal}): ${stderr.slice(0, 800)}`);
    }
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) {
        const h = await r.json();
        if (h?.ok && h.processId === server.pid) { ready = true; break; }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 125));
  }
  if (!ready) {
    server.kill();
    throw new Error(`UI test server failed to answer /api/health on ${baseUrl}: ${stderr.slice(0, 800)}`);
  }

  return {
    tmpDir,
    dbPath,
    port,
    baseUrl,
    server,
    async stop() {
      if (server && !exited) server.kill();
      await new Promise((r) => setTimeout(r, 350));
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    },
  };
}
