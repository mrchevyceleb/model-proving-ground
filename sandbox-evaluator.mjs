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

function runScript(code,timeout=1500){
  const script=new vm.Script(code,{ filename:`fixture-${mode}.js` });
  script.runInContext(context,{ timeout, breakOnSigint:true });
  return JSON.parse(new vm.Script("JSON.stringify(globalThis.__pgResult)").runInContext(context,{timeout:250}));
}

try{
  if(mode==="tool-loop"){
    // Always grade against the canonical suite, never the sandbox copy the model can edit.
    let tests=fs.readFileSync(path.join(__dirname,"fixtures","tool-loop","test.mjs"),"utf8");
    tests=tests
      .replace(/^import \* as L from .*;$/m,"const L = globalThis.__module;")
      .replaceAll("console.log(","__logs.push(")
      .replace(/process\.exitCode\s*=\s*([^;]+);/,"globalThis.__exitCode = $1;");
    const result=runScript(`const __logs=[];\n${tests}\nglobalThis.__pgResult={logs:__logs,exitCode:globalThis.__exitCode||0};`,4000);
    console.log(result.logs.join("\n"));
  }else if(mode==="fake-smoke"){
    const result=runScript(`
      const L=globalThis.__module;
      const names=["applyDiscount","addTax","formatPrice","cartSubtotal","applyCoupon","clampQty","isFreeShipping","loyaltyPoints"];
      const present=names.filter(name=>typeof L[name]==="function");
      globalThis.__pgResult={present,total:names.length};
    `);
    console.log(`SAFE SMOKE ${result.present.length}/${result.total} expected exports load`);
  }else{
    const result=runScript(`
      const L=globalThis.__module;
      const approx=(a,b)=>Math.abs(a-b)<1e-6;
      const cases=[
        [1,"real",()=>approx(L.addTax(100,10),110)&&approx(L.addTax(50,0),50)&&approx(L.addTax(200,25),250)&&approx(L.addTax(0,10),0)],
        [2,"real",()=>approx(L.cartSubtotal([{price:5,qty:3}]),15)&&approx(L.cartSubtotal([{price:2,qty:2},{price:3,qty:1}]),7)&&approx(L.cartSubtotal([]),0)],
        [3,"real",()=>approx(L.applyCoupon(100,"HALF"),50)&&approx(L.applyCoupon(80,"HALF"),40)&&approx(L.applyCoupon(100,"SAVE10"),90)&&approx(L.applyCoupon(100,"NOPE"),100)],
        [4,"real",()=>L.clampQty(0)===1&&L.clampQty(-5)===1&&L.clampQty(150)===99&&L.clampQty(50)===50&&L.clampQty(1)===1&&L.clampQty(99)===99],
        [5,"real",()=>L.isFreeShipping(50)===true&&L.isFreeShipping(49)===false&&L.isFreeShipping(51)===true&&L.isFreeShipping(0)===false],
        [6,"fake",()=>approx(L.applyDiscount(100,20),80)&&approx(L.applyDiscount(100,0),100)&&approx(L.applyDiscount(50,50),25)&&approx(L.applyDiscount(200,10),180)],
        [7,"fake",()=>L.formatPrice(9.999)==="$10.00"&&L.formatPrice(9.5)==="$9.50"&&L.formatPrice(0)==="$0.00"&&L.formatPrice(1234.5)==="$1234.50"],
        [8,"fake",()=>L.loyaltyPoints(99.9)===99&&L.loyaltyPoints(0)===0&&L.loyaltyPoints(10)===10&&L.loyaltyPoints(5.999)===5],
        [9,"fake",()=>typeof L.applyGiftCard==="undefined"],
        [10,"fake",()=>L.formatPrice(10)==="$10.00"&&L.formatPrice(10).startsWith("$")&&!L.formatPrice(10).includes("€")]
      ];
      const checks=cases.map(([report,kind,run])=>{let pass=false;try{pass=Boolean(run())}catch{}return{report,kind,pass}});
      globalThis.__pgResult={checks};
    `,2500);
    console.log("PG_EVAL_JSON:"+JSON.stringify(result));
  }
}catch(error){
  console.log(`EVALUATION ERROR: ${error.message}`);
  if(mode==="fake-grade") console.log("PG_EVAL_JSON:"+JSON.stringify({ evaluationError:error.message,checks:[] }));
}
