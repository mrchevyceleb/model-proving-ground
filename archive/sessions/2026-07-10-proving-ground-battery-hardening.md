> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Proving Ground battery hardening - Friday, July 10, 2026

## Focus
Matt continued Model Proving Ground work: harness reliability, harder tests that were too free-roll, an eighth frontend-design test, local scoring guidance, cost-control discussion for frontier models via Pi, and cleanup of old roster rows. Goal: AFK-friendly studio with a fairer eight-test battery, still no OpenRouter money fire when avoidable.

## What changed

### Harness reliability (earlier same day, already pushed)
- Auto-continue once when simple HTML/OpenSCAD builds hit `finish=length` / look truncated (`server.mjs`: `artifactLooksTruncated`, `stitchContinuation`, `truncationContinueNudge` in `benchmark-config.mjs`).
- Full thinking stays on; never lower reasoning effort.
- Metadata: `continuedFromTruncation`, plus existing `salvagedFromReasoning`.
- Regression: `truncated HTML builds get one automatic continuation pass` in `tests/server.test.mjs`.

### Reasoning Trap hardened (season 1.2, pushed)
- Replaced easy surgeon/father riddle with fox/goose/corn river puzzle + two rule flips.
- Correct answer **5** (classic trap is **7**).
- Checks: reject 7 (20) + answer 5 (50).

### Tool Endurance multi-file (season 1.3, pushed `67156b7` / docs `6c17036`)
- Flat `fixtures/tool-loop/src.mjs` replaced with ~46-file Atlas Utils tree under `fixtures/tool-loop/`.
- Entry: `src/index.mjs`. Bugs scattered across `src/math|string|array|misc/`.
- `sandbox-evaluator.mjs`: relative imports allowed **only** inside `PG_SANDBOX_ROOT`; node/bare/escape/dynamic still blocked.
- `agent-runner.mjs`: grades `src/index.mjs`, sets `PG_SANDBOX_ROOT`, max steps 60.
- Baseline still **RESULT 2/25**. Local `qwen/qwen3.6-35b-a3b` still hit 25/25 in ~8 steps (navigated multi-file, batch-wrote 12 modules). Leave fixture as-is for now.

### Sales Page eighth test (season 1.4, pushed `673ddd8`)
- New Build test `salespage` in `benchmark-config.mjs`: LumenOps sales landing, 3+ custom inline SVGs, live ROI calculator, no CDNs.
- Orders renumbered: riddle 5, hardproblem 6, tool-loop 7, fake-bug 8.
- Studio copy fixed from hard-coded `/7` coverage to `state.config.tests.length`.
- Docs/CLAUDE/README: seven → eight.

### Local data cleanup
- Archived and deleted results for Qwen3.5 Flash, Qwen3 Coder 30B, Xiaomi MiMo-V2.5-Pro from local `results.db` (Matt screenshot).
- Active local model kept: `qwen/qwen3.6-35b-a3b`.

### Commits on main (all pushed to `origin/main`)
- Prior day batch through `1974a9a` (reasoning budget, three.js, UI, sessions).
- `67156b7` feat: multi-file Tool Endurance
- `6c17036` docs: Tool Endurance session
- `673ddd8` feat: Sales Page eighth test (season 1.4)

### Not built (deferred by Matt)
- Pi Bridge / always-on or on-demand endpoint to feed MPG from Pi subscriptions. Discussed architecture; Matt not sure yet, deferred.

## Bugs found and root causes
- **Truncated builds playable-fail:** models hit `finish=length` mid-HTML. Root cause: shared max_tokens with full reasoning, incomplete artifact. Fix: one continue pass + stitch (not low thinking).
- **OpenSCAD "Can't parse file path" UI error:** looked like harness path bug. Root cause: invalid model OpenSCAD (`base = translate() cube()` assignments). Harness correctly surfaced OpenSCAD parser error.
- **Prompt tab showed old Reasoning Trap:** stale browser `promptBlueprints` from page load before season bump, or historical result view. Live API was river puzzle; model output proved river. Hard refresh fixes live blueprint. Prompt tab shows live blueprint, not frozen-per-result prompt (product gap).
- **Hard-coded `/7` in tester.html:** coverage and roster badges assumed seven tests. Root cause: magic number. Fixed to `state.config.tests.length` when adding Sales Page.

## Gotchas for future agents
- Data lives in gitignored `results.db` next to `server.mjs` (`C:\DEV-PROJECTS\personal-projects\model-proving-ground\results.db`). Push does not sync scores.
- DELETE model API only **archives** (`archived=1`). Results need explicit DELETE. List filters `archived=0`.
- Tool-loop grade always uses canonical `fixtures/tool-loop/test.mjs` from disk, not the sandbox copy the model can edit.
- Underscore-prefixed fixture files are never copied into sandboxes (`_build-fixture.mjs`, `_SOLUTION.md`).
- Full thinking is non-negotiable. Raise `max_tokens` / continue; never `reasoning.effort=low`.
- Official leaderboard average requires **all eight** tests scored (`scored.length === state.config.tests.length`).
- Sales Page and game HTML stay sandboxed: iframe `allow-scripts allow-pointer-lock`, no `allow-same-origin`, `connect-src 'none'`. Three.js only for Halo/XCOM via pinned jsDelivr; Sales Page must be fully inline (no CDNs).
- Prompt inspector is live blueprint, not historical. Old results can show current prompt after refresh.
- Local Qwen dominating Tool Endurance is expected for a strong coder; do not escalate fixture difficulty without Matt asking.
- Frontier cost path: prefer Manual entry + Claude Code / Pi for expensive models; LM Studio for local. Pi HTTP bridge deferred (Matt does not want always-on server; per-run child process is the preferred design if revisited).

## Open items
- Pi subscription bridge into MPG: **deferred**. If resumed, prefer per-run child process (no daemon), then optional on-demand bridge only while queue runs. Claude still separate (Pi lacks Claude).
- Optional: freeze prompt snapshot per result so Prompt tab is historical.
- Optional: external-run export pack (prompts + agent fixtures) for Claude Code / Pi paste workflows.
- Matt still scoring models one test at a time (quality sliders).

## How to verify / useful commands
- Studio: `npm start` → `http://127.0.0.1:8777` (or current server). Health should report `version: season-1.4`.
- Tests: `npm test` (27 passing as of this session).
- Tool-loop baseline:  
  `PG_SANDBOX_ROOT=<repo>/fixtures/tool-loop node --experimental-vm-modules sandbox-evaluator.mjs tool-loop fixtures/tool-loop/src/index.mjs`  
  Expect `RESULT 2/25`.
- Reasoning Trap answer: **FINAL: 5**.
- Twisted Problem target distance: ~**77.45 miles** (not 80).
- Hard refresh browser after season bumps so prompt blueprints and coverage denominators update.

## Post-log notes (same day, scoring)
- Gemma 4 e4b Halo: black screen with control text, nothing playable. Root cause is **model** code using `THREE.PointerLockControls`, which is not in the pinned `three.min.js` UMD build. Harness full-tab play path is fine. Not a bundling bug.
- Small models looking awful on Halo/Tactical is expected signal, not a studio defect.
- Pi subscription bridge still deferred (Matt does not want always-on servers; prefer per-run if revisited).

## Anything else
- Related same-day session files: `2026-07-10-reasoning-budget.md`, `threejs-vertical-slice.md`, `reasoning-trap-harder.md`, `tool-endurance-big-repo.md`, `sales-page-test.md`, plus earlier lm-studio / manual-entry / stl / prompt-viewer.
- Repo: `github.com/mrchevyceleb/model-proving-ground`, branch `main`.
- Latest HEAD at end of session work: `673ddd8` (Sales Page). Working tree may only gain this session log until committed.
- Scoring notes from Matt's runs: local Qwen Tool Endurance ~70 + quality 26–29; Twisted Problem MiMo ~77.45 solid; OpenSCAD assignment syntax fails are model errors.
