import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { BENCHMARK_VERSION, ONESHOT_SYSTEM_PROMPT, TEST_BY_ID, AGENT_SYSTEM_PROMPT, AGENT_TOOL_SCHEMA, buildPromptBlueprint } from "../benchmark-config.mjs";

const tempDir=fs.mkdtempSync(path.join(os.tmpdir(),"model-proving-ground-"));
const dbPath=path.join(tempDir,"test-results.db");
const port=18877+Math.floor(Math.random()*500);
const lmPort=19377+Math.floor(Math.random()*500);
let server;
let lmServer;
let localAuthHeader;
const lmCallCounts=new Map();
const lmMaxTokensByCall=[];
const openScadAvailable=(()=>{
  const configured=process.env.OPENSCAD_PATH?.trim();
  if(configured&&fs.existsSync(configured))return true;
  const candidates=process.platform==="win32"?[
    path.join(process.env.ProgramFiles||"C:\\Program Files","OpenSCAD","openscad.exe"),
    path.join(process.env["ProgramFiles(x86)"]||"C:\\Program Files (x86)","OpenSCAD","openscad.exe")
  ]:process.platform==="darwin"?["/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD"]:[];
  if(candidates.some(candidate=>fs.existsSync(candidate)))return true;
  return spawnSync(process.platform==="win32"?"where":"which",[process.platform==="win32"?"openscad.exe":"openscad"],{stdio:"ignore"}).status===0;
})();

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
    env:{...process.env,PG_PORT:String(port),PG_DB_PATH:dbPath,PG_NO_OPEN:"1",PG_PAUSE_QUEUE:pauseQueue?"1":"0",PG_LM_STUDIO_URL:`http://127.0.0.1:${lmPort}/v1`,OPENROUTER_API_KEY:"sk-or-test-local",PG_PROVIDER_RETRY_MS:"40",PG_PROVIDER_RETRIES:"2",...extraEnv},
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
        {id:"local/reasoner-budget",object:"model",owned_by:"lm-studio"},
        {id:"local/reasoner-content-in-reasoning",object:"model",owned_by:"lm-studio"},
        {id:"local/truncated-html",object:"model",owned_by:"lm-studio"},
        {id:"local/resume-fragment",object:"model",owned_by:"lm-studio"},
        {id:"local/provider-flaky",object:"model",owned_by:"lm-studio"},
        {id:"local/provider-partial",object:"model",owned_by:"lm-studio"},
        {id:"local/video-repair",object:"model",owned_by:"lm-studio"},
        {id:"local/video-cancel",object:"model",owned_by:"lm-studio"},
        {id:"local/provider-dead",object:"model",owned_by:"lm-studio"},
        {id:"local/provider-auto-retry",object:"model",owned_by:"lm-studio"},
        {id:"local/provider-slow",object:"model",owned_by:"lm-studio"}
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
        // Provider-failure fixtures must set status before the SSE 200 path.
        if(model==="local/provider-flaky"){
          if(call===1){
            res.writeHead(500,{"Content-Type":"application/json"});
            res.end(JSON.stringify({error:{message:"Internal Server Error"}}));
            return;
          }
          if(call===2){
            res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
            res.write(`data: ${JSON.stringify({error:{message:"terminated"}})}\n\n`);
            res.end();
            return;
          }
          res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
          const html="<!DOCTYPE html><html><body><h1>halo recovered</h1><script>console.log('ok')</script></body></html>";
          res.write(`data: ${JSON.stringify({choices:[{delta:{content:html}}]})}\n\n`);
          res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:3,completion_tokens:9,total_tokens:12}})}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        if(model==="local/provider-partial"){
          res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
          if(call===1){
            const partial="<!DOCTYPE html><html><body><h1>paid partial survives</h1><script>"+"/* streamed */".repeat(50);
            res.write(`data: ${JSON.stringify({choices:[{delta:{content:partial}}]})}\n\n`);
            res.write('data: {"choices":['); // deliberately truncated SSE/JSON tail
            setTimeout(()=>res.destroy(),10);
            return;
          }
          res.write(`data: ${JSON.stringify({choices:[{delta:{content:"console.log('continued')</script></body></html>"}}]})}\n\n`);
          res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:3,completion_tokens:4,total_tokens:7}})}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        if(model==="local/video-cancel"){
          res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
          const content=`<!DOCTYPE html><html><body><div>WASD move · Space evade · Q potion · 1 2 skills · ${Date.now()}</div><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script><script>const bad={x:-3.2,2.4};</script></body></html>`;
          res.write(`data: ${JSON.stringify({choices:[{delta:{content}}]})}\n\n`);
          res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"stop"}]})}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        if(model==="local/video-repair"){
          res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
          const content=call===1
            ?`<!DOCTYPE html><html><body><div>WASD move · Space evade · Q potion · 1 2 skills</div><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script><script>const bad={x:-3.2,2.4};</script></body></html>`
            :`<!DOCTYPE html><html><body style="margin:0;background:#392820;color:white"><div>WASD move · LMB attack · Space evade · Q potion · 1 2 skills</div><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script><script>const scene=new THREE.Scene();scene.background=new THREE.Color(0x392820);const camera=new THREE.PerspectiveCamera(60,innerWidth/innerHeight,.1,100);camera.position.z=8;const renderer=new THREE.WebGLRenderer();renderer.setSize(innerWidth,innerHeight);document.body.appendChild(renderer.domElement);scene.add(new THREE.Mesh(new THREE.BoxGeometry(3,3,3),new THREE.MeshBasicMaterial({color:0xff7733})));addEventListener('keydown',()=>{});addEventListener('click',()=>{});function frame(){requestAnimationFrame(frame);renderer.render(scene,camera)}frame();</script></body></html>`;
          res.write(`data: ${JSON.stringify({choices:[{delta:{content}}]})}\n\n`);
          res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:4,completion_tokens:10,total_tokens:14}})}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        if(model==="local/provider-dead"){
          res.writeHead(500,{"Content-Type":"application/json"});
          res.end(JSON.stringify({error:{message:"Internal Server Error"}}));
          return;
        }
        if(model==="local/provider-auto-retry"){
          // Calls 1-3 die hard (exhaust request-level retries => whole-test failure).
          // Call 4 recovers: only the whole-test auto-retry layer can reach it.
          if(call<=3){
            res.writeHead(503,{"Content-Type":"application/json"});
            res.end(JSON.stringify({error:{message:"service overloaded"}}));
            return;
          }
          res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
          const autoHtml="<!DOCTYPE html><html><body><h1>auto retry saved the run</h1><script>console.log('ok')</script></body></html>";
          res.write(`data: ${JSON.stringify({choices:[{delta:{content:autoHtml}}]})}\n\n`);
          res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:3,completion_tokens:9,total_tokens:12}})}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        if(model==="local/provider-slow"){
          // Fixed 2.5s latency per call proves parallel execution inside one job:
          // two tests overlap (wall < sum) only when the runner fans them out.
          setTimeout(()=>{
            res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
            const slowHtml="<!DOCTYPE html><html><body><h1>slow but parallel</h1><script>console.log('ok')</script></body></html>";
            res.write(`data: ${JSON.stringify({choices:[{delta:{content:slowHtml}}]})}\n\n`);
            res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:3,completion_tokens:9,total_tokens:12}})}\n\n`);
            res.end("data: [DONE]\n\n");
          },2500);
          return;
        }
        res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
        if(model==="local/reasoner-budget"&&call===1){
          // First attempt: burn the whole budget on reasoning and emit no content.
          res.write(`data: ${JSON.stringify({choices:[{delta:{reasoning:"thinking ".repeat(20)}}]})}\n\n`);
          res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"length"}],usage:{prompt_tokens:10,completion_tokens:body.max_tokens||1800,total_tokens:(body.max_tokens||1800)+10,completion_tokens_details:{reasoning_tokens:body.max_tokens||1800}}})}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        if(model==="local/reasoner-content-in-reasoning"){
          // Some models put the whole deliverable in the reasoning channel and leave content empty.
          res.write(`data: ${JSON.stringify({choices:[{delta:{reasoning:"Planning the stand...\n```openscad\ncube([20,20,20]);\n```\n"}}]})}\n\n`);
          res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:4,completion_tokens:12,total_tokens:16}})}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        if(model==="local/resume-fragment"){
          // First call: truncated mid-file. Second call: a long (>800 char) resume that
          // starts mid-file and ends </html> — the Fable failure shape. The stitcher
          // must keep the paid prefix, not treat the resume as a full restart.
          if(call===1){
            const partial="<!DOCTYPE html><html><head><title>slice</title></head><body><h1>partial";
            res.write("data: " + JSON.stringify({choices:[{delta:{content:partial}}]}) + "\n\n");
            res.write("data: " + JSON.stringify({choices:[{delta:{},finish_reason:"length"}],usage:{prompt_tokens:5,completion_tokens:40,total_tokens:45}}) + "\n\n");
            res.end("data: [DONE]\n\n");
            return;
          }
          // Resume repeats the cut context (as the nudge's last-1200-chars elicits),
          // so the overlap stitch can join it cleanly to the truncated head.
          const resume="</head><body><h1>partial"+" keep going ".repeat(120)+"</h1><script>console.log('done')</script></body></html>";
          res.write("data: " + JSON.stringify({choices:[{delta:{content:resume}}]}) + "\n\n");
          res.write("data: " + JSON.stringify({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:8,completion_tokens:900,total_tokens:908}}) + "\n\n");
          res.end("data: [DONE]\n\n");
          return;
        }
        if(model==="local/truncated-html"){
          // First call: truncated mid-file. Second call: only the remainder.
          if(call===1){
            const partial="<!DOCTYPE html><html><head><title>slice</title></head><body><h1>partial";
            res.write("data: " + JSON.stringify({choices:[{delta:{content:partial}}]}) + "\n\n");
            res.write("data: " + JSON.stringify({choices:[{delta:{},finish_reason:"length"}],usage:{prompt_tokens:5,completion_tokens:40,total_tokens:45}}) + "\n\n");
            res.end("data: [DONE]\n\n");
            return;
          }
          const rest="</h1><script>console.log('done')</script></body></html>";
          res.write("data: " + JSON.stringify({choices:[{delta:{content:rest}}]}) + "\n\n");
          res.write("data: " + JSON.stringify({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:8,completion_tokens:20,total_tokens:28}}) + "\n\n");
          res.end("data: [DONE]\n\n");
          return;
        }
        const content=model==="local/reasoner-budget"?"Recovered answer after reasoning budget retry":"Local fixture output";
        res.write(`data: ${JSON.stringify({choices:[{delta:{content}}]})}\n\n`);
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

test("health and public config expose the seven-test V3 battery",async()=>{
  const health=await request("/api/health");
  assert.equal(health.response.status,200);
  assert.equal(health.body.keyConfigured,true);
  assert.equal(health.body.version,BENCHMARK_VERSION);
  const config=await request("/api/config");
  assert.deepEqual(config.body.tests.map(item=>item.id),["elden-ring","cybertruck","banana-drama","comic-studio","site-remake","nba-2k","pengi-trailer"]);
  assert.ok(config.body.tests.every(item=>item.tier==="oneshot"&&item.weight===1));
  assert.deepEqual(config.body.carryForward,[]);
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
  const {response,body}=await request("/api/tests/prompts");
  assert.equal(response.status,200);
  // Every test has a blueprint.
  for(const id of Object.keys(TEST_BY_ID)) assert.equal(typeof body.tests[id],"object",`${id} blueprint missing`);
  // Simple tests: one user message whose content is the literal prompt, no system, no tools.
  const halo=body.tests["halo"];
  assert.equal(halo.kind,"simple");
  assert.deepEqual(halo.messages,[{role:"user",content:TEST_BY_ID["halo"].prompt}]);
  assert.equal(halo.system,null);
  assert.equal(halo.tools.length,0);
  // Agent tests: system + user seed, tools, and params matching the runner exactly.
  const fakeBug=body.tests["fake-bug"];
  assert.equal(fakeBug.kind,"agent");
  assert.equal(fakeBug.system,AGENT_SYSTEM_PROMPT);
  assert.deepEqual(fakeBug.tools,AGENT_TOOL_SCHEMA.filter(tool=>tool.function.name!=="run_code"));
  assert.deepEqual(fakeBug.messages,[{role:"system",content:AGENT_SYSTEM_PROMPT},{role:"user",content:TEST_BY_ID["fake-bug"].agentPrompt}]);
  assert.equal(fakeBug.params.tool_choice,"auto");
  assert.equal(fakeBug.params.temperature,0);
  // run_code exists only for the data tooling task.
  const datatool=body.tests["datatool"];
  assert.equal(datatool.kind,"agent");
  assert.deepEqual(datatool.tools,AGENT_TOOL_SCHEMA);
  assert.ok(datatool.tools.some(tool=>tool.function.name==="run_code"));
});

test("buildPromptBlueprint is the single source of truth shared with the runner",()=>{
  // The server endpoint and agent-runner.mjs both derive from this function /
  // these constants, so the studio can never drift from what the model receives.
  for(const id of Object.keys(TEST_BY_ID)){
    const blueprint=buildPromptBlueprint(id);
    const test=TEST_BY_ID[id];
    if(test.tier==="agent"){
      assert.equal(blueprint.system,AGENT_SYSTEM_PROMPT);
      // run_code only ships for the data tooling task; other agent tasks never see it.
      const expectedTools=test.id==="datatool"?AGENT_TOOL_SCHEMA:AGENT_TOOL_SCHEMA.filter(tool=>tool.function.name!=="run_code");
      assert.deepEqual(blueprint.tools,expectedTools);
      assert.deepEqual(blueprint.messages[0],{role:"system",content:AGENT_SYSTEM_PROMPT});
      assert.deepEqual(blueprint.messages[1],{role:"user",content:test.agentPrompt});
    }else if(test.tier==="oneshot"){
      assert.equal(blueprint.system,ONESHOT_SYSTEM_PROMPT);
      assert.ok(blueprint.messages[1].content.startsWith(test.prompt));
    }else{
      assert.equal(blueprint.system,null);
      assert.deepEqual(blueprint.messages,[{role:"user",content:test.prompt}]);
    }
  }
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
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Skepticism Audit","2026-07-09","agent-log","agent output",now,"fake-bug",model.id,"complete",56,0,JSON.stringify({agent:{correct:12,total:15,tp:6,tn:6,fp:1,fn:1}}));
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
});

test("HTML artifacts can be opened as a full-tab browser player",async()=>{
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="example/cheap-model");
  const database=new DatabaseSync(dbPath);
  const info=database.prepare(`INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Halo Arena","2026-07-10","html","```html\n<!DOCTYPE html><html><head><title>slice</title></head><body><h1>play me</h1><script src=\"https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js\"></script></body></html>\n```",Date.now(),"halo",model.id,"complete",0);
  const diablo=database.prepare(`INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Diablo Arena","2026-07-10","html",`<!DOCTYPE html><html><head><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script></head><body><script>const bad=0x插;const p={x:-3.2,2.4,pack:3};x.material.emissive.getHex();</script></body></html>`,Date.now(),"diablo",model.id,"complete",0);
  const drone=database.prepare(`INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored,rubric_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Fifth Avenue Drone","2026-07-10","html",`<!DOCTYPE html><html><head><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script></head><body><canvas></canvas><script>const m={emissive:0x664republic:0};g.add(b,c);g.add(b,cb);</script></body></html>`,Date.now(),"drone-nyc",model.id,"complete",0,JSON.stringify({artifactPreflight:{ok:true}}));
  const haloGate=database.prepare(`INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Halo Arena","2026-07-10","html",`<!DOCTYPE html><html><head><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script></head><body><div id="ovlPause"></div><script>function boot(){ "use strict";ovlPause.addEventListener('click',function(){});var ovlPause=document.getElementById('ovlPause');}if(window.THREE)boot();</script></body></html>`,Date.now(),"halo",model.id,"complete",0);
  const blocked=database.prepare(`INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Penguin Meltdown","2026-07-10","text","svg",Date.now(),"penguinsvg",model.id,"complete",0);
  database.close();
  const play=await fetch(`http://127.0.0.1:${port}/api/results/${info.lastInsertRowid}/play`);
  const html=await play.text();
  assert.equal(play.status,200,html);
  assert.match(play.headers.get("content-type")||"",/text\/html/i);
  assert.match(play.headers.get("content-security-policy")||"",/frame-src/);
  assert.match(play.headers.get("content-security-policy")||"",/three@0\.160\.0\/build\/three\.min\.js/);
  assert.match(play.headers.get("content-security-policy")||"",/connect-src \*/);
  assert.doesNotMatch(play.headers.get("content-security-policy")||"",/connect-src 'none'/);
  const playInner=html.match(/srcdoc="([\s\S]*?)"/)?.[1]||"";
  const playDecoded=playInner.replace(/&quot;/g,'"').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
  assert.match(playDecoded,/connect-src 'none'/);
  assert.match(playDecoded,/three@0\.160\.0\/build\/three\.min\.js/);
  assert.match(html,/sandbox="allow-scripts allow-pointer-lock"/);
  assert.doesNotMatch(html,/allow-same-origin/);
  assert.match(html,/play me/);
  assert.match(html,/cdn\.jsdelivr\.net/);
  assert.match(html,/Playing generated artifact|__pg_play_banner/);
  assert.match(html,/__pg_three_assign/);
  const diabloPlay=await fetch(`http://127.0.0.1:${port}/api/results/${diablo.lastInsertRowid}/play`);
  const diabloHtml=await diabloPlay.text();
  assert.equal(diabloPlay.status,200,diabloHtml);
  assert.match(diabloHtml,/const bad=0x000000/);
  assert.match(diabloHtml,/x:-3\.2,z:2\.4,pack:3/);
  assert.match(diabloHtml,/\(x\.material\.emissive\|\|x\.material\.color\)\.getHex/);
  assert.doesNotMatch(diabloHtml,/__pgEm/);
  assert.match(diabloHtml,/PLAYBACK GUIDE · PROMPT CONTROLS/);
  const dronePlay=await fetch(`http://127.0.0.1:${port}/api/results/${drone.lastInsertRowid}/play`);
  const droneHtml=await dronePlay.text();
  assert.equal(dronePlay.status,200,droneHtml);
  assert.match(droneHtml,/__pg_drone_speed/);
  assert.match(droneHtml,/__pgSafe/);
  assert.match(droneHtml,/emissive:0x000000/);
  assert.match(droneHtml,/g\.add\(b,cb\)/);
  assert.match(droneHtml,/PLAYBACK 1×/);
  assert.match(droneHtml,/Shift boost/);
  const haloGatePlay=await fetch(`http://127.0.0.1:${port}/api/results/${haloGate.lastInsertRowid}/play`);
  const haloGateHtml=await haloGatePlay.text();
  assert.equal(haloGatePlay.status,200,haloGateHtml);
  const inner=haloGateHtml.match(/srcdoc="([\s\S]*?)"/)?.[1]||haloGateHtml;
  const decoded=inner.replace(/&quot;/g,'"').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
  const bootAt=decoded.search(/function\s+boot\s*\(/);
  const declAt=decoded.indexOf("var ovlPause=document.getElementById('ovlPause')");
  const useAt=decoded.indexOf("ovlPause.addEventListener");
  assert.ok(bootAt>=0&&declAt>bootAt&&declAt<useAt,`expected overlay lookup hoisted before first use; boot=${bootAt} decl=${declAt} use=${useAt}`);
  const wrong=await fetch(`http://127.0.0.1:${port}/api/results/${blocked.lastInsertRowid}/play`);
  assert.equal(wrong.status,400);
});

test("Printable Object results export as Bambu Studio-ready STL",{skip:!openScadAvailable},async()=>{
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="example/cheap-model");
  const database=new DatabaseSync(dbPath);
  const info=database.prepare(`INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Printable Object","2026-07-10","openscad","```openscad\ncube([20,20,20]);\n```",Date.now(),"print3d",model.id,"complete",0);
  database.close();
  const response=await fetch(`http://127.0.0.1:${port}/api/results/${info.lastInsertRowid}/stl`);
  const body=await response.arrayBuffer();
  assert.equal(response.status,200,Buffer.from(body).toString("utf8"));
  assert.equal(response.headers.get("content-type"),"model/stl");
  assert.match(response.headers.get("content-disposition")||"",/\.stl/i);
  assert.ok(body.byteLength>84);

  const blockedDatabase=new DatabaseSync(dbPath);
  const blocked=blockedDatabase.prepare(`INSERT INTO results(model,test,date,type,output,created,test_id,model_id,status,scored)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run("Cheap Model 2","Printable Object","bad\r\nname","openscad",'import/**/("C:/private.stl");',Date.now(),"print3d",model.id,"complete",0);
  blockedDatabase.close();
  const blockedResponse=await fetch(`http://127.0.0.1:${port}/api/results/${blocked.lastInsertRowid}/stl`);
  assert.equal(blockedResponse.status,400);
  assert.match((await blockedResponse.json()).error,/file operation is blocked/i);

  const wrongType=await fetch(`http://127.0.0.1:${port}/api/results/1/stl`);
  assert.equal(wrongType.status,400);
});

test("paused peers mirror live job updates without claiming or requeueing work",async()=>{
  const localModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/qwen-test",displayName:"Local Qwen Test"})});
  assert.ok([200,201].includes(localModel.response.status));
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/qwen-test");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["penguinsvg"]})});
  assert.equal(created.response.status,202);
  assert.equal(created.body.status,"queued");
  const jobId=created.body.id,resultId=created.body.items[0].resultId;
  const sentinel=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["penguinsvg"]})});
  assert.equal(sentinel.response.status,202);
  const sentinelId=sentinel.body.id;
  const providerCalls=lmCallCounts.get("local/qwen-test")||0;
  await stopServer();
  let database=new DatabaseSync(dbPath);
  const started=Date.now();
  database.prepare("UPDATE jobs SET status='running',started=?,current_json=? WHERE id=?").run(started,JSON.stringify({testId:"penguinsvg",phase:"agent loop"}),jobId);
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

test("unpaused restarts reconcile interrupted work and keep it cancellable",async()=>{
  if(!server)await startServer();
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/provider-slow",displayName:"Local Provider Slow"})});
  assert.ok([200,201].includes(createdModel.response.status));
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/provider-slow");
  const blocker=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["halo"]})});
  const target=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["penguinsvg"]})});
  assert.equal(blocker.response.status,202);
  assert.equal(target.response.status,202);
  const blockerId=blocker.body.id,targetId=target.body.id,targetResultId=target.body.items[0].resultId;
  await stopServer();
  const database=new DatabaseSync(dbPath);
  const started=Date.now();
  database.prepare("UPDATE jobs SET created=? WHERE id=?").run(started-60000,blockerId);
  database.prepare("UPDATE jobs SET status='running',started=?,current_json=? WHERE id=?").run(started,JSON.stringify({testId:"penguinsvg",phase:"agent loop"}),targetId);
  database.prepare("UPDATE job_items SET status='running',started=? WHERE job_id=?").run(started,targetId);
  database.prepare("UPDATE results SET status='running',started=? WHERE id=?").run(started,targetResultId);
  database.close();
  await startServer({pauseQueue:false,env:{PG_JOB_CONCURRENCY:"1"}});
  let blockerState=await request(`/api/jobs/${blockerId}`);
  const runDeadline=Date.now()+5000;
  while(Date.now()<runDeadline&&blockerState.body.status!=="running"){
    await new Promise(resolve=>setTimeout(resolve,50));
    blockerState=await request(`/api/jobs/${blockerId}`);
  }
  assert.equal(blockerState.body.status,"running",JSON.stringify({current:blockerState.body.current,error:blockerState.body.error,items:blockerState.body.items}));
  const recovered=await request(`/api/jobs/${targetId}`);
  assert.equal(recovered.body.status,"queued");
  assert.equal(recovered.body.items[0].status,"queued");
  assert.equal((await request(`/api/results/${targetResultId}`)).body.status,"queued");
  const cancelled=await request(`/api/jobs/${targetId}/cancel`,{method:"POST",body:"{}"});
  assert.equal(cancelled.body.status,"cancelled");
  assert.equal(cancelled.body.items[0].status,"cancelled");
  assert.equal((await request(`/api/results/${targetResultId}`)).body.status,"cancelled");
  await request(`/api/jobs/${blockerId}/cancel`,{method:"POST",body:"{}"});
  const cancelDeadline=Date.now()+8000;
  while(Date.now()<cancelDeadline&&blockerState.body.status!=="cancelled"){
    await new Promise(resolve=>setTimeout(resolve,50));
    blockerState=await request(`/api/jobs/${blockerId}`);
  }
  assert.equal(blockerState.body.status,"cancelled");
});

test("local benchmark jobs route to the LM Studio-compatible endpoint",async()=>{
  const model=(await request("/api/models")).body.find(item=>item.source==="lm-studio"&&item.openrouter_id==="local/qwen-test");
  await stopServer();
  await startServer({pauseQueue:false});
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["penguinsvg"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+5000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error||"local job did not complete");
  const result=await request(`/api/results/${job.items[0].resultId}`);
  assert.equal(result.body.output,"Local fixture output");
  assert.equal(result.body.usage.total_tokens,5);
  assert.equal(localAuthHeader,undefined);
});

test("truncated HTML builds get one automatic continuation pass",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/truncated-html",displayName:"Local Truncated HTML"})});
  assert.ok([200,201].includes(createdModel.response.status));
  await stopServer();
  lmCallCounts.clear();
  lmMaxTokensByCall.length=0;
  await startServer({pauseQueue:false});
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/truncated-html");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["halo"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+8000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request("/api/jobs/"+job.id)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error||"truncated continuation job did not complete");
  const result=await request("/api/results/"+job.items[0].resultId);
  assert.match(result.body.output,/<\/html>/i);
  assert.match(result.body.output,/console\.log\('done'\)/);
  assert.equal(result.body.rubric.continuedFromTruncation,true);
  assert.equal(lmCallCounts.get("local/truncated-html"),2);
});

test("a long mid-file resume is stitched onto the prefix, never kept alone",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/resume-fragment",displayName:"Local Resume Fragment"})});
  assert.ok([200,201].includes(createdModel.response.status));
  await stopServer();
  lmCallCounts.clear();
  await startServer({pauseQueue:false});
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/resume-fragment");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["halo"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+8000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request("/api/jobs/"+job.id)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error||"resume fragment job did not complete");
  const result=await request("/api/results/"+job.items[0].resultId);
  const output=result.body.output;
  // The paid prefix must survive: exactly one document start, head still present.
  assert.match(output,/^<!DOCTYPE html>/i);
  assert.equal((output.match(/<!DOCTYPE/gi)||[]).length,1);
  assert.equal((output.match(/<html/gi)||[]).length,1);
  assert.match(output,/<title>slice<\/title>/);
  assert.match(output,/<\/html>$/);
  // Clean overlap join: the head tail is not duplicated and no stray boundary junk.
  assert.match(output,/slice<\/title><\/head><body><h1>partial keep going/);
  assert.equal((output.match(/<h1>/g)||[]).length,1);
  assert.doesNotMatch(output,/partial\s+></);
  assert.match(output,/console\.log\('done'\)/);
  assert.equal(result.body.rubric.continuedFromTruncation,true);
  assert.equal(lmCallCounts.get("local/resume-fragment"),2);
});

test("simple tests salvage a deliverable from the reasoning channel when content is empty",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/reasoner-content-in-reasoning",displayName:"Local Reasoner Content Channel"})});
  assert.ok([200,201].includes(createdModel.response.status));
  await stopServer();
  lmCallCounts.clear();
  lmMaxTokensByCall.length=0;
  await startServer({pauseQueue:false});
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/reasoner-content-in-reasoning");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["print3d"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+8000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error||"reasoning-channel salvage job did not complete");
  const result=await request(`/api/results/${job.items[0].resultId}`);
  assert.match(result.body.output,/cube\(\[20,\s*20,\s*20\]\)/);
  assert.equal(result.body.rubric.salvagedFromReasoning,true);
  assert.equal(lmCallCounts.get("local/reasoner-content-in-reasoning"),1);
});

test("simple tests auto-retry when reasoning burns the whole token budget",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/reasoner-budget",displayName:"Local Reasoner Budget"})});
  assert.ok([200,201].includes(createdModel.response.status));
  await stopServer();
  lmCallCounts.clear();
  lmMaxTokensByCall.length=0;
  await startServer({pauseQueue:false});
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/reasoner-budget");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["penguinsvg"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+8000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error||"reasoner retry job did not complete");
  const result=await request(`/api/results/${job.items[0].resultId}`);
  assert.equal(result.body.output,"Recovered answer after reasoning budget retry");
  assert.equal(result.body.rubric.attempts,2);
  assert.equal(lmCallCounts.get("local/reasoner-budget"),2);
  const reasonerCalls=lmMaxTokensByCall.filter(entry=>entry.model==="local/reasoner-budget");
  assert.equal(reasonerCalls.length,2);
  assert.ok(reasonerCalls[1].max_tokens>reasonerCalls[0].max_tokens,`expected expanded budget, got ${JSON.stringify(reasonerCalls)}`);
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
  const queued=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[created.body.id],testIds:["halo"]})});
  assert.equal(queued.response.status,400);
  assert.match(queued.body.error,/manual/i);
});

test("POST /api/results documents a manual result that flows through scoring",async()=>{
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"Manual Build Model",provider:"Manual"})});
  const created=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"halo",output:"<!DOCTYPE html><html><body><h1>manual halo</h1></body></html>",cost:0.42,durationMs:38000,notes:"Ran through my own CLI"})});
  assert.equal(created.response.status,201);
  assert.equal(created.body.status,"complete");
  assert.equal(created.body.scored,0);
  assert.equal(created.body.source,"manual");
  assert.equal(created.body.type,"html");
  assert.equal(created.body.model_id,model.body.id);
  assert.equal(created.body.test_id,"halo");
  assert.equal(created.body.usage.cost,0.42);
  assert.equal(created.body.duration_ms,38000);
  assert.ok(created.body.has_output);
  // It appears in the results list and can be scored via the existing rubric endpoint.
  const listed=await request("/api/results");
  assert.ok(listed.body.some(row=>row.id===created.body.id&&row.source==="manual"));
  const scored=await request(`/api/results/${created.body.id}`,{method:"PATCH",body:JSON.stringify({correctness:60,quality:25,rubric:{checked:[0,1,2]}})});
  assert.equal(scored.body.score,"85");
  assert.equal(scored.body.scored,1);
});

test("POST /api/results rejects missing model/test or empty output",async()=>{
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"Manual Reject Model"})});
  const badTest=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"nope",output:"x"})});
  assert.equal(badTest.response.status,400);
  const badOutput=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"halo",output:"   "})});
  assert.equal(badOutput.response.status,400);
  assert.match(badOutput.body.error,/paste/i);
  const badModel=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:999999,testId:"halo",output:"x"})});
  assert.equal(badModel.response.status,404);
});

test("POST /api/results stores agent-test manual results with a provided correctness",async()=>{
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"manual",displayName:"Manual Agent Model"})});
  const created=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"fake-bug",output:"agent transcript log",correctness:48})});
  assert.equal(created.response.status,201);
  assert.equal(created.body.type,"agent-log");
  assert.equal(created.body.source,"manual");
  assert.equal(created.body.correctness,48);
});

test("jobs queue one run per test even if a client asks for buildRuns:3; season catch-up queues only missing tests",async()=>{
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"openrouter",modelId:"test/multirun-model",displayName:"MultiRun"})});
  const job=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.body.id],testIds:["halo"],buildRuns:3})});
  assert.equal(job.body.total,1);
  let database=new DatabaseSync(dbPath);
  const rows=database.prepare("SELECT run_index,run_total FROM results WHERE batch_id=? ORDER BY run_index").all(job.body.id);
  const priorCount=Number(database.prepare("SELECT COUNT(*) count FROM results WHERE model_id=? AND test_id='halo'").get(model.body.id).count);
  database.close();
  assert.equal(rows.length,1);
  assert.deepEqual(rows.map(row=>row.run_index),[1]);
  assert.equal(rows[0].run_total,1);
  // Catch-up queues only the requested season-3 test. Existing Halo rows remain untouched.
  const catchupJob=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.body.id],testIds:["fake-bug"]})});
  assert.equal(catchupJob.body.total,1);
  assert.equal(catchupJob.body.items[0].testId,"fake-bug");
  database=new DatabaseSync(dbPath);
  assert.equal(Number(database.prepare("SELECT COUNT(*) count FROM results WHERE model_id=? AND test_id='halo'").get(model.body.id).count),priorCount);
  assert.equal(Number(database.prepare("SELECT COUNT(*) count FROM results WHERE model_id=? AND test_id='fake-bug'").get(model.body.id).count),1);
  database.close();
  const agentJob=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.body.id],testIds:["datatool"],buildRuns:3})});
  assert.equal(agentJob.body.total,1);
});

test("config exposes holdout=null when no private season is active",async()=>{
  const config=await request("/api/config");
  assert.equal(config.body.holdout,null);
  const health=await request("/api/health");
  assert.equal(health.body.holdout,null);
});

test("video builds are browser-smoked and auto-repaired before completion",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/video-repair",displayName:"Local Video Repair"})});
  assert.ok([200,201].includes(createdModel.response.status));
  await stopServer();
  lmCallCounts.clear();
  await startServer({pauseQueue:false});
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/video-repair");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["diablo"]})});
  let job=created.body;
  const deadline=Date.now()+40_000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,100));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error);
  const result=await request(`/api/results/${job.items[0].resultId}`);
  assert.equal(result.body.rubric.videoReady,true,JSON.stringify(result.body.rubric.artifactPreflight));
  assert.equal(result.body.rubric.artifactRepairPasses,1);
  assert.equal(result.body.rubric.artifactPreflight.ok,true);
  assert.match(result.body.output,/new THREE\.WebGLRenderer/);
  assert.equal(lmCallCounts.get("local/video-repair"),2);
});

test("cancelling during browser preflight cannot mark the artifact complete",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/video-cancel",displayName:"Local Video Cancel"})});
  assert.ok([200,201].includes(createdModel.response.status));
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/video-cancel");
  assert.ok(model);
  lmCallCounts.clear();
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["diablo"]})});
  let job=created.body;
  const phaseDeadline=Date.now()+10_000;
  while(Date.now()<phaseDeadline&&!String(job.current?.phase||"").includes("browser preflight")){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.match(String(job.current?.phase||""),/browser preflight/);
  await request(`/api/jobs/${job.id}/cancel`,{method:"POST",body:"{}"});
  const deadline=Date.now()+10_000;
  while(Date.now()<deadline&&!['cancelled','complete','error'].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.equal(job.status,"cancelled");
  const result=await request(`/api/results/${job.items[0].resultId}`);
  assert.equal(result.body.status,"cancelled");
});

test("simple tests auto-retry OpenRouter-style provider stream drops and 500s",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/provider-flaky",displayName:"Local Provider Flaky"})});
  assert.ok([200,201].includes(createdModel.response.status));
  await stopServer();
  lmCallCounts.clear();
  lmMaxTokensByCall.length=0;
  await startServer({pauseQueue:false});
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/provider-flaky");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["halo"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+15000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error||"provider-flaky job did not recover");
  const result=await request(`/api/results/${job.items[0].resultId}`);
  assert.match(result.body.output,/halo recovered/i);
  assert.equal(result.body.rubric.providerRetries,2);
  assert.equal(lmCallCounts.get("local/provider-flaky"),3);
});

test("a dropped stream keeps paid partial build bytes and continues instead of restarting",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/provider-partial",displayName:"Local Provider Partial"})});
  assert.ok([200,201].includes(createdModel.response.status));
  await stopServer();
  lmCallCounts.clear();
  await startServer({pauseQueue:false});
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/provider-partial");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["halo"]})});
  let job=created.body;
  const deadline=Date.now()+15000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error);
  const result=await request(`/api/results/${job.items[0].resultId}`);
  assert.match(result.body.output,/paid partial survives/);
  assert.match(result.body.output,/continued/);
  assert.equal(lmCallCounts.get("local/provider-partial"),2);
  assert.equal(result.body.rubric.providerRetries||0,0);
  assert.equal(result.body.rubric.continuedFromTruncation,true);
});

test("provider retries exhaust and still surface the failure",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/provider-dead",displayName:"Local Provider Dead"})});
  assert.ok([200,201].includes(createdModel.response.status));
  await stopServer();
  lmCallCounts.clear();
  await startServer({pauseQueue:false,env:{PG_TEST_AUTO_RETRIES:"0"}});
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/provider-dead");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["halo"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+15000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request(`/api/jobs/${job.id}`)).body;
  }
  assert.equal(job.status,"error");
  const result=await request(`/api/results/${job.items[0].resultId}`);
  assert.equal(result.body.status,"error");
  assert.match(String(result.body.error||""),/Internal Server Error/i);
  assert.match(String(result.body.error||""),/provider retr/i);
  assert.equal(lmCallCounts.get("local/provider-dead"),3); // 1 + 2 retries
  assert.equal(result.body.rubric?.providerAttempts,3);
});

test("whole-test auto-retry recovers a provider that dies then heals",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/provider-auto-retry",displayName:"Local Provider Auto Retry"})});
  assert.ok([200,201].includes(createdModel.response.status));
  await stopServer();
  lmCallCounts.clear();
  await startServer({pauseQueue:false,env:{PG_TEST_AUTO_RETRIES:"1",PG_TEST_AUTO_RETRY_MS:"5000"}});
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/provider-auto-retry");
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["halo"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+30000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request("/api/jobs/"+job.id)).body;
  }
  assert.equal(job.status,"complete",job.error||job.items[0]?.error);
  const result=await request("/api/results/"+job.items[0].resultId);
  assert.match(result.body.output,/auto retry saved the run/i);
  assert.equal(lmCallCounts.get("local/provider-auto-retry"),4); // 3 dead request attempts + 1 healed
  assert.equal(result.body.rubric?.autoRetries,1);
});

test("tests inside one job run in parallel",async()=>{
  const createdModel=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/provider-slow",displayName:"Local Provider Slow"})});
  assert.ok([200,201].includes(createdModel.response.status));
  await stopServer();
  lmCallCounts.clear();
  await startServer({pauseQueue:false,env:{PG_TEST_CONCURRENCY:"4"}});
  const model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/provider-slow");
  const started=Date.now();
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["halo","salespage"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const deadline=Date.now()+30000;
  while(Date.now()<deadline&&!["complete","error"].includes(job.status)){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request("/api/jobs/"+job.id)).body;
  }
  const elapsed=Date.now()-started;
  assert.equal(job.status,"complete",job.error||job.items[0]?.error);
  // Two 2.5s fixtures: serial would be >=5s wall; the parallel pool lands well under.
  assert.ok(elapsed<4500,"two 2.5s tests took "+elapsed+"ms - not parallel");
});

test("cancel during provider-retry backoff completes promptly",async()=>{
  let model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/provider-dead");
  if(!model){
    const created=await request("/api/models",{method:"POST",body:JSON.stringify({source:"lm-studio",modelId:"local/provider-dead",displayName:"Local Provider Dead"})});
    assert.ok([200,201].includes(created.response.status));
    model=(await request("/api/models")).body.find(item=>item.openrouter_id==="local/provider-dead");
  }
  await stopServer();
  lmCallCounts.clear();
  await startServer({pauseQueue:false,env:{PG_TEST_AUTO_RETRIES:"3",PG_TEST_AUTO_RETRY_MS:"60000"}});
  const created=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.id],testIds:["halo"]})});
  assert.equal(created.response.status,202);
  let job=created.body;
  const retryDeadline=Date.now()+20000;
  while(Date.now()<retryDeadline&&(!job.current||job.current.phase!=="provider-retry")){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request("/api/jobs/"+job.id)).body;
  }
  assert.equal(job.current&&job.current.phase,"provider-retry","never entered provider-retry backoff");
  const cancelStarted=Date.now();
  const cancelled=await request("/api/jobs/"+job.id+"/cancel",{method:"POST"});
  assert.equal(cancelled.response.status,200);
  const done=Date.now()+8000;
  while(Date.now()<done&&job.status!=="cancelled"){
    await new Promise(resolve=>setTimeout(resolve,50));
    job=(await request("/api/jobs/"+job.id)).body;
  }
  const cancelMs=Date.now()-cancelStarted;
  assert.equal(job.status,"cancelled");
  assert.equal(job.items[0].status,"cancelled");
  assert.ok(cancelMs<8000,"cancel took "+cancelMs+"ms - backoff sleep is not responsive to cancellation");
});

test("a second paused server shares an isolated DB and shuts down cleanly",async()=>{
  const second=spawn(process.execPath,["--experimental-sqlite","server.mjs"],{
    cwd:path.resolve(import.meta.dirname,".."),
    env:{...process.env,PG_PORT:String(port+900),PG_DB_PATH:dbPath,PG_NO_OPEN:"1",PG_PAUSE_QUEUE:"1",PG_SYNC_FORCE:"0",OPENROUTER_API_KEY:"sk-or-test-local"},
    stdio:["ignore","pipe","pipe"]
  });
  let out="",err="";
  second.stdout.on("data",c=>{out+=c});
  second.stderr.on("data",c=>{err+=c});
  try{
    const deadline=Date.now()+10000;
    let secondHealth=null;
    while(Date.now()<deadline&&!secondHealth){
      try{
        const response=await fetch(`http://127.0.0.1:${port+900}/api/health`);
        if(response.ok)secondHealth=await response.json();
      }catch{}
      if(!secondHealth)await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.ok(secondHealth,`second server did not start: ${out}${err}`);
    assert.equal(secondHealth.queueRunning,false);
    assert.equal(secondHealth.activeJobs,0);
    assert.equal(secondHealth.sync.enabled,false);
  }finally{
    if(second.exitCode===null&&second.signalCode===null){
      const closed=new Promise(resolve=>second.once("close",resolve));
      second.kill();
      await closed;
    }
  }
  const health=(await request("/api/health")).body;
  assert.equal(health.ok,true);
});

test("queued and manual results snapshot the model reasoning effort",async()=>{
  const model=await request("/api/models",{method:"POST",body:JSON.stringify({source:"openrouter",modelId:"test/think-model",displayName:"Think Model",reasoningLevel:"high"})});
  assert.equal(model.body.reasoning_level,"high");
  const job=await request("/api/jobs",{method:"POST",body:JSON.stringify({modelIds:[model.body.id],testIds:["penguinsvg"]})});
  assert.equal(job.response.status,202);
  const results=await request(`/api/results?modelId=${model.body.id}&testId=penguinsvg`);
  assert.ok(results.body.length>=1);
  const queued=results.body.find(row=>row.batch_id===job.body.id);
  assert.ok(queued);
  assert.equal(queued.reasoning_level,"high");
  // Changing the model later must not rewrite the snapshotted run.
  await request(`/api/models/${model.body.id}`,{method:"PATCH",body:JSON.stringify({reasoningLevel:"low"})});
  const after=await request(`/api/results/${queued.id}`);
  assert.equal(after.body.reasoning_level,"high");
  const manual=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"salespage",output:"<html>doc</html>"})});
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
    const result=await request("/api/results",{method:"POST",body:JSON.stringify({modelId:model.body.id,testId:"halo",output:"<html>export</html>",correctness:50,quality:20})});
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
    const haloResult=resultsJson.find(r=>r.test_id==="halo" && r.model_id===modelsJson.find(m=>m.display_name==="Exportable Model")?.id);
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
