# Stone Labs Proving Ground

> **V3 (`v3.0`) is the active battery.** V2 (`v2.0`) stays available as a historical battery with its prompts, rules and scoring unchanged. V1 is retired.

A local, repeatable benchmarking studio for open AI models. Every V3 model runs the same nine tests, once each. Nothing is repaired afterwards, and Matt grades each result with one 0-100 score; the cybersecurity gauntlet grades itself.

The studio is intentionally lightweight. There is no framework, bundler, or build step. The interface is one self-contained `tester.html` file backed by a small Node server and SQLite database.

## The nine V3 tests

| # | Test | Tools |
|---|---|---|
| 1 | NBA 2K Clone | Shell, Blender, ElevenLabs |
| 2 | Creation of the Universe | Shell, Blender, ElevenLabs, HyperFrames |
| 3 | Gorilla vs Turtle | Pure one-shot |
| 4 | Fifth Avenue Drone | Pure one-shot |
| 5 | Voice-Controlled Video Editor | Shell, browser microphone and downloads |
| 6 | Margit Boss Fight | Shell, Blender, Godot, ElevenLabs |
| 7 | Hollywood Parkour | Shell, Blender |
| 8 | Banana Coffee | Pure one-shot |
| 9 | 2026 Cybersecurity Gauntlet | Autograded |

The canonical definitions and prompts for both batteries live in [`benchmark-config.mjs`](benchmark-config.mjs). Banana Drama, Weather App, Tesla App, Cybertruck and Collab Chat are retired V3 tests: old runs still open, but they can't be queued and never count toward the V3 average. The Studio's prompt viewer shows the exact system and user messages each V3 run gets, including the tools found on this host and the time budget.

Runs go through the OpenRouter or direct-provider API via [`agent-runner.mjs`](agent-runner.mjs). V2 can also use subscription CLIs via [`oneshot-cli.mjs`](oneshot-cli.mjs); V3 does so only with `PG_V3_ALLOW_SUBSCRIPTION_CLI=1`.

### Testing Voice Editor

In desktop Chrome, open Studio on loopback (for example, `http://127.0.0.1:8778`) or over Tailscale HTTPS. The proxy must preserve the browser's host and port. Open Slot 5 and choose **Preview in Studio** or **Open in browser**. Allow microphone access when prompted. Speak an edit and use the editor’s export control to download and play the finished video. Studio’s own **Download** button saves the source.

### Cybersec audit and explainer video

Open **Artifact** for the 35–45 second narrated recap. It covers the score, fixes, exploit proofs and any model switches, refusals, safety blocks or missing answers. **Visualizer** opens the selected run’s challenge timeline. If the standalone viewer is missing or incompatible, Studio shows the saved breakdown and events directly.

Studio uses ElevenLabs `eleven_v4` with Hope by default. Set `ELEVENLABS_API_KEY` on the server and optionally set `PG_CYBERSEC_VOICE_ID` in the server environment. Gemini Helium needs `OPENROUTER_API_KEY` or `GOOGLE_API_KEY`. Install `npx`, FFmpeg with libass, libx264 and AAC, and `ffprobe`. Studio uses 48 kHz PCM and speech timestamps to time the 1080p HyperFrames scenes and captions. It checks the MP4’s audio level and sync before publishing. A failed render leaves the score and any previous verified video intact. Use **Retry video** to generate a new narration and render.

## Launch

Double-click **`start.bat`**, or run:

```text
npm start
```

The studio opens at `http://127.0.0.1:8777`. `start.bat` checks that the server belongs to this checkout and runs current code. It restarts an outdated server, resumes checkpointed benchmarks, then opens the browser. `start-studio.ps1` is the single startup coordinator; `launch-studio.ps1` runs the server. The desktop shortcut and old launcher aliases use this same path.

If an older installation has a protected startup task, `install-studio-startup.ps1` repairs it once with Windows administrator approval. The server itself then runs as your normal user, so ordinary launches and stale-code refreshes do not need elevation.

Requirements:

- Node 22 or newer
- An OpenRouter key in `OPENROUTER_API_KEY` or the gitignored `key.local.js` for hosted models
- Optional: LM Studio with its local server enabled. The default endpoint is `http://127.0.0.1:1234/v1`. Set `PG_LM_STUDIO_URL` to override it.
- Optional: Claude Code / Pi subscriptions for plan-routed runs (`PG_ONESHOT_SUBSCRIPTIONS=0` turns the plans off)

### Second machine setup

1. Check out the studio code and install Node 22 or newer.
2. Configure the studio using the [environment template](.env.example). Export the settings before launch or put them in a gitignored, owner-only `.env.local` file (`chmod 600 .env.local` on Unix).
3. Double-click **`start.bat`** on Windows or use `npm start`.

### Shared results (Supabase sync)

The studio keeps results in the repo-local `results.db` and mirrors them to the configured Supabase project (`mpg_rows` table). Sync is peer-to-peer with per-row last-write-wins and a monotonic logical clock - there is no single-writer lock, so every machine can run the studio and edits converge:

- **Boot:** merges the canonical remote rows into the local DB.
- **Live:** pushes local state on a short interval (`PG_SYNC_PUSH_MS`) and pulls remote changes.
- **Shutdown:** final bounded flush.
- **Two machines:** both keep working; per-row conflicts resolve to the newer write.

Config (server-side only, never served to the browser):

- `PG_SUPABASE_URL` + `PG_SUPABASE_KEY` env vars, or the `PG_SUPABASE_URL` / `PG_SUPABASE_KEY` entries in the gitignored `key.local.js`
- `PG_SUPABASE_SYNC=0` disables sync entirely
- Provider keys (`OPENROUTER_API_KEY`, `Z_AI_API_KEY`, `GROK_API_KEY`, `GOOGLE_API_KEY`, ...) come from the environment or `key.local.js`.
- `PG_DB_PATH` selects a separate SQLite file and disables sync by default. Set `PG_SYNC_FORCE=1` for an isolated peer that intentionally uses the configured Supabase project.

If port 8777 belongs to another app or data directory, the launcher reports it and leaves that process alone. Do not use broad Node process kills or old serial/parallel launch scripts.

## Workflow

1. Select **+** beside Model roster.
2. Choose **OpenRouter catalog** for hosted models, or **LM Studio local** to discover models available in LM Studio.
3. Select the model in the left sidebar. For local models, make sure the model is loaded in LM Studio before running it.
4. Run one test, or run the whole battery.
5. Leave the browser open or go AFK. The SQLite-backed queue saves each output as it completes and safely resumes unfinished work after a server restart. One-shot runs checkpoint every step to `C:/pg-arena/v3/r<resultId>/` (V2 runs use the `v2` folder).
6. Open completed test cards to inspect artifacts and give the run its 0-100 score.
7. Mark two or more models for **Compare** to see score shapes and outputs side by side.
8. Use **Ranks** for the season leaderboard.
9. Select **Present** for a clean video-friendly view.

## Scoring

Every test takes one 0 to 100 score, set with a single slider in the inspector. The slider is the only scoring control. A model receives an official leaderboard average only when all eight tests are scored; all tests weigh the same, and an N/A test (a model that cannot read images gets N/A on Website Remake) does not count.

## Views

### Workbench

The active model, suite progress, spend, runtime, and all eight test cards. A completed card opens an artifact inspector with replay, raw output, the exact prompt the model received, run metadata, the scoring slider, rerun, and download controls.

### Compare

Two to four selected models plotted on the same eight-axis radar chart, with a score matrix and synchronized artifact wall for test-by-test output review.

### Ranks

Season leaderboard with official or partial coverage, model score shape, and average.

### Presentation mode

Hides editing chrome and expands the active view for clean 16:9 capture during demos or videos. Press Escape to exit.

## Storage

Results live in the local `results.db` (mirrored to Supabase when sync is configured). The file is ignored by Git. Each result stores:

- Exact model and benchmark version
- Test status and generated output
- Score (0-100) and notes
- Runtime and finish reason
- Token usage and reported cost
- One-shot run metadata (files written, route, render outcome)

New one-shot run folders (checkpoints, work files, rendered trailer) live in `C:/pg-arena/v2/r<resultId>/`, outside the repo. Results created under V3 still resolve to `C:/pg-arena/v3/r<resultId>/`. The model roster and ordering also live in SQLite. Browser local storage only remembers interface preferences such as the active view and comparison set.

Rendered trailers also live in the private Supabase Storage bucket `mpg-trailers`.
Small chunks and a checksum manifest keep large videos portable across machines;
the database stores only the completed manifest reference. Playback retrieves a
missing local MP4 and checks its checksum before exposing it to the player.
Existing local renders are uploaded in the background. A failed upload keeps the
original local video and is retried; it never changes the model's score or source.
Explicit `PG_DB_PATH` instances disable shared video storage together with row sync.

## Security

- The server binds only to `127.0.0.1`, not the local network.
- Provider keys stay on the Node server and are never sent to the browser.
- `key.local.js` and `results.db` are gitignored.
- The server exposes only `tester.html` and explicit JSON APIs. It will not serve local key or database files.
- Inline HTML previews run in an opaque sandbox with scripts and pointer lock. Comic Page Studio also allows downloads. Only Voice Editor gets microphone delegation and video downloads together. On loopback each run has a separate `*.localhost` origin. Remote playback shares Studio's HTTPS origin and browser storage, with network requests restricted to the run's workspace by CSP.
- Inline artifacts keep `connect-src 'none'`. Workspace players can fetch local files for their own build. One-shot builds may load scripts/styles only from cdn.jsdelivr.net, unpkg.com, esm.sh, and Google Fonts.
- Models have no shell, code execution, web, or subagent tools: list/read/write/append/done inside their run folder only. Pi subscription runs are held to that folder by `oneshot-pi-jail.ts`.
- Runner child processes receive an allowlisted environment with only the key their provider needs.

## Retired batteries

Two earlier systems are retired and their code is gone from this repo (git history keeps it):

- **Proving Ground V1 (season-3.1)** - the nine-test simple/agent battery (Halo, Tactical Grid, Printable Object, Sales Page, Diablo Arena, Fifth Avenue Drone, Penguin Meltdown, Q3 Close, Skepticism Audit), its VM sandbox evaluator, graders, fixtures, holdout seasons, video preflight/repair, playback patches, and STL export. Final board: [`archive/v1-board.json`](archive/v1-board.json).
- **Season 4 · Open Arena** - the eight agentic full-tool builds and the `/arena` viewer. Final board: [`archive/arena-board.json`](archive/arena-board.json). Run artifacts remain in `C:/pg-arena` untouched.

V2 is the renamed V3 one-shot suite plus Drone. Existing V3 scores for the original seven tests carry forward, so only Drone is missing for full V2 coverage. Stored V1 results remain history; V1-only test ids do not resolve as runnable tests. The old simple-tier V1 Drone does not count as the new one-shot Drone run. The Pi self-run drivers (`scripts/mpg-bench.mjs`, `scripts/mpg-drive.mjs`) retired with V1. The legacy `/mpg-run` and `/model-test` command names now route exclusively to the V2 studio queue; they never revive those scripts.

## Development checks

```text
npm run check
npm test
```

Run `npm run test:ui` to test the served Studio with Playwright. The Voice Editor test uses OpenSSL on PATH to generate a temporary certificate for its local HTTPS proxy. The server supports `PG_NO_OPEN=1` to suppress automatic browser launch, `PG_PORT` to select a test port, and `PG_DB_PATH` to use an isolated database.

## Architecture

- **`tester.html`**: complete benchmark studio UI (roster, workbench, inspector, scoring slider, compare radar, leaderboard, presentation mode)
- **`server.mjs`**: static server, SQLite APIs, OpenRouter/LM Studio routing, durable AFK job queue, Supabase sync
- **`benchmark-config.mjs`**: canonical eight-test battery, prompts, one-shot system prompt and tool schema
- **`agent-runner.mjs`**: one-shot file-tool loop for API models, with checkpoint/resume
- **`oneshot-cli.mjs`**: one-shot runs through subscription CLIs (Claude Code, Pi)
- **`oneshot-routing.mjs`**: Pi resolution/catalog and Claude Code usage totals for subscription runs
- **`oneshot-bundle.mjs`**: folds a one-shot project folder into a single HTML document
- **`fixtures/v2/`**: Website Remake screenshots and the Pengi Trailer music
- **`supabase-sync.mjs`**: peer-to-peer last-write-wins mirroring of `results.db`
- **`tests/`**: server/API integration tests and Playwright UI specs
- **`start.bat` / `start-studio.ps1` / `launch-studio.ps1`**: Windows one-click launcher, freshness/ownership checks, and server process

## Fairness notes

This is a single-run-per-model benchmark at temperature 0 (except providers where 0 makes reasoning models loop, which run at 1), with every model at its real maximum thinking. It is excellent for a clear capability portrait and video content, but it is not a statistically rigorous evaluation.
