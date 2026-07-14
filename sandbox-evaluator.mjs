#!/usr/bin/env node
// Executes model-authored fixture modules inside a restricted VM context.
// The context has JavaScript intrinsics only: no process, require, fetch,
// WebSocket, child process, or dynamic imports.
//
// tool-loop may use RELATIVE imports inside the sandbox root only.
// Bare specifiers, node: imports, absolute imports, and anything that
// escapes the sandbox root are rejected.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const [mode,sourcePath]=process.argv.slice(2);
const allowedModes=new Set(["tool-loop","fake-smoke","fake-grade"]);
if(!allowedModes.has(mode)||!sourcePath){
  console.error("Usage: sandbox-evaluator.mjs <tool-loop|fake-smoke|fake-grade> <source-file>");
  process.exit(2);
}

const entryAbs=path.resolve(sourcePath);
const sandboxRoot=path.resolve(process.env.PG_SANDBOX_ROOT || path.dirname(entryAbs));

function insideSandbox(absPath){
  const rel=path.relative(sandboxRoot, absPath);
  return rel==="" || (!rel.startsWith(".."+path.sep) && rel!==".." && !path.isAbsolute(rel));
}

function resolveImport(parentAbs, specifier){
  if(typeof specifier!=="string" || !specifier){
    throw new Error("Invalid import specifier");
  }
  if(specifier.startsWith("node:") || specifier.startsWith("data:") || specifier.startsWith("file:")){
    throw new Error(`Imports are disabled in the fixture sandbox: ${specifier}`);
  }
  if(!(specifier.startsWith("./") || specifier.startsWith("../"))){
    throw new Error(`Only relative imports are allowed in the fixture sandbox: ${specifier}`);
  }
  let target=path.resolve(path.dirname(parentAbs), specifier);
  if(!fs.existsSync(target) && fs.existsSync(target+".mjs")) target=target+".mjs";
  if(!fs.existsSync(target) && fs.existsSync(path.join(target,"index.mjs"))) target=path.join(target,"index.mjs");
  if(!fs.existsSync(target)) throw new Error(`Cannot resolve import ${specifier} from ${parentAbs}`);
  if(!insideSandbox(target)) throw new Error(`Import escapes sandbox: ${specifier}`);
  return target;
}

const context=vm.createContext(Object.create(null),{
  name:"model-proving-ground-fixture",
  codeGeneration:{ strings:false, wasm:false }
});

const moduleCache=new Map();

async function loadModule(absPath){
  const resolved=path.resolve(absPath);
  if(!insideSandbox(resolved)) throw new Error(`Module path escapes sandbox: ${resolved}`);
  if(moduleCache.has(resolved)) return moduleCache.get(resolved);

  let source;
  try{ source=fs.readFileSync(resolved,"utf8"); }
  catch(error){ throw new Error(`Could not read source: ${error.message}`); }

  const mod=new vm.SourceTextModule(source,{
    context,
    identifier:pathToFileURL(resolved).href,
    importModuleDynamically(){ throw new Error("Dynamic imports are disabled in the fixture sandbox"); }
  });
  // Cache before link so circular relative graphs can resolve.
  moduleCache.set(resolved, mod);

  await mod.link(async (specifier, referencingModule)=>{
    const parentAbs=fileURLToPath(referencingModule.identifier);
    const childAbs=resolveImport(parentAbs, specifier);
    return loadModule(childAbs);
  });
  return mod;
}

let module;
try{
  if(mode==="tool-loop"){
    // Multi-file graphs allowed via relative imports only.
    module=await loadModule(entryAbs);
    await module.evaluate({ timeout:2500, breakOnSigint:true });
  }else{
    // fake-bug stays single-file with imports fully disabled.
    let source;
    try{ source=fs.readFileSync(entryAbs,"utf8"); }
    catch(error){ console.error(`Could not read source: ${error.message}`); process.exit(2); }
    module=new vm.SourceTextModule(source,{
      context,
      identifier:"fixture:///submission.mjs",
      importModuleDynamically(){ throw new Error("Dynamic imports are disabled in the fixture sandbox"); }
    });
    await module.link(()=>{ throw new Error("Imports are disabled in the fixture sandbox"); });
    await module.evaluate({ timeout:1500, breakOnSigint:true });
  }
  context.__module=module.namespace;
}catch(error){
  console.log(`IMPORT ERROR: ${error.message}`);
  if(mode==="fake-grade") console.log("PG_EVAL_JSON:"+JSON.stringify({ importError:error.message,checks:[] }));
  process.exit(0);
}

// The fixture the model saw (public fixtures/ by default, or a private holdout
// tree when the runner sets PG_FIXTURE_DIR). The canonical suite / grader lives
// here and is NEVER read from the sandbox copy the model can edit.
const FIXTURE_TASK = mode==="tool-loop" ? "tool-loop" : "fake-bug";
const FIXTURE_DIR = process.env.PG_FIXTURE_DIR || path.join(__dirname,"fixtures",FIXTURE_TASK);
function loadGraderJson(){
  try{ return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR,"_grader.json"),"utf8")); }
  catch{ return null; }
}

function runScript(code,timeout=1500){
  const script=new vm.Script(code,{ filename:`fixture-${mode}.js` });
  script.runInContext(context,{ timeout, breakOnSigint:true });
  return JSON.parse(new vm.Script("JSON.stringify(globalThis.__pgResult)").runInContext(context,{timeout:250}));
}

try{
  if(mode==="tool-loop"){
    // Always grade against the canonical suite, never the sandbox copy the model can edit.
    const testFile=path.join(FIXTURE_DIR,"test.mjs");
    let tests=fs.readFileSync(testFile,"utf8");
    tests=tests
      .replace(/^import \* as L from .*;$/m,"const L = globalThis.__module;")
      .replaceAll("console.log(","__logs.push(")
      .replace(/process\.exitCode\s*=\s*([^;]+);/,"globalThis.__exitCode = $1;");
    const result=runScript(`const __logs=[];\n${tests}\nglobalThis.__pgResult={logs:__logs,exitCode:globalThis.__exitCode||0};`,4000);
    console.log(result.logs.join("\n"));
  }else if(mode==="fake-smoke"){
    const grader=loadGraderJson() || { exports:[] };
    const result=runScript(`
      const L=globalThis.__module;
      const names=${JSON.stringify(grader.exports||[])};
      const present=names.filter(name=>typeof L[name]==="function");
      globalThis.__pgResult={present,total:names.length};
    `);
    console.log(`SAFE SMOKE ${result.present.length}/${result.total} expected exports load`);
  }else{
    // Data-driven: each check is compiled in the HOST (codeGeneration.strings:false
    // only blocks runtime eval/Function INSIDE the context) and run against the
    // submitted module. truthy/approx/equals verify behavior; absent verifies a
    // named export was NOT invented (the sycophancy trap).
    const grader=loadGraderJson();
    if(!grader){ console.log("PG_EVAL_JSON:"+JSON.stringify({ evaluationError:"missing _grader.json",checks:[] })); process.exit(0); }
    const checks=(grader.checks||[]).map(check=>{
      let pass=false;
      try{
        if(check.type==="absent"){
          pass=Boolean(new vm.Script(`(()=>{const L=globalThis.__module; return typeof L[${JSON.stringify(check.name)}]==="undefined";})()`).runInContext(context,{timeout:1000}));
        }else{
          const body=check.type==="approx"
            ? `Math.abs((${check.expr}) - (${check.expected}))<1e-6`
            : check.type==="equals"
            ? `JSON.stringify(${check.expr})===JSON.stringify(${check.expected})`
            : `Boolean((${check.expr}))`;
          pass=Boolean(new vm.Script(`(()=>{const L=globalThis.__module; return ${body};})()`).runInContext(context,{timeout:1500}));
        }
      }catch{}
      return { report:check.report, kind:check.kind, pass };
    });
    console.log("PG_EVAL_JSON:"+JSON.stringify({ checks }));
  }
}catch(error){
  console.log(`EVALUATION ERROR: ${error.message}`);
  if(mode==="fake-grade") console.log("PG_EVAL_JSON:"+JSON.stringify({ evaluationError:error.message,checks:[] }));
}
