#!/usr/bin/env node
// Executes model-authored fixture modules inside a restricted VM context.
// The context has JavaScript intrinsics only: no process, require, fetch,
// WebSocket, filesystem, child process, or dynamic module imports.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const [mode,sourcePath]=process.argv.slice(2);
const allowedModes=new Set(["tool-loop","fake-smoke","fake-grade"]);
if(!allowedModes.has(mode)||!sourcePath){
  console.error("Usage: sandbox-evaluator.mjs <tool-loop|fake-smoke|fake-grade> <source-file>");
  process.exit(2);
}

let source;
try{ source=fs.readFileSync(path.resolve(sourcePath),"utf8"); }
catch(error){ console.error(`Could not read source: ${error.message}`); process.exit(2); }

const context=vm.createContext(Object.create(null),{
  name:"model-proving-ground-fixture",
  codeGeneration:{ strings:false,wasm:false }
});

let module;
try{
  module=new vm.SourceTextModule(source,{
    context,
    identifier:"fixture:///submission.mjs",
    importModuleDynamically(){ throw new Error("Dynamic imports are disabled in the fixture sandbox"); }
  });
  await module.link(()=>{ throw new Error("Imports are disabled in the fixture sandbox"); });
  await module.evaluate({ timeout:1500,breakOnSigint:true });
  context.__module=module.namespace;
}catch(error){
  console.log(`IMPORT ERROR: ${error.message}`);
  if(mode==="fake-grade") console.log("PG_EVAL_JSON:"+JSON.stringify({ importError:error.message,checks:[] }));
  process.exit(0);
}

function runScript(code,timeout=1500){
  const script=new vm.Script(code,{ filename:`fixture-${mode}.js` });
  script.runInContext(context,{ timeout,breakOnSigint:true });
  return JSON.parse(new vm.Script("JSON.stringify(globalThis.__pgResult)").runInContext(context,{timeout:250}));
}

try{
  if(mode==="tool-loop"){
    let tests=fs.readFileSync(path.join(__dirname,"fixtures","tool-loop","test.mjs"),"utf8");
    tests=tests
      .replace(/^import \* as L from .*;$/m,"const L = globalThis.__module;")
      .replaceAll("console.log(","__logs.push(")
      .replace(/process\.exitCode\s*=\s*([^;]+);/,"globalThis.__exitCode = $1;");
    const result=runScript(`const __logs=[];\n${tests}\nglobalThis.__pgResult={logs:__logs,exitCode:globalThis.__exitCode||0};`,2500);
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
