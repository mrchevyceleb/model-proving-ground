import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { BENCHMARK_VERSION, V2_VERSION, COLLAB_SYSTEM_PROMPT, ONESHOT_SYSTEM_PROMPT, ONESHOT_TOOL_SCHEMA, TRAILER_SYSTEM_PROMPT, TRAILER_TOOL_SCHEMA, V2_TEST_BY_ID, buildPromptBlueprint } from "../benchmark-config.mjs";
import { bundleWorkspace } from "../oneshot-bundle.mjs";
import { TRAILER_SYNC_QUERY } from "../trailer-store.mjs";

const tempDir=fs.mkdtempSync(path.join(os.tmpdir(),"model-proving-ground-"));
const dbPath=path.join(tempDir,"test-results.db");
const port=18877+Math.floor(Math.random()*500);
const lmPort=19377+Math.floor(Math.random()*500);
let server;
let lmServer;
let localAuthHeader;
const lmCallCounts=new Map();
const lmMaxTokensByCall=[];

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

async function startServer({pauseQueue=true,env:extraEnv={}}={}){
  server=spawn(process.execPath,["--experimental-sqlite","server.mjs"],{
    cwd:path.resolve(import.meta.dirname,".."),
    env:{...process.env,PG_PORT:String(port),PG_DB_PATH:dbPath,PG_NO_OPEN:"1",PG_PAUSE_QUEUE:pauseQueue?"1":"0",PG_LM_STUDIO_URL:`http://127.0.0.1:${lmPort}/v1`,OPENROUTER_API_KEY:"[REDACTED]",PG_ARENA_ROOT:path.join(tempDir,"arena"),PG_ONESHOT_DIR:"",PG_ONESHOT_SUBSCRIPTIONS:"0",...extraEnv},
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

test.before(async()=>{
  seedLegacyDatabase();
  lmServer=createServer((req,res)=>{
    if(req.method==="GET"&&req.url==="/v1/models"){
      const body=JSON.stringify({data:[
        {id:"local/qwen-test",object:"model",owned_by:"lm-studio"},
        {id:"local/retry-test",object:"model",owned_by:"lm-studio"}
      ]});
      res.writeHead(200,{"Content-Type":"application/json"});res.end(body);return;
    }
    if(req.method==="POST"&&req.url==="/v1/chat/completions"){
      localAuthHeader=req.headers.authorization;
      let raw="";
      req.on("data",chunk=>raw+=chunk);
      req.on("end",()=>{
        let body={};
        try{body=JSON.parse(raw||"{}")}catch{}
        const model=body.model||"local/qwen-test";
        const call=Number(lmCallCounts.get(model)||0)+1;
        lmCallCounts.set(model,call);
        lmMaxTokensByCall.push({model,call,max_tokens:body.max_tokens});
        if(model==="local/retry-test"&&call===1){
          res.writeHead(429,{"Content-Type":"application/json","Retry-After":"0"});
          res.end(JSON.stringify({error:{message:"Temporary fixture rate limit"}}));
          return;
        }
        if(Array.isArray(body.tools)&&body.tools.length){
          // One-shot runner: answer with file-tool calls - write, then done.
          res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
          const fn=body.messages?.at(-1)?.role!=="tool"
            ?{name:"write_file",arguments:JSON.stringify({path:"index.html",content:"<!DOCTYPE html><html><body><h1>Local fixture output</h1></body></html>"})}
            :{name:"done",arguments:JSON.stringify({summary:"fixture complete"})};
          res.write(`data: ${JSON.stringify({choices:[{delta:{tool_calls:[{index:0,id:"call_fixture_"+call,type:"function",function:fn}]}}]})}\n\n`);
          res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"tool_calls"}],usage:body.messages?.at(-1)?.role!=="tool"?{prompt_tokens:2,completion_tokens:3,total_tokens:5}:undefined})}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
        res.write(`data: ${JSON.stringify({choices:[{delta:{content:"Local fixture output"}}]})}\n\n`);
        res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}})}\n\n`);
        res.end("data: [DONE]\n\n");
      });
      return;
    }
    res.writeHead(404);res.end();
  });
  await new Promise(resolve=>lmServer.listen(lmPort,"127.0.0.1",resolve));
  await startServer();
});
test.after(async()=>{await stopServer();await new Promise(resolve=>lmServer.close(resolve));fs.rmSync(tempDir,{recursive:true,force:true})});

test("health and public config expose the nine-test V2 battery",async()=>{
  const health=await request("/api/health");
  assert.equal(health.response.status,200);
  assert.equal(health.body.keyConfigured,true);
  assert.equal(health.body.version,BENCHMARK_VERSION);
  const config=await request("/api/config?version=v2.0");
  assert.deepEqual(config.body.tests.map(item=>item.id),["elden-ring","cybertruck","banana-drama","comic-studio","site-remake","drone-nyc","nba-2k","pengi-trailer","collab-chat"]);
  assert.ok(config.body.tests.every(item=>(item.tier==="oneshot"||item.tier==="collab")&&item.weight===1));
  assert.equal(config.body.tests.find(item=>item.id==="collab-chat")?.carriesForward,false);
  assert.deepEqual(config.body.carryForward,["elden-ring","cybertruck","banana-drama","comic-studio","site-remake","nba-2k","pengi-trailer"]);
  assert.equal(config.body.version,"v2.0");
  assert.equal(V2_VERSION,"v2.0");
  assert.equal(config.body.tests.find(item=>item.id==="drone-nyc")?.carriesForward,false);
  // Every test keeps the 0-70 correctness skeleton.
  for(const item of config.body.tests) assert.equal(item.checks.reduce((sum,check)=>sum+check.points,0),70,item.id);
  assert.equal(config.body.tests.some(item=>"prompt" in item),false);
});

test("catalog status reports roster auto-add off by default, 1-minute interval when enabled",async()=>{
  const status=await request("/api/catalog/status");
  assert.equal(status.response.status,200);
  assert.equal(status.body.autoSync.enabled,false);
  assert.equal(status.body.autoSync.intervalMinutes,1);
});

test("/api/tests/prompts returns the exact bytes each model receives",async()=>{
  const {response,body}=await request("/api/tests/prompts?version=v2.0");
  assert.equal(response.status,200);
  // Every current test has a blueprint; retired batteries have none.
  assert.deepEqual(Object.keys(body.tests).sort(),Object.keys(V2_TEST_BY_ID).sort());
  assert.equal(body.tests["halo"],undefined);
  assert.equal(body.tests["fake-bug"],undefined);
  // One-shot tests: replaced system prompt, file tools only, prompt first.
  const elden=body.tests["elden-ring"];
  assert.equal(elden.kind,"oneshot");
  assert.equal(elden.system,ONESHOT_SYSTEM_PROMPT);
  assert.deepEqual(elden.tools,ONESHOT_TOOL_SCHEMA);
  assert.deepEqual(elden.tools.map(tool=>tool.function.name),["list_files","read_file","write_file","append_file","done"]);
  assert.deepEqual(elden.messages[0],{role:"system",content:ONESHOT_SYSTEM_PROMPT});
  assert.ok(elden.messages[1].content.startsWith(V2_TEST_BY_ID["elden-ring"].prompt));
  assert.equal(elden.params.tool_choice,"auto");
  assert.equal(elden.params.temperature,0);
  const drone=body.tests["drone-nyc"];
  assert.equal(drone.kind,"oneshot");
  assert.equal(drone.messages[1].content,V2_TEST_BY_ID["drone-nyc"].prompt);
  assert.deepEqual(drone.attachments,[]);
});

test("buildPromptBlueprint is the single source of truth shared with the runner",()=>{
  // The server endpoint and agent-runner.mjs both derive from this function /
  // these constants, so the studio can never drift from what the model receives.
  for(const id of Object.keys(V2_TEST_BY_ID)){
    const blueprint=buildPromptBlueprint(id,"v2.0");
    const test=V2_TEST_BY_ID[id];
    if(test.tier==="collab"){
      assert.equal(blueprint.kind,"collab",id);
      assert.equal(blueprint.system,COLLAB_SYSTEM_PROMPT,id);
      assert.deepEqual(blueprint.tools,[],id);
      assert.equal(blueprint.messages.length,1+test.turns.length,id);
      continue;
    }
    const expectedSys=test.repoPath&&test.render==="hyperframes"?TRAILER_SYSTEM_PROMPT:ONESHOT_SYSTEM_PROMPT;
    const expectedTools=test.repoPath?TRAILER_TOOL_SCHEMA:ONESHOT_TOOL_SCHEMA;
    assert.equal(test.tier,"oneshot",id);
    assert.equal(blueprint.kind,"oneshot",id);
    assert.equal(blueprint.system,expectedSys,id);
    assert.deepEqual(blueprint.tools,expectedTools,id);
    assert.deepEqual(blueprint.messages[0],{role:"system",content:expectedSys},id);
    assert.ok(blueprint.messages[1].content.startsWith(test.prompt),id);
  }
  assert.ok(buildPromptBlueprint("pengi-trailer","v2.0").tools.some(t=>t.function.name==="copy_file"));
  // Retired test ids no longer resolve.
  assert.equal(buildPromptBlueprint("fake-bug"),null);
  assert.equal(buildPromptBlueprint("halo"),null);
});

test("bundleWorkspace with inlineMedia=false leaves binary media links relative",()=>{
  const dir=fs.mkdtempSync(path.join(tempDir,"bundle-"));
  fs.mkdirSync(path.join(dir,"assets"));
  fs.writeFileSync(path.join(dir,"assets","hero.png"),Buffer.from([0x89,0x50,0x4e,0x47]));
  fs.writeFileSync(path.join(dir,"app.css"),"body{background:url('assets/hero.png')}");
  fs.writeFileSync(path.join(dir,"index.html"),"<link rel='stylesheet' href='app.css'><img src='assets/hero.png'><audio src='assets/theme.wav'></audio>");
  const videoHtml=bundleWorkspace(dir,{inlineMedia:false});
  assert.ok(videoHtml.includes("assets/hero.png"));
  assert.ok(!videoHtml.includes("data:image/png;base64"));
  const inlineHtml=bundleWorkspace(dir);
  assert.ok(inlineHtml.includes("data:image/png;base64"));
});

test("bundleWorkspace rewrites dynamic import() inside deferred classic scripts and inlines icons safely",()=>{
  const dir=fs.mkdtempSync(path.join(tempDir,"bundle-dyn-"));
  fs.writeFileSync(path.join(dir,"mod.js"),"export const ok = 42;");
  fs.writeFileSync(path.join(dir,"app.css"),"body{color:#fff}");
  fs.writeFileSync(path.join(dir,"boot.js"),"window.ready=true\nimport('./mod.js');\nif(x){}else{}/[import('./mod.js')]/.test('a'); if(import('./mod.js'))/'/.test(x); const n=function(){}/2; const ok1=import('./mod.js'); const k=class{}/2; const ok2=import('./mod.js'); { const blk = 1; } /[import('./mod.js')]/.test('k'); switch(v){ case 1: { break; } /'/.test(x); } lbl: { break lbl; } /'/.test(x); outer: { if(false) break\n /[import('./mod.js')]/.test('g'); break outer\n /[import('./mod.js')]/.test('h'); } const inst=/x/ instanceof /'/.constructor; const nw=new /'/.constructor('a'); const ok3=import('./mod.js'); const re1=// c\n/'/; const r={} / 2; if(text.includes('(')) /'/.test(x); const loader={import:p=>p}; const s=\"import('./mod.js')\"; window.__l=loader./* c */import('./mod.js'); window.__opt=loader?.import('./mod.js'); async function load(){ for await(const x of xs) /[import('./mod.js')]/.test(x); return await import(/* chunk */ './mod.js'); } load().then(m => { window.__ok = m.ok; });");
  fs.writeFileSync(path.join(dir,"ec.js"),"window.__ec=1;");
  fs.writeFileSync(path.join(dir,"dark.css"),"body{background:#000}");
  fs.writeFileSync(path.join(dir,"mark.svg"),"<svg/>");
  fs.writeFileSync(path.join(dir,"index.html"),"<head><link href=\"app.css\" rel=stylesheet id=icon-theme><link rel=\"alternate stylesheet\" title=\"Dark\" href=\"dark.css\"><link rel=\"icon\" href=\"mark.svg\"><script type=\"application/json\">{\"ex\":\"import('./mod.js')\"}</script><script data-type=\"app\" type=\"text/ecmascript; charset=utf-8\" src=\"ec.js\"></script><script defer src=\"boot.js\"></script></head><body></body>");
  const html=bundleWorkspace(dir);
  assert.ok(html.includes("<style>body{color:#fff}</style>"));
  assert.ok(html.includes(`<link rel="alternate stylesheet" title="Dark" href="data:text/css;base64,${Buffer.from("body{background:#000}").toString("base64")}">`));
  assert.ok(html.includes("window.__ec=1;"));
  assert.ok(html.includes('{"ex":"import(\'./mod.js\')"}'));
  assert.ok(html.includes("pg-local/mod.js"));
  assert.ok(html.includes("<script type=\"importmap\">"));
  assert.ok(html.includes("data:image/svg+xml;base64"));
  const srcMatch=html.match(/src="(data:text\/javascript;base64,[^"]+)"/);
  assert.ok(srcMatch);
  const decodedBoot=Buffer.from(srcMatch[1].split(",")[1],"base64").toString("utf8");
  assert.ok(decodedBoot.includes("window.ready=true\nimport('pg-local/mod.js')"));
  assert.ok(decodedBoot.includes("if(import('pg-local/mod.js'))/'/.test(x)"));
  assert.ok(decodedBoot.includes("ok1=import('pg-local/mod.js')"));
  assert.ok(decodedBoot.includes("ok2=import('pg-local/mod.js')"));
  assert.ok(decodedBoot.includes("ok3=import('pg-local/mod.js')"));
  assert.ok(decodedBoot.includes("{ const blk = 1; } /[import('./mod.js')]/"));
  assert.ok(decodedBoot.includes("/[import('./mod.js')]/"));
  assert.ok(decodedBoot.includes("loader./* c */import('./mod.js')"));
  assert.ok(decodedBoot.includes("loader?.import('./mod.js')"));
  assert.ok(decodedBoot.includes("for await(const x of xs) /[import('./mod.js')]/.test(x)"));
  assert.ok(decodedBoot.includes("if(false) break\n /[import('./mod.js')]/.test('g')"));
  assert.ok(decodedBoot.includes("break outer\n /[import('./mod.js')]/.test('h')"));
  assert.ok(decodedBoot.includes("const s=\"import('./mod.js')\""));
  assert.ok(decodedBoot.includes("await import(/* chunk */ 'pg-local/mod.js')")||decodedBoot.includes("await import(/* chunk */ \"pg-local/mod.js\")"));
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

test("LM Studio catalog and local model registry are available",async()=>{
  const catalog=await request("/api/local-catalog");
  assert.equal(catalog.response.status,200);
  assert.equal(catalog.body.source,"lm-studio");
  assert.ok(catalog.body.models.some(model=>model.id==="local/qwen-test"));
  const created=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/qwen-test",displayName:"Local Qwen Test"})});
  assert.equal(created.response.status,201);
  assert.equal(created.body.source,"lm-studio");
  assert.equal(created.body.openrouter_id,"local/qwen-test");
});

test("jobs reject bad selections before contacting OpenRouter",async()=>{
  const invalidModel=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[999999],testIds:["elden-ring"]})});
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
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Margit Boss Fight","2026-07-09","html","agent output",now,"elden-ring",model.id,"complete",56,0,JSON.stringify({agent:{correct:12,total:15,tp:6,tn:6,fp:1,fn:1}}));
  database.close();
  const id=Number(info.lastInsertRowid);
  const detail=await request(`/api/results/${id}`);
  assert.equal(detail.body.output,"agent output");
  assert.equal(detail.body.rubric.agent.total,15);
  assert.equal(detail.body.rubric.agent.correct,12);
  const scored=await request(`/api/results/${id}`,{method:"PATCH",body:JSON.stringify({correctness:56,quality:21,notes:"Recovered cleanly",rubric:{quality:21}})});
  assert.equal(scored.body.score,"77");
  assert.equal(scored.body.scored,1);
  assert.equal(scored.body.rubric.agent.total,15);
  assert.equal(scored.body.rubric.quality,21);
  // The studio now grades every run with one 0-100 slider.
  const single=await request(`/api/results/${id}`,{method:"PATCH",body:JSON.stringify({score:88,notes:"One slider"})});
  assert.equal(single.body.score,"88");
  assert.equal(single.body.scored,1);
  assert.equal(single.body.rubric.agent.total,15);
  const db2=new DatabaseSync(dbPath);
  const salvagedId=Number(db2.prepare("INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored,rubric_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("Cheap Model 2","Comic Page Studio","2026-11-18","html","<html></html>",now+1,"comic-studio",model.id,"complete",0,JSON.stringify({agent:{providerStopped:true,finished:false}})).lastInsertRowid);
  const errId=Number(db2.prepare("INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored) VALUES(?,?,?,?,?,?,?,?,?,?)").run("Cheap Model 2","Comic Page Studio","2026-11-18","html","",now+2,"comic-studio",model.id,"error",0).lastInsertRowid);
  db2.close();
  const rejSalvaged=await request(`/api/results/${salvagedId}`,{method:"PATCH",body:JSON.stringify({score:90})});
  assert.equal(rejSalvaged.response.status,409);
  const rejErr=await request(`/api/results/${errId}`,{method:"PATCH",body:JSON.stringify({score:90})});
  assert.equal(rejErr.response.status,409);
});

test("HTML artifacts can be opened as a full-tab browser player",async()=>{
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="example/cheap-model");
  const database=new DatabaseSync(dbPath);
  const info=database.prepare(`INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Margit Boss Fight","2026-07-10","html","```html\n<!DOCTYPE html><html><head><title>slice</title></head><body><h1>play me</h1><script>console.log('raw')</script></body></html>\n```",Date.now(),"elden-ring",model.id,"complete",0);
  const blocked=database.prepare(`INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Margit Boss Fight","2026-07-10","text","not html",Date.now(),"elden-ring",model.id,"complete",0);
  database.close();
  const play=await fetch(`http://127.0.0.1:${port}/api/results/${info.lastInsertRowid}/play`);
  const html=await play.text();
  assert.equal(play.status,200,html);
  assert.match(play.headers.get("content-type")||"",/text\/html/i);
  // Trusted wrapper may connect (tooling websockets); the artifact itself may not.
  assert.match(play.headers.get("content-security-policy")||"",/frame-src/);
  assert.match(play.headers.get("content-security-policy")||"",/connect-src \*/);
  assert.doesNotMatch(play.headers.get("content-security-policy")||"",/connect-src 'none'/);
  const playInner=html.match(/srcdoc="([\s\S]*?)"/)?.[1]||"";
  const playDecoded=playInner.replace(/&quot;/g,'"').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
  assert.match(playDecoded,/connect-src 'none'/);
  assert.match(playDecoded,/unpkg\.com/);
  assert.match(html,/sandbox="allow-scripts allow-pointer-lock"/);
  assert.doesNotMatch(html,/allow-same-origin/);
  assert.match(html,/play me/);
  assert.match(html,/Playing generated artifact|__pg_play_banner/);
  // No retired V1 playback patches ever touch a one-shot artifact.
  assert.doesNotMatch(html,/__pg_three_assign|__pg_drone_speed|PLAYBACK GUIDE/);
  assert.match(playDecoded,/console\.log\('raw'\)/);
  const wrong=await fetch(`http://127.0.0.1:${port}/api/results/${blocked.lastInsertRowid}/play`);
  assert.equal(wrong.status,400);
});

test("trailer playback serves legacy run files with byte ranges and explains missing videos",async()=>{
  const database=new DatabaseSync(dbPath);
  const insert=database.prepare("INSERT INTO results(model,test,test_id,type,status,created,benchmark_version,rubric_json) VALUES(?,?,?,?,?,?,?,?)");
  const data=Buffer.from("0123456789abcdef");
  const id=Number(insert.run("Trailer Model","Pengi Trailer","pengi-trailer","video","complete",Date.now(),"v3.0",JSON.stringify({agent:{video:{bytes:data.length}}})).lastInsertRowid);
  database.close();
  const folder=path.join(tempDir,"arena","v3",`r${id}`);fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,"trailer.mp4"),data);
  const partial=await fetch(`http://127.0.0.1:${port}/api/results/${id}/video`,{headers:{Range:"bytes=3-7"}});
  assert.equal(partial.status,206);
  assert.equal(partial.headers.get("content-range"),"bytes 3-7/16");
  assert.equal(await partial.text(),"34567");
  fs.unlinkSync(path.join(folder,"trailer.mp4"));
  const missing=await request(`/api/results/${id}/video`);
  assert.equal(missing.response.status,404);
  assert.match(missing.body.error,/another machine/);
  const absent=await request("/api/results/999999999/video");
  assert.equal(absent.response.status,404);
});

test("paused peers mirror live job updates without claiming or requeueing work",async()=>{
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/qwen-test");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["elden-ring"]})});
  assert.equal(created.response.status,202);
  const jobId=created.body.id,resultId=created.body.items[0].resultId;
  const sentinel=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["hollywood-parkour"]})});
  const sentinelId=sentinel.body.id;
  const providerCalls=lmCallCounts.get("local/qwen-test")||0;
  await stopServer();
  let database=new DatabaseSync(dbPath);
  const started=Date.now();
  database.prepare("UPDATE jobs SET status='running',started=?,current_json=? WHERE id=?").run(started,JSON.stringify({testId:"elden-ring",phase:"agent loop"}),jobId);
  database.prepare("UPDATE job_items SET status='running',started=? WHERE job_id=?").run(started,jobId);
  database.prepare("UPDATE results SET status='running',started=? WHERE id=?").run(started,resultId);
  database.close();
  await startServer();
  const resumed=await request(`/api/jobs/${jobId}`);
  assert.equal(resumed.body.status,"running");
  assert.equal(resumed.body.current.phase,"agent loop");
  assert.equal(resumed.body.items[0].status,"running");
  assert.equal((await request(`/api/results/${resultId}`)).body.status,"running");
  const health=(await request("/api/health")).body;
  assert.equal(health.queueRunning,false);
  assert.equal(health.activeJobs,0);
  assert.equal(health.queuedJobs,0);
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal((await request(`/api/jobs/${sentinelId}`)).body.status,"queued");
  assert.equal(lmCallCounts.get("local/qwen-test")||0,providerCalls);
  await stopServer();
  database=new DatabaseSync(dbPath);
  assert.deepEqual({...database.prepare("SELECT status,started FROM jobs WHERE id=?").get(jobId)},{status:"running",started});
  assert.deepEqual({...database.prepare("SELECT status,started FROM job_items WHERE job_id=?").get(jobId)},{status:"running",started});
  assert.deepEqual({...database.prepare("SELECT status,started FROM results WHERE id=?").get(resultId)},{status:"running",started});
  assert.equal(database.prepare("SELECT status FROM jobs WHERE id=?").get(sentinelId).status,"queued");
  database.close();
  await startServer();
  database=new DatabaseSync(dbPath);
  const completed=Date.now();
  database.prepare("UPDATE jobs SET status='complete',done=1,completed=?,current_json=NULL WHERE id=?").run(completed,jobId);
  database.prepare("UPDATE job_items SET status='complete',completed=? WHERE job_id=?").run(completed,jobId);
  database.prepare("UPDATE results SET status='complete',completed=? WHERE id=?").run(completed,resultId);
  database.close();
  const synced=await request(`/api/jobs/${jobId}`);
  assert.equal(synced.body.status,"complete");
  assert.equal(synced.body.items[0].status,"complete");
  const listed=(await request("/api/jobs")).body.find(job=>job.id===jobId);
  assert.equal(listed.status,"complete");
  assert.equal((await request(`/api/jobs/${sentinelId}`)).body.status,"queued");
  assert.equal(lmCallCounts.get("local/qwen-test")||0,providerCalls);
  await stopServer();
  database=new DatabaseSync(dbPath);
  assert.equal(database.prepare("SELECT status FROM jobs WHERE id=?").get(jobId).status,"complete");
  assert.equal(database.prepare("SELECT status FROM job_items WHERE job_id=?").get(jobId).status,"complete");
  assert.equal(database.prepare("SELECT status FROM results WHERE id=?").get(resultId).status,"complete");
  database.close();
});

test("queued jobs survive a restart, reconcile running work, and can be cancelled",async()=>{
  if(!server)await startServer();
  // Recovery requeue only runs on an unpaused boot: a paused peer owns no
  // workers and must never requeue another machine's shared run.
  const model=(await request("/api/models")).body.find(item=>item.source==="lm-studio"&&item.openrouter_id==="local/qwen-test");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["elden-ring"]})});
  assert.equal(created.response.status,202);
  assert.equal(created.body.status,"queued");
  const jobId=created.body.id,resultId=created.body.items[0].resultId;
  await stopServer();
  const database=new DatabaseSync(dbPath);
  database.prepare("UPDATE jobs SET status='running',started=? WHERE id=?").run(Date.now(),jobId);
  database.prepare("UPDATE job_items SET status='running',started=? WHERE job_id=?").run(Date.now(),jobId);
  database.prepare("UPDATE results SET status='running',started=?,benchmark_version='v3.0' WHERE id=?").run(Date.now(),resultId);
  database.close();
  await startServer({pauseQueue:false});
  // Boot recovery requeues the crashed run; the stub then completes it.
  let resumed=(await request(`/api/jobs/${jobId}`)).body;
  const deadline=Date.now()+20000;
  while(Date.now()<deadline&&!["complete","error"].includes(resumed.status)){
    await new Promise(resolve=>setTimeout(resolve,100));
    resumed=(await request(`/api/jobs/${jobId}`)).body;
  }
  assert.equal(resumed.status,"complete",resumed.error||resumed.items[0]?.error||"recovered job did not complete");
  assert.equal(resumed.items[0].status,"complete");
  assert.equal((await request(`/api/results/${resultId}`)).body.status,"complete");
  assert.ok(fs.existsSync(path.join(tempDir,"arena","v3",`r${resultId}`,"state.json")),"V3 rows must resume from their original run root");
  // Cancellation, deterministically on a paused queue.
  await stopServer();
  await startServer();
  const second=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["hollywood-parkour"]})});
  assert.equal(second.response.status,202);
  const cancelled=await request(`/api/jobs/${second.body.id}/cancel`,{method:"POST",body:"{}"});
  assert.equal(cancelled.body.status,"cancelled");
  assert.equal(cancelled.body.items[0].status,"cancelled");
  assert.equal((await request(`/api/results/${second.body.items[0].resultId}`)).body.status,"cancelled");
});

test("local benchmark jobs route to the LM Studio-compatible endpoint",async()=>{
  const model=(await request("/api/models")).body.find(item=>item.source==="lm-studio"&&item.openrouter_id==="local/qwen-test");
  await stopServer();
  await startServer({pauseQueue:false});
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["drone-nyc"],benchmarkVersion:"v2.0"})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+20000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error||"local Drone job did not complete");
  const result=await request(`/api/results/${job.items[0].resultId}`);
  assert.match(result.body.output,/Local fixture output/);
  assert.ok(fs.existsSync(path.join(tempDir,"arena","v2",`r${job.items[0].resultId}`,"state.json")),"new V2 jobs must use the V2 run root");
  assert.equal(result.body.usage.total_tokens,5);
  assert.equal(localAuthHeader,undefined);
  await stopServer();
  await startServer();
});

test("a retryable provider error backs off and continues the one-shot run",async()=>{
  const added=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/retry-test",displayName:"Local Retry Test"})});
  assert.equal(added.response.status,201);
  const model=added.body;
  await stopServer();
  await startServer({pauseQueue:false});
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["gorilla-turtle"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+30000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,100));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error||"retrying job did not complete");
  assert.equal(lmCallCounts.get("local/retry-test"),3,"one 429, then write and done");
  const result=await request(`/api/results/${job.items[0].resultId}`);
  assert.match(result.body.output,/Local fixture output/);
  assert.equal(result.body.rubric.agent.finished,true);
  assert.equal(result.body.rubric.agent.providerStopped,false);
  await stopServer();
  await startServer();
});

test("the static server only exposes the studio, never local secrets",async()=>{
  const root=await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(root.status,200);
  assert.match(await root.text(),/Stone Labs Proving Ground/);
  const secret=await fetch(`http://127.0.0.1:${port}/key.local.js`);
  assert.equal(secret.status,404);
  const database=await fetch(`http://127.0.0.1:${port}/results.db`);
  assert.equal(database.status,404);
});

test("manual models can be added without an OpenRouter id and never hit the queue",async()=>{
  const created=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"Claude Opus 4.5",provider:"Anthropic"})});
  assert.equal(created.response.status,201);
  assert.equal(created.body.source,"manual");
  assert.equal(created.body.display_name,"Claude Opus 4.5");
  assert.match(created.body.openrouter_id,/^manual\//);
  // Re-adding the same name unarchives + updates instead of duplicating.
  const again=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"Claude Opus 4.5"})});
  assert.equal(again.response.status,200);
  assert.equal(again.body.id,created.body.id);
  // The run queue rejects manual models with a clear message.
  const queued=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[created.body.id],testIds:["elden-ring"]})});
  assert.equal(queued.response.status,400);
  assert.match(queued.body.error,/manual/i);
});

test("POST /api/results documents a manual result that flows through scoring",async()=>{
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"Manual Build Model",provider:"Manual"})});
  const created=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"elden-ring",output:"<!DOCTYPE html><html><body><h1>manual margit</h1></body></html>",cost:0.42,durationMs:38000,notes:"Ran through my own CLI"})});
  assert.equal(created.response.status,201);
  assert.equal(created.body.status,"complete");
  assert.equal(created.body.scored,0);
  assert.equal(created.body.source,"manual");
  assert.equal(created.body.type,"html");
  assert.equal(created.body.model_id,model.body.id);
  assert.equal(created.body.test_id,"elden-ring");
  assert.equal(created.body.usage.cost,0.42);
  assert.equal(created.body.duration_ms,38000);
  assert.ok(created.body.has_output);
  // A newer V2 override must not consume the V3 limit. Never ship agent traces on the list.
  const id=created.body.id,db=new DatabaseSync(dbPath);
  const rubric={battery:"v3.0",agent:{toolsUsed:["write"],trace:"x".repeat(100_000)}};
  db.prepare("UPDATE results SET rubric_json=? WHERE id=?").run(JSON.stringify(rubric),id);
  db.prepare("INSERT INTO results(model_id,test_id,created,benchmark_version,rubric_json) VALUES(?,?,?,?,?)")
    .run(model.body.id,"elden-ring",created.body.created+1,"v3.0",'{"battery":"v2.0"}');
  db.close();
  const listed=await request(`/api/results?version=v3.0&modelId=${model.body.id}&testId=elden-ring&limit=1`);
  assert.deepEqual(listed.body.map(r=>r.id),[id]);
  assert.ok(listed.body[0].has_output && !("output" in listed.body[0]));
  assert.deepEqual(listed.body[0].rubric.toolsUsed,["write"]);
  assert.ok(JSON.stringify(listed.body).length<2000);
  assert.equal((await request(`/api/results/${id}?view=output`)).body,created.body.output);
  assert.deepEqual((await request(`/api/results/${id}?view=prompt`)).body,{sent_messages:null});
  const quick=await request(`/api/results/${id}?view=score`,{method:"PATCH",body:'{"score":0}'});
  assert.equal(quick.body.score,"0");
  assert.ok(!("rubric" in quick.body));
  assert.deepEqual((await request(`/api/results/${id}`)).body.rubric,rubric);
  const scored=await request(`/api/results/${created.body.id}`,{method:"PATCH",body:JSON.stringify({correctness:60,quality:25,rubric:{checked:[0,1,2]}})});
  assert.equal(scored.body.score,"85");
  assert.equal(scored.body.scored,1);
});

test("POST /api/results rejects missing model/test or empty output",async()=>{
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"Manual Reject Model"})});
  const badTest=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"nope",output:"x"})});
  assert.equal(badTest.response.status,400);
  const badOutput=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"elden-ring",output:"   "})});
  assert.equal(badOutput.response.status,400);
  assert.match(badOutput.body.error,/paste/i);
  const badModel=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:999999,testId:"elden-ring",output:"x"})});
  assert.equal(badModel.response.status,404);
});

test("jobs queue one run per test even if a client asks for buildRuns:3; season catch-up queues only missing tests",async()=>{
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"openrouter",modelId:"test/multirun-model",displayName:"MultiRun"})});
  const job=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.body.id],testIds:["elden-ring"],buildRuns:3})});
  assert.equal(job.body.total,1);
  let database=new DatabaseSync(dbPath);
  const rows=database.prepare("SELECT run_index,run_total FROM results WHERE batch_id=? ORDER BY run_index").all(job.body.id);
  const priorCount=Number(database.prepare("SELECT COUNT(*) count FROM results WHERE model_id=? AND test_id='elden-ring'").get(model.body.id).count);
  database.close();
  assert.equal(rows.length,1);
  assert.deepEqual(rows.map(row=>row.run_index),[1]);
  assert.equal(rows[0].run_total,1);
  // Catch-up queues only the requested test. Existing rows remain untouched.
  const catchupJob=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.body.id],testIds:["hollywood-parkour"]})});
  assert.equal(catchupJob.body.total,1);
  assert.equal(catchupJob.body.items[0].testId,"hollywood-parkour");
  database=new DatabaseSync(dbPath);
  assert.equal(Number(database.prepare("SELECT COUNT(*) count FROM results WHERE model_id=? AND test_id='elden-ring'").get(model.body.id).count),priorCount);
  assert.equal(Number(database.prepare("SELECT COUNT(*) count FROM results WHERE model_id=? AND test_id='hollywood-parkour'").get(model.body.id).count),1);
  database.close();
  const thirdJob=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.body.id],testIds:["gorilla-turtle"],buildRuns:3})});
  assert.equal(thirdJob.body.total,1);
});

test("a second server on the same DB starts as a peer (no single-writer lock)",async()=>{
  // Supabase sync is peer-to-peer last-write-wins; the old single-writer
  // mpg_lock was dropped on purpose, so a second studio on the same DB boots.
  const peerPort=port+900;
  const second=spawn(process.execPath,["--experimental-sqlite","server.mjs"],{
    cwd:path.resolve(import.meta.dirname,".."),
    env:{...process.env,PG_PORT:String(peerPort),PG_DB_PATH:dbPath,PG_NO_OPEN:"1",PG_PAUSE_QUEUE:"1",OPENROUTER_API_KEY:"[REDACTED]",PG_ONESHOT_DIR:path.join(tempDir,"oneshot-peer"),PG_ONESHOT_SUBSCRIPTIONS:"0"},
    stdio:["ignore","pipe","pipe"]
  });
  try{
    const deadline=Date.now()+10_000;
    let ok=false;
    while(Date.now()<deadline&&!ok){
      try{const res=await fetch(`http://127.0.0.1:${peerPort}/api/health`);ok=res.ok}catch{}
      if(!ok)await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(ok,true,"peer server did not start");
    // The original server is still healthy.
    assert.equal((await request("/api/health")).body.ok,true);
  }finally{
    second.kill();
    await new Promise(resolve=>second.once("close",resolve));
  }
});

test("queued and manual results snapshot the model reasoning effort",async()=>{
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"openrouter",modelId:"test/think-model",displayName:"Think Model",reasoningLevel:"high"})});
  assert.equal(model.body.reasoning_level,"high");
  const job=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.body.id],testIds:["elden-ring"]})});
  assert.equal(job.response.status,202);
  const results=await request(`/api/results?modelId=${model.body.id}&testId=elden-ring`);
  assert.ok(results.body.length>=1);
  const queued=results.body.find(row=>row.batch_id===job.body.id);
  assert.ok(queued);
  assert.equal(queued.reasoning_level,"high");
  // Changing the model later must not rewrite the snapshotted run.
  await request(`/api/models/${model.body.id}`,{method:"PATCH",body:JSON.stringify({reasoningLevel:"low"})});
  const after=await request(`/api/results/${queued.id}`);
  assert.equal(after.body.reasoning_level,"high");
  const manual=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"cybertruck",output:"<html>doc</html>"})});
  // Manual docs use the model setting at document time (now low after the patch).
  assert.equal(manual.body.reasoning_level,"low");
});

test("model tags can be assigned, filtered through vocabulary, and deleted",async()=>{
  const tags=await request("/api/model-tags");
  assert.equal(tags.response.status,200);
  assert.ok(tags.body.tags.includes("open"));
  assert.ok(tags.body.tags.includes("closed"));
  assert.ok(tags.body.tags.includes("frontier"));
  assert.ok(tags.body.tags.includes("local"));

  const created=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"Tagged Specimen",provider:"Test",tags:["Open","frontier"]})});
  assert.ok([200,201].includes(created.response.status));
  assert.deepEqual(created.body.tags,["open","frontier"]);

  const patched=await request(`/api/models/${created.body.id}`,{method:"PATCH",body:JSON.stringify({tags:["closed","local","custom-lab"]})});
  assert.equal(patched.response.status,200);
  assert.deepEqual(patched.body.tags,["closed","local","custom-lab"]);

  const vocab=await request("/api/model-tags");
  assert.ok(vocab.body.tags.includes("custom-lab"));

  const listed=await request("/api/models");
  const row=listed.body.find(item=>Number(item.id)===Number(created.body.id));
  assert.ok(row);
  assert.deepEqual(row.tags,["closed","local","custom-lab"]);

  const deleted=await request("/api/model-tags",{method:"DELETE",body:JSON.stringify({tag:"custom-lab"})});
  assert.equal(deleted.response.status,200);
  assert.equal(deleted.body.removed,"custom-lab");
  assert.ok(!deleted.body.tags.includes("custom-lab"));

  const afterDelete=await request(`/api/models`);
  const cleaned=afterDelete.body.find(item=>Number(item.id)===Number(created.body.id));
  assert.deepEqual(cleaned.tags,["closed","local"]);
});

test("export and import endpoints move data between databases",async()=>{
  let importServer=null;
  let importDbPath;
  try{
    if(!server) await startServer({pauseQueue:true});
    const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"Exportable Model",provider:"Test"})});
    assert.ok([200,201].includes(model.response.status));
    const result=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"elden-ring",output:"<html>export</html>",correctness:50,quality:20})});
    assert.equal(result.response.status,201);

    const exported=await request("/api/export");
    assert.equal(exported.response.status,200);
    assert.equal(exported.body.version,BENCHMARK_VERSION);
    assert.ok(Array.isArray(exported.body.models));
    assert.ok(Array.isArray(exported.body.results));
    const modelBackup=exported.body.models.find(m=>m.id===model.body.id);
    assert.ok(modelBackup);
    const resultBackup=exported.body.results.find(r=>r.id===result.body.id);
    assert.ok(resultBackup);
    assert.equal(resultBackup.model_id,model.body.id);

    importDbPath=path.join(tempDir,"import-test.db");
    try{fs.unlinkSync(importDbPath);}catch{}
    const importPort=port+1;
    importServer=spawn(process.execPath,["--experimental-sqlite","server.mjs"],{
      cwd:path.resolve(import.meta.dirname,".."),
      env:{...process.env,PG_PORT:String(importPort),PG_DB_PATH:importDbPath,PG_NO_OPEN:"1",PG_PAUSE_QUEUE:"1"},
      stdio:["ignore","pipe","pipe"]
    });
    let serverOutput="";
    importServer.stderr.on("data",chunk=>serverOutput+=chunk);
    importServer.stdout.on("data",chunk=>serverOutput+=chunk);
    await new Promise((resolve,reject)=>{
      const deadline=Date.now()+10000;
      const poll=async()=>{
        try{
          const res=await fetch(`http://127.0.0.1:${importPort}/api/health`);
          if(res.ok){resolve();return;}
        }catch{}
        if(Date.now()>deadline){reject(new Error(`import server did not start: ${serverOutput}`));return;}
        setTimeout(poll,100);
      };
      poll();
    });

    const replace=await fetch(`http://127.0.0.1:${importPort}/api/import`,{
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({mode:"replace",data:exported.body})
    });
    assert.equal(replace.status,200);
    const replaceBody=await replace.json();
    assert.equal(replaceBody.importedModels,exported.body.models.length);
    assert.equal(replaceBody.importedResults,exported.body.results.length);

    const importedModels=await fetch(`http://127.0.0.1:${importPort}/api/models`);
    const modelsJson=await importedModels.json();
    assert.equal(modelsJson.length,exported.body.models.length);
    assert.ok(modelsJson.find(m=>m.display_name==="Exportable Model"));
    const importedResults=await fetch(`http://127.0.0.1:${importPort}/api/results`);
    const resultsJson=await importedResults.json();
    assert.equal(resultsJson.length,exported.body.results.length);
    const haloResult=resultsJson.find(r=>r.test_id==="elden-ring" && r.model_id===modelsJson.find(m=>m.display_name==="Exportable Model")?.id);
    assert.ok(haloResult);
    assert.equal(haloResult.correctness,50);
    assert.equal(haloResult.quality,20);

    const merge=await fetch(`http://127.0.0.1:${importPort}/api/import`,{
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({mode:"merge",data:exported.body})
    });
    assert.equal(merge.status,200);
    const mergeBody=await merge.json();
    assert.equal(mergeBody.importedResults,0);
    assert.equal(mergeBody.skippedResults,exported.body.results.length);
  }catch(error){
    console.error("export/import test error:",error);
    throw error;
  }finally{
    if(importServer){
      importServer.kill();
      await new Promise(resolve=>importServer.once("close",resolve));
    }
    if(importDbPath)try{fs.unlinkSync(importDbPath);}catch{}
  }
});

test("collaboration test runs five raw chat turns with zero tools and stores collab-v1 JSON",async()=>{
  const model=(await request("/api/models")).body.find(item=>item.source==="lm-studio"&&item.openrouter_id==="local/qwen-test");
  assert.ok(model,"local/qwen-test fixture model must exist");
  const callsBefore=Number(lmCallCounts.get("local/qwen-test")||0);
  await stopServer();
  await startServer({pauseQueue:false,env:{PG_QUEUE_BATTERIES:"v2.0"}});
  try{
    const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["collab-chat"],benchmarkVersion:"v2.0"})});
    assert.equal(created.response.status,202);
    let job=created.body;
    const deadline=Date.now()+20000;
    while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
      await new Promise(r=>setTimeout(r,100));
      job=(await request("/api/jobs/"+created.body.id)).body;
    }
    assert.equal(job.status,"complete",job.error||job.items[0]?.error||"collab job did not complete");
    assert.equal(job.done,1);
    assert.equal(Number(lmCallCounts.get("local/qwen-test")||0)-callsBefore,5,"must execute exactly 5 raw turns");
    const detail=(await request("/api/results/"+job.items[0].resultId)).body;
    assert.equal(detail.status,"complete");
    assert.equal(detail.usage.total_tokens,25);
    const parsed=JSON.parse(detail.output);
    assert.equal(parsed.kind,"collab-v1");
    assert.equal(parsed.turns.length,5);
    assert.ok(parsed.turns.every(t=>t.reply==="Local fixture output"));
  }finally{
    await stopServer();
    await startServer();
  }
});

test("syncTrailerVideos query uses idx_results_test_status instead of scanning results",()=>{
  const database=new DatabaseSync(dbPath,{readOnly:true});
  try{
    const plan=database.prepare(`EXPLAIN QUERY PLAN ${TRAILER_SYNC_QUERY}`).all();
    const details=plan.map(row=>String(row.detail||""));
    assert.ok(
      details.some(line=>/\bSEARCH\s+results\s+USING\s+INDEX\s+idx_results_test_status\b/i.test(line)),
      `expected SEARCH results USING INDEX idx_results_test_status, got: ${details.join(" | ")}`
    );
    assert.ok(
      !details.some(line=>/\bSCAN\s+results\b/i.test(line)),
      `unexpected full table scan in query plan: ${details.join(" | ")}`
    );
  }finally{
    database.close();
  }
});

test("score-only PATCH preserves newer notes saved by another client and ?view=meta omits output blob",async()=>{
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"Two Tab Model",provider:"Test"})});
  const created=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"gorilla-turtle",benchmarkVersion:"v3.0",output:"<html><body>hi</body></html>",score:70,notes:"tab A initial"})});
  assert.ok([200,201].includes(created.response.status));
  const id=created.body.id;

  // Tab B updates notes + score.
  const tabB=await request(`/api/results/${id}?view=score`,{method:"PATCH",body:JSON.stringify({score:75,notes:"tab B fresher notes"})});
  assert.equal(tabB.response.status,200);
  assert.equal(tabB.body.notes,"tab B fresher notes");
  assert.ok(Number(tabB.body.meta_version)>=2,"PATCH should bump meta_version");

  // Tab A fetches lightweight ?view=meta before opening inspector (must carry fresh notes, zero output blob).
  const meta=await request(`/api/results/${id}?view=meta`);
  assert.equal(meta.response.status,200);
  assert.equal(meta.body.notes,"tab B fresher notes");
  assert.equal("output" in meta.body,false);
  assert.equal(meta.body.has_output,true);
  assert.equal(meta.body.meta_version,tabB.body.meta_version);

  // Tab A changes only the score without touching notes -> Tab B's notes must survive.
  const scoreOnly=await request(`/api/results/${id}?view=score`,{method:"PATCH",body:JSON.stringify({score:88})});
  assert.equal(scoreOnly.response.status,200);
  assert.equal(scoreOnly.body.score,"88");
  assert.equal(scoreOnly.body.notes,"tab B fresher notes");
  assert.ok(Number(scoreOnly.body.meta_version)>Number(tabB.body.meta_version));

  // Notes-only PATCH on an already-scored run preserves score atomically and bumps meta_version.
  const notesOnly=await request(`/api/results/${id}?view=score`,{method:"PATCH",body:JSON.stringify({notes:"notes only update"})});
  assert.equal(notesOnly.response.status,200);
  assert.equal(notesOnly.body.score,"88");
  assert.equal(notesOnly.body.notes,"notes only update");
  assert.ok(Number(notesOnly.body.meta_version)>Number(scoreOnly.body.meta_version));

  // Explicit empty string still clears notes intentionally (even notes-only).
  const cleared=await request(`/api/results/${id}?view=score`,{method:"PATCH",body:JSON.stringify({notes:""})});
  assert.equal(cleared.response.status,200);
  assert.equal(cleared.body.score,"88");
  assert.equal(cleared.body.notes,"");

  // Notes-only PATCH on an unscored run must still require a score (400).
  const unscored=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"gorilla-turtle",benchmarkVersion:"v3.0",output:"<html>ok</html>",autoScore:false})});
  assert.ok([200,201].includes(unscored.response.status));
  const unscoredNotes=await request(`/api/results/${unscored.body.id}?view=score`,{method:"PATCH",body:JSON.stringify({notes:"no score yet"})});
  assert.equal(unscoredNotes.response.status,400);

  // Whitespace-only output (e.g., scoreOnly or synced blank row) must report has_output: false.
  const blank=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"gorilla-turtle",benchmarkVersion:"v3.0",output:"   \n\t  ",scoreOnly:true,score:10})});
  assert.ok([200,201].includes(blank.response.status));
  const listed=await request(`/api/results?version=v3.0&modelId=${model.body.id}`);
  const blankRow=listed.body.find(r=>r.id===blank.body.id);
  assert.ok(blankRow);
  assert.equal(blankRow.has_output,false);

  // Verify the COMPLETE production V3 list query uses COVERING INDEX idx_result_index_list on result_index
  // (no output column in table or index) and score-save triggers/indexes never reference results.output.
  const cfg=(await request("/api/config?version=v3.0")).body;
  const v3TestIds=[...(cfg.tests||[]),...(cfg.extraTests||[]),...(cfg.retiredTests||[])].map(t=>t.id);
  assert.ok(v3TestIds.length>=8,`expected full V3 test battery, got ${v3TestIds.length}`);
  const inPlaceholders=v3TestIds.map(()=>"?").join(",");
  const dbCheck=new DatabaseSync(dbPath,{readOnly:true});
  try{
    const plan=dbCheck.prepare(`EXPLAIN QUERY PLAN SELECT id,created,model_id,status,test_id,model,test,score,corr,qual,date,notes,type,correctness,quality,scored,duration_ms,error,finish_reason,usage_json,batch_id,started,completed,benchmark_version,source,run_index,run_total,reasoning_level,output_length,has_output,list_rubric AS rubric_json,row_gen,meta_version,output_version FROM result_index INDEXED BY idx_result_index_list WHERE test_id IN (${inPlaceholders}) AND (instr(benchmark_version,?) OR json_extract(list_rubric,'$.battery')=?) ORDER BY created DESC,id DESC`).all(...v3TestIds,"v3.0","v3.0");
    const details=plan.map(r=>String(r.detail||""));
    assert.ok(details.some(d=>/COVERING INDEX idx_result_index_list/i.test(d)),`expected COVERING INDEX idx_result_index_list, got: ${details.join(" | ")}`);
    const hasCompletedPlan=dbCheck.prepare("EXPLAIN QUERY PLAN SELECT id,test_id,status,scored,score,benchmark_version,created,list_rubric AS rubric_json FROM result_index WHERE model_id=? AND test_id=? ORDER BY created DESC,id DESC").all(model.body.id,"gorilla-turtle");
    const hcDetails=hasCompletedPlan.map(r=>String(r.detail||""));
    assert.ok(hcDetails.some(d=>/COVERING INDEX idx_result_index_model_test/i.test(d)),`expected COVERING INDEX idx_result_index_model_test, got: ${hcDetails.join(" | ")}`);
    const resultIndexes=dbCheck.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name='results' AND sql IS NOT NULL").all();
    assert.equal(resultIndexes.some(ix=>/\boutput\b/i.test(ix.sql)),false,`unexpected output-touching index on results: ${JSON.stringify(resultIndexes)}`);
    const metaTrigger=dbCheck.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='pg_result_index_au_meta'").get();
    assert.ok(metaTrigger && !/\boutput\b/i.test(metaTrigger.sql),`pg_result_index_au_meta must not touch output: ${metaTrigger?.sql}`);
  }finally{
    dbCheck.close();
  }
});

test("Round 9: scoreIfUnscored, row_gen 409, output_version, result_outputs decoupling, Unicode length/ws, sync triggers, tools background mode, and slop-guard", async () => {
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"R9 Guard Model"})});
  assert.ok([200,201].includes(model.response.status));

  // B1: scoreIfUnscored grades an unscored run, never overwrites an already-scored run, while explicit score still updates.
  const u=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"gorilla-turtle",benchmarkVersion:"v3.0",output:"<html>r9</html>",autoScore:false})});
  assert.equal(u.response.status,201);
  assert.ok(Number(u.body.row_gen)>0);
  assert.equal(Number(u.body.meta_version),1);
  assert.equal(Number(u.body.output_version),1);

  // Peer grades it 97 first.
  const peerGrade=await request(`/api/results/${u.body.id}?view=score`,{method:"PATCH",body:JSON.stringify({score:97,expectedRowGen:u.body.row_gen})});
  assert.equal(peerGrade.response.status,200);
  assert.equal(peerGrade.body.score,"97");
  assert.equal(Number(peerGrade.body.output_version),1,"score PATCH must not bump output_version");

  // Unscored client's untouched default slider sends score:0 + scoreIfUnscored:true + notes -> keeps 97, persists notes!
  const notesSafe=await request(`/api/results/${u.body.id}?view=score`,{method:"PATCH",body:JSON.stringify({score:0,scoreIfUnscored:true,notes:"peer safe note",expectedRowGen:u.body.row_gen})});
  assert.equal(notesSafe.response.status,200);
  assert.equal(notesSafe.body.score,"97");
  assert.equal(notesSafe.body.notes,"peer safe note");

  // Explicit score:0 without scoreIfUnscored still updates intentionally.
  const explicitZero=await request(`/api/results/${u.body.id}?view=score`,{method:"PATCH",body:JSON.stringify({score:0,expectedRowGen:u.body.row_gen})});
  assert.equal(explicitZero.response.status,200);
  assert.equal(explicitZero.body.score,"0");

  // On a genuinely unscored run, scoreIfUnscored:true applies the initial score.
  const u2=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"gorilla-turtle",benchmarkVersion:"v3.0",output:"<html>r9-u2</html>",autoScore:false})});
  const firstGrade=await request(`/api/results/${u2.body.id}?view=score`,{method:"PATCH",body:JSON.stringify({score:0,scoreIfUnscored:true,notes:"initial",expectedRowGen:u2.body.row_gen})});
  assert.equal(firstGrade.response.status,200);
  assert.equal(firstGrade.body.score,"0");
  assert.equal(firstGrade.body.scored,1);
  assert.equal(firstGrade.body.notes,"initial");

  // Validation: invalid expectedRowGen rejects with 400.
  for(const bad of [0,-5,1.5,"abc"]){
    const badRes=await request(`/api/results/${u2.body.id}?view=score`,{method:"PATCH",body:JSON.stringify({score:50,expectedRowGen:bad})});
    assert.equal(badRes.response.status,400,`expected 400 for expectedRowGen=${bad}`);
  }

  // B2 + B6 + M1 + N1: result_outputs externalization, delete+ID reuse row_gen bump, output_version bump, Unicode length/ws.
  const emojiOut="hi 😀";
  const em=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"collab-chat",benchmarkVersion:"v3.0",output:emojiOut,autoScore:false})});
  assert.equal(em.response.status,201);
  assert.equal(em.body.output_length,4,"output_length counts Unicode code points (hi 😀 => 4)");
  assert.equal(em.body.has_output,true);
  const emMeta=await request(`/api/results/${em.body.id}?view=meta`);
  assert.equal(emMeta.body.output_length,4);
  assert.equal(emMeta.body.has_output,true);

  const nbsp=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"gorilla-turtle",benchmarkVersion:"v3.0",output:"\u00A0\uFEFF\u2000",scoreOnly:true,score:22})});
  assert.equal(nbsp.response.status,201);
  const nbspMeta=await request(`/api/results/${nbsp.body.id}?view=meta`);
  assert.equal(nbspMeta.body.has_output,false,"JS Unicode whitespace alone must have has_output=false");

  const rw=new DatabaseSync(dbPath);
  try{
    // M1: results.output is NULL at rest, result_outputs stores the blob.
    const inline=rw.prepare("SELECT output FROM results WHERE id=?").get(u.body.id);
    const ext=rw.prepare("SELECT output FROM result_outputs WHERE result_id=?").get(u.body.id);
    assert.equal(inline.output,null,"results.output must be cleared to NULL after insert");
    assert.equal(ext.output,"<html>r9</html>");

    // B6: updating output to identical value does NOT bump output_version; updating to different text DOES bump output_version.
    const beforeOutVer=rw.prepare("SELECT output_version,meta_version FROM result_index WHERE id=?").get(em.body.id);
    rw.prepare("UPDATE results SET output=? WHERE id=?").run(emojiOut,em.body.id);
    const afterSame=rw.prepare("SELECT output_version,meta_version FROM result_index WHERE id=?").get(em.body.id);
    assert.equal(afterSame.output_version,beforeOutVer.output_version,"identical output rewrite must not bump output_version");
    rw.prepare("UPDATE results SET output=? WHERE id=?").run("replacement 😀",em.body.id);
    const afterDiff=rw.prepare("SELECT output_version,meta_version,output_length FROM result_index WHERE id=?").get(em.body.id);
    assert.equal(afterDiff.output_version,beforeOutVer.output_version+1,"changed output must bump output_version");
    assert.equal(afterDiff.output_length,13);
    assert.equal(rw.prepare("SELECT output FROM results WHERE id=?").get(em.body.id).output,null);
    assert.equal(rw.prepare("SELECT output FROM result_outputs WHERE result_id=?").get(em.body.id).output,"replacement 😀");

    // B2: delete + re-insert with the EXACT same id and created timestamp must bump row_gen and reject old expectedRowGen with 409.
    const oldRow=rw.prepare("SELECT r.*, COALESCE(r.output,ro.output,'') AS out_txt, ri.row_gen FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id LEFT JOIN result_index ri ON ri.id=r.id WHERE r.id=?").get(u.body.id);
    rw.prepare("DELETE FROM results WHERE id=?").run(u.body.id);
    assert.equal(rw.prepare("SELECT * FROM result_outputs WHERE result_id=?").get(u.body.id),undefined);
    rw.prepare("INSERT INTO results(id,model,test,test_id,type,output,date,created,model_id,status,score,scored,notes,benchmark_version,source,rubric_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(oldRow.id,oldRow.model,oldRow.test,oldRow.test_id,oldRow.type,"<html>reused</html>",oldRow.date,oldRow.created,oldRow.model_id,"complete","12",1,"new note",oldRow.benchmark_version,"manual","{}");
    const newIdx=rw.prepare("SELECT row_gen,meta_version,output_version FROM result_index WHERE id=?").get(oldRow.id);
    assert.ok(newIdx.row_gen>oldRow.row_gen,`reused id must get higher row_gen (${newIdx.row_gen} > ${oldRow.row_gen})`);
    assert.equal(newIdx.meta_version,1);
    assert.equal(newIdx.output_version,1);

    // Stale PATCH using old row_gen gets 409 and never mutates the replacement row.
    const conflict=await request(`/api/results/${oldRow.id}?view=score`,{method:"PATCH",body:JSON.stringify({score:88,expectedRowGen:oldRow.row_gen})});
    assert.equal(conflict.response.status,409);
    assert.match(conflict.body.error,/deleted and replaced/i);
    const checkReplacement=await request(`/api/results/${oldRow.id}?view=meta`);
    assert.equal(checkReplacement.body.score,"12");
    assert.equal(checkReplacement.body.notes,"new note");

    // Current row_gen PATCH succeeds.
    const okPatch=await request(`/api/results/${oldRow.id}?view=score`,{method:"PATCH",body:JSON.stringify({score:76,expectedRowGen:newIdx.row_gen})});
    assert.equal(okPatch.response.status,200);
    assert.equal(okPatch.body.score,"76");
  }finally{
    rw.close();
  }

  // M6: /api/tools exposes versionsPending boolean and detectTools background mode never duplicates probes.
  const toolsResp=await request("/api/tools");
  assert.equal(toolsResp.response.status,200);
  assert.equal(typeof toolsResp.body.versionsPending,"boolean");
  const { detectTools } = await import("../tool-discovery.mjs");
  const bg=await detectTools({ refresh:true, versions:"background" });
  assert.equal(typeof bg.versionsPending,"boolean");
  assert.equal(typeof bg.blender?.available,"boolean");

  // M5: slop-guard flags alias-qualified/joined full-result-list scans and allows single-row PK + LIMIT 1.
  const { execFileSync } = await import("node:child_process");
  const sgDir=fs.mkdtempSync(path.join(os.tmpdir(),"pg-sg-r9-"));
  try{
    execFileSync("git",["init","-q"],{cwd:sgDir});
    execFileSync("git",["config","user.email","test@example.com"],{cwd:sgDir});
    execFileSync("git",["config","user.name","Test"],{cwd:sgDir});
    fs.writeFileSync(path.join(sgDir,"server.mjs"),"export const ok=1;\n");
    execFileSync("git",["add","server.mjs"],{cwd:sgDir});
    execFileSync("git",["commit","-qm","init"],{cwd:sgDir});
    fs.writeFileSync(path.join(sgDir,"server.mjs"),[
      'const bad1 = db.prepare("SELECT r.* FROM results r ORDER BY r.created DESC").all();',
      'const bad2 = db.prepare("SELECT DISTINCT * FROM results").all();',
      'const bad3 = db.prepare(`SELECT r.*, ro.output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id WHERE ro.output IS NOT NULL`).all();',
      'const ok1 = db.prepare("SELECT r.*, COALESCE(r.output, ro.output, \'\') AS output FROM results r LEFT JOIN result_outputs ro ON ro.result_id=r.id WHERE r.id=?").get(1);',
      'const ok2 = db.prepare("SELECT * FROM results WHERE id=?").get(1);',
      'const ok3 = db.prepare("SELECT * FROM results LIMIT 1").get();'
    ].join("\n")+"\n");
    const sgPath=path.resolve(process.cwd(),"scripts/slop-guard.mjs");
    let sgOut="";
    try{
      execFileSync(process.execPath,[sgPath,"--full"],{cwd:sgDir,encoding:"utf8"});
      assert.fail("slop-guard should have flagged bad1/bad2/bad3");
    }catch(err){
      sgOut=String(err.stdout||"")+String(err.stderr||"");
    }
    const matches=sgOut.match(/\[ERROR\] full-result-list/g)||[];
    assert.equal(matches.length,3,`expected exactly 3 full-result-list flags, got ${matches.length}:\n${sgOut}`);
  }finally{
    fs.rmSync(sgDir,{recursive:true,force:true});
  }
});

test("Round 9: supabase-sync push/pull interoperates with result_outputs externalization without double-bumping sync_clock", async () => {
  const { initSupabaseSync } = await import("../supabase-sync.mjs");
  const syncRoot=fs.mkdtempSync(path.join(os.tmpdir(),"pg-sync-r9-"));
  const syncDbPath=path.join(syncRoot,"sync.db");
  const sdb=new DatabaseSync(syncDbPath);
  const prevUrl=process.env.PG_SUPABASE_URL, prevKey=process.env.PG_SUPABASE_KEY, prevDis=process.env.PG_SUPABASE_SYNC;
  try{
    fs.writeFileSync(path.join(syncRoot,".env.local"),"PG_SUPABASE_URL=https://mock-r9.supabase.co\nPG_SUPABASE_KEY=test-role-key\n",{mode:0o600});
    fs.chmodSync(path.join(syncRoot,".env.local"),0o600);
    process.env.PG_SUPABASE_URL="https://mock-r9.supabase.co";
    process.env.PG_SUPABASE_KEY="test-role-key";
    process.env.PG_SUPABASE_SYNC="1";
    // Mirror production results + result_index + result_outputs schema from dbPath.
    const src=new DatabaseSync(dbPath,{readOnly:true});
    try{
      const tables=src.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name IN ('models','results','result_index','result_index_seq','result_outputs','studio_meta') AND sql IS NOT NULL").all();
      for(const t of tables) sdb.exec(t.sql);
      sdb.exec("INSERT OR IGNORE INTO result_index_seq(k,next_gen) VALUES(1,0)");
      const triggers=src.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'pg_result_index_%'").all();
      for(const t of triggers) sdb.exec(t.sql);
    }finally{
      src.close();
    }

    const pushedPayloads=[];
    let remoteRows=[];
    const mockFetch=async (url, opts={}) => {
      const u=new URL(String(url));
      const method=(opts.method||"GET").toUpperCase();
      if(method==="POST" && u.pathname.endsWith("/mpg_rows")){
        const items=JSON.parse(opts.body||"[]");
        pushedPayloads.push(...items);
        return new Response("[]",{status:200,headers:{"content-type":"application/json"}});
      }
      if(method==="GET" && u.pathname.endsWith("/mpg_rows")){
        const storeFilter=u.searchParams.get("store")||"";
        const store=storeFilter.replace(/^eq\./,"");
        const list=store ? remoteRows.filter(r=>r.store===store) : remoteRows;
        return new Response(JSON.stringify(list),{status:200,headers:{"content-type":"application/json"}});
      }
      return new Response("[]",{status:200,headers:{"content-type":"application/json"}});
    };

    const sync=await initSupabaseSync({ db:sdb, rootDir:syncRoot, instanceId:"r9-test", host:"r9-host", enabled:true, fetchImpl:mockFetch });
    assert.equal(sync.enabled,true);

    // Insert a result with HTML output -> triggers externalize it and mark sync_dirty ONCE.
    // Pre-seed sync_clock above wall clock so pg_sync_results_ai bumps to futureBase+1 exactly;
    // any spurious pg_sync_results_au bump on the internal NULL clear would produce futureBase+2.
    sdb.prepare("INSERT INTO models(id,openrouter_id,display_name,provider,color,source,created) VALUES(1,'m/r9','R9 Sync','manual','#ff6b35','manual',1000)").run();
    const futureBase=Date.now()+60_000;
    sdb.prepare("INSERT OR REPLACE INTO sync_clock(store,id,mtime) VALUES('results','10',?)").run(futureBase);
    sdb.prepare("INSERT INTO results(id,model,test,test_id,type,output,date,created,model_id,status,score,scored,notes,benchmark_version,source,rubric_json) VALUES(10,'R9 Sync','Gorilla','gorilla-turtle','html','<html>BIG_SYNC_HTML</html>','2026-12-29',2000,1,'complete','80',1,'hi','v3.0','manual','{}')").run();
    const clkAfterIns=sdb.prepare("SELECT mtime FROM sync_clock WHERE store='results' AND id='10'").get();
    assert.ok(clkAfterIns,"sync_clock recorded on insert");
    assert.equal(clkAfterIns.mtime,futureBase+1,"pg_sync_results_au must not spuriously re-bump sync_clock on internal output NULL clear");
    assert.equal(sdb.prepare("SELECT output FROM results WHERE id=10").get().output,null);
    assert.equal(sdb.prepare("SELECT output FROM result_outputs WHERE result_id=10").get().output,"<html>BIG_SYNC_HTML</html>");

    // Push must include full externalized HTML (not null!).
    await sync.push();
    const pushedResult=pushedPayloads.find(p=>p.store==="results" && p.id==="10");
    assert.ok(pushedResult,"result 10 pushed");
    assert.equal(pushedResult.data.output,"<html>BIG_SYNC_HTML</html>","pushed data must contain full externalized HTML");

    // Pull a remote update changing ONLY score (same HTML) -> output_version must NOT bump; then pull new HTML -> output_version DOES bump!
    const verBefore=sdb.prepare("SELECT row_gen,meta_version,output_version FROM result_index WHERE id=10").get();
    const t1=new Date(Date.now()+60_000).toISOString();
    remoteRows=[{
      store:"results", id:"10", updated_at:t1, synced_at:t1,
      data:{ ...pushedResult.data, score:"95", output:"<html>BIG_SYNC_HTML</html>" }
    }];
    await sync.pull();
    const verAfterScore=sdb.prepare("SELECT row_gen,meta_version,output_version,score FROM result_index WHERE id=10").get();
    assert.equal(verAfterScore.score,"95");
    assert.equal(verAfterScore.output_version,verBefore.output_version,"remote score-only update with identical HTML must not bump output_version");
    assert.equal(sdb.prepare("SELECT output FROM results WHERE id=10").get().output,null);

    const t2=new Date(Date.now()+120_000).toISOString();
    remoteRows=[{
      store:"results", id:"10", updated_at:t2, synced_at:t2,
      data:{ ...pushedResult.data, score:"95", output:"<html>REMOTE_NEW_HTML</html>" }
    }];
    await sync.pull();
    const verAfterHtml=sdb.prepare("SELECT output_version FROM result_index WHERE id=10").get();
    assert.equal(verAfterHtml.output_version,verBefore.output_version+1,"remote HTML change must bump output_version");
    assert.equal(sdb.prepare("SELECT output FROM result_outputs WHERE result_id=10").get().output,"<html>REMOTE_NEW_HTML</html>");
    assert.equal(sdb.prepare("SELECT output FROM results WHERE id=10").get().output,null);
  }finally{
    sdb.close();
    if(prevUrl===undefined) delete process.env.PG_SUPABASE_URL; else process.env.PG_SUPABASE_URL=prevUrl;
    if(prevKey===undefined) delete process.env.PG_SUPABASE_KEY; else process.env.PG_SUPABASE_KEY=prevKey;
    if(prevDis===undefined) delete process.env.PG_SUPABASE_SYNC; else process.env.PG_SUPABASE_SYNC=prevDis;
    fs.rmSync(syncRoot,{recursive:true,force:true});
  }
});

