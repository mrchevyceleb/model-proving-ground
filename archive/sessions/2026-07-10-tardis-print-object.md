> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: TARDIS Printable Object

Date: 2026-07-10
Version: season-1.5

## Change

Replaced the bland generic desk phone stand brief with a **TARDIS desk phone stand**.

Why: plain phone stands were too easy to pass with a boring printable wedge. Needed a distinctive identity check that still forces real CAD function.

## New graded checks (70)

1. Renders without errors — 15
2. Single manifold, watertight solid — 15
3. Recognizable TARDIS / police-box form — 14
4. Functional phone cradle (angle, lip, cable path) — 14
5. Flat base, printable, parametric, within bed — 12

## Design bar

- Must look like a Doctor Who TARDIS / police box (tall box, door panels, window grid, top light)
- Must hold a phone at ~60° with front lip + charging cable channel
- Shape sells identity, not color/comments
- Print-friendly manifold solid, 256³ bed, parametric defaults (9mm thick / 78mm wide phone)

## Files

- `benchmark-config.mjs` — prompt, checks, description, `BENCHMARK_VERSION = season-1.5`
- `CLAUDE.md` / `README.md` — table wording
- `tester.html` — plain-English agent grade coach (Tool Endurance + Skepticism)

## Also this push: non-coder agent grading help

Matt cannot read code logs for Tool Endurance. Score panel now shows:
- Hidden tests green (e.g. 14/25) and auto correctness
- Progress trail and death step
- FAIL lines rewritten in English ("still not implemented", "got X needed Y")
- Area chips (math / string / array / roman)
- Quality guide bands 0-8 / 9-15 / 16-22 / 23-30

## Scoring note for judges

- Pretty TARDIS that cannot hold a phone = fail cradle check
- Functional stand that is a blue featureless box = fail TARDIS form check
- Both form and function required
- Twisted Problem answer remains ~77.45 miles (Gemma 77.38 is essentially correct, not the classic 80 trap)
