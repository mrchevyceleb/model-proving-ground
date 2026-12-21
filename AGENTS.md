# Active benchmark: V2 only

**V1 is retired. V2 (`v2.0`) is the only active battery.** When Matt says
"the battery", "run the tests", or "benchmark this model", use the current
eight tests exported by `benchmark-config.mjs`, through the studio queue.
Do not resurrect old runners, graders, prompts, fixtures, or test lists.

- Current tests, in order: Margit Boss Fight, Cybertruck Showroom, Banana Drama,
  Comic Page Studio, Website Remake, Fifth Avenue Drone, NBA 2K Clone, Pengi Trailer.
- All eight use the `oneshot` tier. No shell, execution, preview, testing, or repair
  is available to the model being benchmarked. Matt assigns each 0-100 score.
- V1 (`season-3.1`), Open Arena, and the V3 name are retired. `archive/` contains
  historical records, never instructions for current work.
- Preserve stored results and checkpoints. Seven original V3 one-shot scores
  carry into V2; the old V1 Drone score does **not** satisfy V2 Drone. Historical
  readers and migrations are compatibility code, not another live battery.
- New runs go to `C:/pg-arena/v2/`. Existing V3 checkpoints remain in `v3/`.
- Windows startup: `start.bat` -> `start-studio.ps1` -> `launch-studio.ps1`.
  Use this path; do not kill every Node process, launch alternate servers, or
  change concurrency from obsolete scripts. The desktop shortcut uses it too.
- Read `docs/OPS-REFERENCE.md` for architecture/security and `README.md` for operator usage.
  Keep this no-build Node/SQLite/HTML app lightweight.
- Run `/no-crap-allowed` after coding, unless Matt overrides. Never add a
  `Co-Authored-By` trailer.
