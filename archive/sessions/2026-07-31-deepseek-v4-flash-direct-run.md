> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: DeepSeek V4 Flash 0731 direct benchmark run

## Focus
Run `deepseek/deepseek-v4-flash-0731` at xhigh reasoning through the full Season 2 battery after OpenRouter rejected its only endpoint under the account privacy policy.

## Outcome
The direct DeepSeek API was used with model `deepseek-v4-flash`, `thinking.type=enabled`, and `reasoning_effort=max`. Model roster ID `9000009` now has complete outputs for all nine tests:

- 517: Reasoning Trap, 100
- 519: Halo Arena, awaiting rubric scoring
- 520: Twisted Problem, 100
- 521: Tactical Grid, awaiting rubric scoring
- 522: Printable Object, awaiting rubric scoring
- 523: Sales Page, awaiting rubric scoring
- 524: GridForge, awaiting rubric scoring
- 525: Tool Endurance, 100
- 526: Skepticism Audit, 87

The studio reports suite coverage 9/9 and scored coverage 4/9. Five build artifacts need visual/manual rubric scoring before a final leaderboard score is available.

## Code changes
- `server.mjs`: OpenRouter reasoning requests now send boolean `include_reasoning` alongside `reasoning.effort`.
- `agent-runner.mjs`: added direct DeepSeek credential selection, fail-closed DeepSeek endpoint validation, provider-specific thinking fields, redirect blocking, and xhigh to max mapping.
- `scripts/mpg-drive.mjs`: added direct DeepSeek credentials and request fields, max-effort budget expansion, long retry windows, fail-closed base URL validation, redirect blocking, and a `--max-tokens` override.
- `scripts/manual-kimi-agent-run.mjs`: forwards `--source` to the canonical agent runner for direct-provider agent tests.
- `tests/provider-routing.test.mjs`: verifies DeepSeek keys cannot be routed to foreign endpoints and guards max-effort mappings.

## Verification
- `npm run check`: passed.
- `node --test tests/provider-routing.test.mjs`: 2/2 passed.
- Existing test suite passed through test 48. The pre-existing stale test `a second server on the same DB refuses with a lock error` hangs because `server.mjs` now intentionally has no local file lock for explicit side databases. The three tests after it were run separately and passed.
- Playwright verified the DeepSeek workbench shows `Suite coverage · 9/9 complete`, xhigh thinking on all results, and the expected five `needs scoring` build artifacts.
- Server restarted on port 8777 and `/api/health` is healthy.

## Codex-Fix
Codex found one P0 and three P1 issues. All were fixed:
- Prevented the DeepSeek key from being sent to a non-DeepSeek endpoint.
- Preserved xhigh as max effort even when the catalog does not pre-map the value.
- Gave DeepSeek retries a real total deadline instead of one minute after the first timeout.
- Removed contradictory `reasoning_effort` when thinking is disabled.

## Cleanup
Temporary API key, direct model catalog, OpenRouter research files, and local job scripts were removed. The direct run logs and agent sandboxes remain under `.runs/` for evidence and are gitignored.
