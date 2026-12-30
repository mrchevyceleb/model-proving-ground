# Operational Reference - Stone Labs Proving Ground

> **Active Battery: V3 (`v3.0`, 9 tests).** Historical V2 (`v2.0`, 8 tests) is preserved verbatim for comparison. See `AGENTS.md` and `README.md` for the current V3 lineup and workflow. Historical records in `archive/` are not runnable instructions.

Guidance for coding agents working in this repository.

## What this is

A repeatable professional benchmarking studio for AI models. Every model runs through the active 9-test V3 (`v3.0`) battery (with historical V2 `v2.0` preserved alongside it) and receives a 0 to 100 score per test.

Keep the implementation lightweight. Do not turn it into a framework application. There is no React, bundler, or build step. `tester.html` remains a self-contained interface and the Node server uses built-in modules only.

## Historical V2 battery (`v2.0`, preserved verbatim)

Do not modify V2 test definitions or prompts.

| # | Test | Measures |
|---|---|---|
| 1 | Margit Boss Fight | Elden Ring boss clone: combat feel, dodge timing, lock-on, boss patterns |
| 2 | Cybertruck Showroom | Carvana-style 3D viewer: modeling from code, moving parts, interior |
| 3 | Banana Drama | SVG animation, character acting, comic timing |
| 4 | Comic Page Studio | App building: parsing, layout engine, procedural art, PNG export |
| 5 | Website Remake | Vision: rebuilds stonelabsstudio.com from 10 screenshots and a description of the motion |
| 6 | Fifth Avenue Drone | First-person 3D flight, procedural Manhattan, landmarks, atmosphere and control feel |
| 7 | NBA 2K Clone | Team AI, ball physics, shot timing, game feel |
| 8 | Pengi Trailer | 45-second HyperFrames game trailer on fixed music |

Every test takes one score, 0 to 100, set on a single slider in the inspector (or autograded for Cybersec 2026): Matt grades the run, the leaderboard averages active tests in the selected battery, and all tests weigh the same. Retired V3 tests remain viewable in history without counting toward the active 9-test V3 average. The canonical definitions and prompts live in `benchmark-config.mjs`.

## One-shot harness (V2)

All eight tests use the `oneshot` tier. The model gets an empty folder and list, read, write, append and done tools, and nothing that runs code, so "no testing, no fixes" holds by construction. The folder is then bundled into one HTML document by `oneshot-bundle.mjs` so the existing viewer, sandbox, export and sync keep working. No playback patches, preflight or repair ever touch these results; do not add any.

A failed run is the worst outcome on launch day, so the runner checkpoints every step to `C:/pg-arena/v2/r<resultId>/` and resumes from there. There is no step cap and no clock: a run ends only when the model is done or the run is truly dead. Dead means a stream silent for 15 minutes or sending only keepalives for an hour (both retry), a provider with no good response for 4 hours, or a runner silent for an hour. Claude Code runs get the model's full output limit, not Claude Code's lower default. Routes switch automatically between OpenRouter and the direct provider where one exists. Too-high token limits step down by themselves, and a run the provider stops still shows whatever was written. A model that can't read images gets N/A on Website Remake.

Anthropic models run through Claude Code on Matt's subscription and OpenAI models through Pi on the ChatGPT plan (`oneshot-cli.mjs`), with the same system prompt, file tools only and no shell, web or subagents. Pi's file tools can reach the whole machine by default, so `oneshot-pi-jail.ts` holds them to the test folder; keep it on every Pi one-shot run. Pi resolution, its model catalog and Claude Code usage totals live in `oneshot-routing.mjs`. Everything else uses OpenRouter or its direct provider. If a plan fails after three tries, the test starts clean on the API so the run still finishes; the result records this as `planError`. Runs live in C:/pg-arena/v2/: outside the repo and user profile, so Claude Code picks up no CLAUDE.md or skills. `PG_ONESHOT_SUBSCRIPTIONS=0` turns the plans off.

Every model runs at its real maximum thinking, and thinking is never turned down to rescue a run. Temperature is 0 except where 0 makes a reasoning model loop: Moonshot, Google and Tencent run at 1 (Hy4 at 0 repeated itself for its whole 65k budget and never called a tool), and any model whose turn burns the whole budget thinking with no tool call is retried at 1 for the rest of the run. Fix a looping model with temperature, never with less thinking. OpenRouter's top label varies by model (`max`, `xhigh` or `high`) and can differ from the vendor's name for it, so `oneShotLimits` in `server.mjs` reads each model's levels and output cap from the OpenRouter catalog at run time. In the roster, XHigh and Max both mean "as far as this model goes"; lower settings are sent as chosen.

The roster is curated: models only land in the sidebar when Matt pins them, and the Add Model picker is always live — it refetches the OpenRouter catalog fresh (`/api/catalog?fresh=1`, cache bypassed, one in-flight fetch at a time) on every open, and its button re-pulls the catalog on demand. Auto-rostering every new release exists but is OFF by default because it flooded the sidebar with models Matt will never test; `PG_CATALOG_SYNC=1` turns it on. When on, `server.mjs` polls at boot and every `PG_CATALOG_SYNC_MINUTES` (default 1, always fresh) and pins anything newly appeared at the top, open tabs poll `/api/catalog/status` every 15 seconds and surface additions without a reload, the first-ever check only recorded a baseline (`catalog_baseline_at`) so nothing flooded in retroactively, variant ids (`:free`, `:extended`, `:nitro`, `:online`) and router meta-models are skipped, and anything already in the DB — including models Matt removed — is never re-added.

The Pengi Trailer renders with `npx hyperframes render` after the run, adding `fixtures/v2/pengi-trailer/pengi-trailer-music.mp3` itself. A failed render stays a completed result with its error shown, because it's the model's failure. The video is served from `/api/results/<id>/video`.

Rendered MP4s are separate from database rows. `trailer-store.mjs` publishes them
to private shared storage in chunks, then saves a manifest reference in the result.
The video endpoint retrieves missing local files and verifies their checksum.
Keep this cross-machine path intact: `rubric.agent.video` alone does not mean a
local MP4 exists. Never regenerate or repair a model's source to replace a missing
file; recover its original video. Local-only test databases disable shared storage.

## Architecture

- **`tester.html`**: complete no-build benchmark studio. It contains the model roster, workbench, artifact inspector, scoring slider, comparison radar and output wall, leaderboard, and presentation mode. Results stored against a retired test id render in a read-only archival panel instead of crashing.
- **`server.mjs`**: local HTTP server, SQLite APIs, server-side OpenRouter proxy, and a durable AFK benchmark queue. Jobs run up to `PG_JOB_CONCURRENCY` (default 3) at once and the tests inside each job run in parallel (`PG_TEST_CONCURRENCY`, default 9). One-shot retries and resume live inside the runner, never at the whole-test job level.
- **`benchmark-config.mjs`**: source of truth for the active V3 (9-test) and historical V2 (8-test) batteries, system prompts, and tool schemas.
- **`v3-tooling.mjs`**: live host tool detection, runtime prompt blueprint (`buildRuntimePromptBlueprint`), V3 time budgets, and secret redaction.
- **`cybersec-explainer.mjs`** and **`cybersec-narration.mjs`** handle the Cybersec audit, ElevenLabs narration, Gemini Helium scenes, HyperFrames rendering and MP4 verification.
- **`agent-runner.mjs`**: one-shot file-tool loop for API models (the file name is historical), with checkpoint/resume and machine-readable results.
- **`oneshot-cli.mjs`**: runs one-shot tests through the subscription CLIs.
- **`oneshot-routing.mjs`**: Pi resolution/catalog and Claude Code usage totals for subscription runs.
- **`oneshot-bundle.mjs`**: folds a one-shot project folder into a single HTML document.
- **`oneshot-pi-jail.ts`**: holds Pi's file tools to the test folder.
- **`fixtures/v2/`**: Website Remake screenshots and the Pengi Trailer music. Underscore-prefixed files are hidden from models.
- **`supabase-sync.mjs`**: peer-to-peer last-write-wins mirroring of `results.db`. No single-writer lock.
- **`tests/`**: server and API integration checks, plus Playwright UI specs.
- **`results.db`**: gitignored local results, model roster, outputs, metadata, and scores (includes preserved history from retired batteries).

## Retired systems (dead - do not resurrect)

V3 (`v3.0`) is the active battery and V2 (`v2.0`) is preserved read-only alongside it. The following earlier systems were retired in November 2026 and their code was removed from this repo; git history is the only place it lives now. Do not re-add routes, tiers, or viewers for them.

- **Proving Ground V1 (season-3.1)**: the nine `simple`/`agent` tests (halo, xcom, print3d, salespage, diablo, drone-nyc, penguinsvg, datatool/Q3 Close, fake-bug/Skepticism Audit), the simple-completion runner, `sandbox-evaluator.mjs`, `q3-close.mjs`, `data-grader.mjs`, `reasoning-grader.mjs`, `holdouts.mjs`, the datatool/fake-bug/tool-loop fixtures, video preflight and artifact repair, Diablo/Drone/XCOM playback patches, OpenSCAD-to-STL export, auto-grading, and the Pi self-run drivers (`scripts/mpg-bench.mjs`, `scripts/mpg-drive.mjs`). The legacy slash-command names `/mpg-run` and `/model-test` now route exclusively to the V2 studio queue. Final board: `archive/v1-board.json`.
- **Season 4 · Open Arena**: the `arena/` tree, `arena.html`, `/arena` + `/api/arena/*` routes, and the artifact server on :8778. Final board: `archive/arena-board.json`. Its Pi/Claude routing helpers survived as `oneshot-routing.mjs` (see above). Run artifacts stay untouched in `C:/pg-arena` (`runs/`, `work/`, `targets/`).

Stored V1 rows in `results.db` keep their old `test_id`s (halo, diablo, ...). `TEST_BY_ID` resolves only the eight V2 tests; unknown ids are history, not an error - the inspector's archival panel and `migrateLegacyResults` name mapping exist for them. V3 rows retain `v3.0` as their version and run folder (`C:/pg-arena/v3/`), while their original seven scores carry into V2. New runs use `C:/pg-arena/v2/`; do not move or rewrite existing checkpoints. The V1 `drone-nyc` row is historical and does not satisfy V2's new one-shot Drone test.

## Run and test

- Studio: `npm start` or double-click `start.bat`
- Syntax: `npm run check`
- API tests: `npm test`
- Direct runner: `node agent-runner.mjs elden-ring --model provider/model-id`

For UI QA, serve over HTTP and use Playwright. Always clean temporary screenshots and `.playwright-mcp/` artifacts after testing.

## Secrets

`OPENROUTER_API_KEY` is loaded from the process environment or the gitignored `key.local.js`. The key must stay server-side. Never add a key field to the browser and never serve `key.local.js` as a static asset.

## Sandbox security

Keep inline `srcdoc` artifacts in an opaque `sandbox="allow-scripts allow-pointer-lock"` with `connect-src 'none'`. Comic Page Studio additionally gets `allow-downloads`. Preserve the one-shot CDN list in `server.mjs` and `tester.html`. Multi-file workspace players can fetch their own local files.

Voice Editor uses `/play` in the inspector, Compare and a full tab. On loopback its wrapper delegates the microphone to a per-run `*.localhost` origin that serves only that workspace or stored HTML. Remote HTTPS playback redirects to the same host's `/api/results/{id}/work-play/index.html`, with stored HTML served there when the workspace index is absent. Keep `connect-src` restricted to that run plus `blob:` and `data:` on every response, including workers. Only microphone-enabled V3 builds get a CSP sandbox with scripts, forms, downloads and `allow-same-origin`. Never grant this to `srcdoc`.

On remote desktop Chrome, [Document Isolation Policy](https://developer.chrome.com/blog/document-isolation-policy) keeps the preview separate from the Studio DOM and enables SharedArrayBuffer. The remote editor shares Studio's origin for storage and microphone permissions. Use loopback for separate per-run origins.

The runner exposes no arbitrary command tool and nothing that executes model code: list, read, write, append, done - with paths resolved inside the run folder, an allowlisted child environment, and the Pi jail on subscription runs. Keep that boundary intact.

## Fairness

The current mode is one run per model at temperature 0 (1 only where 0 makes a reasoning model loop). Do not use contaminated meme tests in the score.

## Git

Commit as Matt only. Never add another committer, collaborator, or co-author. Repository: `github.com/mrchevyceleb/model-proving-ground`.

After a full unit of work, run `/no-crap-allowed` and address its findings. Do not run the retired separate review workflows.
