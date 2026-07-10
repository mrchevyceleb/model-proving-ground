import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const tempDir=fs.mkdtempSync(path.join(os.tmpdir(),"model-proving-ground-"));
const dbPath=path.join(tempDir,"test-results.db");
const port=18877+Math.floor(Math.random()*500);
let server;

function seedLegacyDatabase(){
  const database=new DatabaseSync(dbPath);
  database.exec(`CREATE TABLE results(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model TEXT,test TEXT,score TEXT,corr TEXT,qual TEXT,
    date TEXT,notes TEXT,type TEXT,output TEXT,created INTEGER
  )`);
  database.prepare("INSERT INTO results(model,test,score,corr,qual,date,notes,type,output,created) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run("legacy-provider/old-model","Halo clone","88","60","28","2026-06-15","legacy score","html","<html>legacy</html>",Date.now()-1000);
  database.close();
}

async function request(route,options={}){
  const response=await fetch(`http://127.0.0.1:${port}${route}`,{
    headers:{ "Content-Type":"application/json",...(options.headers||{}) },
    ...options
  });
  const text=await response.text();
  let body;try{body=JSON.parse(text)}catch{body=text}
  return{ response,body };
}

async function waitForServer(){
  const deadline=Date.now()+10_000;
  while(Date.now()<deadline){
    try{const{response}=await request("/api/health");if(response.ok)return}catch{}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw new Error("server did not start");
}

async function startServer(){
  server=spawn(process.execPath,["--experimental-sqlite","server.mjs"],{
    cwd:path.resolve(import.meta.dirname,".."),
    env:{...process.env,PG_PORT:String(port),PG_DB_PATH:dbPath,PG_NO_OPEN:"1",PG_PAUSE_QUEUE:"1",OPENROUTER_API_KEY:"sk-or-test-local"},
    stdio:["ignore","pipe","pipe"]
  });
  await waitForServer();
}
async function stopServer(){
  if(!server)return;
  const child=server;server=null;
  child.kill();
  await new Promise(resolve=>child.once("close",resolve));
}

test.before(async()=>{seedLegacyDatabase();await startServer()});
test.after(async()=>{await stopServer();fs.rmSync(tempDir,{recursive:true,force:true})});

test("health and public config expose a ready seven-test suite",async()=>{
  const health=await request("/api/health");
  assert.equal(health.response.status,200);
  assert.equal(health.body.keyConfigured,true);
  const config=await request("/api/config");
  assert.equal(config.body.tests.length,7);
  assert.deepEqual(config.body.tests.map(item=>item.tier),["simple","simple","simple","simple","simple","agent","agent"]);
  assert.equal(config.body.tests.some(item=>"prompt" in item),false);
});

test("legacy SQLite rows are idempotently migrated into the model roster and score system",async()=>{
  const models=(await request("/api/models")).body;
  const legacy=models.find(model=>model.openrouter_id==="legacy-provider/old-model");
  assert.ok(legacy);
  const results=(await request(`/api/results?modelId=${legacy.id}&testId=halo`)).body;
  assert.equal(results.length,1);
  assert.equal(results[0].score,"88");
  assert.equal(results[0].correctness,60);
  assert.equal(results[0].quality,28);
  assert.equal(results[0].scored,1);
  assert.equal(results[0].benchmark_version,"legacy");
});

test("model registry creates, lists, and safely reuses exact model ids",async()=>{
  const created=await request("/api/models",{method:"POST",body:JSON.stringify({openrouterId:"example/cheap-model",displayName:"Cheap Model",provider:"Example"})});
  assert.equal(created.response.status,201);
  assert.equal(created.body.openrouter_id,"example/cheap-model");
  const duplicate=await request("/api/models",{method:"POST",body:JSON.stringify({openrouterId:"example/cheap-model",displayName:"Cheap Model 2"})});
  assert.equal(duplicate.response.status,200);
  assert.equal(duplicate.body.id,created.body.id);
  const listed=await request("/api/models");
  assert.equal(listed.body.length,2);
  assert.equal(listed.body.find(model=>model.openrouter_id==="example/cheap-model").display_name,"Cheap Model 2");
});

test("jobs reject bad selections before contacting OpenRouter",async()=>{
  const invalidModel=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[999999],testIds:["halo"]})});
  assert.equal(invalidModel.response.status,400);
  assert.match(invalidModel.body.error,/valid model/i);
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="example/cheap-model");
  const invalidTest=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["not-a-test"]})});
  assert.equal(invalidTest.response.status,400);
  assert.match(invalidTest.body.error,/valid benchmark tests/i);
});

test("result detail and rubric scoring preserve stored agent metadata",async()=>{
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="example/cheap-model");
  const database=new DatabaseSync(dbPath);
  const now=Date.now();
  const info=database.prepare(`INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,correctness,scored,rubric_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Tool Endurance","2026-07-09","agent-log","agent output",now,"tool-loop",model.id,"complete",56,0,JSON.stringify({agent:{pass:8,total:10}}));
  database.close();
  const id=Number(info.lastInsertRowid);
  const detail=await request(`/api/results/${id}`);
  assert.equal(detail.body.output,"agent output");
  assert.equal(detail.body.rubric.agent.pass,8);
  const scored=await request(`/api/results/${id}`,{method:"PATCH",body:JSON.stringify({correctness:56,quality:21,notes:"Recovered cleanly",rubric:{quality:21}})});
  assert.equal(scored.body.score,"77");
  assert.equal(scored.body.scored,1);
  assert.equal(scored.body.rubric.agent.total,10);
  assert.equal(scored.body.rubric.quality,21);
});

test("queued jobs survive a restart, reconcile running work, and can be cancelled",async()=>{
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="example/cheap-model");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["riddle"]})});
  assert.equal(created.response.status,202);
  assert.equal(created.body.status,"queued");
  const jobId=created.body.id,resultId=created.body.items[0].resultId;
  await stopServer();
  const database=new DatabaseSync(dbPath);
  database.prepare("UPDATE jobs SET status='running',started=? WHERE id=?").run(Date.now(),jobId);
  database.prepare("UPDATE job_items SET status='running',started=? WHERE job_id=?").run(Date.now(),jobId);
  database.prepare("UPDATE results SET status='running',started=? WHERE id=?").run(Date.now(),resultId);
  database.close();
  await startServer();
  const resumed=await request(`/api/jobs/${jobId}`);
  assert.equal(resumed.body.status,"queued");
  assert.equal(resumed.body.items[0].status,"queued");
  assert.equal((await request(`/api/results/${resultId}`)).body.status,"queued");
  const cancelled=await request(`/api/jobs/${jobId}/cancel`,{method:"POST",body:"{}"});
  assert.equal(cancelled.body.status,"cancelled");
  assert.equal(cancelled.body.items[0].status,"cancelled");
  assert.equal((await request(`/api/results/${resultId}`)).body.status,"cancelled");
});

test("the static server only exposes the studio, never local secrets",async()=>{
  const root=await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(root.status,200);
  assert.match(await root.text(),/Benchmark Studio/);
  const secret=await fetch(`http://127.0.0.1:${port}/key.local.js`);
  assert.equal(secret.status,404);
  const database=await fetch(`http://127.0.0.1:${port}/results.db`);
  assert.equal(database.status,404);
});
