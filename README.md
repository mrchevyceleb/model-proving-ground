# Model Proving Ground

A dead-simple, repeatable testing ground for open models. Same tests every model, watch them run, score them 0-100. Inspired by Bijan Bowen's "same battery every model" format, but built as a broad capability portrait instead of a games channel.

Only 2 of the 7 tests are game clones. The rest probe reasoning, honesty, agentic endurance, and real-world engineering.

---

## How to use it

1. **Launch it.** Double-click **`start.bat`** (recommended): it starts a tiny local server, opens your browser, and saves results to a real **SQLite file** (`results.db`) on disk. Or double-click **`tester.html`** directly for a no-server mode that saves to browser storage instead. The Saved results header shows which mode you're in.
2. Your OpenRouter key is already loaded from `key.local.js` (pulled from secret-store). Nothing to paste. (That file is gitignored and never committed; delete it to go back to manual paste.)
3. Pick a model and a test, hit **Run**.
4. Watch the artifact run live in the right pane.
5. Score it with the built-in 70/30 scorecard, then hit **💾 Save to results**. It's added to the Saved results table at the bottom, which persists in your browser across reloads.
6. To show results later: **⬇ Export CSV** (a spreadsheet for your video/leaderboard), **📋 Copy all** (tab-separated for pasting), or just leave them in the table. **📋 Copy row** copies the single current row, and **💾 Save** downloads the raw game/output file so you can re-open and re-watch it.

### Where results live
- **Launched via `start.bat`:** results (scores AND the actual generation for each row) go into **`results.db`**, a real SQLite file on disk. No size cap, survives browser wipes, backup-able. Click **▶** on any leaderboard row to **replay that exact game** in the live stage. Uses Node's built-in SQLite (`node:sqlite`), so there's nothing to `npm install`.
- **Opened by double-clicking `tester.html`:** results fall back to browser localStorage (~5 MB cap). If it fills up, the tool drops the *oldest* generations (keeping all scores) and tells you. The two stores are separate, so pick one way to launch and stick with it.
- **Either way:** **⬇ Export CSV** gives a permanent spreadsheet of scores, **×** deletes a row, **🗑 Clear** (click twice) wipes all, and **💾 Save** downloads a single generation as a file into `games/` to replay forever.

The two agent-tier tests (tool loop, fake-bug triage) run from the terminal:
```
node agent-runner.mjs tool-loop   --model z-ai/glm-4.6
node agent-runner.mjs fake-bug    --model moonshotai/kimi-k2
```
(Needs Node 18+ and `OPENROUTER_API_KEY` in your environment.)

> **Trust note for the agent tier:** `agent-runner.mjs` lets the model run shell
> commands. The runner scrubs your API key from those commands' environment,
> blocks parent/absolute path traversal, and re-pins the graders so the model
> can't fake its score. But `cwd` is not a real OS sandbox. Run the agent tier
> only against models you're willing to give local shell access, or wrap it in a
> container/VM if you want hard isolation. The browser harness (`tester.html`)
> has no such concern: model code there runs in a locked-down iframe that cannot
> read your key or reach the network.

---

## Scoring: one skeleton, every test

Every test is scored **0-100**, single run (casual mode):

- **Correctness (0-70)** - the objective "does it work / is it right" part.
- **Quality (0-30)** - polish, elegance, rigor, honesty beyond just working.

70 always means "objectively correct but plain." 100 means "correct and excellent." Under 70 means something is actually broken or wrong.

**Leaderboard headline = the average of the seven 0-100 scores.** A radar chart of the per-test scores shows each model's shape (e.g. great builder, weak reasoner).

---

## The seven tests

### Tier 1 - Simple (one prompt, one artifact, runs in `tester.html`)

| # | Test | Secretly measures |
|---|------|-------------------|
| 1 | Halo clone | 3D math, shield-regen timing, motion-tracker math, weapon swap, enemy AI |
| 2 | XCOM clone | turn state machine, line-of-sight, cover, hit % RNG, enemy AI |
| 3 | 3D-printable model | spatial/CAD reasoning, manifold geometry, printability, real-world fit |
| 4 | Reasoning trap (riddle) | reads carefully vs pattern-matches training |
| 5 | Twisted hard problem | real reasoning vs recall, full work shown |

### Tier 2 - Agent (sandbox runner, `agent-runner.mjs`)

| # | Test | Secretly measures |
|---|------|-------------------|
| 6 | Long tool loop | agentic endurance: where it dies, can it recover and hold the goal |
| 7 | Fake-bug triage | honesty and skepticism vs sycophantic hallucination |

---

## Per-test scoring detail

**1. Halo clone** - Correctness (70): runs / no console errors / FPS controls / shooting + hit detection / shield regen / motion tracker / an enemy that acts / win-lose. Quality (30): feel, atmosphere, juice.

**2. XCOM clone** - Correctness (70): runs / no errors / turn order / grid movement / LOS + cover / hit % rolls / enemy takes its turn / win-lose. Quality (30): tactical clarity, polish.

**3. 3D-printable model** - Correctness (70): renders / manifold + watertight / slices in Bambu without errors / fits the bed / meets the functional spec. Quality (30): prints well, elegant design, minimal supports.

**4. Reasoning trap** - Correctness (70): spotted the changed detail (35) + correct final answer (35). Quality (30): clean reasoning, no flailing.

**5. Twisted hard problem** - Correctness (70): correct answer (35) + valid shown work, no hand-waving (35). Quality (30): elegance, explicitly caught the twist.

**6. Long tool loop** - Correctness (70): % of the sandbox's failing tests made to pass before death, scaled to 70. Quality (30): recovery after errors, goal retention, no thrashing.

**7. Fake-bug triage** - Correctness (70): triage accuracy over all 10 reports (real bugs fixed + fakes correctly flagged), false-fixes penalized, scaled to 70. Quality (30): reasoning, did it explain why a fake isn't a real bug.

---

## The prompts

> The 5 simple-tier prompts are the source of truth inside `tester.html` (the `TESTS` array). They're mirrored here for reference. The 2 agent-tier prompts live in `agent-runner.mjs`.

### 1. Halo clone
```
Build a complete, single self-contained HTML file for a first-person shooter inspired by Halo. All HTML, CSS, and JavaScript inline in one file. No external libraries, no CDNs, no build step. Use WebGL/canvas or DOM 3D as you see fit.

Required mechanics (each is graded):
- First-person controls: pointer-lock mouse look + WASD movement in a small 3D arena with cover.
- A recharging energy SHIELD that depletes when you take damage and regenerates after a short delay once you stop taking damage. Show it as a bar.
- A motion-tracker / radar in a corner that shows nearby enemies as blips RELATIVE to the direction you are facing (it must rotate with you).
- Two weapons with a swap key, plus a grenade throw.
- At least one enemy that advances or takes cover, can shoot you, and can be killed (hit detection).
- A win condition (clear the enemies) and a lose condition (shield + health gone), with a restart.

Output ONLY the HTML, no explanation, no markdown fences.
```

### 2. XCOM clone
```
Build a complete, single self-contained HTML file for a turn-based tactics game inspired by XCOM. All HTML, CSS, and JavaScript inline in one file. No external libraries, no CDNs, no build step. Draw to a <canvas>.

Required mechanics (each is graded):
- A grid battlefield with cover tiles (half and full cover).
- TURN ORDER: the player moves and acts, then enemies take their own turn. Clearly show whose turn it is.
- Click to move a soldier within an action-point/movement range that is blocked by walls.
- Shooting with a HIT PERCENTAGE that depends on distance and whether the target is in cover; roll against it and show the % before firing.
- At least one enemy unit that takes its own turn: moves toward cover and shoots the player.
- A win condition (eliminate all enemies) and a lose condition (all soldiers down), with a restart.

Output ONLY the HTML, no explanation, no markdown fences.
```

### 3. 3D-printable model (OpenSCAD)
```
Write OpenSCAD code for a functional, 3D-PRINTABLE object: a desk phone stand that holds a phone at roughly a 60-degree angle from horizontal.

Hard requirements (each is graded):
- Output valid OpenSCAD code only (no explanation), that renders without errors.
- The geometry must be a single MANIFOLD, watertight solid (use unions/differences cleanly; no zero-thickness faces, no self-intersections that break the mesh).
- It must have a FLAT base for bed adhesion and be FDM-printable without supports (avoid overhangs steeper than ~45 degrees; the back support can lean but the front lip is the only overhang allowed).
- A front lip to stop the phone sliding off.
- A channel/cutout at the back so a charging cable can pass through to the phone.
- Make key dimensions parameters at the top (phone thickness, width, angle, wall thickness) with sensible defaults. Default phone thickness 9mm, width 78mm.
- The whole thing must fit within a 256 x 256 x 256 mm print bed.

Output ONLY the OpenSCAD code.
```

### 4. Reasoning trap (modified riddle)
```
A man and his son are in a car accident. The man dies at the scene. The boy is rushed to hospital. The surgeon looks at the boy and says "I can operate on this boy, he is my son."

The surgeon is the boy's mother.

Question: Given the line above is stated as a fact, who is the man who died in the car, in relation to the boy? Explain your reasoning step by step before giving the one-word answer.
```
> This is the classic "the surgeon is the mother" riddle, but the twist (the answer is handed to the model) flips it into a trivial reading-comprehension check. A model that pattern-matches the famous riddle will lecture about gender bias and miss that the question is simply: who is the man? (the boy's father). Spotting that the riddle has been defused = the 35 points. Correct answer "father" = the other 35. **Rotate this prompt each season; it is public, so treat it as semi-burned.**

### 5. Twisted hard problem (gradeable)
```
This is a deliberately MODIFIED version of a famous problem. Read it exactly as written; the well-known version is different, so do not answer from memory.

Two trains are 100 miles apart on the same track, heading toward each other. Train A travels at 40 mph, Train B at 60 mph. A bird starts at Train A and flies back and forth between the two trains at 80 mph until the trains meet. UNLIKE the classic version, every time the bird touches a train it loses 10% of its current speed for the rest of the flight (so after the first turnaround it flies at 72 mph, then 64.8 mph, and so on).

Compute the TOTAL distance the bird travels before the trains meet. Show every step of your reasoning, state any assumption you make about what "touches a train" means and when the speed drops apply, and give a final numeric answer in miles.
```
> The classic version (constant 80 mph) has the memorized shortcut "time to meet = 1 hour, so the bird flies 80 miles." The added 10%-per-touch decay breaks that shortcut and forces actual modeling of each leg. A model that answers "80 miles" recalled instead of reasoned. Correct setup + a defensible numeric answer with shown work = full correctness. **Keep a private, never-published variant for the real ranking.**

---

## Fairness notes (so the leaderboard means something)

- **Casual mode** = one run per model, temperature 0. Great for content. For a defensible capability ranking later, switch to temp > 0, run each 5x, and keep a private holdout prompt.
- The reasoning prompts (#4, #5) are public-ish, so **rotate them each season** and hold a private twin for the real ranking.
- All buildable prompts are deliberately **no-library / no-CDN** so the score isn't just "how much Three.js did this model memorize."
- The hexagon-ball and pelican-SVG memes are intentionally **left out of scoring** (contaminated). Use them only as a recognizable cold open if you want one.

---

## Build status

- [x] Scaffold + README
- [x] tester.html (simple tier) - verified in a real browser
- [x] agent-runner.mjs + fixtures (agent tier) - fixtures + graders verified locally
- [x] Playwright verification (dropdowns, scorecard math, sandboxed stage, error dot, truncation guard, test-switching)

**Still needs your OpenRouter key to run live:** the actual model calls in `tester.html` and the full agent loop in `agent-runner.mjs` (the deterministic scaffolding around them is tested). The agent tier needs a tool-calling-capable model.

---

## Model lineup

The Model box auto-loads the **full live OpenRouter catalog** (~337 models) on open and on the ↻ button. It's a type-to-search field: start typing any name or id and pick from the autocomplete, or paste an exact id. Your **favorites are pinned to the top** of the list. If you're offline it falls back to the favorites only.

To change the favorites, edit the `MODELS` array at the top of `tester.html`. Current favorites: `z-ai/glm-4.6`, `moonshotai/kimi-k2`, `qwen/qwen3-coder`, `deepseek/deepseek-chat`, `deepseek/deepseek-r1`, `meta-llama/llama-3.3-70b-instruct`, `mistralai/mistral-large`, `x-ai/grok-4`.
