import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { startIsolatedUiServer, startServer } from "./ui-server-helper.mjs";

const PYTHON_BIN = (() => {
  for (const bin of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
    try {
      execFileSync(bin, ["-c", "import zipfile"], { stdio: "ignore", windowsHide: true });
      return bin;
    } catch {}
  }
  return "python3";
})();
import { DatabaseSync } from "node:sqlite";
import {
  buildWorkspaceZip,
  collectWorkspaceZipFiles,
  hasDownloadableWorkspace,
  hasMultiFileWorkWebApp,
  resolveWorkPlayFile
} from "../workspace-zip.mjs";


function mkTmpDir(prefix = "pg-wzip-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

test("buildWorkspaceZip packages work/ cleanly, skips secrets & caches, keeps binaries, and passes real unzip verification", () => {
  const runDir = mkTmpDir();
  const outsideDir = mkTmpDir("pg-wzip-out-");
  try {
    writeFile(path.join(outsideDir, "outside.txt"), "top-secret-outside");

    // Harness metadata in runDir root (should be ignored because work/ exists)
    writeFile(path.join(runDir, "cli.json"), '{"pid":123}');
    writeFile(path.join(runDir, "mcp.json"), '{"servers":{}}');

    const workDir = path.join(runDir, "work");
    const bigText = "Dark Sky reborn live radar wind particle shader\n".repeat(40);
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5]);
    const fakeExe = Buffer.from("MZ\x90\x00FAKE_WINDOWS_APP_BINARY_PAYLOAD");

    writeFile(path.join(workDir, "index.html"), "<!doctype html><h1>Weather Preview</h1>");
    writeFile(path.join(workDir, "launch.bat"), "@echo off\r\nstart \"\" \"dist\\weather.exe\"\r\n");
    writeFile(path.join(workDir, "src", "weather.py"), bigText);
    writeFile(path.join(workDir, "src", "__init__.py"), "");
    writeFile(path.join(workDir, "assets", "icon.png"), fakePng);
    writeFile(path.join(workDir, "notes-café.txt"), "Allentown 42°F\n");
    writeFile(path.join(workDir, "target", "release", "weather.exe"), fakeExe);

    // Build caches & VCS that MUST be excluded
    writeFile(path.join(workDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFile(path.join(workDir, "node_modules", "pkg", "index.js"), "module.exports = 1;");
    writeFile(path.join(workDir, ".scratch", "chrome-profile", "data.bin"), "cache");
    writeFile(path.join(workDir, "__pycache__", "weather.cpython-312.pyc"), "pyc");
    writeFile(path.join(workDir, "target", "release", "deps", "libfoo.rlib"), "rlib");
    writeFile(path.join(workDir, "target", "release", "incremental", "inc.bin"), "inc");

    // Secret filenames that MUST be excluded
    writeFile(path.join(workDir, ".env"), "SECRET=123");
    writeFile(path.join(workDir, ".env.local"), "OPENROUTER_API_KEY=sk-test");
    writeFile(path.join(workDir, "key.local.js"), "export const k = 1;");
    writeFile(path.join(workDir, "cert.pem"), "excluded certificate fixture");
    writeFile(path.join(workDir, "my_api_key.txt"), "nope");
    writeFile(path.join(workDir, "auth-token.json"), "{}");

    // Symlink escaping workspace MUST be excluded
    try {
      fs.symlinkSync(path.join(outsideDir, "outside.txt"), path.join(workDir, "escape.txt"));
    } catch {}

    assert.equal(hasDownloadableWorkspace(runDir), true);

    const zip = buildWorkspaceZip(runDir, { rootFolderName: "weather-app__opus-5-6__r9200467" });
    assert.equal(zip.ok, true);
    assert.equal(zip.isWorkSubdir, true);
    assert.equal(zip.truncated, false);
    assert.equal(zip.fileCount, 7);
    assert.ok(Buffer.isBuffer(zip.buffer) && zip.buffer.length > 100);
    // PKZIP local file header magic
    assert.equal(zip.buffer.readUInt32LE(0), 0x04034b50);

    // Verify with Python's stdlib zipfile (CRC, extraction, exact bytes)
    const zipPath = path.join(outsideDir, "bundle.zip");
    const extractDir = path.join(outsideDir, "extracted");
    fs.writeFileSync(zipPath, zip.buffer);
    const out = execFileSync(
      PYTHON_BIN,
      [
        "-c",
        `import sys, zipfile, json
zpath, dest = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(zpath, 'r') as zf:
    bad = zf.testzip()
    assert bad is None, f"CRC mismatch: {bad}"
    names = sorted(zf.namelist())
    zf.extractall(dest)
print(json.dumps(names))`,
        zipPath,
        extractDir
      ],
      { encoding: "utf8" }
    );
    const names = JSON.parse(out.trim());
    assert.deepEqual(names, [
      "weather-app__opus-5-6__r9200467/assets/icon.png",
      "weather-app__opus-5-6__r9200467/index.html",
      "weather-app__opus-5-6__r9200467/launch.bat",
      "weather-app__opus-5-6__r9200467/notes-café.txt",
      "weather-app__opus-5-6__r9200467/src/__init__.py",
      "weather-app__opus-5-6__r9200467/src/weather.py",
      "weather-app__opus-5-6__r9200467/target/release/weather.exe"
    ]);

    const root = path.join(extractDir, "weather-app__opus-5-6__r9200467");
    assert.equal(fs.readFileSync(path.join(root, "src", "weather.py"), "utf8"), bigText);
    assert.equal(fs.readFileSync(path.join(root, "src", "__init__.py"), "utf8"), "");
    assert.equal(fs.readFileSync(path.join(root, "notes-café.txt"), "utf8"), "Allentown 42°F\n");
    assert.deepEqual(fs.readFileSync(path.join(root, "assets", "icon.png")), fakePng);
    assert.deepEqual(fs.readFileSync(path.join(root, "target", "release", "weather.exe")), fakeExe);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("collectWorkspaceZipFiles skips harness files when no work/ subdir exists and enforces caps", () => {
  const runDir = mkTmpDir();
  try {
    writeFile(path.join(runDir, "cli.json"), "{}");
    writeFile(path.join(runDir, "events.jsonl"), "{}\n");
    writeFile(path.join(runDir, "prompt.txt"), "hi");
    assert.equal(hasDownloadableWorkspace(runDir), false);

    writeFile(path.join(runDir, "a.txt"), "aaa");
    writeFile(path.join(runDir, "b.txt"), "bbb");
    writeFile(path.join(runDir, "c.txt"), "ccc");

    assert.equal(hasDownloadableWorkspace(runDir), true);
    const capped = collectWorkspaceZipFiles(runDir, { maxFiles: 2 });
    assert.equal(capped.files.length, 2);
    assert.equal(capped.truncated, true);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("only builds that load local files at runtime are routed to work-play", () => {
  const cases = [
    ["location URL in a script file", true, { "index.html": '<script src="a.js"></script>', "a.js": 'fetch(new URL("d.json", location.href))', "d.json": "{}" }],
    ["document.baseURI", true, { "index.html": '<script>new URL("d.json", document.baseURI)</script>', "d.json": "{}" }],
    ["import.meta.url in an imported module", true, { "index.html": '<script type="module" src="./a.js"></script>', "a.js": 'import "./b.js"', "b.js": 'new Worker(new URL("w.js", import.meta.url))', "w.js": "" }],
    ["script tag added at runtime", true, { "index.html": '<script>const s=document.createElement("script");s.src="levels/one.js";document.head.append(s)</script>', "levels/one.js": "" }],
    ["relative Web Worker", true, { "index.html": '<script>new Worker("./physics-worker.js")</script>', "physics-worker.js": "" }],
    ["computed Web Worker path", true, { "index.html": '<script>const w="./workers/"+"sim.js";new Worker(w)</script>', "workers/sim.js": "" }],
    ["local audio fetch", true, { "index.html": '<script>fetch("./audio/jump.ogg")</script>', "audio/jump.ogg": "OggS" }],
    ["inline Blob Worker stays single-file", false, { "index.html": '<script>new Worker(URL.createObjectURL(new Blob(["1"])))</script>', "notes.txt": "" }],
    ["dynamic import of a local file", true, { "index.html": '<script>import("./m.js")</script>', "m.js": "" }],
    ["dynamic import with a computed path", true, { "index.html": "<script type=module>await import(`./levels/${n}.js`)</script>", "levels/a.js": "" }],
    ["static local scripts bundle fine", false, { "index.html": '<script src="a.js"></script>', "a.js": "let a=1" }],
    ["CDN import", false, { "index.html": '<script type=module>await import("https://esm.sh/three")</script>', "m.css": "" }],
    ["dev server beside the page", false, { "index.html": '<script src="a.js"></script>', "a.js": "let a=1", "server.mjs": "import.meta.url" }],
    ["single file", false, { "index.html": '<script>new URL("?level=2", location.href)</script>' }],
    ["only .scratch files beside the page", false, { "index.html": '<script>new URL("a", location.href)</script>', ".scratch/x.js": "1" }],
    ["template-literal GLB load through src/main.js -> ./game/assets.js", true, { "index.html": '<script type="module" src="src/main.js"></script>', "src/main.js": 'import { loadModel } from "./game/assets.js"; loadModel("fighters");', "src/game/assets.js": 'export const loadModel = name => loader.load(`assets/${name}.glb`);', "assets/fighters.glb": "glTF", "assets/world.glb": "glTF" }],
    ["template-literal audio load with ./ prefix", true, { "index.html": '<script type="module" src="src/main.js"></script>', "src/main.js": 'fetch(`./audio/${clip}.ogg`)', "audio/jump.ogg": "OggS" }],
    ["single-quoted local asset beside double-quoted strings", true, { "index.html": '<script src="a.js"></script>', "a.js": 'const mode = "sfx"; fetch(\'./audio/jump.ogg\'); const end = "ok";', "audio/jump.ogg": "OggS" }],
    ["template-literal local JSON load", true, { "index.html": '<script type="module" src="src/main.js"></script>', "src/main.js": 'fetch(`levels/${id}.json`)', "levels/1.json": "{}" }],
    ["template-literal relative to importing script dir", true, { "index.html": '<script type="module" src="src/main.js"></script>', "src/main.js": 'import "./game/assets.js"', "src/game/assets.js": 'loader.load(`../../assets/${name || \'world\'}.glb`)', "assets/world.glb": "glTF" }],
    ["template-literal with quoted brace inside interpolation", true, { "index.html": '<script type="module" src="src/main.js"></script>', "src/main.js": 'fetch(`assets/${name || "{"}.glb`)', "assets/world.glb": "glTF" }],
    ["template-literal with no matching file on disk", false, { "index.html": '<script type="module" src="src/main.js"></script>', "src/main.js": 'loader.load(`assets/${name}.glb`)', "assets/icon.png": "PNG", "other/fighters.glb": "glTF" }],
    ["template-literal JSON with no matching folder", false, { "index.html": '<script>fetch(`levels/${id}.json`)</script>', "package.json": "{}" }],
    ["bare download filename template ignores root package.json", false, { "index.html": '<script>a.download = `${name}.json`</script>', "package.json": "{}" }],
    ["static download filename package.json stays single-file", false, { "index.html": '<script>a.download = "package.json"</script>', "package.json": "{}" }],
    ["dot-slash template JSON ignores root package.json", false, { "index.html": '<script>fetch(`./${name}.json`)</script>', "package.json": "{}" }],
    ["external URL template literal stays single-file", false, { "index.html": '<script>fetch(`https://cdn.example.com/assets/${name}.glb`)</script>', "assets/fighters.glb": "glTF" }],
    ["single-file build with template asset string stays single-file", false, { "index.html": '<script>loader.load(`assets/${name}.glb`)</script>' }]
  ];
  for (const [name, expected, files] of cases) {
    const runDir = mkTmpDir();
    try {
      for (const [file, content] of Object.entries(files)) writeFile(path.join(runDir, "work", file), content);
      assert.equal(hasMultiFileWorkWebApp(runDir), expected, name);
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  }
});

test("workspace playback serves seekable media and safe model assets", async t => {
  const srv = await startIsolatedUiServer("pg-play-");
  t.after(() => srv.stop());
  const post = async (route, body) => (await srv.req(route, { method: "POST", body: JSON.stringify(body) })).json;
  const { id: modelId } = await post("/api/models", { source: "manual", displayName: "Player" });
  const { id } = await post("/api/results", { modelId, testId: "elden-ring", output: "<html></html>", benchmarkVersion: "v3.0" });
  const run = path.join(srv.tmpDir, "arena", "v3", "r" + id);
  const save = (name, data = "") => writeFile(path.join(run, "work", name), data);
  const asset = (name, init) => fetch(`${srv.base}/api/results/${id}/work-play/${name}`, init);

  await t.test("single byte ranges, full responses and unsatisfiable ranges", async () => {
    save("clip.mp4", "0123456789");
    save("empty.mp4");
    for (const [method, range, status, contentRange, body] of [
      ["GET", null, 200, null, "0123456789"], ["HEAD", null, 200, null, ""], ["HEAD", "bytes=1-2", 200, null, ""],
      ["GET", "bytes=2-5", 206, "bytes 2-5/10", "2345"], ["GET", "bytes=7-", 206, "bytes 7-9/10", "789"],
      ["GET", "bytes=-2", 206, "bytes 8-9/10", "89"], ["GET", "bytes=9-15", 206, "bytes 9-9/10", "9"],
      ["GET", "bytes=-15", 206, "bytes 0-9/10", "0123456789"], ["GET", "bytes=10-", 416, "bytes */10", ""],
      ["GET", "bytes=5-2", 416, "bytes */10", ""], ["GET", "bytes=-0", 416, "bytes */10", ""],
      ["GET", "bytes=0-1,5-6", 200, null, "0123456789"], ["GET", "bytes=-", 200, null, "0123456789"]
    ]) {
      const res = await asset("clip.mp4", { method, headers: range ? { Range: range } : {} });
      const header = name => res.headers.get(name);
      assert.deepEqual([res.status, header("accept-ranges"), header("content-range"), header("content-length"), await res.text()],
        [status, "bytes", contentRange, String(method === "HEAD" ? 10 : body.length), body], range || method);
      assert.equal(header("content-type"), "video/mp4");
      assert.equal(header("cross-origin-resource-policy"), "same-origin");
    }
    const empty = await asset("empty.mp4");
    assert.deepEqual([empty.status, await empty.text()], [200, ""]);
    const past = await asset("empty.mp4", { headers: { Range: "bytes=0-" } });
    assert.deepEqual([past.status, past.headers.get("content-range")], [416, "bytes */0"]);
  });

  await t.test("media, captions, LUTs, models and archives have explicit MIME types", async () => {
    for (const [ext, type] of Object.entries({
      M4A: "audio/mp4", aac: "audio/aac", flac: "audio/flac", opus: "audio/ogg", vtt: "text/vtt",
      srt: "application/x-subrip", cube: "text/plain", onnx: "application/octet-stream", ort: "application/octet-stream",
      gz: "application/gzip", tgz: "application/gzip"
    })) {
      save("asset." + ext);
      const res = await asset("asset." + ext, { method: "HEAD" });
      assert.equal(res.headers.get("content-type")?.split(";")[0], type, ext);
    }
  });

  await t.test("preview, artifact list and ZIP agree on vocabularies and credentials", async () => {
    const vocab = ["tokens.txt", "tokens.json", "tokenizer.json", "tokenizer_config.json", "bpe_tokens.model"];
    const blocked = [".envrc", "private.pem", "bpe_tokens.key", "bpe_tokens.api-token", "mySecrets.txt", "ApiKey.txt", "api_key.js", "credentials",
      "auth-token.json", "access_token.txt", "refreshToken", "github.token", "bearer-token", "OAuthToken", "session_token", "api-token.json"];
    for (const name of [...vocab, ...blocked]) save("models/" + name, name);
    if (process.platform !== "win32") {
      fs.symlinkSync("access_token.txt", path.join(run, "work/models/bpe_tokens.txt"));
      blocked.push("bpe_tokens.txt");
    }
    const { files } = (await srv.req(`/api/results/${id}/artifacts`)).json;
    const zip = collectWorkspaceZipFiles(run);
    for (const name of [...vocab, ...blocked]) {
      const rel = "models/" + name, allowed = vocab.includes(name);
      assert.equal(files.some(f => f.path === "work/" + rel), allowed, name);
      assert.equal(zip.files.some(f => f.rel === rel), allowed, name);
      assert.equal((await asset(rel, { method: "HEAD" })).status, allowed ? 200 : 403, name);
    }
  });
});

test("HTTP GET /api/results/:id/workspace.zip serves valid zip and /artifacts reports hasWorkspaceZip", async () => {
  const tmpDir = mkTmpDir("pg-wzip-srv-");
  const dbPath = path.join(tmpDir, "results.db");
  const arenaRoot = path.join(tmpDir, "arena");

  // Seed minimal SQLite DB with a completed V3 weather-app result + an empty result
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE models (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      openrouter_id TEXT UNIQUE,
      display_name TEXT,
      provider TEXT,
      source TEXT DEFAULT 'openrouter',
      tags TEXT DEFAULT '[]',
      reasoning_level TEXT DEFAULT '',
      archived INTEGER DEFAULT 0,
      created INTEGER DEFAULT 0
    );
    CREATE TABLE results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model_id INTEGER,
      model TEXT,
      test_id TEXT,
      test TEXT,
      type TEXT,
      status TEXT,
      score TEXT,
      scored INTEGER DEFAULT 0,
      output TEXT,
      notes TEXT,
      rubric_json TEXT,
      benchmark_version TEXT DEFAULT 'v3.0',
      created INTEGER DEFAULT 0,
      date TEXT DEFAULT '2026-12-22'
    );
  `);
  db.prepare(`INSERT INTO models (id, openrouter_id, display_name, provider, reasoning_level, created) VALUES (9100054, 'anthropic/claude-opus-5.6', 'Claude Opus 5.6', 'anthropic', 'max', ?)`).run(Date.now());
  db.prepare(`INSERT INTO results (id, model_id, model, test_id, test, type, status, output, benchmark_version, created) VALUES (9200901, 9100054, 'Claude Opus 5.6', 'weather-app', 'Windows Weather App & Widgets', 'html', 'complete', '<!doctype html><h1>Weather Preview</h1>', 'v3.0', ?)`).run(Date.now());
  db.prepare(`INSERT INTO results (id, model_id, model, test_id, test, type, status, output, benchmark_version, created) VALUES (9200902, 9100054, 'Claude Opus 5.6', 'weather-app', 'Windows Weather App & Widgets', 'html', 'complete', '<!doctype html><h1>Empty</h1>', 'v3.0', ?)`).run(Date.now());
  db.close();

  const workDir = path.join(arenaRoot, "v3", "r9200901", "work");
  writeFile(path.join(workDir, "index.html"), "<!doctype html><h1>Weather</h1>");
  writeFile(path.join(workDir, "LaunchWeatherApp.bat"), "@echo off\r\necho Running Weather App\r\n");
  writeFile(path.join(workDir, "widgets", "radar.py"), "print('radar')\n");
  writeFile(path.join(workDir, ".env"), "SHOULD_NOT_BE_ZIPPED=1");
  writeFile(path.join(workDir, ".scratch", "shot.png"), "scratch");

  const { base, port, stop } = await startServer(dbPath, { PG_ARENA_ROOT: arenaRoot });
  try {
    // 1. /artifacts reports hasWorkspaceZip: true for r9200901 and false for r9200902
    const art1 = await (await fetch(`${base}/api/results/9200901/artifacts`)).json();
    assert.equal(art1.hasWorkspaceZip, true);
    assert.ok(Array.isArray(art1.files) && art1.files.length >= 3);

    assert.ok(!JSON.stringify(art1.files).includes(".scratch"), "scratch files are not artifacts");

    const art2 = await (await fetch(`${base}/api/results/9200902/artifacts`)).json();
    assert.equal(art2.hasWorkspaceZip, false);

    // 2. /workspace.zip serves real valid ZIP for r9200901
    const zipRes = await fetch(`${base}/api/results/9200901/workspace.zip`);
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get("content-type"), "application/zip");
    assert.match(zipRes.headers.get("content-disposition") || "", /attachment; filename="weather-app__.*__r9200901\.zip"/);
    assert.equal(zipRes.headers.get("x-workspace-files"), "3");
    assert.equal(zipRes.headers.get("x-workspace-truncated"), "0");

    const buf = Buffer.from(await zipRes.arrayBuffer());
    const zipHead = await fetch(`${base}/api/results/9200901/workspace.zip`, { method: "HEAD" });
    assert.equal(zipHead.status, 200);
    assert.equal(zipHead.headers.get("content-length"), String(buf.length));
    for (const name of ["content-type", "content-disposition", "x-workspace-files", "x-workspace-truncated"]) {
      assert.equal(zipHead.headers.get(name), zipRes.headers.get(name), name);
    }
    assert.equal((await zipHead.arrayBuffer()).byteLength, 0);
    const zipFile = path.join(tmpDir, "dl.zip");
    fs.writeFileSync(zipFile, buf);
    const listed = JSON.parse(
      execFileSync(
        PYTHON_BIN,
        [
          "-c",
          `import sys, zipfile, json
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    assert zf.testzip() is None
    print(json.dumps(sorted(zf.namelist())))`,
          zipFile
        ],
        { encoding: "utf8" }
      ).trim()
    );
    assert.equal(listed.length, 3);
    assert.ok(listed.some(n => n.endsWith("/LaunchWeatherApp.bat")));
    assert.ok(listed.some(n => n.endsWith("/widgets/radar.py")));
    assert.ok(!listed.some(n => n.includes(".env")));

    // 3. /workspace.zip returns 404 when no workspace exists
    const missingRes = await fetch(`${base}/api/results/9200902/workspace.zip`);
    assert.equal(missingRes.status, 404);
    assert.equal((await fetch(`${base}/api/results/9200902/workspace.zip`, { method: "HEAD" })).status, 404);

    // 4. Single-file HTML build stays on opaque srcdoc /play (hasMultiFileWebApp === false)
    assert.equal(art1.hasMultiFileWebApp, false);
    const singlePlay = await fetch(`${base}/api/results/9200901/play`, { redirect: "manual" });
    assert.equal(singlePlay.status, 200);
    assert.match(await singlePlay.text(), /<iframe/i);

    // 5. Multi-file Godot/WASM build redirects /play -> /work-play/index.html with COOP/COEP
    const godotWork = path.join(arenaRoot, "v3", "r9200903", "work");
    const db2 = new DatabaseSync(dbPath);
    db2.prepare(`INSERT INTO results (id, model_id, model, test_id, test, type, status, output, benchmark_version, created) VALUES (9200903, 9100054, 'Claude Opus 5.6', 'elden-ring', 'Elden Ring Boss Fight', 'html', 'complete', '<!doctype html><h1>Shell</h1>', 'v3.0', ?)`).run(Date.now());
    db2.close();
    writeFile(path.join(godotWork, "index.html"), "<!doctype html><script src='index.js'></script>");
    writeFile(path.join(godotWork, "index.js"), "console.log('godot');");
    writeFile(path.join(godotWork, "index.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    writeFile(path.join(godotWork, "index.pck"), Buffer.from("GDPC"));
    writeFile(path.join(godotWork, ".env"), "SECRET=1");

    assert.equal(hasMultiFileWorkWebApp(path.join(arenaRoot, "v3", "r9200903")), true);
    assert.equal(resolveWorkPlayFile(path.join(arenaRoot, "v3", "r9200903"), ".env").ok, false);
    assert.equal(resolveWorkPlayFile(path.join(arenaRoot, "v3", "r9200903"), "../cli.json").ok, false);

    const art3 = await (await fetch(`${base}/api/results/9200903/artifacts`)).json();
    assert.equal(art3.hasMultiFileWebApp, true);

    const playRedirect = await fetch(`${base}/api/results/9200903/play`, { redirect: "manual" });
    assert.equal(playRedirect.status, 302);
    assert.equal(playRedirect.headers.get("location"), "/api/results/9200903/work-play/index.html");

    // A script-driven build with no engine files is routed the same way.
    writeFile(path.join(godotWork, "..", "..", "r9200902", "work", "index.html"), '<!doctype html><script src="game.js"></script>');
    writeFile(path.join(godotWork, "..", "..", "r9200902", "work", "game.js"), 'import("./levels/one.js")');
    writeFile(path.join(godotWork, "..", "..", "r9200902", "work", "levels", "one.js"), "");
    const scriptPlay = await fetch(`${base}/api/results/9200902/play`, { redirect: "manual" });
    assert.equal(scriptPlay.headers.get("location"), "/api/results/9200902/work-play/index.html");

    const wpHtml = await fetch(`${base}/api/results/9200903/work-play/index.html`);
    assert.equal(wpHtml.status, 200);
    assert.equal(wpHtml.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(wpHtml.headers.get("cross-origin-embedder-policy"), "require-corp");
    assert.match(wpHtml.headers.get("content-security-policy") || "", /wasm-unsafe-eval/);
    const wpScript = await fetch(`${base}/api/results/9200903/work-play/index.js`);
    for (const res of [wpHtml, wpScript]) {
      assert.match(res.headers.get("content-security-policy"), /form-action 'none'/);
      assert.ok(res.headers.get("content-security-policy").includes(`connect-src 127.0.0.1:${port}/api/results/9200903/work-play/ blob:`), "a build can only fetch its own files");
    }

    const wpWasm = await fetch(`${base}/api/results/9200903/work-play/index.wasm`);
    assert.equal(wpWasm.status, 200);
    assert.equal(wpWasm.headers.get("content-type"), "application/wasm");

    const wpPck = await fetch(`${base}/api/results/9200903/work-play/index.pck`);
    assert.equal(wpPck.status, 200);
    assert.equal(Buffer.from(await wpPck.arrayBuffer()).toString(), "GDPC");

    const wpSecret = await fetch(`${base}/api/results/9200903/work-play/.env`);
    assert.equal(wpSecret.status, 403);
    const wpEscape = await fetch(`${base}/api/results/9200903/work-play/%2e%2e/cli.json`);
    assert.ok(wpEscape.status === 403 || wpEscape.status === 404, `expected 403/404, got ${wpEscape.status}`);
    const wpSlashEscape = await fetch(`${base}/api/results/9200903/work-play/sub%2f..%2f..%2fcli.json`);
    assert.equal(wpSlashEscape.status, 403);

    // 6. V3 template-literal GLB build redirects /play -> /work-play/index.html; V2 stays on srcdoc.
    const db3 = new DatabaseSync(dbPath);
    db3.prepare(`INSERT INTO results (id, model_id, model, test_id, test, type, status, output, benchmark_version, created) VALUES (9200904, 9100054, 'Claude Sonnet 5.6', 'elden-ring', 'Elden Ring Boss Fight', 'html', 'complete', '<!doctype html><h1>V3</h1>', 'v3.0', ?)`).run(Date.now());
    db3.prepare(`INSERT INTO results (id, model_id, model, test_id, test, type, status, output, benchmark_version, created) VALUES (9200905, 9100054, 'Claude Sonnet 5.6', 'elden-ring', 'Elden Ring Boss Fight', 'html', 'complete', '<!doctype html><h1>V2</h1>', 'v2.0', ?)`).run(Date.now());
    db3.close();
    for (const [ver, id] of [["v3", "r9200904"], ["v2", "r9200905"]]) {
      const wd = path.join(arenaRoot, ver, id, "work");
      writeFile(path.join(wd, "index.html"), '<!doctype html><script type="module" src="src/main.js"></script>');
      writeFile(path.join(wd, "src", "main.js"), 'import { loadModel } from "./game/assets.js"; loadModel("fighters");');
      writeFile(path.join(wd, "src", "game", "assets.js"), 'export const loadModel = n => loader.load(`assets/${n}.glb`);');
      writeFile(path.join(wd, "assets", "fighters.glb"), "glTF");
    }
    const artV3 = await (await fetch(`${base}/api/results/9200904/artifacts`)).json();
    assert.equal(artV3.hasMultiFileWebApp, true);
    const playV3 = await fetch(`${base}/api/results/9200904/play`, { redirect: "manual" });
    assert.equal(playV3.status, 302);
    assert.equal(playV3.headers.get("location"), "/api/results/9200904/work-play/index.html");

    const artV2 = await (await fetch(`${base}/api/results/9200905/artifacts`)).json();
    assert.equal(artV2.hasMultiFileWebApp, false);
    const playV2 = await fetch(`${base}/api/results/9200905/play`, { redirect: "manual" });
    assert.equal(playV2.status, 200);
    assert.match(await playV2.text(), /<iframe/i);
  } finally {
    await stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
