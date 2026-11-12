> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Reasoning Budget Exhaustion Fix - Friday, July 10, 2026

## Focus
Matt's Xiaomi MiMo-V2.5-Pro Halo Arena run failed with NEEDS RETRY. He asked for root cause and a harness fix so AFK runs do not need babysitting.

## Root cause
Not a fake UI spinner and not a network flake.

- Result 32 / job `b24d4aab-a42c-452e-8df7-6a5c2a39ed3c`
- Error: `Model returned no output (finish=length, reasoningChars=58208)`
- Usage: `completion_tokens=20000`, `reasoning_tokens=18815`, content output empty
- Halo Arena `maxTokens` was 20000
- On OpenRouter, reasoning models share `max_tokens` across thinking + answer
- MiMo burned nearly the entire budget thinking, hit `finish=length`, and never emitted the game HTML

## What changed
- Raised build-test token budgets:
  - Halo Arena / Tactical Grid: 20000 -> 48000
  - Printable Object: 5000 -> 12000
- Simple-test runner now auto-retries once when:
  - output is empty
  - `finish_reason === "length"`
  - reasoning is present via streamed deltas OR `usage.completion_tokens_details.reasoning_tokens`
- Retry expands `max_tokens` using actual usage / reasoning burn, capped at 100000
- One parent AbortController covers all attempts so Cancel still works between retries
- Progress phase becomes `retrying after reasoning budget`
- Error copy now explains reasoning budget exhaustion instead of a vague empty-output message
- Success and failure metadata store `reasoningChars`, `attempts`, and `maxTokens`
- Regression test covers the empty-reasoning-then-retry path via LM Studio mock

## Verification
- `npm run check` passes
- `npm test` passes all 19 tests, including the new reasoning-budget retry test
- Studio server restarted on `http://127.0.0.1:8777` with new config (`halo maxTokens 48000`)

## Gotchas
- A higher first budget still helps; retry is the safety net for heavy reasoners
- Auto-retry only triggers on empty content + length + reasoning. Partial cut-off answers are still accepted
- Retry can roughly double cost/time for pathological reasoners. That is intentional so AFK queues recover
- Queue idle `queueRunning:false` is normal; it flips true only while a job is actively processing

## Follow-up (same day)
Matt rejected any approach that lowers thinking effort. Correct policy:
- Never send `reasoning.effort=low` or `reasoning.max_tokens` caps
- Keep full thinking depth for every model
- Raise total `max_tokens` so full reasoning + answer both fit
- Build prompts get a delivery rule: think fully, but visible answer must be the artifact
- On empty `finish=length` after full reasoning, retry with HIGHER total budget + delivery nudge, still no thinking cap

Current simple budgets: halo/xcom 65536, print3d 32768, riddle 8192, hardproblem 16384. Retry ceiling 131072.

## Open items
- Optional later: surface reasoning burn live in the workbench so long thinking looks intentional, not stuck
- Do not add low-thinking modes without Matt explicitly asking

## Files touched
- `benchmark-config.mjs`
- `server.mjs`
- `tests/server.test.mjs`
- `Sessions/2026-07-10-reasoning-budget.md`
