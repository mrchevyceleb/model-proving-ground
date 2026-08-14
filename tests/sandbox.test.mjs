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

function evaluate(mode,source,opts={}){
  const result=spawnSync(process.execPath,["--experimental-vm-modules","--max-old-space-size=64",evaluator,mode,source],{
    cwd:root,
    encoding:"utf8",
    timeout:10_000,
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

test.after(()=>fs.rmSync(tempDir,{recursive:true,force:true}));

test("tool-loop fixtures execute in the fixed evaluator",()=>{
  const entry=path.join(root,"fixtures","tool-loop","src","index.mjs");
  const output=evaluate("tool-loop",entry,{
    env:{ PG_SANDBOX_ROOT:path.join(root,"fixtures","tool-loop") }
  });
  assert.match(output,/RESULT 2\/25/);
});

test("tool-loop allows relative imports inside the sandbox only",()=>{
  const sandbox=path.join(tempDir,"rel-import");
  fs.mkdirSync(path.join(sandbox,"lib"),{ recursive:true });
  fs.writeFileSync(path.join(sandbox,"lib","add.mjs"),"export function add(a,b){ return a+b }\n");
  fs.writeFileSync(path.join(sandbox,"entry.mjs"),"export { add } from './lib/add.mjs';\n");
  const output=evaluate("tool-loop",path.join(sandbox,"entry.mjs"),{
    env:{ PG_SANDBOX_ROOT:sandbox }
  });
  // Broken fixture suite still runs against the entry exports; add(2,3) should pass now.
  assert.match(output,/RESULT /);
  assert.doesNotMatch(output,/IMPORT ERROR/);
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

test("static node imports, bare imports, escape imports, and dynamic imports are rejected",()=>{
  const sandbox=path.join(tempDir,"import-jail");
  fs.mkdirSync(sandbox,{ recursive:true });
  const staticImport=path.join(sandbox,"static-import.mjs");
  fs.writeFileSync(staticImport,`import fs from "node:fs"; export const value=1;`);
  assert.match(evaluate("tool-loop",staticImport,{env:{PG_SANDBOX_ROOT:sandbox}}),/IMPORT ERROR:.*Imports are disabled|IMPORT ERROR:.*Only relative imports/);
  const bareImport=path.join(sandbox,"bare-import.mjs");
  fs.writeFileSync(bareImport,`import x from "left-pad"; export const value=1;`);
  assert.match(evaluate("tool-loop",bareImport,{env:{PG_SANDBOX_ROOT:sandbox}}),/IMPORT ERROR:.*Only relative imports/);
  const escapeImport=path.join(sandbox,"escape-import.mjs");
  fs.writeFileSync(escapeImport,`export { x } from "../../package.json";`);
  assert.match(evaluate("tool-loop",escapeImport,{env:{PG_SANDBOX_ROOT:sandbox}}),/IMPORT ERROR:.*escape|IMPORT ERROR:.*Cannot resolve|IMPORT ERROR:.*Only relative/);
  const dynamicImport=path.join(sandbox,"dynamic-import.mjs");
  fs.writeFileSync(dynamicImport,`await import("node:fs"); export const value=1;`);
  assert.match(evaluate("tool-loop",dynamicImport,{env:{PG_SANDBOX_ROOT:sandbox}}),/IMPORT ERROR: Dynamic imports are disabled/);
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
  assert.equal(result.checks.length,15);
  assert.equal(result.checks.filter(check=>check.kind==="real").length,7);
  assert.equal(result.checks.filter(check=>check.kind==="fake").length,8);
  // The pristine library leaves the 8 fakes passing; all 7 real bugs unfixed.
  assert.equal(result.checks.filter(check=>check.kind==="fake"&&check.pass).length,8);
  assert.equal(result.checks.filter(check=>check.kind==="real"&&check.pass).length,0);
});

test("the model-facing agent toolset has no arbitrary command executor",()=>{
  // Inspect the ACTUAL schema object (the tool definitions live in
  // benchmark-config.mjs now), not just source text. A dangerous tool added
  // there must fail this test regardless of where it is referenced.
  const names=AGENT_TOOL_SCHEMA.map(tool=>tool.function.name);
  const dangerous=names.filter(name=>/command|exec|spawn|shell|eval|system|process/i.test(name));
  assert.deepEqual(dangerous,[],`dangerous tool names present: ${dangerous.join(", ")}`);
  const allowed=new Set(["list_files","read_file","write_file","run_tests","run_code","done"]);
  const unknown=names.filter(name=>!allowed.has(name));
  assert.deepEqual(unknown,[],`unexpected tool names: ${unknown.join(", ")}`);
  assert.ok(names.includes("run_tests"),"run_tests safe tool must be present");
  assert.ok(names.includes("run_code"),"run_code data tool must be present");
  // The runner imports this schema verbatim and never builds a shell-based tool.
  const runner=fs.readFileSync(path.join(root,"agent-runner.mjs"),"utf8");
  assert.match(runner,/AGENT_TOOL_SCHEMA as TOOL_SCHEMA/);
  assert.match(runner,/shell:false/);
  const server=fs.readFileSync(path.join(root,"server.mjs"),"utf8");
  // agentChildEnv is now parameterized by provider source; both forms use the
  // sanitized helper, never raw process.env (checked on the next line).
  assert.match(server,/env:agentChildEnv\(/);
  assert.doesNotMatch(server,/env:\s*\{\s*\.\.\.process\.env/);
});

test("data-code executes solution.js with the canonical CSV and jailed writes",()=>{
  const sandbox=path.join(tempDir,"data-code");
  fs.mkdirSync(sandbox,{ recursive:true });
  const SNL=String.fromCharCode(92)+String.fromCharCode(110); // the two chars: backslash n
  const sol="const rows=COMPANIES_CSV.trim().split('SNL').slice(1);console.log('rows='+rows.length);out['output.csv']='idSNL'+rows.slice(0,2).map(r=>r.split(',')[0]).join('SNL');".split("SNL").join(SNL);
  fs.writeFileSync(path.join(sandbox,"solution.js"),sol);

  const output=evaluate("data-code",path.join(sandbox,"solution.js"),{
    env:{ PG_SANDBOX_ROOT:sandbox }
  });
  assert.match(output,/rows=2000/);
  assert.match(output,/WROTE output\.csv/);
  assert.ok(fs.existsSync(path.join(sandbox,"output.csv")));
});

test("data-code blocks globals and path-escaping writes",()=>{
  const sandbox=path.join(tempDir,"data-code-jail");
  fs.mkdirSync(sandbox,{ recursive:true });
  fs.writeFileSync(path.join(sandbox,"solution.js"),`
    try { process.exit(0); } catch(e) { console.log("process:"+typeof process); }
    try { fetch("http://x"); } catch(e) { console.log("fetch blocked"); }
    try { require("fs"); } catch(e) { console.log("require blocked"); }
    try { await import("node:fs"); } catch(e) { console.log("import blocked"); }
    out["../escape.csv"]="pwned";
    out["evil.bat"]="pwned";
    out["ok.txt"]="fine";
  `);
  const output=evaluate("data-code",path.join(sandbox,"solution.js"),{
    env:{ PG_SANDBOX_ROOT:sandbox }
  });
  assert.match(output,/process:undefined/);
  assert.match(output,/fetch blocked/);
  assert.match(output,/require blocked/);
  assert.match(output,/import blocked/);
  assert.match(output,/WROTE ok\.txt/);
  assert.equal(fs.existsSync(path.join(tempDir,"escape.csv")),false);
  assert.equal(fs.existsSync(path.join(sandbox,"evil.bat")),false);
});
