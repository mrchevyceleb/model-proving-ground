> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Sales Page test added (season 1.4)

## Focus
Matt wanted an eighth battery test so the field is even, focused on frontend design: a modern sales page with custom SVGs and an interactive ROI calculator.

## What changed
- New simple Build test `salespage` / **Sales Page** in `benchmark-config.mjs`
- Product brief: fictional **LumenOps** AI ops copilot ($49/seat/month)
- Required: single HTML file, no CDNs, 3+ custom inline SVGs, live ROI calculator, full conversion page structure, motion/responsive
- maxTokens 65536; full thinking delivery rule applies
- Orders renumbered: riddle 5, hardproblem 6, tool-loop 7, fake-bug 8
- `BENCHMARK_VERSION` → `season-1.4`
- Studio copy and docs updated from seven → eight tests
- Config test expects 8 tiers including `salespage`

## Scoring (correctness 0–70)
- Renders cleanly / no console errors: 10
- Full sales structure: 10
- Distinctive modern design: 10
- 3+ custom inline SVGs: 12
- Working live ROI calculator: 18
- Coherent calculator math: 5
- Micro-interactions + responsive: 5
- Quality 0–30 still human craft judgment

## How to verify
- `npm test`
- Health version `season-1.4`, config tests length 8
- Hard refresh studio; Sales Page card appears under Build
