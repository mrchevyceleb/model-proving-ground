# Stone Labs Proving Ground Build

Season 3 battery shipped: Halo, Tactical Grid, Printable Object, Sales Page,
Diablo Arena, Fifth Avenue Drone, Penguin Meltdown, Global Sort (agent),
Skepticism Audit 15 (agent). Season 1's seven-test checklist below is history.

## Benchmark engine
- [x] Centralize the seven benchmark definitions
- [x] Move OpenRouter access behind the local server
- [x] Add LM Studio local model discovery and routing
- [x] Add persistent model registry and catalog search
- [x] Add queued full-suite and single-test jobs
- [x] Integrate both agent-tier runners into saved results
- [x] Store status, timing, usage, cost, output, and scoring metadata
- [x] Add safe interruption and stale-run recovery

## Benchmark studio
- [x] Build the left model roster and add-model flow
- [x] Build the seven-test workbench and run controls
- [x] Build artifact inspection and rubric scoring
- [x] Build model comparison with side-by-side outputs
- [x] Build leaderboard, score matrix, and radar charts
- [x] Build video-friendly presentation mode
- [x] Finish responsive, accessible, playful interactions

## Manual entry (document your own runs)
- [x] Add a Manual / external model source (no OpenRouter id or queue)
- [x] Add a universal Document result button and POST /api/results
- [x] Paste output for any of the seven tests, with optional cost and duration
- [x] Editable correctness field for manual agent-test results (no auto-grader)
- [x] MANUAL badges in roster, hero, and leaderboard; manual models blocked from the run queue

## Export workflow
- [x] Convert Printable Object OpenSCAD output to a Bambu Studio-ready STL download
- [x] Keep STL conversion server-side and block external file references

## Verification
- [x] Add server/API smoke tests
- [x] Retrieve the OpenRouter key through assistant-mcp
- [x] Run the complete suite on two inexpensive models
- [x] Inspect and score all fourteen results
- [x] Test the studio and generated HTML artifacts in Playwright
- [x] Run final review and document the session
