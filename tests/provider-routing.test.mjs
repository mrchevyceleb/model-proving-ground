import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root=path.resolve(import.meta.dirname,"..");

test("DeepSeek agent source refuses to send its key to a foreign endpoint",()=>{
  const result=spawnSync(process.execPath,[
    "agent-runner.mjs","tool-loop",
    "--model","deepseek-v4-flash",
    "--source","deepseek",
    "--endpoint","https://example.com/chat/completions",
    "--reasoning","xhigh"
  ],{
    cwd:root,
    encoding:"utf8",
    env:{ ...process.env, DEEPSEEK_API_KEY:"test-deepseek-secret", OPENROUTER_API_KEY:"test-openrouter-secret" },
    timeout:10_000
  });
  assert.equal(result.status,1);
  assert.match(result.stderr,/only allows https:\/\/api\.deepseek\.com\/chat\/completions/i);
  assert.doesNotMatch(result.stdout+result.stderr,/test-deepseek-secret|test-openrouter-secret/);
});

test("DeepSeek max-effort aliases and disabled-thinking fields stay explicit",()=>{
  const agent=fs.readFileSync(path.join(root,"agent-runner.mjs"),"utf8");
  const driver=fs.readFileSync(path.join(root,"scripts","mpg-drive.mjs"),"utf8");
  for(const source of [agent,driver]){
    assert.match(source,/level==="xhigh"\|\|level==="max"\?"max":"high"/);
    assert.match(source,/level==="none"/);
  }
  assert.match(agent,/if\(SOURCE==="openrouter"\) fields\.include_reasoning=/);
  assert.match(driver,/reasoningLevel === "xhigh" \|\| reasoningLevel === "max"/);
});
