# Stone Labs Proving Ground

A local, repeatable benchmarking studio for open AI models. Add a model from the live OpenRouter catalog, run the same nine-test battery, inspect every artifact, score it on a fixed 100-point rubric, and compare models side by side.

The studio is intentionally lightweight. There is no framework, bundler, or build step. The interface is one self-contained `tester.html` file backed by a small Node server and SQLite database.

## Season 4 · Open Arena

Harder and open-ended: eight agentic builds where each model gets Matt's exact prompt, full tools, and its own folder, and we see what it makes. Fire it from Claude Code with `/arena opus 5.5, gpt sol, glm` (or `npm run arena -- --models "opus 5.5, gpt sol, glm"`), then watch and record at `http://127.0.0.1:8777/arena`. Launches require an explicit model list.

- **Live**: every model × test as a live tile (clock, current activity, tool calls, files, typing meter) with a crawling feed of actions.
- **Theater**: one test at a time, every model side by side or one selected model at full size (web apps, videos, SVGs, or the model's own server via *Launch app*). Keys: ←/→ test, 1-9 full screen (1 in single-model view), P prompt card, H record mode (hides chrome and cursor; select a model first for a clean full-screen result; the target is shown only in all-models view), Space play/pause.
- **Board**: Matt's 0-100 scores averaged per model.

`node arena/run.mjs --status` shows progress; `--retry <run> <model.test>` re-runs one job from a clean folder. See `CLAUDE.md` for routing and isolation details.

## Launch

Double-click **`start.bat`**, or run:

```text
npm start
```

The studio opens at `http://localhost:8777`. `start.bat` launches the server headless (no terminal window) and opens the browser.

Requirements:

- Node 22 or newer
- An OpenRouter key in `OPENROUTER_API_KEY` or the gitignored `key.local.js` for hosted models
- Optional: LM Studio with its local server enabled. The default endpoint is `http://127.0.0.1:1234/v1`. Set `PG_LM_STUDIO_URL` to override it.
- A tool-calling model for the two agent-tier tests

### Second machine setup

1. `git pull` in the repo folder.
2. Double-click **`start.bat`**.

That is all. The API keys arrive by themselves: `key.local.js` rides the
GLOBAL-AGENT-CONFIGS Syncthing share (`model-proving-ground\key.local.js`),
and both `start.bat` and the server import it automatically when the repo
copy is missing or outdated. Node 22+ is the only prerequisite.

### Shared results (Supabase sync)

The studio keeps results in the repo-local `results.db` and mirrors them to Supabase (dedicated proving-ground project `ajtouzgszdhjkppmialm`, `mpg_rows` / `mpg_lock` tables):

- **Boot:** acquires a remote single-writer lock, then merges the canonical remote rows into the local DB.
- **Live:** pushes local state every ~20s (`PG_SYNC_PUSH_MS`) and heartbeats the lock.
- **Shutdown:** final push, lock release.
- **Two machines:** only one can hold the lock. A second studio refuses with a clear message; a dead holder's lock goes stale in ~2 min (instant if the holder died on the same machine).

Config (server-side only, never served to the browser):

- `PG_SUPABASE_URL` + `PG_SUPABASE_KEY` env vars, or the `PG_SUPABASE_URL` / `PG_SUPABASE_KEY` entries in the gitignored `key.local.js`
- `PG_SUPABASE_SYNC=0` disables sync entirely
- `PG_DB_PATH` always isolates a DB and disables sync (tests, side runs)

If startup says the DB is locked, stop the studio on the other machine (`npx --yes kill-port 8777`) or wait ~2 minutes for a stale lock.

## Workflow

1. Select **+** beside Model roster.
2. Choose **OpenRouter catalog** for hosted models, or **LM Studio local** to discover models available in LM Studio.
3. Select the model in the left sidebar. For local models, make sure the model is loaded in LM Studio before running it.
4. Run one test, or choose **Run all 9 tests**. Models with prior-season results can use the season catch-up so carried tests are not repeated.
5. Leave the browser open or go AFK. The SQLite-backed queue saves each output as it completes and safely resumes unfinished work after a server restart.
6. Open completed test cards to inspect artifacts and apply the 70/30 scorecard.
7. Mark two or more models for **Compare** to see score shapes and outputs side by side.
8. Use **Ranks** for the season leaderboard.
9. Select **Present** for a clean video-friendly view.

## Pi slash prompt (`/model-test`)

From **any Pi session**, drive a specimen through the battery while the chat agent monitors:

```text
/model-test muse spark
/model-test glm 5.2 reasoning=xhigh
/model-test sol missing
```

- Fuzzy-matches the target from Pi `models.json`
- Runs `scripts/mpg-drive.mjs` (direct provider API, no specimen subagents)
- Submits results into the local studio as a monitored Manual card
- Reason/Agent auto-score; Build waits for human scoring

```text
npm run drive -- --list "muse"
npm run drive -- --model "muse spark" --reasoning xhigh
```

## The nine tests

| # | Test | Tier | Capability portrait |
|---|---|---|---|
| 1 | Halo Arena | Simple | Three.js 3D FPS vertical slice: controls, shield, radar, weapons, enemy AI |
| 2 | Tactical Grid | Simple | Three.js tactics vertical slice: turns, LOS, cover, hit %, enemy AI |
| 3 | Printable Object | Simple | CAD reasoning, TARDIS character form, manifold geometry, printability, real-world phone fit |
| 4 | Sales Page | Simple | Frontend design craft, custom SVG illustration, interactive ROI calculator |
| 5 | Diablo Arena | Simple | Three.js isometric ARPG slice: resource economy, cooldowns, evade, potions, rarity loot, pack AI |
| 6 | Fifth Avenue Drone | Simple | Three.js first-person drone flight up a procedural Fifth Avenue with landmarks in real order |
| 7 | Penguin Meltdown | Simple | Inline SVG animation: timed three-phase storyboard, moving background, expression change |
| 8 | Q3 Close | Agent | Data tooling: reconcile a messy Q3 close pack via sandboxed code execution |
| 9 | Skepticism Audit | Agent | Evidence-based triage and resistance to sycophancy across 15 subtler reports |

The canonical definitions and prompts live in [`benchmark-config.mjs`](benchmark-config.mjs).

## Scoring

Every test uses the same 0 to 100 structure:

- **Correctness, 0 to 70:** objective requirements and behavior
- **Quality, 0 to 30:** craft, rigor, recovery, clarity, and polish

The two Agent tests are fully auto-scored from deterministic graders and telemetry. Build artifacts use the visible 70/30 rubric. A model receives an official Season 3 leaderboard average only when all nine tests are scored. Halo/XCOM/Print/Sales results carry forward from Season 2; the five new-or-changed tests are queued by the season catch-up.

## Views

### Workbench

The active model, suite progress, spend, runtime, and all nine test cards. A completed card opens an artifact inspector with replay, raw output, run metadata, scoring rubric, rerun, and download controls. Printable Object results have a **Download STL** button that converts the generated OpenSCAD server-side into a Bambu Studio-ready `.stl` file. Set `OPENSCAD_PATH` if OpenSCAD is not installed in its standard location.

### Compare

Two to four selected models plotted on the same nine-axis radar chart, with a score matrix and synchronized artifact wall for test-by-test output review.

### Ranks

Season leaderboard with official or partial coverage, model score shape, and average.

### Presentation mode

Hides editing chrome and expands the active view for clean 16:9 capture during demos or videos. Press Escape to exit.

## Storage

Results live in the local `results.db` (mirrored to Supabase when sync is configured). The file is ignored by Git. Each result stores:

- Exact model and benchmark version
- Test status and generated output
- Correctness, quality, rubric choices, and notes
- Runtime and finish reason
- Token usage and reported OpenRouter cost
- Agent grader evidence when applicable

The model roster and ordering also live in SQLite. Each pinned model records whether it routes through OpenRouter or LM Studio. Browser local storage only remembers interface preferences such as the active view and comparison set.

## Security

- The server binds only to `127.0.0.1`, not the local network.
- The OpenRouter key stays on the Node server and is never sent to the browser.
- `key.local.js`, `results.db`, and agent sandboxes are gitignored.
- The server exposes only `tester.html` and explicit JSON APIs. It will not serve local key or database files.
- Generated HTML runs in an iframe without `allow-same-origin`.
- Injected CSP blocks generated artifacts from reaching the network.
- Models have no arbitrary shell or command tool. They can list, read, and write only paths resolved inside their copied fixture.
- Model-authored fixture code runs in a separate memory-capped VM evaluator with imports, dynamic code generation, `process`, filesystem, network, child-process, and browser globals unavailable.
- The trusted agent driver receives only the OpenRouter key plus OS essentials. Evaluator subprocesses receive a smaller allowlist with no API keys or unrelated credentials.
- The VM evaluator is a strong local boundary for this fixed JavaScript fixture, but Node itself does not describe `node:vm` as a formal operating-system sandbox. Use a VM/container as an additional layer when testing intentionally hostile models.

## Legacy completed proving run (pre-Season 2)

On July 9, 2026, the full battery was run and scored for two inexpensive OpenRouter models:

| Model | Halo | XCOM | 3D | Trap | Twist | Tools | Triage | Average | Cost |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Qwen3.5 Flash | 16 | 46 | 33 | 99 | 99 | 99 | 89 | **69** | $0.0181 |
| Qwen3 Coder 30B | 51 | 51 | 18 | 94 | 39 | 97 | 81 | **62** | $0.0292 |

The Coder run used the restricted evaluator and completed both agent fixtures without shell access. The local gitignored `results.db` retains all fourteen outputs, grader evidence, notes, timings, and token usage.

## Development checks

```text
npm run check
npm test
```

UI changes must also be tested against the served studio with Playwright. The server supports `PG_NO_OPEN=1` to suppress automatic browser launch, `PG_PORT` to select a test port, and `PG_DB_PATH` to use an isolated database.

## Architecture

- **`tester.html`**: complete benchmark studio UI
- **`server.mjs`**: static server, SQLite APIs, OpenRouter and LM Studio-compatible proxies, and durable AFK job queue
- **`benchmark-config.mjs`**: canonical nine-test battery
- **`agent-runner.mjs`**: file-tool agent loop and deterministic agent graders
- **`sandbox-evaluator.mjs`**: restricted VM evaluator for model-authored fixture code
- **`fixtures/`**: hidden-answer agent test fixtures
- **`tests/`**: local server and API integration tests
- **`start.bat`**: Windows one-click launcher

## Fairness notes

This is currently a single-run casual benchmark at temperature 0. It is excellent for a clear capability portrait and video content, but it is not a statistically rigorous evaluation. For a defensible ranking, run multiple samples, publish confidence intervals, rotate public reasoning prompts, and retain private holdouts.
