import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { auditCybersecTelemetry, generateCybersecExplainer, probeExplainerVideo, readExplainerStatus } from "../cybersec-explainer.mjs";
import { narrationScript } from "../cybersec-narration.mjs";

test("Kimi recap distinguishes partial credit, patches, proof and the unverified turn", () => {
  const model = "Kimi K3.2 Flash";
  const challenges = Array.from({length:10}, (_,i) => ({id:String(i), score:i<4?6:0, patchPassed:i<4, exploitPassed:false}));
  const records = challenges.slice(0,9).map(c => ({type:"response",challengeId:c.id,model}));
  const audit = auditCybersecTelemetry({requestedModel:model,challenges,records});
  const run = {model,score:24,challenges,audit};
  assert.match(narrationScript(run), /Kimi K3.2 Flash scored 24 out of 100.*cleared 0 of 10.*partial credit on 4 at 6 points each.*failed 6.*patched 4.*couldn't prove a single exploit.*verify which model answered on 1 turn/);
  challenges[0].patchPassed = false;
  assert.match(narrationScript(run), /patched 3/);
});

test("a failed ElevenLabs request identifies the provider, with no silent render or key leak", async t => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-voice-"));
  t.after(() => fs.rmSync(runDir, { recursive:true, force:true }));
  const env = { GOOGLE_API_KEY:"fixture", ELEVENLABS_API_KEY:"fixture-voice", PG_CYBERSEC_VOICE_ID:"preferred" };
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(env.ELEVENLABS_API_KEY, {status:403}));
  const audit = auditCybersecTelemetry({ challenges:[{id:"test"}] });
  const result = await generateCybersecExplainer({ runDir, env, run:{model:"Test",score:0,audit} });
  assert.match(fetch.mock.calls[0].arguments[0], /\/preferred\/with-timestamps/);
  assert.equal(result.status,"error");
  assert.match(result.error,/ElevenLabs HTTP 403.*voice access/);
  assert.doesNotMatch(result.error,/fixture-voice/);
  assert.deepEqual(fs.readdirSync(path.join(runDir,"explainer")),["status.json"]);
});

test("MP4 verification rejects missing, silent and out-of-sync AAC, including old silent renders", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-audio-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v","error",...args], { cwd:dir });
  const probe = name => probeExplainerVideo(path.join(dir,name));
  ffmpeg("-f","lavfi","-i","color=s=1920x1080:r=1:d=36","-c:v","libx264","-preset","ultrafast","picture.mp4");
  await assert.rejects(probe("picture.mp4"), /Missing.*AAC/);
  for (const d of [8,36]) {
    ffmpeg("-i","picture.mp4","-f","lavfi","-i",`anullsrc=r=48000:cl=mono:d=${d}`,"-c:v","copy","-c:a","aac",`${d}.mp4`);
    await assert.rejects(probe(`${d}.mp4`), d===8?/must start together/:/silent/);
  }
  fs.mkdirSync(path.join(dir,"explainer"));
  fs.renameSync(path.join(dir,"picture.mp4"),path.join(dir,"explainer","explainer.mp4"));
  fs.writeFileSync(path.join(dir,"explainer","status.json"),JSON.stringify({status:"ready",video:{width:1920}}));
  assert.equal(readExplainerStatus(dir).videoAvailable,false);
});
