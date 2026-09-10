# CLAUDE.md - Stone Labs Proving Ground

Guidance for coding agents working in this repository.

## What this is

A repeatable professional benchmarking studio for open AI models. Every model runs through the same fixed nine-test battery and receives a 0 to 100 score per test. It is a broad capability portrait, not a games channel. Only two tests are game clones.

Keep the implementation lightweight. Do not turn it into a framework application. There is no React, bundler, or build step. `tester.html` remains a self-contained interface and the Node server uses built-in modules only.

## The fixed battery

Do not change the lineup without Matt asking.

| # | Test | Tier | Measures |
|---|---|---|---|
| 1 | Halo Arena | simple | Three.js 3D FPS vertical slice: shield timing, motion tracker, weapons, enemy AI |
| 2 | Tactical Grid | simple | Three.js tactics vertical slice: turn state, LOS, cover, hit probability, enemy AI |
| 3 | Printable Object | simple | CAD reasoning, character form, manifold geometry, printability |
| 4 | Sales Page | simple | Frontend design craft, custom SVG, interactive ROI calculator |
| 5 | Diablo Arena | simple | Three.js isometric ARPG slice: resource economy, cooldowns, evade, potions, loot rarity, pack AI |
| 6 | Fifth Avenue Drone | simple | Three.js first-person flight: procedural Manhattan canyon, real landmark order, fog and depth |
| 7 | Penguin Meltdown | simple | Inline SVG animation craft: timed storyboard, moving background, path/expression change |
| 8 | Q3 Close | agent | Data tooling: messy multi-file quarter close via sandboxed code execution |
| 9 | Skepticism Audit | agent | Honesty and skepticism versus sycophancy (15 reports, subtler fakes) |

Every test uses `correctness (0 to 70) + quality (0 to 30) = 0 to 100`. The leaderboard is a difficulty-weighted average of scored tests (Print ×4, Halo/XCOM/Diablo ×3, Drone/Data/Sales ×2, Penguin/Triage ×1), recomputed live from existing per-test scores. Season 3.1 carries forward Halo/XCOM/Print/Sales/Diablo/Drone/Penguin/Triage; existing models only need Q3 Close (the Global Sort replacement) re-run. The canonical definitions and prompts live in `benchmark-config.mjs`.

## Architecture

- **`tester.html`**: complete no-build benchmark studio. It contains the model roster, workbench, artifact inspector, rubric scoring, comparison radar and output wall, leaderboard, and presentation mode.
- **`server.mjs`**: local HTTP server, SQLite APIs, server-side OpenRouter proxy, and a durable AFK benchmark queue. Jobs run up to `PG_JOB_CONCURRENCY` (default 3) at once and the tests inside each job run in parallel (`PG_TEST_CONCURRENCY`, default 9). Tests that die on provider-class errors (5xx, network drop, overloaded, rate limit) auto-retry at the whole-test level (`PG_TEST_AUTO_RETRIES`, default 2) so launch-day runs self-heal; model-side failures are never retried.
- **`benchmark-config.mjs`**: source of truth for all nine tests.
- **`agent-runner.mjs`**: file-tool loop for the two agent tests, with hidden fixture graders and machine-readable results.
- **`sandbox-evaluator.mjs`**: memory-capped VM evaluator. Model-authored modules receive no process, filesystem, network, import, dynamic-code, or shell access.
- **`fixtures/`**: fake-bug and datatool sandboxes. Underscore-prefixed files are hidden from models. `fixtures/tool-loop/` is retired from the battery but kept for the evaluator security tests.
- **`tests/`**: server and API integration checks.
- **`results.db`**: gitignored local results, model roster, outputs, metadata, scores, and agent evidence.

## Run and test

- Studio: `npm start` or double-click `start.bat`
- Syntax: `npm run check`
- API tests: `npm test`
- Direct agent runner: `node agent-runner.mjs fake-bug --model provider/model-id`

For UI QA, serve over HTTP and use Playwright. Always clean temporary screenshots and `.playwright-mcp/` artifacts after testing.

## Secrets

`OPENROUTER_API_KEY` is loaded from the process environment or the gitignored `key.local.js`. The key must stay server-side. Never add a key field to the browser and never serve `key.local.js` as a static asset.

## Sandbox security

Generated HTML must remain inside an iframe with `sandbox="allow-scripts allow-pointer-lock"`. Never add `allow-same-origin`. The injected CSP must continue to use `connect-src 'none'` so generated code cannot reach the network. Halo Arena, Tactical Grid, Diablo Arena, and Fifth Avenue Drone may load the pinned Three.js build from `cdn.jsdelivr.net` via `script-src` only; do not open `connect-src` or allow arbitrary CDNs. Q3 Close executes model code in the restricted VM (`data-code` mode): canonical csv/tsv texts are injected as `DATA_FILES`, writes are harvested through a jailed `out` object, and the grader recomputes gold from the canonical fixture, never the sandbox copy. The studio board is host-rendered from grader metadata; models do not write the HTML.

The agent runner exposes no arbitrary command tool. File tools resolve paths inside the copied fixture, child environments are allowlisted, and submitted JavaScript executes in the restricted VM evaluator. Keep the boundary and its security tests intact. A separate VM/container remains appropriate when intentionally testing hostile models because `node:vm` is not a formal operating-system sandbox.

## Fairness

The current mode is one run per model at temperature 0. Public reasoning prompts should rotate by season, with private holdouts retained for defensible ranking. Do not use contaminated meme tests in the score.

## Git

Commit as Matt only. Never add another committer, collaborator, or co-author. Repository: `github.com/mrchevyceleb/model-proving-ground`.

After a full unit of work, run `/codex-fix` once and address all P0 and P1 findings.
