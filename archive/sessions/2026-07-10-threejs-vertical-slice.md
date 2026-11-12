> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Three.js Vertical Slice Prompts - Friday, July 10, 2026

## Focus
Matt asked to reframe Halo Arena as a Three.js 3D FPS vertical slice (not a full game), then also make Tactical Grid Three.js.

## What changed
- Bumped `BENCHMARK_VERSION` to `season-1.1` so old scores are not mixed with the new prompts.
- Added pinned `THREE_JS_CDN` (`three@0.170.0` global build on jsDelivr).
- Halo Arena prompt: vertical slice, real Three.js FPS, exact CDN script tag, scope limits, same graded mechanics.
- Tactical Grid prompt: vertical slice, real Three.js 3D grid encounter, exact CDN script tag, scope limits, same graded mechanics.
- Rubric first check on both: "Runs and renders real 3D (Three.js)".
- `tester.html` CSP: allow `https://cdn.jsdelivr.net` in `script-src` only. `connect-src 'none'` unchanged.
- Docs: README + CLAUDE sandbox note.

## Why CSP change is safe
Generated iframes still cannot fetch/XHR/WebSocket (`connect-src 'none'`). Only loading the pinned Three.js script host is allowed.

## Note
Any Halo/XCOM run started before the server reloads still used the old prompt. Future runs use season-1.1.

## Follow-up: truncation continuation
MiMo Halo run finished with `finish=length` mid-file (no click handlers). Added automatic one-pass continuation when an artifact looks truncated:
- Detect incomplete HTML/OpenSCAD (missing `</html>`, unclosed script, length finish, etc.)
- Continue with assistant partial + continue nudge
- Stitch remainder onto the partial (or accept a complete rewrite)
- Full thinking stays on; metadata flag `continuedFromTruncation`
- Regression test: `truncated HTML builds get one automatic continuation pass`
