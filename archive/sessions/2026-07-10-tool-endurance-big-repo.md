> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Tool Endurance big-repo rewrite (season 1.3)

## Focus
Tool Endurance was too easy: one tiny `src.mjs` let strong models one-shot all 25 tests in a single write. Matt wanted a mix of the same endurance loop and a large multi-file repo so tool navigation matters.

## What changed
- Replaced flat `fixtures/tool-loop/src.mjs` with a ~46-file Atlas Utils tree (`docs/`, `src/math|string|array|misc|utils/`, decoys, `src/index.mjs` re-exports).
- Same graded surface and 25 tests; bugs are scattered across real modules.
- `sandbox-evaluator.mjs` now allows **relative imports inside `PG_SANDBOX_ROOT` only** for tool-loop. `node:`, bare, absolute, escape, and dynamic imports still fail.
- `agent-runner.mjs` grades `src/index.mjs`, sets `PG_SANDBOX_ROOT`, max steps 60 via config.
- Prompt rewritten for multi-file navigation. `BENCHMARK_VERSION` → `season-1.3`.

## Baseline
Broken fixture still starts at **RESULT 2/25**.

## Gotchas
- Underscore files (`_build-fixture.mjs`) are not copied into sandboxes.
- Official grade always uses the canonical `fixtures/tool-loop/test.mjs`, not a sandbox-edited copy.
- fake-bug remains single-file with imports fully disabled.

## How to verify
- `npm test`
- `PG_SANDBOX_ROOT=$PWD/fixtures/tool-loop node --experimental-vm-modules sandbox-evaluator.mjs tool-loop fixtures/tool-loop/src/index.mjs` → `RESULT 2/25`
