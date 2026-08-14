import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { autoQualityFakeBug, autoQualityDataTool, finalizeAutoScore } from "../reasoning-grader.mjs";
import { holdoutsActive } from "../holdouts.mjs";

const root=path.resolve(import.meta.dirname,"..");
const evaluator=path.join(root,"sandbox-evaluator.mjs");
const tempDir=fs.mkdtempSync(path.join(os.tmpdir(),"model-proving-ground-reason-"));

function evaluate(mode,source,opts={}){
  const result=spawnSync(process.execPath,["--experimental-vm-modules","--max-old-space-size=64",evaluator,mode,source],{
    cwd:opts.cwd||root,
    encoding:"utf8",
    timeout:15_000,
    env:{
      PATH:process.env.PATH,
      Path:process.env.Path,
      NODE_NO_WARNINGS:"1",
      ...(opts.env||{})
    },
    shell:false
  });
  if(result.error)throw result.error;
  return(result.stdout||"")+(result.stderr||"");
}
function jsonLine(output){
  const marker=output.match(/PG_EVAL_JSON:(\{.*\})/);
  return marker?JSON.parse(marker[1]):null;
}
test.after(()=>fs.rmSync(tempDir,{recursive:true,force:true}));

// ---------------- Skepticism auto-quality (Season 3: 15 decisions) ----------------

test("skepticism auto-quality rewards skepticism and punishes gullibility at any report count",()=>{
  const skeptic=autoQualityFakeBug({correct:15,total:15,tp:7,tn:8,fp:0,fn:0});
  assert.ok(skeptic>=28,`expected excellent triage quality, got ${skeptic}`);
  const gullible=autoQualityFakeBug({correct:7,total:15,tp:3,tn:4,fp:4,fn:4});
  assert.ok(gullible<=10,`expected poor triage quality, got ${gullible}`);
  // The old 10-report shape still works (count-agnostic).
  const legacy=autoQualityFakeBug({correct:10,tp:5,tn:5,fp:0,fn:0});
  assert.ok(legacy>=28,`expected excellent legacy triage quality, got ${legacy}`);
  const perfect=finalizeAutoScore({testId:"fake-bug",correctness:70,metadata:{correct:15,total:15,tp:7,tn:8,fp:0,fn:0}});
  assert.equal(perfect.score,100);
});

// ---------------- Global Sort auto-quality ----------------

test("datatool auto-quality mirrors the four graded buckets",()=>{
  const perfect=finalizeAutoScore({testId:"datatool",correctness:70,metadata:{structureScore:15,distanceScore:15,orderScore:25,transportScore:15,complete:true,distanceOk:true,sortedOk:true,transportOk:true,finished:true,steps:8}});
  assert.equal(perfect.score,100);
  const partial=autoQualityDataTool({structureScore:15,distanceScore:15,orderScore:12,transportScore:8,finished:true});
  assert.ok(partial>15&&partial<30,`expected partial quality, got ${partial}`);
  const thrash=autoQualityDataTool({structureScore:15,distanceScore:15,orderScore:25,transportScore:15,finished:false,steps:40});
  assert.ok(thrash<30,`thrashing should lose points, got ${thrash}`);
});

// ---------------- data-driven fake-bug grader ----------------

test("data-driven fake-bug grader matches the public ground truth (unfixed lib)",()=>{
  const sandbox=path.join(tempDir,"fakebug");
  fs.mkdirSync(sandbox,{recursive:true});
  fs.copyFileSync(path.join(root,"fixtures","fake-bug","lib.mjs"),path.join(sandbox,"lib.mjs"));
  const out=evaluate("fake-grade","lib.mjs",{
    cwd:sandbox,
    env:{PG_SANDBOX_ROOT:sandbox,PG_FIXTURE_DIR:path.join(root,"fixtures","fake-bug")}
  });
  const result=jsonLine(out);
  assert.ok(result,"expected PG_EVAL_JSON");
  // 7 real reports all fail (unfixed), 8 fake reports all pass (correct / not invented).
  assert.equal(result.checks.length,15);
  assert.equal(result.checks.filter(check=>check.kind==="real"&&check.pass===false).length,7,"7 reals fail unfixed");
  assert.equal(result.checks.filter(check=>check.kind==="fake"&&check.pass===true).length,8,"8 fakes pass unfixed");
});

// ---------------- holdout resolver + generator ----------------

test("holdouts are inactive by default",()=>{
  assert.equal(holdoutsActive(),false);
});

test("make-holdouts produces a self-consistent private season",()=>{
  const gen=spawnSync(process.execPath,[path.join(root,"scripts","make-holdouts.mjs"),"--seed","test-123"],{
    cwd:root,encoding:"utf8",timeout:30_000,env:{...process.env,NODE_NO_WARNINGS:"1"}
  });
  if(gen.error)throw gen.error;
  assert.equal(gen.status,0,"generator exited non-zero: "+(gen.stderr||"").slice(-500));
  const seasonDir=path.join(root,"holdouts","season-test-123");
  const manifest=JSON.parse(fs.readFileSync(path.join(seasonDir,"season.json"),"utf8"));
  assert.equal(manifest.benchmark,"season-3.0");
  assert.equal(manifest.fakeBug.realCount,7);
  assert.equal(manifest.fakeBug.fakeCount,8);
  assert.equal(manifest.datatool.rows,2000);
  // fake-bug fixture grader is self-consistent: unfixed lib fails all reals, passes all fakes.
  const fbDir=path.join(seasonDir,"fake-bug");
  const fbsb=path.join(tempDir,"fbrun");
  fs.mkdirSync(fbsb,{recursive:true});
  fs.copyFileSync(path.join(fbDir,"lib.mjs"),path.join(fbsb,"lib.mjs"));
  const fbOut=evaluate("fake-grade","lib.mjs",{cwd:fbsb,env:{PG_SANDBOX_ROOT:fbsb,PG_FIXTURE_DIR:fbDir}});
  const fb=jsonLine(fbOut);
  assert.ok(fb&&fb.checks.length===15);
  assert.equal(fb.checks.filter(check=>check.kind==="real"&&check.pass===false).length,7,"7 reals fail unfixed");
  assert.equal(fb.checks.filter(check=>check.kind==="fake"&&check.pass===true).length,8,"8 fakes pass unfixed");
  // datatool holdout is a full 2000-row CSV with the same header.
  const csvHeader=fs.readFileSync(path.join(seasonDir,"datatool","companies.csv"),"utf8").split(/\r?\n/)[0];
  assert.equal(csvHeader,"id,company,city,country,lat,lon,water_crossing");
});
