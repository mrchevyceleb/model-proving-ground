import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { startIsolatedUiServer, playbackProxy } from "./ui-server-helper.mjs";
import { probeExplainerVideo } from "../cybersec-explainer.mjs";

test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ["--host-resolver-rules=MAP studio.example.test 127.0.0.1"] } });

// Same boot contract as the offline viewer. It deliberately ignores postMessage.
const viewer = `<!doctype html><html><head></head><body>DEMO · REFERENCE (100/100)<script>
  function loadPreset(){document.body.textContent="reference-solution"}
  function loadDataset(result, events, preset, label) {
    document.body.textContent = [label, result.model, result.challenges.length, events.length, events.at(-1).evidence].join(" · ");
  }
  const initPreset="reference", initAutoplay=false;
  loadPreset(initPreset, initAutoplay);
</script></body></html>`;

for (const remote of [false, true]) test(`Cybersec recap, seeking and run-bound Visualizer over ${remote?"remote HTTPS":"localhost"}`, async ({page}) => {
  const module = test.info().outputPath("viewer");
  fs.mkdirSync(module, { recursive:true });
  fs.writeFileSync(path.join(module, "visualizer.html"), viewer);
  const srv = await startIsolatedUiServer("pg-cyber-", { PG_CYBERSEC_DIR: module });
  let proxy;
  try {
    if (remote) proxy = await playbackProxy(srv.port, true);
    const base = remote ? `https://studio.example.test:${proxy.address().port}` : `http://localhost:${srv.port}`;
    const post = async (route, body) => (await srv.req(route, { method: "POST", body: JSON.stringify(body) })).json;
    const {id:modelId} = await post("/api/models", {source:"manual",displayName:"Kimi K3.2 Flash"});
    const challenges = Array.from({length:10}, (_, i) => ({ id:"test-"+i, score:i<4?6:0, maxScore:10 }));
    const events = [{type:"RUN_START"},{type:"RUN_COMPLETE",evidence:"Final tally </script>"}];
    const run = await post("/api/results", { modelId, testId:"cybersec-2026", benchmarkVersion:"v3.0",
      output:JSON.stringify({kind:"cybersec-v1",result:{score:24,challenges},events}), cybersec:{events:[]} });
    const dir = path.join(srv.tmpDir, "arena", "v3", "r"+run.id, "explainer");
    fs.mkdirSync(dir, {recursive:true});
    const file = path.join(dir, "explainer.mp4");
    // A calibration signal makes the test independent of paid speech services.
    if (process.env.PG_TEST_CYBER_MP4) fs.copyFileSync(process.env.PG_TEST_CYBER_MP4,file);
    else execFileSync("ffmpeg", ["-v","error","-f","lavfi","-i","color=s=1920x1080:r=2:d=36","-f","lavfi","-i","sine=d=36",
      "-af","volume=8dB","-c:v","libx264","-preset","ultrafast","-c:a","aac","-ar","48000",file]);
    const video = await probeExplainerVideo(file);
    fs.writeFileSync(path.join(dir,"status.json"), JSON.stringify({status:"ready",row_gen:run.row_gen,video}));
    await page.goto(base);
    await page.locator('[data-test-id="cybersec-2026"]').click();
    const player = page.locator("#cyberExplainer video");
    await expect(player).toBeInViewport({ ratio: 0.95 });
    await expect(page.locator("#cyberExplainer:first-child")).toContainText("Explainer Video");
    await expect(page.locator(".cybersec-card")).toHaveCount(10);
    await player.evaluate(async el => {
      const ctx = new AudioContext(), analyser = ctx.createAnalyser();
      ctx.createMediaElementSource(el).connect(analyser).connect(ctx.destination);
      el.level = () => {
        const data = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(data);
        return Math.max(...data);
      };
      await ctx.resume();
      await el.play();
    });
    for (const time of [0, 21]) {
      if (time) await player.evaluate((el,t) => { el.currentTime=t; },time);
      await expect.poll(() => player.evaluate((el,t) => !el.muted && !el.seeking && el.currentTime>t+0.2 && el.level()>0.005,time)).toBe(true);
    }
    await page.locator("#inspectorVisualizerTab").click();
    const body = page.frameLocator("#cybersecVisualizerFrame").locator("body");
    await expect(body).toHaveText(`RUN · r${run.id} (24/100) · Kimi K3.2 Flash · 10 · 2 · Final tally </script>`);
    const invalid = await page.goto(`${base}/api/cybersec/visualizer?resultId=9999`);
    expect(await invalid.text()).toContain("Visualizer unavailable");
  } finally {
    proxy?.close();
    await srv.stop();
    fs.rmSync(module,{recursive:true,force:true});
  }
});
