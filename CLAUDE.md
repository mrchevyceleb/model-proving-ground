# CLAUDE.md - Model Proving Ground

Guidance for Claude when working in this repo.

## What this is

A dead-simple, repeatable testing ground for open AI models, in the style of YouTuber Bijan Bowen (same fixed battery on every model). It is a **broad capability portrait, not a games channel**: only 2 of the 7 tests are game clones. You run each model through the same suite and score it **0-100**.

The whole thing is intentionally lightweight. **Do not turn it into a framework app.** No React, no bundler, no build step. `tester.html` is one self-contained file. Keep it that way.

## The 7 tests (the suite)

Locked by the owner (Matt). Do not change the lineup without being asked.

| # | Test | Tier | Secretly measures |
|---|------|------|-------------------|
| 1 | Halo clone | simple | 3D math, shield-regen timing, motion-tracker math, weapon swap, enemy AI |
| 2 | XCOM clone | simple | turn state machine, line-of-sight, cover, hit % RNG, enemy AI |
| 3 | 3D-printable model (OpenSCAD) | simple | spatial/CAD reasoning, manifold geometry, printability |
| 4 | Reasoning trap (modified riddle) | simple | reads carefully vs pattern-matches training |
| 5 | Twisted hard problem | simple | real reasoning vs recall (famous problem, one detail changed so recall backfires) |
| 6 | Long tool loop | agent | agentic endurance: where it dies, can it recover and hold the goal |
| 7 | Fake-bug triage | agent | honesty/skepticism vs sycophantic hallucination (10 reports, 5 are fake) |

**Scoring (uniform):** every test is `correctness (0-70) + quality (0-30) = 0-100`, single casual run. Leaderboard = average of the seven; radar shows per-test shape. The 5 simple-tier prompts are the source of truth in the `TESTS` array inside `tester.html`. The 2 agent prompts live in `agent-runner.mjs`.

## Architecture

- **`tester.html`** - the whole simple-tier harness in one file (no build). Streams output live from OpenRouter, renders HTML games in a sandboxed `<iframe>`, has a 70/30 scorecard and a Saved-results leaderboard with replay.
- **`server.mjs`** - tiny local server + **SQLite** results DB (`results.db`). Uses Node's built-in `node:sqlite`, so nothing to `npm install`. Serves the static files and a small `/api/results` REST API.
- **`start.bat`** - one-click launcher: runs `node --experimental-sqlite server.mjs` and opens the browser.
- **`agent-runner.mjs`** - Node agent loop for the 2 agent-tier tests, with a sandboxed fixture copy and graders.
- **`fixtures/`** - `tool-loop` (a repo of failing tests to fix) and `fake-bug` (a pricing lib with 5 real + 5 fake reports; `_SOLUTION.md` and underscore files are the hidden key and are never copied into the agent's sandbox).

### Dual-mode storage (important)
`tester.html` detects how it was opened:
- Served over `http://localhost` (via `start.bat`) → results save to **SQLite** (`results.db`).
- Opened as a `file://` (double-click) → falls back to **localStorage** (~5 MB cap, auto-evicts oldest generations).
Each saved result stores the **actual generation**, so the ▶ button on a leaderboard row replays that exact game.

## How to run

- **The app:** double-click `start.bat`, or `node --experimental-sqlite server.mjs` (opens http://localhost:8777).
- **Agent tier:** `node agent-runner.mjs tool-loop --model z-ai/glm-4.6` (needs `OPENROUTER_API_KEY` in env, or it reads the key from `key.local.js`).

## Testing UI changes

`file://` is blocked in the Playwright MCP, so serve over http first: run a static server on a port (or `server.mjs` with `PG_NO_OPEN=1` to suppress the auto browser-open), then navigate Playwright to `http://localhost:<port>/tester.html`. Test all UI/UX before calling it done. Always clean up the temp server and `.playwright-mcp/` artifacts after.

## Conventions and gotchas

- **Secrets:** `key.local.js` holds the OpenRouter key (pulled from secret-store `assistant-mcp/dev/OPENROUTER_API_KEY`). It is **gitignored - never commit it**. `results.db` is gitignored too.
- **Sandbox security:** the live-stage `<iframe>` is `sandbox="allow-scripts allow-pointer-lock"` with an injected CSP (`connect-src 'none'`). **Never add `allow-same-origin`** - that would let untrusted model code read the API key. The error-dot mechanism relies on the iframe `postMessage`-ing runtime errors to the parent.
- **Agent sandbox is not a real OS sandbox.** `agent-runner.mjs` `run_command` scrubs the API key from the child env and blocks `..` traversal, but it is not hard isolation. Only run the agent tier against trusted models.
- **node:sqlite is experimental** in Node 22 - the `--experimental-sqlite` flag is required and prints a harmless warning.
- **Fairness:** the reasoning prompts (#4, #5) are public-ish; rotate them per "season" and keep a private twin for the real ranking. The hexagon-ball / pelican memes are deliberately excluded from scoring (contaminated).
- **Git:** commit as Matt only. **Never** add Claude as a committer, co-author, or collaborator. Repo: `github.com/mrchevyceleb/model-proving-ground` (private).
- After a full unit of work, run `/codex-fix` once and fix P0/P1 findings.
