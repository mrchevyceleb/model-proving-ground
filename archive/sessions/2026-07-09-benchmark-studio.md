> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Benchmark Studio - Thursday, July 09, 2026 21:47 EDT

## Focus
Matt asked for Model Proving Ground to become a polished, professional AI model benchmarking studio that can run unattended, manage an OpenRouter model roster, compare outputs, and prove itself with at least two inexpensive models.

## What changed
- Rebuilt `tester.html` as a responsive no-build studio with a left model roster, searchable add-model catalog, seven-test workbench, result inspector, 70/30 rubric scoring, CSV export, side-by-side artifact comparison, radar chart, score matrix, leaderboard, presentation mode, mobile navigation, playful interactions, and server status.
- Reworked `server.mjs` into the loopback-only application and API server. It now owns the OpenRouter key, streams model responses, persists models/results/jobs in SQLite, queues full suites and single tests, supports cancellation, recovers unfinished work after restart, migrates legacy rows, and serves only the studio HTML.
- Added the canonical seven-test suite in `benchmark-config.mjs`.
- Hardened `agent-runner.mjs`. Models receive only fixture-scoped list/read/write and fixed `run_tests` tools. Child environments are allowlisted and files are size limited.
- Added `sandbox-evaluator.mjs`, which evaluates submitted fixture modules in a memory-capped VM without process, filesystem, network, imports, dynamic imports, string code generation, or shell access.
- Added `tests/server.test.mjs` and `tests/sandbox.test.mjs`. The 13 tests cover API behavior, legacy migration, durable restart reconciliation, cancellation, secret denial, restricted globals, import denial, code-generation denial, both fixture graders, and absence of an arbitrary command tool.
- Updated `README.md`, `CLAUDE.md`, `.gitignore`, `start.bat`, `package.json`, `package-lock.json`, and `TASKS.md` for the completed architecture and workflow.
- Used the existing gitignored `key.local.js` OpenRouter key. It was never exposed to the browser or committed.
- Completed and scored all seven tests for two models in the local gitignored `results.db`:
  - Qwen3.5 Flash: `16, 46, 33, 99, 99, 99, 89`, average 68.7 (shown as 69), cost $0.018063, runtime 276,461 ms.
  - Qwen3 Coder 30B secure rerun: `51, 51, 18, 94, 39, 97, 81`, average 61.6 (shown as 62), cost $0.029162, runtime 385,005 ms.
- Tested generated Halo and tactical artifacts plus the full workbench, comparison, radar, leaderboard, and mobile sidebar in Playwright. Final browser console check had zero errors or warnings.
- Verified generated OpenSCAD with the installed CLI. The Qwen3 Coder output correctly received a low score because Markdown fences and invalid geometry assignment syntax caused a parser error.
- Code commit: `db026e0 feat: build durable AI benchmark studio`.
- Documentation and this session handoff are included in the follow-up docs commit in the same push.

## Bugs found and root causes
- Critical security flaw: the original agent loop exposed arbitrary shell commands to model output. The root cause was a general `run_command` tool backed by `spawnSync`. It was removed, replaced with fixed `run_tests`, and model-authored code now runs only in `sandbox-evaluator.mjs`.
- Queue loss on restart: jobs existed only in an in-memory map. The fix added `jobs` and `job_items` tables, transactional job/result creation, persisted progress/status, startup reconciliation, restart requeueing, and cancellation.
- Legacy results disappeared from the new roster: historical rows lacked `model_id`, `test_id`, and modern scoring columns. Startup migration now creates model records, maps known test names, preserves score/correctness/quality, marks scored legacy rows, and is idempotent.
- One completed benchmark set temporarily disappeared during cleanup. The root cause was manually deleting `results.db-wal` before explicitly checkpointing it. Qwen3 Coder was rerun using the hardened runner, all seven results were rescored, and `PRAGMA wal_checkpoint(TRUNCATE)` verified 14 total and 14 scored rows in the main DB.
- The Qwen3 Coder Halo artifact auto-won. Inspection showed enemy bullets shared the player bullet array and damaged their source enemies, while no player shooting handler existed. This is a model-output defect and was recorded in its score, not patched in the harness.
- The Qwen3 Coder tactical artifact did not redraw after state changes and had no player attack action. This is also a scored model-output defect.

## Gotchas for future agents
- Keep `tester.html` self-contained. This repo intentionally has no React, bundler, or build step.
- Never add `allow-same-origin` to generated artifact iframes. The current sandbox plus injected CSP prevents generated model HTML from reaching the local API or key.
- Never restore a general shell tool to `agent-runner.mjs`. Keep submitted JavaScript inside `sandbox-evaluator.mjs`, and preserve the security tests.
- `node:vm` is a strong boundary for this fixed local fixture but is not described by Node as a formal operating-system sandbox. A VM/container is still appropriate for intentionally hostile models.
- `results.db`, `results.db-wal`, and `results.db-shm` are gitignored runtime state. Do not manually delete WAL/SHM files while data matters. Stop the server, open the DB, and run `PRAGMA wal_checkpoint(TRUNCATE)` before cleanup.
- `key.local.js` is gitignored and contains the OpenRouter key used by both server and agent runner. Never commit or print it.
- Node 22 `node:sqlite` is experimental, so launch commands require `--experimental-sqlite`.
- `PG_PAUSE_QUEUE=1` exists only to make durable queue tests deterministic. Normal launches must omit it.
- The artifact scores are deliberate human rubric judgments. Do not normalize the models' flawed outputs or silently improve them.
- The server binds to `127.0.0.1`, serves only `/` and `/tester.html`, and explicitly denies all other local files.

## Open items
- None. No functional implementation work remains in `TASKS.md`.

## How to verify / useful commands
- Run all checks: `npm run check && npm test`
- Start the studio without opening another browser: `PG_NO_OPEN=1 node --experimental-sqlite server.mjs`
- Open the studio: `http://localhost:8777`
- Health: `curl http://127.0.0.1:8777/api/health`
- Confirm persisted benchmark count: query `SELECT COUNT(*) AS total, SUM(scored) AS scored FROM results` in `results.db`. Expected local result is 14 total and 14 scored.
- OpenSCAD CLI used for artifact validation: `C:/Program Files/OpenSCAD/openscad.exe`
- API/security suite currently reports 13 passing tests.

## Anything else
- Repository: `github.com/mrchevyceleb/model-proving-ground` (private).
- Branch remained `main`, initially synchronized with `origin/main`.
- The final hard review findings were all addressed: arbitrary shell execution, durable queues/restart recovery, and legacy-result migration.
