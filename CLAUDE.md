# CLAUDE.md - Stone Labs Proving Ground

Guidance for coding agents working in this repository.

## What this is

A repeatable professional benchmarking studio for open AI models. Every model runs through the same fixed seven-test battery and receives a 0 to 100 score per test. Each YouTube video stands alone: one model, one run, one score, one board.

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
| 6 | NBA 2K Clone | Team AI, ball physics, shot timing, game feel |
| 7 | Pengi Trailer | 45-second HyperFrames game trailer on fixed music |

The order is deliberate: it opens and closes on the biggest tests. The prompts are short and casual on purpose, because the point is raw creativity, so don't add requirements to them. Harness rules go in `ONESHOT_SYSTEM_PROMPT` or a test's `harnessNote`.

Every test takes one score, 0 to 100, set on a single slider in the inspector: Matt grades the run, the leaderboard averages that number, and all tests weigh the same. The slider is the only scoring control on screen: the old per-test yes/no tick-list is gone. The tests that are auto-graded (reasoning, agent) start the slider at the grader's total instead of forcing a split. V1 (season-3.1, nine tests) is retired: its frozen board is `archive/v1-board.json`, and its tests stay in `benchmark-config.mjs` as `V1_TESTS` so stored results still resolve. The canonical definitions and prompts live in `benchmark-config.mjs`.

## One-shot harness (V3)

All seven tests use the `oneshot` tier. The model gets an empty folder and list, read, write, append and done tools, and nothing that runs code, so "no testing, no fixes" holds by construction. The folder is then bundled into one HTML document by `oneshot-bundle.mjs` so the existing viewer, sandbox, export and sync keep working. No playback patches, preflight or repair ever touch these results; never add one-shot tests to `VIDEO_PREFLIGHT_TESTS`.

A failed run is the worst outcome on launch day, so the runner checkpoints every step to `C:/pg-arena/v3/r<resultId>/` and resumes from there. There is no step cap and no clock: a run ends only when the model is done or the run is truly dead. Dead means a stream silent for 15 minutes or sending only keepalives for an hour (both retry), a provider with no good response for 4 hours, or a runner silent for an hour. Claude Code runs get the model's full output limit, not Claude Code's lower default. Routes switch automatically between OpenRouter and the direct provider where one exists. Too-high token limits step down by themselves, and a run the provider stops still shows whatever was written. A model that can't read images gets N/A on Website Remake.

Anthropic models run through Claude Code on Matt's subscription and OpenAI models through Pi on the ChatGPT plan (`oneshot-cli.mjs`), with the same system prompt, file tools only and no shell, web or subagents. Pi's file tools can reach the whole machine by default, so `oneshot-pi-jail.ts` holds them to the test folder; keep it on every Pi one-shot run. Everything else uses OpenRouter or its direct provider. If a plan fails after three tries, the test starts clean on the API so the run still finishes; the result records this as `planError`. Runs live in C:/pg-arena/v3/ for the same reason as Arena: outside the repo and user profile, so Claude Code picks up no CLAUDE.md or skills. `PG_ONESHOT_SUBSCRIPTIONS=0` turns the plans off.

Every model runs at its real maximum thinking, and thinking is never turned down to rescue a run. Temperature is 0 except where 0 makes a reasoning model loop: Moonshot, Google and Tencent run at 1 (Hy4 at 0 repeated itself for its whole 65k budget and never called a tool), and any model whose turn burns the whole budget thinking with no tool call is retried at 1 for the rest of the run. Fix a looping model with temperature, never with less thinking. OpenRouter's top label varies by model (`max`, `xhigh` or `high`) and can differ from the vendor's name for it, so `oneShotLimits` in `server.mjs` reads each model's levels and output cap from the OpenRouter catalog at run time. In the roster, XHigh and Max both mean "as far as this model goes"; lower settings are sent as chosen.

The roster is curated: models only land in the sidebar when Matt pins them, and the Add Model picker is always live — it refetches the OpenRouter catalog fresh (`/api/catalog?fresh=1`, cache bypassed, one in-flight fetch at a time) on every open, and its button re-pulls the catalog on demand. Auto-rostering every new release exists but is OFF by default because it flooded the sidebar with models Matt will never test; `PG_CATALOG_SYNC=1` turns it on. When on, `server.mjs` polls at boot and every `PG_CATALOG_SYNC_MINUTES` (default 1, always fresh) and pins anything newly appeared at the top, open tabs poll `/api/catalog/status` every 15 seconds and surface additions without a reload, the first-ever check only recorded a baseline (`catalog_baseline_at`) so nothing flooded in retroactively, variant ids (`:free`, `:extended`, `:nitro`, `:online`) and router meta-models are skipped, and anything already in the DB — including models Matt removed — is never re-added.

The Pengi Trailer renders with `npx hyperframes render` after the run, adding `fixtures/v3/pengi-trailer/pengi-trailer-music.mp3` itself. A failed render stays a completed result with its error shown, because it's the model's failure. The video is served from `/api/results/<id>/video`.

## Architecture

- **`tester.html`**: complete no-build benchmark studio. It contains the model roster, workbench, artifact inspector, rubric scoring, comparison radar and output wall, leaderboard, and presentation mode.
- **`server.mjs`**: local HTTP server, SQLite APIs, server-side OpenRouter proxy, and a durable AFK benchmark queue. Jobs run up to `PG_JOB_CONCURRENCY` (default 3) at once and the tests inside each job run in parallel (`PG_TEST_CONCURRENCY`, default 9). V1-tier tests that die on provider-class errors (5xx, network drop, overloaded, rate limit) auto-retry at the whole-test level (`PG_TEST_AUTO_RETRIES`, default 2) so launch-day runs self-heal; model-side failures are never retried.
- **`benchmark-config.mjs`**: source of truth for all tests, current and retired.
- **`agent-runner.mjs`**: file-tool loop for the one-shot tests and the retired agent tests, with machine-readable results.
- **`oneshot-cli.mjs`**: runs one-shot tests through the subscription CLIs.
- **`oneshot-bundle.mjs`**: folds a one-shot project folder into a single HTML document.
- **`sandbox-evaluator.mjs`**: memory-capped VM evaluator. Model-authored modules receive no process, filesystem, network, import, dynamic-code, or shell access.
- **`fixtures/`**: V3 assets in `fixtures/v3/`, plus the retired fake-bug and datatool sandboxes. Underscore-prefixed files are hidden from models. `fixtures/tool-loop/` is retired from the battery but kept for the evaluator security tests.
- **`tests/`**: server and API integration checks.
- **`results.db`**: gitignored local results, model roster, outputs, metadata, scores, and agent evidence.

## Season 4 · Open Arena (`arena/`, `/arena`)

A separate, harder, open-ended battery that runs beside Season 3. Eight agentic builds (Milky Way, Banana Drama, Comic Page Studio, Expedition 33, CPU Explainer, Polar Bear Boss, SimCity Remaster, Website Remake). The prompts in `arena/tests.mjs` are Matt's exact wording: never edit them or add instructions to them. Matt scores each result with one number out of 100 — a single slider in the drawer, stored as `{score, note, at}` with no correctness/quality split. There is no auto-grader, and a retired test's old jobs and scores stop counting toward averages and coverage.

- `/arena <models>` (prompt in `C:\GLOBAL-AGENT-CONFIGS\prompts\arena.md`) → `node arena/run.mjs --models "..."`. Every model × test is its own detached job, all in parallel. Model names must be explicit.
- Routing (`arena/router.mjs`): Anthropic → Claude Code on Matt's subscription; everything else → Pi on a subscription plan when Pi has one, else OpenRouter. Launch pings each plan and falls back to the OpenRouter twin if it is expired or out of quota; jobs also resume through provider errors mid-run.
- Specimens get full tools in `C:\pg-arena\work\<run>\<model>.<test>\`. The root is outside the user profile and every repo on purpose, so Claude Code does not pick up Matt's CLAUDE.md or skills. Claude Code runs with `--setting-sources project,local --strict-mcp-config --disable-slash-commands --disallowedTools Agent,Task` and a scrubbed env; Pi runs with only its provider extensions (no subagents, skills, AGENTS.md or MCP).
- Arena processes (studio started by `run.mjs`, job workers, Pi) run under `C:\pg-arena\bin\pg-node.exe`, a renamed Node copy, because models clean up with `taskkill /IM node.exe`. Keep it that way.
- After the build a one-line handoff turn asks the model to write `PG_LAUNCH.json` (entry file or start command). That is the only extra prompt.
- The Website Remake target is Matt's live studio site, stonelabsstudio.com (`ARENA_ROOT/targets/stonelabs/`): `record.mjs` records the intro plus every chapter to `reference.mp4` (~61s, 1080p60) in a headed browser so WebGL runs on the GPU. The site is live, so the cheat check matters: the job watcher flags any fetch, shell or search touching the domain, the Wayback Machine or Matt's GitHub (the source repo is private). Re-record with the README there after the site changes. The old bespoke HADAL target stays in `targets/hadal/` for rev 2 history.
- Viewer: `http://127.0.0.1:8777/arena` (Live grid, Theater side-by-side, Board). Artifacts are served from `http://<test>.<model>.<run>.localhost:8778`, a separate port and a per-job origin, so `allow-same-origin` is safe there and only there. Mutating `/api/arena/*` calls need the `x-arena: 1` header.

## Run and test

- Studio: `npm start` or double-click `start.bat`
- Syntax: `npm run check`
- API tests: `npm test`
- Direct agent runner: `node agent-runner.mjs fake-bug --model provider/model-id`

For UI QA, serve over HTTP and use Playwright. Always clean temporary screenshots and `.playwright-mcp/` artifacts after testing.

## Secrets

`OPENROUTER_API_KEY` is loaded from the process environment or the gitignored `key.local.js`. The key must stay server-side. Never add a key field to the browser and never serve `key.local.js` as a static asset.

## Sandbox security

Generated HTML must remain inside an iframe with `sandbox="allow-scripts allow-pointer-lock"`. Never add `allow-same-origin`. The injected CSP must continue to use `connect-src 'none'` so generated code cannot reach the network. V1 games may load the pinned Three.js build from `cdn.jsdelivr.net` via `script-src` only. One-shot tests may load scripts and styles from cdn.jsdelivr.net, unpkg.com and esm.sh plus Google Fonts (`ONESHOT_CSP`), and only Comic Page Studio gets `allow-downloads`; do not open `connect-src` or allow other CDNs. Q3 Close executes model code in the restricted VM (`data-code` mode): canonical csv/tsv texts are injected as `DATA_FILES`, writes are harvested through a jailed `out` object, and the grader recomputes gold from the canonical fixture, never the sandbox copy. The studio board is host-rendered from grader metadata; models do not write the HTML.

The agent runner exposes no arbitrary command tool. File tools resolve paths inside the copied fixture, child environments are allowlisted, and submitted JavaScript executes in the restricted VM evaluator. Keep the boundary and its security tests intact. A separate VM/container remains appropriate when intentionally testing hostile models because `node:vm` is not a formal operating-system sandbox.

## Fairness

The current mode is one run per model at temperature 0. Public reasoning prompts should rotate by season, with private holdouts retained for defensible ranking. Do not use contaminated meme tests in the score.

## Git

Commit as Matt only. Never add another committer, collaborator, or co-author. Repository: `github.com/mrchevyceleb/model-proving-ground`.

After a full unit of work, run `/codex-fix` once and address all P0 and P1 findings.
