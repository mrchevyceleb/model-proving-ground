> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Manual model + result entry - Thursday, July 10, 2026

## Focus
Matt wanted to document benchmark results for models he runs himself through his own CLI (e.g. expensive models like Claude Opus 4.5 at $50/output token) without spending OpenRouter budget. He asked for "the least complicated solution": add the model in the studio and document the result by pasting the output he got.

## What changed
- **Manual model source.** Added a third catalog tab "Manual / external" that adds a model with just a display name + provider. No OpenRouter id validation, no queue. The server generates a unique synthetic `openrouter_id` `manual/<slug>` via `legacySlug` (slug+hash). Re-adding an archived manual model unarchives and preserves its existing provider/color. Cross-source slug conflicts return 409.
- **POST /api/results (document result endpoint).** A new write endpoint that creates a result directly from pasted output. Body: `modelId` + `testId` + `output` (required), optional `notes`, `cost`, `durationMs`, `correctness`. Validates model exists (404) and test is real (400). Derives `type` from `test.outputType`, sets `status='complete'`, `scored=0`, `source='manual'`, stamps created/completed/date. Stores cost in `usage_json {cost}` (null when absent), stores `duration_ms`, stores `correctness` if given (agent tests). `readBody` limit raised to 5MB so large game HTML fits.
- **Results `source` column.** Added via the existing RESULT_COLUMNS migration block, default `'auto'`. Manual results get `'manual'`. `publicResult` spreads `...row` so it reaches the browser.
- **Queue guard.** `POST /api/jobs` now returns 400 if any selected model has `source==='manual'` ("Manual models can't be auto-run. Use Document result instead."). Prevents accidental OpenRouter calls.
- **Studio UI (tester.html).** Manual / external catalog tab with an inline add-model form. `canRunModel()` returns false for manual models so Run disables. Model hero shows a primary "Document results" button (enabled for manual) plus a universal "Document" secondary button; per-test run buttons open the document modal pre-filled with that test for manual models. MANUAL badges (amber) in roster, hero, and leaderboard. New `manualResultModal`: test dropdown (7 tests), output textarea, optional cost/duration/notes, agent-aware hint. `openDocumentResult`/`saveManualResult`/`updateManualResultHint`. On save the inspector opens for scoring.
- **Scoring.** Reuses the existing rubric inspector unchanged for build/reason tests. For manual agent-test results, `renderScorePanel` renders an editable correctness number input (0-70) instead of the static auto-grader block, with copy "No auto-grader ran for this manual entry." The correctness field defaults empty when absent and Save is blocked until a value is entered. Inspector head subtitle shows a MANUAL tag and "no cost" when cost is null.
- **Rerun for manual models.** The inspector Rerun button reopens the document modal (pre-filled) for manual models instead of calling runBenchmarks (which would reject them).
- **Tests.** 4 new server tests: manual model add/re-add/queue-reject (400); POST /api/results full flow through scoring; validation rejections (400/404); agent-test manual result with provided correctness.

## Verification
- `npm run check` clean.
- `npm test` 26/26 pass (was 22, +4 new).
- Playwright (isolated, server on 8777): added a manual model via the Manual / external tab, confirmed MANUAL badge in roster/hero/leaderboard, Document results button enabled and Run disabled, documented a Halo result (HTML output + cost + duration), confirmed artifact rendered in the sandboxed iframe, scored via rubric, confirmed partial average on the leaderboard. Documented a Tool Endurance result and confirmed the editable correctness field (empty default, save blocked until entry), rerun reopens the document modal, "no cost" subtitle for absent cost. Zero console errors/warnings.
- Cleaned QA data and .playwright-mcp artifacts.

## Codex-Fix result
One scoped pass at task end (GPT-5.6-Sol, high effort). Findings about THIS session's code were all fixed:
- P1 (tester.html): manual agent correctness defaulted to 0 and Save accepted it as definitive. Fixed: input defaults empty, Save blocked until a value is entered.
- P1 (tester.html): Rerun button broke for manual-model results (called runBenchmarks, which rejected them). Fixed: rerun reopens openDocumentResult for manual models.
- P2 (server.mjs): re-adding an archived manual model reset provider to "Manual" and reassigned color. Fixed: preserves existing provider/color when omitted.
- P2 (server.mjs/tester.html): omitted cost stored as 0 and displayed as misleading "<$0.0001". Fixed: stores null, inspector shows "no cost".
- P2 (tester.html): double-click on Save could create duplicate results. Fixed: button disables + busy guard during save.

Left out of scope (pre-existing code from prior uncommitted sessions, already tracked as open items in their session logs, NOT this session's work): the `/api/results/:id/play` unsandboxed top-level HTML route (P0 #3 in prompt-viewer log), reasoning-budget usage accumulation across retries, stitchContinuation full-artifact validation, readBody socket-destroy on oversize, and the window.open noopener popup-detection quirk.

## Gotchas
- `legacySlug` includes a hash of the name, so synthetic `manual/<slug>` ids are effectively unique per distinct name. Re-adding the same name unarchives the original row (same slug+hash).
- A manual model never has an API route. `canRunModel` is false for it, the queue rejects it, and the hero/test-card run actions route to the document modal instead. Do not wire manual models into the OpenRouter queue.
- `clampInt` returns null for non-finite input; `duration_ms`/`correctness` columns are nullable so null is the correct "not provided" sentinel, not 0.
- `readBody` default max is 1MB; the document endpoint passes 5MB explicitly. Halo/XCOM outputs are typically 30-60KB but pasted OpenSCAD/text can be larger.
- Pasted HTML artifacts still flow through the existing `injectSandbox` iframe (no `allow-same-origin`, CSP `connect-src 'none'`). Manual entry adds no new attack surface beyond the existing artifact rendering.

## Open items
- None for this feature.

## Files touched
- `server.mjs`
- `tester.html`
- `tests/server.test.mjs`
- `TASKS.md`
- `Sessions/2026-07-10-manual-entry.md`
