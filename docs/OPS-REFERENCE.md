# Stone Labs Proving Ground - Operations & Architecture Reference

> **V2 ONLY:** V1 is retired. "The battery" always means the latest active eight-test V2 (`v2.0`) battery in `benchmark-config.mjs`. Historical records in `archive/` are not runnable instructions.

Detailed architecture, harness, security, and ops reference for coding agents working in this repository. For active rules and startup workflow, read `AGENTS.md`. For operator usage, read `README.md`.

## What this is

A repeatable professional benchmarking studio for open AI models. Every model runs through the same fixed eight-test battery and receives a 0 to 100 score per test. Each YouTube video stands alone: one model, one run, one score, one board.

Keep the implementation lightweight. Do not turn it into a framework application. There is no React, bundler, or build step. `tester.html` remains a self-contained interface and the Node server uses built-in modules only.

## The fixed battery

Do not change the lineup without Matt asking.

| # | Test | Measures |
|---|---|---|
| 1 | Margit Boss Fight | Elden Ring boss clone: combat feel, dodge timing, lock-on, boss patterns |
| 2 | Cybertruck Showroom | Carvana-style 3D viewer: modeling from code, moving parts, interior |
| 3 | Banana Drama | SVG animation, character acting, comic timing |
| 4 | Comic Page Studio | App building: parsing, layout engine, procedural art, PNG export |
| 5 | Website Remake | Vision: rebuilds stonelabsstudio.com from 10 screenshots and a description of the motion |
| 6 | Fifth Avenue Drone | First-person 3D flight, procedural Manhattan, landmarks, atmosphere and control feel |
| 7 | NBA 2K Clone | Team AI, ball physics, shot timing, game feel |
| 8 | Pengi Trailer | HyperFrames game trailer using game repo assets (composition sets duration, fallback music available) |

The order is deliberate: it opens and closes on the biggest tests. The prompts are short and casual on purpose, because the point is raw creativity, so don't add requirements to them. Harness rules go in `ONESHOT_SYSTEM_PROMPT`, `TRAILER_SYSTEM_PROMPT`, or a test's `harnessNote`.

Every test takes one score, 0 to 100, set on a single slider in the inspector: Matt grades the run, the leaderboard averages that number, and all tests weigh the same. V2 is V3 renamed with Drone added: the original seven V3 one-shot scores carry forward through `CARRY_FORWARD_IDS`; old simple-tier V1 Drone results do not. The slider is the only scoring control on screen. The canonical definitions and prompts live in `benchmark-config.mjs`.

## One-shot harness (V2)

All eight tests use the `oneshot` tier, with nothing that runs, previews, or tests code, so "no testing, no fixes" holds by construction. On API runs (`agent-runner.mjs`), seven tests use `ONESHOT_TOOL_SCHEMA` (`list_files`, `read_file`, `write_file`, `append_file`, `done`) inside an empty run folder, while repo-backed tests (Pengi Trailer, configured via `repoPath` / `PG_PENGI_REPO_DIR`) use `TRAILER_TOOL_SCHEMA`, which adds read-only inspection of the game repo and `copy_file` to copy game assets into the writable run folder. On subscription CLI runs (`oneshot-cli.mjs`), Claude Code and Pi use their own native file tools with an adapted system prompt (`cliSystemPrompt`) and no shell, web, or subagent tools. The finished folder is bundled into one HTML document by `oneshot-bundle.mjs` so the existing viewer, sandbox, export and sync keep working. No playback patches, preflight or repair ever touch these results; do not add any.

A failed run is the worst outcome on launch day, so the runner checkpoints every step to the run folder (default `C:/pg-arena/v2/r<resultId>/` on Windows, `$HOME/pg-arena/v2/r<resultId>/` on Unix when `HOME` is set, or the configured root override) and resumes from there. There is no step cap and no clock: a run ends only when the model is done or the run is truly dead. Dead means a stream silent for 15 minutes or sending only keepalives for an hour (both retry), a provider with no good response for 4 hours, or a runner silent for an hour. Claude Code runs get the model's full output limit, not Claude Code's lower default. Routes switch automatically between OpenRouter and the direct provider where one exists. Too-high token limits step down by themselves, and a run the provider stops still shows whatever was written. A model that can't read images gets N/A on Website Remake.

For non-repo tests on OpenRouter-sourced models (the queue still checks for `OPENROUTER_API_KEY` up front), Anthropic models run through Claude Code on Matt's subscription and OpenAI models that match an `openai-codex` entry in Pi's catalog run through Pi on the ChatGPT plan (`oneshot-cli.mjs`), using their native file tools, the adapted system prompt, and an environment filtered by variable name (stripping provider/harness/secret variables) with no shell, web, or subagents. Repo-backed tests (Pengi Trailer) bypass subscription CLIs and always run through the API (`agent-runner.mjs`) so `copy_file` and vision image reads work uniformly. Pi's file tools can reach the whole machine by default, so `oneshot-pi-jail.ts` holds them to the test folder; keep it on every Pi one-shot run. Pi resolution, its model catalog and Claude Code usage totals live in `oneshot-routing.mjs`. Everything else uses OpenRouter or its direct provider. If a subscription CLI fails after three tries with a plan/runtime error, the test starts clean on the API so the run still finishes and records `planError`; if the model finishes without producing `index.html`, it is recorded directly as a model failure without falling back. Runs live outside the repo and user profile (for example `C:/pg-arena/v2/` on Windows), so Claude Code picks up no `CLAUDE.md` or skills. `PG_ONESHOT_SUBSCRIPTIONS=0` turns the plans off.

Eligible OpenRouter models default to `max` reasoning in the roster, and thinking is never turned down to rescue a run. Explicit lower reasoning settings chosen in the roster are forwarded (with direct providers translating levels where needed); if unset, API runs leave reasoning to the provider and CLI runs default to `high`. On API runs (`agent-runner.mjs`), temperature is 0 except where 0 makes a reasoning model loop: Moonshot, Google and Tencent run at 1 (Hy4 at 0 repeated itself for its whole 65k budget and never called a tool), and any model whose turn burns the whole budget thinking with no tool call is retried at 1 for the rest of the run. Fix a looping model with temperature, never with less thinking. OpenRouter's top label varies by model (`max`, `xhigh` or `high`) and can differ from the vendor's name for it, so `oneShotLimits` in `server.mjs` reads each model's levels and output cap from the OpenRouter catalog at run time. In the roster, XHigh and Max both mean "as far as this model goes".

The roster is curated: models only land in the sidebar when Matt pins them, and the Add Model picker is always live. It refetches the OpenRouter catalog fresh (`/api/catalog?fresh=1`, cache bypassed, one in-flight fetch at a time) on every open, and its button re-pulls the catalog on demand. Auto-rostering every new release exists but is OFF by default because it flooded the sidebar with models Matt will never test; `PG_CATALOG_SYNC=1` turns it on. When on, `server.mjs` polls at boot and every `PG_CATALOG_SYNC_MINUTES` (default 1, always fresh) and pins anything newly appeared at the top, open tabs poll `/api/catalog/status` every 15 seconds and surface additions without a reload, the first-ever check only recorded a baseline (`catalog_baseline_at`) so nothing flooded in retroactively, variant ids (`:free`, `:extended`, `:nitro`, `:online`) and router meta-models are skipped, and anything already in the DB (including models Matt removed) is never re-added.

The Pengi Trailer renders with `npx hyperframes render` after the run. The composition sets the trailer duration. Before rendering, `server.mjs` checks for a static `<audio src>` pointing to an existing local file; if none is found, it injects the fallback track `fixtures/v2/pengi-trailer/pengi-trailer-music.mp3` (capped to the composition's `data-duration`, up to 45s). If the first render succeeds without pre-injected music and `ffprobe` confirms the rendered MP4 has no audio stream, `server.mjs` injects the fallback track and renders again. Returned `renderError` outcomes stay a completed result with the error shown (because it's the model's failure), whereas unexpected exceptions during render preparation mark the job item as errored. The video is served from `/api/results/<id>/video`.

Rendered MP4s are separate from database rows. `trailer-store.mjs` publishes them to private shared storage in chunks, then saves a manifest reference in the result. The video endpoint retrieves missing local files and verifies their checksum. Keep this cross-machine path intact: `rubric.agent.video` alone does not mean a local MP4 exists. Never regenerate or repair a model's source to replace a missing file; recover its original video. Custom local databases (`PG_DB_PATH`) disable shared storage by default unless `PG_SYNC_FORCE=1` is set with Supabase configured.

## Architecture

- **`tester.html`**: complete no-build benchmark studio. It contains the model roster, workbench, artifact inspector, scoring slider, comparison radar and output wall, leaderboard, and presentation mode. Results stored against a retired test id render in a read-only archival panel instead of crashing.
- **`server.mjs`**: local HTTP server, SQLite APIs, server-side OpenRouter proxy, and a durable AFK benchmark queue. Jobs run up to `PG_JOB_CONCURRENCY` (default 3) at once and the tests inside each job run in parallel (`PG_TEST_CONCURRENCY`, default 9). One-shot retries and resume live inside the runner, never at the whole-test job level.
- **`benchmark-config.mjs`**: source of truth for the eight tests, `ONESHOT_SYSTEM_PROMPT`, `ONESHOT_TOOL_SCHEMA`, `TRAILER_SYSTEM_PROMPT`, `TRAILER_TOOL_SCHEMA`, and the shared prompt blueprint shown by the studio viewer (CLI runs adapt this prompt via `cliSystemPrompt`).
- **`agent-runner.mjs`**: one-shot file-tool loop for API models (the file name is historical), with checkpoint/resume and machine-readable results.
- **`oneshot-cli.mjs`**: runs one-shot tests through the subscription CLIs.
- **`oneshot-routing.mjs`**: Pi resolution/catalog and Claude Code usage totals for subscription runs.
- **`oneshot-bundle.mjs`**: folds a one-shot project folder into a single HTML document.
- **`oneshot-pi-jail.ts`**: holds Pi's file tools to the test folder.
- **`trailer-store.mjs`**: chunks and mirrors rendered Pengi Trailer MP4s to private Supabase Storage with checksum manifests.
- **`studio-secrets.mjs`**: reads owner-only (`0600`) `.env.local` and legacy `key.local.js` / `PG_LEGACY_PROVIDER_FILE` provider fallbacks and builds Supabase auth headers.
- **`fixtures/v2/`**: Website Remake screenshots (attached to user messages on API runs, or staged in `work/screenshots/` and cleaned before bundling on CLI runs) and the Pengi Trailer fallback music.
- **`supabase-sync.mjs`**: peer-to-peer last-write-wins mirroring of `results.db`. No single-writer lock.
- **`tests/`**: server and API integration checks, plus Playwright UI specs.
- **`results.db`**: gitignored local results, model roster, outputs, metadata, and scores (includes preserved history from retired batteries).

## Retired systems (dead - do not resurrect)

V2 is the only live battery. The following were retired in November 2026 and their code was removed from this repo; git history is the only place it lives now. Do not re-add routes, tiers, or viewers for them.

- **Proving Ground V1 (season-3.1)**: the nine `simple`/`agent` tests (halo, xcom, print3d, salespage, diablo, drone-nyc, penguinsvg, datatool/Q3 Close, fake-bug/Skepticism Audit), the simple-completion runner, `sandbox-evaluator.mjs`, `q3-close.mjs`, `data-grader.mjs`, `reasoning-grader.mjs`, `holdouts.mjs`, the datatool/fake-bug/tool-loop fixtures, video preflight and artifact repair, Diablo/Drone/XCOM playback patches, OpenSCAD-to-STL export, auto-grading, and the Pi self-run drivers (`scripts/mpg-bench.mjs`, `scripts/mpg-drive.mjs`). The legacy slash-command names `/mpg-run` and `/model-test` now route exclusively to the V2 studio queue. Final board: `archive/v1-board.json`.
- **Season 4 · Open Arena**: the `arena/` tree, `arena.html`, `/arena` + `/api/arena/*` routes, and the artifact server on :8778. Final board: `archive/arena-board.json`. Its Pi/Claude routing helpers survived as `oneshot-routing.mjs` (see above). Run artifacts stay untouched in `C:/pg-arena` (`runs/`, `work/`, `targets/`).

Stored V1 rows in `results.db` keep their old `test_id`s (halo, diablo, ...). `TEST_BY_ID` resolves only the eight V2 tests; unknown ids are history, not an error: the inspector's archival panel and `migrateLegacyResults` name mapping exist for them. V3 rows retain `v3.0` as their version and run folder (`C:/pg-arena/v3/`), while their original seven scores carry into V2. New runs use `C:/pg-arena/v2/`; do not move or rewrite existing checkpoints. The V1 `drone-nyc` row is historical and does not satisfy V2's new one-shot Drone test.

## Run and test

- Studio: `npm start` or double-click `start.bat`
- Syntax: `npm run check`
- API tests: `npm test`
- Direct runner: `node agent-runner.mjs elden-ring --model provider/model-id`

For UI QA, serve over HTTP and use Playwright. Always clean temporary screenshots and `.playwright-mcp/` artifacts after testing.

## Secrets

`OPENROUTER_API_KEY` and other provider keys resolve per key in `studio-secrets.mjs`: first non-empty value from `.env.local`, then `process.env`, then the legacy `key.local.js` (or `PG_LEGACY_PROVIDER_FILE` archive). Supabase settings (`PG_SUPABASE_URL` and `PG_SUPABASE_KEY` / `PG_SUPABASE_SERVICE_KEY`) load in `supabase-sync.mjs`: when `.env.local` exists it is the sole source (even if blank), otherwise `process.env` is checked, falling back to root `key.local.js` only when `.env.local` is absent and both effective Supabase env values are empty (never from `PG_LEGACY_PROVIDER_FILE`). On Unix, `.env.local` and legacy key files must be owner-only (`0600`) regular files. All keys must stay server-side. Never add a key field to the browser and never serve `.env.local` or `key.local.js` as static assets.

## Sandbox security

For browser playback, generated HTML must remain inside an iframe with `sandbox="allow-scripts allow-pointer-lock"`. Never add `allow-same-origin`. The injected browser playback CSP (`ONESHOT_CSP` in `server.mjs`, mirrored in `tester.html`'s `injectSandbox`) must continue to use `connect-src 'none'` to block fetch, XHR, and WebSocket requests while permitting scripts/styles from `cdn.jsdelivr.net`, `unpkg.com`, and `esm.sh`, plus Google Fonts stylesheets (`fonts.googleapis.com`) and fonts (`fonts.gstatic.com`). Only Comic Page Studio gets `allow-downloads`; do not open `connect-src` for playback or allow other CDNs. Local HyperFrames trailer rendering copies `work/` into a separate `render/` directory served over a local file server using `ONESHOT_RENDER_CSP` in `server.mjs` with `connect-src 'self'` so compositions can load their own local assets.

The runner exposes no arbitrary command tool and nothing that executes model code: API runs give standard tests `list_files`, `read_file`, `write_file`, `append_file`, and `done` confined to the run folder (plus read-only repo inspection and `copy_file` for repo-backed trailer tests) in an allowlisted child environment, while subscription runs use native CLI file tools in a name-filtered environment with `oneshot-pi-jail.ts` confining Pi to the run folder. Keep that boundary intact.

## Fairness

The current mode is one run per model at temperature 0 (1 only where 0 makes a reasoning model loop). Do not use contaminated meme tests in the score.

## Git

Commit as Matt only. Never add another committer, collaborator, or co-author. Repository: `github.com/mrchevyceleb/model-proving-ground`.

After a full unit of work, run `/no-crap-allowed` and address its findings. Do not run the retired separate review workflows.
