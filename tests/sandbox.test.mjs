import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { AGENT_TOOL_SCHEMA } from "../benchmark-config.mjs";

const root=path.resolve(import.meta.dirname,"..");
const evaluator=path.join(root,"sandbox-evaluator.mjs");
const tempDir=fs.mkdtempSync(path.join(os.tmpdir(),"model-proving-ground-sandbox-"));

function evaluate(mode,source){
  const result=spawnSync(process.execPath,["--experimental-vm-modules","--max-old-space-size=64",evaluator,mode,source],{
    cwd:root,encoding:"utf8",timeout:10_000,env:{PATH:process.env.PATH,Path:process.env.Path,NODE_NO_WARNINGS:"1"},shell:false
  });
  if(result.error)throw result.error;
  return(result.stdout||"")+(result.stderr||"");
}

test.after(()=>fs.rmSync(tempDir,{recursive:true,force:true}));

test("tool-loop fixtures execute in the fixed evaluator",()=>{
  const output=evaluate("tool-loop",path.join(root,"fixtures","tool-loop","src.mjs"));
  assert.match(output,/RESULT 2\/25/);
});

test("submitted modules cannot access process, fetch, require, or WebSocket",()=>{
  const source=path.join(tempDir,"globals.mjs");
  fs.writeFileSync(source,`
    if (typeof process !== "undefined" || typeof fetch !== "undefined" || typeof require !== "undefined" || typeof WebSocket !== "undefined") {
      throw new Error("forbidden global exposed");
    }
    export function add(a,b){ return a+b }
  `);
  const output=evaluate("tool-loop",source);
  assert.doesNotMatch(output,/forbidden global exposed/);
  assert.match(output,/RESULT 2\/25/);
});

test("static and dynamic imports are rejected before submitted code can read files or open sockets",()=>{
  const staticImport=path.join(tempDir,"static-import.mjs");
  fs.writeFileSync(staticImport,`import fs from "node:fs"; export const value=fs.readFileSync("key.local.js","utf8");`);
  assert.match(evaluate("tool-loop",staticImport),/IMPORT ERROR: Imports are disabled/);
  const dynamicImport=path.join(tempDir,"dynamic-import.mjs");
  fs.writeFileSync(dynamicImport,`await import("node:fs"); export const value=1;`);
  assert.match(evaluate("tool-loop",dynamicImport),/IMPORT ERROR: Dynamic imports are disabled/);
});

test("string code generation is disabled inside submitted modules",()=>{
  const source=path.join(tempDir,"codegen.mjs");
  fs.writeFileSync(source,`Function("return globalThis")(); export const value=1;`);
  assert.match(evaluate("tool-loop",source),/IMPORT ERROR: Code generation from strings disallowed/);
});

test("fake-bug grading runs in the restricted evaluator and returns machine-readable checks",()=>{
  const output=evaluate("fake-grade",path.join(root,"fixtures","fake-bug","lib.mjs"));
  const marker=output.match(/PG_EVAL_JSON:(\{.*\})/);
  assert.ok(marker);
  const result=JSON.parse(marker[1]);
  assert.equal(result.checks.length,10);
  assert.equal(result.checks.filter(check=>check.pass).length,5);
});

test("the model-facing agent toolset has no arbitrary command executor",()=>{
  // Inspect the ACTUAL schema object (the tool definitions live in
  // benchmark-config.mjs now), not just source text. A dangerous tool added
  // there must fail this test regardless of where it is referenced.
  const names=AGENT_TOOL_SCHEMA.map(tool=>tool.function.name);
  const dangerous=names.filter(name=>/command|exec|spawn|shell|eval|system|process/i.test(name));
  assert.deepEqual(dangerous,[],`dangerous tool names present: ${dangerous.join(", ")}`);
  const allowed=new Set(["list_files","read_file","write_file","run_tests","done"]);
  const unknown=names.filter(name=>!allowed.has(name));
  assert.deepEqual(unknown,[],`unexpected tool names: ${unknown.join(", ")}`);
  assert.ok(names.includes("run_tests"),"run_tests safe tool must be present");
  // The runner imports this schema verbatim and never builds a shell-based tool.
  const runner=fs.readFileSync(path.join(root,"agent-runner.mjs"),"utf8");
  assert.match(runner,/AGENT_TOOL_SCHEMA as TOOL_SCHEMA/);
  assert.match(runner,/shell:false/);
  const server=fs.readFileSync(path.join(root,"server.mjs"),"utf8");
  assert.match(server,/env:agentChildEnv\(\)/);
  assert.doesNotMatch(server,/env:\s*\{\s*\.\.\.process\.env/);
});
