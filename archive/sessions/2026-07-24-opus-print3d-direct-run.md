> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Opus 5 Printable Object direct terminal run - Friday, July 24, 2026 17:04 EDT

## Focus
Claude Opus 5's Printable Object (print3d) test in the AFK benchmark queue died with error "terminated" (OpenRouter stream-drop). Matt needed the result fast for a new-model-drop YouTube video. The task was to run print3d directly against OpenRouter in the terminal, bypassing the queue, and submit the result into the studio so the queue's remaining tests could continue in parallel.

## What changed
- No repo files were permanently modified. A temporary runner script `run-print3d.mjs` was created, used, then deleted at the end of the session. `gen-script.mjs` was an intermediate build artifact, also deleted.
- `results.db` gained result ID 432: Claude Opus 5, Printable Object, status `complete`, 6125 chars of cleaned OpenSCAD output, `finish=stop`. Submitted via POST to `/api/results` on localhost:8777. Uns scored (awaiting rubric scoring in the studio UI).
- Result ID 425 (the original queue's print3d failure, `error="terminated"`, `output=null`) remains in the DB as a superseded record. It can be left or deleted manually.

## Bugs found and root causes
- **Symptom:** Queue print3d result (#425) failed with `error: "terminated"`, `finish_reason: null`, `output: null` after ~28 minutes.
- **Root cause:** OpenRouter SSE stream-drop on a long xhigh reasoning run. The server comments at `server.mjs:44` call this out: "Frontier XHIGH builds often die on OpenRouter stream-drop / 5xx with 0 output." The provider-retry loop (2 retries, `server.mjs:46`) exhausted and gave up on the item. The word "terminated" comes from Node undici's fetch layer when the SSE socket closes mid-stream, not from server.mjs code.
- **Second failure mode discovered:** Opus 5 at xhigh burns the ENTIRE token budget on reasoning and emits 0 chars of code. This happened at maxTokens=32768 (finish=length, 11347 reasoning tokens, 0 output) AND at maxTokens=65536 (~72k reasoning chars, 0 output). Only at maxTokens=131072 (the server's cap) did Opus finally transition from thinking to writing code after ~25.5 minutes.
- **Fix for the direct run:** The temporary `run-print3d.mjs` replicated `server.mjs` `runSimpleTest` logic (provider retry, reasoning-budget expansion via `expandedCompletionBudget`, truncation-continue nudge, salvage from reasoning stream) but started at maxTokens=131072 instead of the test's default 32768. This gave Opus enough room to both reason (29788 reasoning tokens) and emit code (6125 chars).

## Gotchas for future agents
- **Opus 5 xhigh on print3d is a known reasoning-budget hog.** It will consume whatever token budget you give it on reasoning alone. 32768 = 0 output. 65536 = 0 output. 131072 = success with 29788 reasoning tokens and 6125 chars of code. If you need to rerun print3d for Opus, start at 131072 or expect failure.
- **The server's `expandedCompletionBudget` logic (`server.mjs:789`) does handle this case** by doubling the budget and sending `REASONING_RETRY_NUDGE`, but the inner loop is capped at `attempt < 2` (`server.mjs:1063`), so it only gets one expansion pass. From 32768 it expands to ~65536, which still wasn't enough. The server would need a higher starting budget or more expansion passes to handle Opus xhigh on print3d automatically.
- **The queue auto-continues after a failed item.** print3d failed, was marked `error`, and the job moved on to Sales Page automatically. The job (`98a14d06-45c0-416b-a36e-4d5d24c9de07`) continued running the remaining 6 tests. Do not assume a failed item kills the whole job.
- **"needs retry" in the studio UI (tester.html:785) is just a label** for any result with `status="error"` or `status="interrupted"`. It is not a server-side state.
- **The `current_json` column in the `jobs` table is the live progress tracker.** It contains `{model, test, testId, phase, elapsedMs, chars, reasoningChars, maxTokens, attempt, providerAttempt}`. Query it to check if a run is alive or hung. Sample it twice a few seconds apart: if `elapsedMs` and `reasoningChars` are climbing, the stream is alive even if `chars` is 0.
- **xhigh IS max reasoning.** The valid set is `none, minimal, low, medium, high, xhigh` (`server.mjs:741`). Opus 5 is configured `reasoning_level: "xhigh"` (model ID 9000004). Do not assume there is a level above xhigh.
- **Do NOT kill all Node processes to stop a stuck run.** Pi is a Node process. Kill by PID only.
- **Writing JS files via bash heredocs on Windows mangles backslash-n escapes.** Use the `write` tool directly for any file containing `\\n` in string literals. Heredocs turn `\\n` into literal newlines inside string constants, breaking syntax.

## Open items
- **Rubric scoring needed.** Result 432 is in the studio as `complete` but unscored. Matt needs to open the studio (http://localhost:8777), find Claude Opus 5 under Printable Object, and score correctness (0-70) + quality (0-30) against the 5 checks in `benchmark-config.mjs` (renders, manifold, recognizable TARDIS, functional cradle, printable base).
- **Result 425 cleanup.** The original failed queue print3d result (#425) is still in the DB. It could be deleted or left as a historical record. 432 supersedes it.
- **Server-side fix for Opus xhigh print3d.** The server's inner retry loop starts at `test.maxTokens` (32768 for print3d) and only expands once. To make the queue handle Opus xhigh on print3d automatically, either raise print3d's `maxTokens` in `benchmark-config.mjs:198` or add more expansion passes in the `while(attempt<2)` loop at `server.mjs:1063`. This is a config/fairness decision for Matt, not something to change without asking.
- **The queue job (98a14d06) was still running** the remaining tests (Sales Page was in progress, riddle/hardproblem/tool-loop/fake-bug/gridforge queued) when this session ended. Check `jobs` table or the studio for completion status.

## How to verify / useful commands
- Check job status: `node --experimental-sqlite -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync("results.db");console.log(JSON.stringify(db.prepare("SELECT status,done,failed,total,current_json FROM jobs WHERE id=?").get("98a14d06-45c0-416b-a36e-4d5d24c9de07")))'`
- Check result 432: `curl -s http://localhost:8777/api/results?modelId=9000004 | node -e 'process.stdin.on("data",d=>{const r=JSON.parse(d);console.log(r.filter(x=>x.test_id==="print3d").map(x=>({id:x.id,status:x.status,score:x.score,date:x.date})))})'`
- Studio UI: http://localhost:8777
- The direct run log is at `.runs/print3d-direct.log` (kept for reference).

## Anything else
- Model ID 9000004 = Claude Opus 5, openrouter_id `anthropic/claude-opus-5`, configured reasoning_level xhigh.
- The direct run cost $2.89 (115,523 completion tokens at OpenRouter pricing). The queue's failed attempt (#425) cost nothing since it produced no billable output before the stream dropped.
- The key video narrative: Opus 5 xhigh spent 25.7 minutes and 29,788 reasoning tokens thinking about the TARDIS geometry before writing a single line of OpenSCAD. At the default 32k budget it failed completely. At 65k it still failed. Only at 131k (the server max) did it succeed. This is the frontier reasoning tax.
- Temp files `run-print3d.mjs` and `gen-script.mjs` were deleted at session end. If a future agent needs to rerun, the script logic is described in the "Bugs found" section above: replicate `server.mjs` `runSimpleTest` with `reasoning: {effort:"xhigh"}` and start at maxTokens=131072, POST the cleaned OpenSCAD output to `http://localhost:8777/api/results` with `{modelId:9000004, testId:"print3d", output, autoScore:false}`.
