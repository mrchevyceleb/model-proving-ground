// Model Proving Ground - local server with a real SQLite results database.
// Launch via start.bat (which passes --experimental-sqlite). Node 22+.
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { exec } from "child_process";
import { DatabaseSync } from "node:sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8777;

const db = new DatabaseSync(path.join(__dirname, "results.db"));
db.exec(`CREATE TABLE IF NOT EXISTS results(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model TEXT, test TEXT, score TEXT, corr TEXT, qual TEXT,
  date TEXT, notes TEXT, type TEXT, output TEXT, created INTEGER
)`);

const stmtList = db.prepare(`SELECT id,model,test,score,corr,qual,date,notes,type,
  (CASE WHEN output IS NOT NULL AND length(output)>0 THEN 1 ELSE 0 END) AS has_output
  FROM results ORDER BY created DESC, id DESC`);
const stmtOutput = db.prepare("SELECT output FROM results WHERE id=?");
const stmtInsert = db.prepare(`INSERT INTO results(model,test,score,corr,qual,date,notes,type,output,created)
  VALUES(?,?,?,?,?,?,?,?,?,?)`);
const stmtDelete = db.prepare("DELETE FROM results WHERE id=?");
const stmtClear  = db.prepare("DELETE FROM results");

const TYPES = { ".html":"text/html", ".mjs":"text/javascript", ".js":"text/javascript",
  ".json":"application/json", ".md":"text/markdown", ".scad":"text/plain", ".css":"text/css",
  ".png":"image/png", ".svg":"image/svg+xml" };

const json = (res, code, obj) => { res.writeHead(code, {"Content-Type":"application/json"}); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise(resolve => { let b=""; req.on("data",c=>b+=c); req.on("end",()=>resolve(b)); });

const server = http.createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://localhost").pathname);

  // ---------- results API ----------
  if(p.startsWith("/api/results")){
    try{
      const m = p.match(/^\/api\/results\/(\d+)(\/output)?$/);
      if(req.method === "GET" && p === "/api/results") return json(res, 200, stmtList.all());
      if(req.method === "GET" && m && m[2]){
        const row = stmtOutput.get(Number(m[1]));
        return json(res, 200, { output: row ? row.output : null });
      }
      if(req.method === "POST" && p === "/api/results"){
        const b = JSON.parse(await readBody(req) || "{}");
        const info = stmtInsert.run(b.model||"", b.test||"", String(b.score??""), String(b.corr??""),
          String(b.qual??""), b.date||"", b.notes||"", b.type||"", b.output||"", Date.now());
        return json(res, 200, { id: Number(info.lastInsertRowid) });
      }
      if(req.method === "DELETE" && m && !m[2]){ stmtDelete.run(Number(m[1])); return json(res, 200, { ok:true }); }
      if(req.method === "DELETE" && p === "/api/results"){ stmtClear.run(); return json(res, 200, { ok:true }); }
      return json(res, 404, { error:"not found" });
    }catch(e){ return json(res, 500, { error:String(e && e.message || e) }); }
  }

  // ---------- static files ----------
  const file = path.join(__dirname, p === "/" ? "tester.html" : p);
  if(!path.resolve(file).startsWith(path.resolve(__dirname))){ res.writeHead(403); return res.end("forbidden"); }
  fs.readFile(file, (err, data) => {
    if(err){ res.writeHead(404); return res.end("404"); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log("\n  Model Proving Ground");
  console.log("  Open:       http://localhost:" + PORT);
  console.log("  Results DB: " + path.join(__dirname, "results.db"));
  console.log("  (close this window to stop the server)\n");
  if(process.platform === "win32" && !process.env.PG_NO_OPEN){
    exec('start "" "http://localhost:' + PORT + '"');
  }
});
