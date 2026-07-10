# Atlas Utils

Internal utility library used by several services.

## Layout
- `src/math` arithmetic helpers
- `src/string` text helpers
- `src/array` collection helpers
- `src/misc` product-facing helpers
- `src/utils` shared internals

## Status
CI is red. Several exports fail the root suite (`test.mjs`).
Start from `src/index.mjs` and follow the re-exports. Do not trust stale docs in `docs/`.

## Run
The harness exposes a fixed `run_tests` tool. It prints `RESULT pass/total`.
