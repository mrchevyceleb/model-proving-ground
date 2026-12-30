import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export async function startServer(dbPath, extraEnv = {}) {
  const server = spawn(process.execPath, ["--experimental-sqlite", "server.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, PG_SYNC_FORCE: "0", PG_CATALOG_SYNC: "0", PG_ONESHOT_DIR: "",
      PG_ARENA_ROOT: path.join(path.dirname(dbPath), "arena"),
      PG_PORT: "0", PG_DB_PATH: dbPath, PG_NO_OPEN: "1", PG_PAUSE_QUEUE: "1", PG_SUPABASE_SYNC: "0", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(server, "close");
  async function stop() {
    if (server.exitCode == null && server.signalCode == null) server.kill();
    await closed;
  }
  let output = "", stderr = "", timer;
  server.stderr.on("data", chunk => { stderr += chunk; });
  try {
    // Let the OS bind the port once, then confirm the listening process owns it.
    const port = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Server did not start")), 45_000);
      function onOutput(chunk) {
        output += chunk;
        const match = output.match(/Open:\s+http:\/\/localhost:(\d+)/);
        if (!match) return;
        server.stdout.off("data", onOutput);
        resolve(Number(match[1]));
      }
      server.stdout.on("data", onOutput);
      closed.then(() => reject(new Error("Server exited during startup")), reject);
    });
    const base = `http://127.0.0.1:${port}`;
    async function req(route, init) {
      const res = await fetch(base + route, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
      const text = await res.text();
      const json = res.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : null;
      return { status: res.status, headers: res.headers, text, json };
    }
    const health = await req("/api/health", { signal: AbortSignal.timeout(10_000) });
    if (!health.json?.ok || health.json.processId !== server.pid) throw new Error("Unexpected server health response");
    return { server, base, baseUrl: base, port, dbPath, req, stop };
  } catch (error) {
    await stop();
    throw new Error(`${error.message}: ${stderr.slice(0, 800)}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

export async function startIsolatedUiServer(prefix, extraEnv) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanup = () => fs.rmSync(tmpDir, { recursive: true, force: true });
  try {
    const srv = await startServer(path.join(tmpDir, "results.db"), extraEnv);
    return { ...srv, tmpDir, async stop() { await srv.stop(); cleanup(); } };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// Resolve only once the server has finished the request and its exact body is in hand.
export async function holdJsonResponse(page, url) {
  const captured = Promise.withResolvers(), release = Promise.withResolvers();
  // Keep interception enabled while other routes are added or released in the same test.
  let held = false;
  await page.route(url, async route => {
    if (held) return route.fallback();
    held = true;
    const response = await route.fetch();
    captured.resolve(await response.json());
    await release.promise;
    await route.fulfill({ response });
  });
  return { body: captured.promise, release: release.resolve };
}

// Generate a one-use test certificate in memory.
function httpsServer() {
  const pem = execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "-", "-subj", "/CN=studio.example.test"],
    { stdio: ["ignore", "pipe", "pipe"] });
  return https.createServer({ key: pem, cert: pem });
}

// Forward TLS or IPv6 to Studio's IPv4 listener with the browser's original Host.
export async function playbackProxy(port, remote) {
  const proxy = remote ? httpsServer() : http.createServer();
  proxy.on("request", (req, res) => {
    const upstream = http.request({ host: "127.0.0.1", port, path: req.url, method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", error => res.destroy(error));
    req.pipe(upstream);
  });
  await new Promise((resolve, reject) => proxy.once("error", reject).listen(remote ? 0 : port, remote ? "127.0.0.1" : "::1", resolve));
  return proxy;
}
