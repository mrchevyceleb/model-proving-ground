#!/usr/bin/env node
// Executes model-authored fixture modules inside a restricted VM context.
// The context has JavaScript intrinsics only: no process, require, fetch,
// WebSocket, child process, or dynamic imports.
//
// tool-loop may use RELATIVE imports inside the sandbox root only.
// Bare specifiers, node: imports, absolute imports, and anything that
// escapes the sandbox root are rejected.
//
// data-code executes a single model-written solution.js with the canonical
// fixture files injected as DATA_FILES (relative path -> text). File writes
// are harvested through an `out` object. The VM jail is identical; the HOST
// (this file) performs the jailed writes.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const [mode,sourcePath]=process.argv.slice(2);
const allowedModes=new Set(["tool-loop","fake-smoke","fake-grade","data-code"]);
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

// The fixture the model saw (public fixtures/ by default, or a private holdout
// tree when the runner sets PG_FIXTURE_DIR). The canonical suite / grader lives
// here and is NEVER read from the sandbox copy the model can edit.
const FIXTURE_TASK = mode==="tool-loop" ? "tool-loop" : mode==="data-code" ? "datatool" : "fake-bug";
const FIXTURE_DIR = process.env.PG_FIXTURE_DIR || path.join(__dirname,"fixtures",FIXTURE_TASK);
const context=vm.createContext(Object.create(null),{
  name:"model-proving-ground-fixture",
  codeGeneration:{ strings:false, wasm:false }
});

// ---- data-code: jailed execution of the model's solution.js ----
// Reads the canonical fixture CSV (never the model-editable sandbox copy) and
// injects it as a plain string. The model's program has no fs/network; it can
// only hand file contents back through the `out` object. This host then writes
// them into the sandbox under a strict whitelist.
function collectPublicFiles(dir){
  const out={};
  function walk(cur, prefix){
    let entries=[];
    try{ entries=fs.readdirSync(cur,{withFileTypes:true}); }catch{ return; }
    for(const entry of entries){
      if(entry.name.startsWith("_")) continue;
      const rel=(prefix+entry.name).replace(/\\/g,"/");
      const abs=path.join(cur, entry.name);
      if(entry.isDirectory()) walk(abs, rel+"/");
      else if(/\.(csv|tsv)$/i.test(entry.name)){
        try{
          const text=fs.readFileSync(abs,"utf8");
          if(text.length<=500_000) out[rel]=text;
        }catch{}
      }
    }
  }
  walk(dir, "");
  return out;
}
function runDataCode(entryAbs){
  const files=collectPublicFiles(FIXTURE_DIR);
  if(!Object.keys(files).length){
    console.log("DATA ERROR: missing canonical close pack");
    process.exit(0);
  }

  // SECURITY: nothing host-realm crosses into the context except primitive
  // strings. Objects (out/console/DATA_FILES/logs) are CREATED INSIDE the context
  // via an in-context script so model code cannot reach host intrinsics through
  // an injected object's constructor chain (DATA_FILES.constructor.constructor...).
  // codeGeneration.strings:false still blocks eval/Function inside the context.
  const setupSource=[
    "globalThis.__importErrDynamic=new Error('Dynamic imports are disabled in the fixture sandbox');",
    "globalThis.__importErrStatic=new Error('Imports are disabled in the fixture sandbox');",
    "globalThis.DATA_FILES=JSON.parse("+JSON.stringify(JSON.stringify(files))+");",
    "globalThis.__logs=[];",
    "globalThis.console={log:function(){__logs.push(Array.prototype.join.call(arguments,' '))},warn:function(){__logs.push(Array.prototype.join.call(arguments,' '))},error:function(){__logs.push(Array.prototype.join.call(arguments,' '))}};",
    "globalThis.out=Object.create(null);"
  ].join("\n");
  new vm.Script(setupSource,{filename:"fixture:///data-setup.js"}).runInContext(context,{timeout:1000});
  const out=context.out;
  const logs=context.__logs;

  const source=fs.readFileSync(entryAbs,"utf8");
  const module=new vm.SourceTextModule(source,{
    context,
    identifier:"fixture:///solution.mjs",
    importModuleDynamically(){ throw context.__importErrDynamic; }
  });
  return (async()=>{
    await module.link(()=>{ throw context.__importErrStatic; });
    await module.evaluate({ timeout:12000, breakOnSigint:true });
    // Jail the writes: relative names only, whitelisted extensions, size-capped.
    const written=[];
    const allowedExt=/\.(csv|json|txt|md)$/;
    // Aggregate caps: a model cannot spray thousands of near-2MB files.
    const MAX_FILES=8, MAX_TOTAL_BYTES=4_000_000;
    let totalBytes=0, filesWritten=0;
    for(const [name,content] of Object.entries(out)){
      if(typeof content!=="string" || !name || name.includes("..") || path.isAbsolute(name)) continue;
      const target=path.join(sandboxRootForData(), name);
      const rel=path.relative(sandboxRootForData(), target);
      if(rel.startsWith("..") || path.isAbsolute(rel)) continue;
      if(!allowedExt.test(name)) continue;
      const size=Buffer.byteLength(content,"utf8");
      if(size>2_000_000) continue;
      if(filesWritten>=MAX_FILES || totalBytes+size>MAX_TOTAL_BYTES) continue;
      fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.writeFileSync(target,content);
      totalBytes+=size; filesWritten++;
      written.push(`${name} (${size} bytes)`);
    }
    if(logs.length) console.log(logs.slice(0,40).join(String.fromCharCode(10)));
    console.log(written.length ? "WROTE "+written.join(", ") : "WROTE (nothing)");
    try{
      const { smokeSandbox } = await import(pathToFileURL(path.join(__dirname,"q3-close.mjs")).href);
      console.log(smokeSandbox(sandboxRootForData()));
    }catch(error){
      console.log("SMOKE ERROR: "+(error.message||error));
    }
  })();
}
// data-code runs with cwd = the model sandbox; fall back to the entry's dir.
function sandboxRootForData(){
  const env=process.env.PG_SANDBOX_ROOT;
  if(env && fs.existsSync(env)) return path.resolve(env);
  return path.dirname(path.resolve(process.argv[3]||"."));
}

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
    importModuleDynamically(){ if(globalThis.__ctxThrow) globalThis.__ctxThrow("Dynamic imports are disabled in the fixture sandbox"); throw new Error("Dynamic imports are disabled in the fixture sandbox"); }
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
  if(mode==="data-code"){
    await runDataCode(entryAbs);
    process.exit(0);
  }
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
      importModuleDynamically(){ if(globalThis.__ctxThrow) globalThis.__ctxThrow("Dynamic imports are disabled in the fixture sandbox"); throw new Error("Dynamic imports are disabled in the fixture sandbox"); }
    });
    await module.link(()=>{ throw context.__importErrStatic; });
    await module.evaluate({ timeout:1500, breakOnSigint:true });
  }
  context.__module=module.namespace;
}catch(error){
  console.log(`IMPORT ERROR: ${error.message}`);
  if(mode==="fake-grade") console.log("PG_EVAL_JSON:"+JSON.stringify({ importError:error.message,checks:[] }));
  process.exit(0);
}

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
