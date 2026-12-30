# Active benchmark: V3

**V3 (`v3.0`) is the active battery.** When Matt says "the battery", "run the
tests", or "benchmark this model", use the nine V3 tests exported by
`benchmark-config.mjs`, through the studio queue. Do not resurrect old runners,
graders, prompts, fixtures, or test lists.

- Current tests, in order: `nba-2k`, `universe-video`, `gorilla-turtle`, `drone-nyc`,
  `voice-editor`, `elden-ring`, `hollywood-parkour`, `banana-coffee`, `cybersec-2026`.
- Retired V3 tests (`banana-drama`, `weather-app`, `tesla-app`, `cybertruck`, `collab-chat`) keep
  their definitions so old runs open. They can't be queued and never count.
- V2 (`v2.0`) is historical. Keep its prompts, rules and scoring byte-for-byte unchanged.
  V1 is retired; `archive/` contains historical records, never instructions.
- V3 system prompts state only tool facts and the time budget. The prompt viewer must
  show exactly what the runner sends, so both use `buildRuntimePromptBlueprint`.
- Preserve stored results and checkpoints. New V3 runs go to `C:/pg-arena/v3/`, V2 to `v2/`.
- Windows startup: `start.bat` -> `start-studio.ps1` -> `launch-studio.ps1`.
  Use this path; do not kill every Node process, launch alternate servers, or
  change concurrency from obsolete scripts. The desktop shortcut uses it too.
- Read `CLAUDE.md` for architecture/security and `README.md` for operator usage.
  Keep this no-build Node/SQLite/HTML app lightweight.
- Run `/no-crap-allowed` after coding, unless Matt overrides. Never add a
  `Co-Authored-By` trailer.
