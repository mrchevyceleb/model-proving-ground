> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Frontier model timeouts

Date: 2026-07-10

## Focus

GLM 5.2 full battery exposed a harness timeout that was too short for full-thinking frontier builds.

## What changed

Raised completion timeouts in `server.mjs` and `agent-runner.mjs`:

| Path | Old | New |
|---|---|---|
| Simple stream (`streamSimpleCompletion`) | 20 min | **90 min** (`PG_SIMPLE_TIMEOUT_MS`) |
| Whole agent child | 25 min | **60 min** (`PG_AGENT_TIMEOUT_MS`) |
| Per agent LLM step | 3 min | **15 min** (`PG_AGENT_STEP_TIMEOUT_MS`) |

## Bugs found and root causes

- **Halo result 62 / Print result 64 (GLM 5.2):** status error, `The operation was aborted due to timeout`, duration exactly ~1200000 ms, empty output.
- **Root cause:** hard `AbortSignal.timeout(20*60_000)` on simple OpenRouter streams. Not a model grading failure.
- Halo had begun streaming HTML (~23k chars) before the wall. Print stayed in pure reasoning (~70k+ reasoning chars, 0 OpenSCAD) until the wall.
- Studio "needs retry" is the UI label for these error rows.

## GLM 5.2 battery snapshot (results 62-69)

- Halo: timeout fail
- Tactical Grid: complete 27.9k HTML
- Printable Object: timeout fail
- Sales Page: complete 44.3k HTML (~71s)
- Reasoning Trap: FINAL 5 (correct)
- Twisted Problem: ~77.45 (correct)
- Tool Endurance: 25/25, 70/70 auto, 8 steps
- Skepticism: 10/10, 70/70 auto, 4 steps

## Gotchas for future agents

- Full thinking stays on. Do not lower reasoning effort to "fix" timeouts. Raise wall-clock budgets instead.
- Reasoning can grow past the nominal `maxTokens` display for some providers; wall clock still kills the fetch.
- Timeout abort currently discards in-flight stream buffers. Partial salvage on timeout is still an open improvement.
- Studio must be restarted after timeout constant changes.

## Open items

- Re-run GLM Halo + Printable Object under the 90 min budget
- Score remaining unscored GLM artifacts (Tactical, Sales, quality on agents/reason)
- Optional later: save partial stream on timeout instead of empty error rows

## How to verify

1. Restart `node server.mjs`
2. Confirm health ok
3. Re-run only Halo + Print for `z-ai/glm-5.2`
4. Confirm runs can exceed 20 minutes without `aborted due to timeout`
