> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Bambu Studio STL Export - Friday, July 10, 2026

## Focus
Matt needed Printable Object benchmark artifacts to download as `.stl` files that open directly in Bambu Studio, rather than only as OpenSCAD `.scad` source.

## What changed
- Printable Object inspectors now show **Download STL**.
- The browser requests a server-generated binary STL and uses the server's sanitized filename.
- The server cleans fenced model output, prefers `openscad`/`scad` code blocks, and invokes the installed OpenSCAD CLI in a temporary directory.
- STL conversion blocks OpenSCAD file-reading operations with comment/string-aware token scanning, uses an allowlisted child environment, bounds stderr and output size, kills process trees on timeout, cleans temporary files, serializes conversions, deduplicates identical in-flight work, and keeps a small cache.
- The UI prevents duplicate clicks and shows a disabled **Generating STL…** state during conversion.
- Added API coverage for real STL bytes, headers, fenced source cleanup, blocked obfuscated imports, and invalid result types.
- Updated the stale sandbox security assertion to follow the agent tool schema's new source of truth in `benchmark-config.mjs`.
- Updated `README.md` and `TASKS.md`.

## Review and verification
- Codex-Fix found no P0 issues. Its P1 concerns around file-operation bypasses, process-tree cleanup, unbounded logs/output, and uncontrolled repeated conversion were addressed.
- `npm run check` passes.
- `npm test` passes all 18 tests.
- `git diff --check` passes.
- Playwright downloaded a real 7,264-byte `.stl` named `printable-object__qwen-qwen3.5-flash-02-23__2026-07-09.stl` and reported zero browser console errors or warnings.
- The refreshed studio remains running at `http://localhost:8777`.

## Gotchas
- OpenSCAD must be installed. The standard Windows, macOS, and PATH locations are detected. `OPENSCAD_PATH` can override discovery.
- Invalid model-authored OpenSCAD still cannot produce a valid STL. The UI surfaces the OpenSCAD render error instead of downloading a broken file.
- STL conversion intentionally rejects `include`, `use`, `import`, `surface`, and legacy file-reading operations because benchmark outputs must be self-contained.

## Files touched for this task
- `server.mjs`
- `tester.html`
- `tests/server.test.mjs`
- `tests/sandbox.test.mjs`
- `README.md`
- `TASKS.md`
