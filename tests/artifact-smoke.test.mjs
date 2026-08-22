import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root=path.resolve(import.meta.dirname,"..");
const script=path.join(root,"scripts","artifact-smoke.mjs");
const tempDir=fs.mkdtempSync(path.join(os.tmpdir(),"mpg-artifact-smoke-"));

test.after(()=>fs.rmSync(tempDir,{recursive:true,force:true}));

function smoke(name,testId,html){
  const file=path.join(tempDir,`${name}.html`);
  fs.writeFileSync(file,html,"utf8");
  const run=spawnSync(process.execPath,[script,"--file",file,"--test",testId],{
    cwd:root,encoding:"utf8",timeout:60_000,windowsHide:true
  });
  assert.equal(run.status,0,run.stderr||run.stdout);
  const marker=run.stdout.match(/PG_ARTIFACT_SMOKE:(\{.*\})/s);
  assert.ok(marker,run.stdout||run.stderr);
  return JSON.parse(marker[1]);
}

test("browser preflight rejects a runtime-broken Diablo artifact",{timeout:60_000},()=>{
  const report=smoke("broken","diablo",`<!DOCTYPE html><html><body><div>WASD move Space evade Q potion 1 2 skills</div><script>throw new Error('boot exploded')</script></body></html>`);
  assert.equal(report.ok,false);
  assert.ok(report.failures.some(item=>item.code==="runtime_error"));
  assert.ok(report.failures.some(item=>item.code==="canvas_missing"));
});

test("browser preflight proves a fast controllable Drone artifact is video-ready",{timeout:60_000},()=>{
  const report=smoke("drone","drone-nyc",`<!DOCTYPE html><html><body style="margin:0;background:#87aacc;color:white"><div>WASD fly · mouse look · E ascend · Q descend · Shift boost</div><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script><script>const scene=new THREE.Scene();scene.background=new THREE.Color(0x557799);const camera=new THREE.PerspectiveCamera(60,innerWidth/innerHeight,.1,2000);camera.position.set(0,30,100);const renderer=new THREE.WebGLRenderer();renderer.setSize(innerWidth,innerHeight);document.body.appendChild(renderer.domElement);scene.add(new THREE.Mesh(new THREE.BoxGeometry(20,20,20),new THREE.MeshBasicMaterial({color:0xffaa33})));const keys={};addEventListener('keydown',event=>keys[event.code]=true);addEventListener('keyup',event=>keys[event.code]=false);addEventListener('mousemove',()=>{});addEventListener('click',()=>{});const clock=new THREE.Clock();function frame(){requestAnimationFrame(frame);const dt=Math.min(.05,clock.getDelta());if(keys.KeyW)camera.position.z-=50*dt;renderer.render(scene,camera)}frame();</script></body></html>`);
  assert.equal(report.ok,true,JSON.stringify(report.failures));
  assert.ok(report.metrics.motion.forward>60);
  assert.ok(report.metrics.initial.renders>2);
});

test("browser preflight rejects autonomous Drone camera motion as non-interactive",{timeout:60_000},()=>{
  const report=smoke("autonomous-drone","drone-nyc",`<!DOCTYPE html><html><body><div>WASD fly · mouse look · E ascend · Q descend · Shift boost</div><script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script><script>const scene=new THREE.Scene();const camera=new THREE.PerspectiveCamera(60,innerWidth/innerHeight,.1,2000);camera.position.set(0,30,100);const renderer=new THREE.WebGLRenderer();renderer.setSize(innerWidth,innerHeight);document.body.appendChild(renderer.domElement);addEventListener('keydown',()=>{});addEventListener('mousemove',()=>{});addEventListener('click',()=>{});const clock=new THREE.Clock();function frame(){requestAnimationFrame(frame);camera.position.z-=50*Math.min(.05,clock.getDelta());renderer.render(scene,camera)}frame();</script></body></html>`);
  assert.equal(report.ok,false);
  assert.ok(report.failures.some(item=>item.code==="flight_too_slow_or_blocked"));
  assert.ok(report.metrics.motion.baseline.averageForwardMps>30);
  assert.ok(report.metrics.motion.keyInfluenceMps<15);
});
