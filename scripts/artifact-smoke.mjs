#!/usr/bin/env node
/**
 * Browser preflight for generated HTML artifacts.
 * Runs model code in headless Chromium with all network requests blocked except
 * the pinned Three.js CDN, then reports runtime and video-readiness failures.
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

function flag(name, fallback=null){
  const index=process.argv.indexOf(`--${name}`);
  return index>=0 ? process.argv[index+1] : fallback;
}

const file=flag("file");
const testId=String(flag("test","")||"");
if(!file||!testId){
  console.error("Usage: node scripts/artifact-smoke.mjs --file artifact.html --test <test-id>");
  process.exit(2);
}

const THREE_TESTS=new Set(["halo","xcom","diablo","drone-nyc"]);
const VIDEO_TESTS=new Set(["diablo","drone-nyc"]);
const START_WORDS=/\b(start|enter|descend|begin|launch|play)\b/i;
const html=fs.readFileSync(path.resolve(file),"utf8");
const instrument=`<script id="__pg_smoke_instrument">(function(){
  window.__pgSmoke={renders:0,simMs:0,lastRenderAt:0,lastCamera:null,lastScene:null,listeners:{}};
  var add=EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener=function(type,listener,options){
    window.__pgSmoke.listeners[type]=(window.__pgSmoke.listeners[type]||0)+1;
    return add.call(this,type,listener,options);
  };
  if(!window.THREE||!THREE.WebGLRenderer)return;
  var Original=THREE.WebGLRenderer;
  function Wrapped(options){
    var renderer=new Original(Object.assign({},options||{},{preserveDrawingBuffer:true}));
    var render=renderer.render;
    renderer.render=function(scene,camera){
      // Simulated clock: every frame advances at most 50 ms, the clamp nearly every
      // generated game uses. Headless software rendering runs at ~8 fps, so wall
      // clock understates how far a clamped sim actually flies; this mirrors it.
      var now=performance.now();
      if(window.__pgSmoke.lastRenderAt)window.__pgSmoke.simMs+=Math.min(now-window.__pgSmoke.lastRenderAt,50);
      window.__pgSmoke.lastRenderAt=now;
      window.__pgSmoke.renders++;window.__pgSmoke.lastCamera=camera;window.__pgSmoke.lastScene=scene;
      return render.call(renderer,scene,camera);
    };
    return renderer;
  }
  Wrapped.prototype=Original.prototype;THREE.WebGLRenderer=Wrapped;
})();<\/script>`;
const instrumented=/<script[^>]+three[^>]*><\/script>/i.test(html)
  ?html.replace(/<script[^>]+three[^>]*><\/script>/i,match=>match+instrument)
  :html.replace(/<\/head>/i,instrument+"</head>");

const errors=[];
const warnings=[];
let browser;
const result={ok:false,testId,failures:[],warnings,errors,metrics:{}};
const addFailure=(code,detail)=>{
  if(!result.failures.some(item=>item.code===code))result.failures.push({code,detail:String(detail||code).slice(0,500)});
};

try{
  browser=await chromium.launch({headless:true});
  const context=await browser.newContext({viewport:{width:1280,height:720}});
  await context.route("**/*",route=>{
    const request=route.request();
    const url=request.url();
    if(request.resourceType()==="script"&&/^https:\/\/cdn\.jsdelivr\.net\/npm\/three@0\.160\.0\/build\/three\.min\.js(?:\?|$)/i.test(url))return route.continue();
    if(url.startsWith("data:")||url.startsWith("blob:")||url.startsWith("about:"))return route.continue();
    return route.abort("blockedbyclient");
  });
  const page=await context.newPage();
  page.on("pageerror",error=>errors.push(String(error?.message||error).slice(0,500)));
  page.on("console",message=>{
    if(message.type()==="error")errors.push(message.text().slice(0,500));
  });
  const srcdoc=instrumented.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const wrapper=`<!DOCTYPE html><html><body style="margin:0;overflow:hidden;background:#09090c"><iframe id="artifact" sandbox="allow-scripts allow-pointer-lock" style="display:block;width:100vw;height:100vh;border:0" srcdoc="${srcdoc}"></iframe></body></html>`;
  await page.setContent(wrapper,{waitUntil:"load",timeout:30_000});
  let artifactFrame=page.frames().find(frame=>frame!==page.mainFrame());
  if(!artifactFrame)throw new Error("Artifact sandbox frame did not load");
  await page.waitForTimeout(1200);

  const initial=await artifactFrame.evaluate(()=>{
    const visible=element=>{
      const style=getComputedStyle(element),rect=element.getBoundingClientRect();
      return style.display!=="none"&&style.visibility!=="hidden"&&Number(style.opacity||1)>0&&rect.width>2&&rect.height>2;
    };
    const canvases=[...document.querySelectorAll("canvas")].filter(visible).map(canvas=>{
      const rect=canvas.getBoundingClientRect();
      return{width:rect.width,height:rect.height,pixels:[canvas.width,canvas.height]};
    });
    const startButtons=[...document.querySelectorAll("button,[role=button]")].filter(visible).map(button=>({
      text:(button.textContent||"").trim(),rect:button.getBoundingClientRect().toJSON?.()||{}
    })).filter(item=>/\b(start|enter|descend|begin|launch|play)\b/i.test(item.text));
    const camera=window.__pgSmoke?.lastCamera;
    let cameraState=null;
    if(camera&&window.THREE){
      const position=camera.getWorldPosition(new THREE.Vector3());
      const direction=camera.getWorldDirection(new THREE.Vector3());
      cameraState={position:position.toArray(),direction:direction.toArray()};
    }
    return{
      title:document.title,
      text:(document.body?.innerText||"").replace(/\s+/g," ").trim().slice(0,5000),
      canvases,startButtons,
      renders:Number(window.__pgSmoke?.renders||0),
      hasThree:typeof window.THREE!=="undefined",
      camera:cameraState,
      listeners:{...(window.__pgSmoke?.listeners||{}),propertyKeydown:Number(Boolean(window.onkeydown||document.onkeydown||document.body?.onkeydown)),propertyPointer:Number(Boolean(window.onclick||document.onclick||document.body?.onclick||window.onmousedown||document.onmousedown||document.body?.onmousedown))},
      svgCount:document.querySelectorAll("svg").length
    };
  });
  result.metrics.initial=initial;

  if(THREE_TESTS.has(testId)){
    if(!initial.hasThree)addFailure("three_missing","Three.js did not load");
    if(!initial.canvases.length)addFailure("canvas_missing","No visible game canvas rendered");
    if(initial.renders<2)addFailure("render_loop_missing",`Only ${initial.renders} Three.js render call(s) observed`);
  }
  if(testId==="penguinsvg"&&initial.svgCount<1)addFailure("svg_missing","No inline SVG rendered");

  const lower=initial.text.toLowerCase();
  if(testId==="diablo"){
    const missing=[];
    if(!/wasd|click.{0,20}move|move.{0,20}click/i.test(lower))missing.push("movement");
    if(!/space.{0,20}(evade|dash|dodge)|(evade|dash|dodge).{0,20}space/i.test(lower))missing.push("evade");
    if(!/(potion|heal).{0,20}\bq\b|\bq\b.{0,20}(potion|heal)/i.test(lower))missing.push("potion");
    if(!/(skill|cleave|slam|bolt|strike|attack)|\b1\b.{0,20}\b2\b/i.test(lower))missing.push("skills");
    if(missing.length)addFailure("controls_missing",`Persistent control UI is missing: ${missing.join(", ")}`);
    const keyboard=(initial.listeners.keydown||0)+initial.listeners.propertyKeydown;
    const pointer=(initial.listeners.click||0)+(initial.listeners.mousedown||0)+(initial.listeners.pointerdown||0)+initial.listeners.propertyPointer;
    if(!keyboard||!pointer)addFailure("controls_inert",`Expected keyboard and attack/click handlers; observed keyboard=${keyboard}, pointer=${pointer}`);
    if(initial.startButtons.some(item=>START_WORDS.test(item.text)))addFailure("intro_gate","Game is hidden behind a start/enter gate instead of rendering immediately");
  }
  if(testId==="drone-nyc"){
    const missing=[];
    // Accept both "WASD" and the split HUD notation "W/S · A/D" used by most builds.
    if(!/w\s*a\s*s\s*d/i.test(lower)&&!(/w\s*\/\s*s/i.test(lower)&&/a\s*\/\s*d/i.test(lower)))missing.push("WASD");
    if(!/mouse|pointer|click/i.test(lower))missing.push("mouse look");
    if(!/\be\b.{0,20}(up|ascend)|(up|ascend).{0,20}\be\b/i.test(lower))missing.push("E ascend");
    if(!/\bq\b.{0,20}(down|descend)|(down|descend).{0,20}\bq\b/i.test(lower))missing.push("Q descend");
    if(!/shift.{0,20}boost|boost.{0,20}shift/i.test(lower))missing.push("Shift boost");
    if(missing.length)addFailure("controls_missing",`Persistent flight controls are missing: ${missing.join(", ")}`);
    const keyboard=(initial.listeners.keydown||0)+initial.listeners.propertyKeydown;
    const look=(initial.listeners.mousemove||0)+(initial.listeners.pointermove||0)+(initial.listeners.click||0)+initial.listeners.propertyPointer;
    if(!keyboard||!look)addFailure("controls_inert",`Expected keyboard and mouse-look handlers; observed keyboard=${keyboard}, look=${look}`);
  }

  // Dismiss one launch/help button so the interaction smoke can continue, but
  // keep intro_gate as a failure for Diablo where first-frame controls are required.
  if(initial.startButtons.length){
    const candidate=artifactFrame.getByRole("button",{name:START_WORDS}).first();
    if(await candidate.count()&&await candidate.isVisible().catch(()=>false))await candidate.click().catch(()=>{});
    await page.waitForTimeout(250);
  }
  await page.mouse.click(640,360).catch(()=>{});
  await page.waitForTimeout(150);

  if(testId==="drone-nyc"){
    const snapshot=frame=>frame.evaluate(()=>{
      const camera=window.__pgSmoke?.lastCamera;
      if(!camera||!window.THREE)return null;
      window.__pgSmoke.controlCamera=camera;
      return{position:camera.getWorldPosition(new THREE.Vector3()).toArray(),direction:camera.getWorldDirection(new THREE.Vector3()).toArray(),simMs:Number(window.__pgSmoke?.simMs||0)};
    });
    const ending=frame=>frame.evaluate(()=>{
      const camera=window.__pgSmoke?.lastCamera;
      if(!camera||!window.THREE)return null;
      return{position:camera.getWorldPosition(new THREE.Vector3()).toArray(),cameraChanged:camera!==window.__pgSmoke.controlCamera,simMs:Number(window.__pgSmoke?.simMs||0)};
    });
    const project=(start,end,direction,ms)=>{
      const delta=end.map((value,index)=>value-start[index]);
      const horizontal=[direction[0],0,direction[2]],length=Math.hypot(...horizontal)||1;
      const unit=horizontal.map(value=>value/length);
      const forward=delta.reduce((sum,value,index)=>sum+value*unit[index],0);
      return{delta,distance:Math.hypot(...delta),forward,averageForwardMps:forward/(ms/1000)};
    };
    const driveMs=4000;
    const baselineStart=await snapshot(artifactFrame);
    await page.waitForTimeout(driveMs);
    const baselineEnd=await ending(artifactFrame);

    // Reload the exact same artifact into a fresh opaque frame so keyed and
    // no-input motion cover identical durations from equivalent initial state.
    await page.setContent(wrapper,{waitUntil:"load",timeout:30_000});
    artifactFrame=page.frames().find(frame=>frame!==page.mainFrame());
    if(artifactFrame){
      await page.waitForTimeout(1200);
      const launch=artifactFrame.getByRole("button",{name:START_WORDS}).first();
      if(await launch.count()&&await launch.isVisible().catch(()=>false))await launch.click().catch(()=>{});
      await page.mouse.click(640,360).catch(()=>{});
      await page.waitForTimeout(150);
    }
    const keyedStart=artifactFrame?await snapshot(artifactFrame):null;
    if(keyedStart){
      await page.keyboard.down("w");
      await page.keyboard.down("Shift");
      await page.waitForTimeout(driveMs);
      await page.keyboard.up("Shift");
      await page.keyboard.up("w");
      await page.waitForTimeout(100);
    }
    const keyedEnd=artifactFrame&&keyedStart?await ending(artifactFrame):null;
    if(!baselineStart||!baselineEnd||!keyedStart||!keyedEnd)addFailure("camera_missing","Drone camera disappeared during matched movement smoke");
    else{
      // Prefer the simulated clock when the artifact clamps dt, so a slow headless
      // frame rate never reads as a slow aircraft. Fall back to wall clock when the
      // sim clock shows almost nothing rendered.
      const baselineSimMs=baselineEnd.simMs-baselineStart.simMs;
      const keyedSimMs=keyedEnd.simMs-keyedStart.simMs;
      const baseline=project(baselineStart.position,baselineEnd.position,baselineStart.direction,baselineSimMs>=400?baselineSimMs:driveMs);
      const keyed=project(keyedStart.position,keyedEnd.position,keyedStart.direction,keyedSimMs>=400?keyedSimMs:driveMs);
      const keyInfluenceMps=keyed.averageForwardMps-Math.max(0,baseline.averageForwardMps);
      const motion={...keyed,baseline,keyInfluenceMps,cameraChanged:Boolean(baselineEnd.cameraChanged||keyedEnd.cameraChanged)};
      result.metrics.motion=motion;
      if(motion.cameraChanged)addFailure("camera_swapped","Active camera changed during the control smoke; movement could be cinematic rather than user-driven");
      if(keyed.averageForwardMps<30||keyInfluenceMps<15)addFailure("flight_too_slow_or_blocked",`W + Shift averaged ${keyed.averageForwardMps.toFixed(1)} m/s with only ${keyInfluenceMps.toFixed(1)} m/s above the matched no-input run`);
    }
  }else if(VIDEO_TESTS.has(testId)){
    await page.keyboard.press("1").catch(()=>{});
    await page.keyboard.press("Space").catch(()=>{});
    await page.keyboard.press("q").catch(()=>{});
    await page.mouse.click(700,360).catch(()=>{});
    await page.waitForTimeout(700);
  }

  const visual=await artifactFrame.evaluate(()=>{
    const canvas=[...document.querySelectorAll("canvas")].find(item=>{
      const rect=item.getBoundingClientRect();return rect.width>100&&rect.height>100;
    });
    if(!canvas)return null;
    try{
      const sample=document.createElement("canvas");sample.width=80;sample.height=45;
      const ctx=sample.getContext("2d",{willReadFrequently:true});ctx.drawImage(canvas,0,0,80,45);
      const data=ctx.getImageData(0,0,80,45).data;
      let luma=0,lit=0;
      for(let i=0;i<data.length;i+=4){const y=.2126*data[i]+.7152*data[i+1]+.0722*data[i+2];luma+=y;if(y>18)lit++;}
      const pixels=data.length/4;return{meanLuma:luma/pixels,litFraction:lit/pixels};
    }catch(error){return{error:String(error?.message||error)}}
  });
  result.metrics.visual=visual;
  if(VIDEO_TESTS.has(testId)){
    if(!visual||visual.error)addFailure("visual_unreadable",visual?.error||"No large canvas was available for brightness sampling");
    else{
      const floor=testId==="diablo"?6:5;
      if(visual.meanLuma<floor)addFailure("scene_too_dark",`Canvas mean luminance is only ${visual.meanLuma.toFixed(1)}`);
    }
  }

  await page.waitForTimeout(250);
  const meaningfulErrors=[...new Set(errors)].filter(message=>
    !/Scripts "build\/three(?:\.min)?\.js" are deprecated/i.test(message)&&
    !/GPU stall|GL Driver Message/i.test(message)
  );
  result.errors=meaningfulErrors.slice(0,12);
  if(meaningfulErrors.length)addFailure("runtime_error",meaningfulErrors.join(" | "));
  result.ok=result.failures.length===0;
  await context.close();
}catch(error){
  const detail=String(error?.stack||error?.message||error);
  // A missing browser, a permission error or a Playwright install mismatch is a
  // harness problem, not a bad artifact: report it as unavailable so the runner
  // skips "repair" and never marks the row repair-needed on infrastructure.
  const infrastructure=/Executable doesn't exist|browserType\.launch|Looks like Playwright|playwright install|ENOENT|EACCES/i.test(detail);
  if(infrastructure){
    result.available=false;
    result.infrastructureError=detail.slice(0,1200);
  }else{
    addFailure("preflight_crash",detail);
  }
  result.errors=[...new Set(errors),String(error?.message||error)].slice(0,12);
  result.ok=false;
}finally{
  if(browser)await browser.close().catch(()=>{});
}

process.stdout.write(`PG_ARTIFACT_SMOKE:${JSON.stringify(result)}\n`);
