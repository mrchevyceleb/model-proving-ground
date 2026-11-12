> **HISTORICAL RECORD — NOT CURRENT INSTRUCTIONS.** V1 and the V3 name are retired. For any new run, use the V2 battery and root `AGENTS.md`. Commands and test lists below describe past work only.

# Session: Exact prompt viewer - Thursday, July 10, 2026

## Focus
Matt needed to SEE the exact prompts each LLM receives across the seven tests, so outputs could be traced to their prompts. The prompts were previously stripped from the browser config for fairness and the agent system/tool definitions lived only inside agent-runner.mjs, so the studio had zero prompt visibility.

## What changed
- `benchmark-config.mjs` is now the single source of truth for what the model receives. Added `AGENT_SYSTEM_PROMPT`, `AGENT_TOOL_SCHEMA` (JSON tool definitions only), and `buildPromptBlueprint(testId)` which returns the exact messages + params. `publicBenchmarkConfig()` still strips prompts from the public config.
- `agent-runner.mjs` no longer defines its own SYSTEM/TOOL_SCHEMA/TASK_PROMPTS. It imports `AGENT_TOOL_SCHEMA` and derives its seed messages from `buildPromptBlueprint(task).messages`, so the runner and the viewer can never drift. Tool implementations (the TOOLS object) stayed put.
- `server.mjs` adds `GET /api/tests/prompts` returning `{version, tests:{[id]:buildPromptBlueprint(id)}}`. The simple runner (`runSimpleTest`) now builds its request `messages` from `buildPromptBlueprint(test.id).messages`. Loopback-only, operator-only.
- `tester.html` adds the prompt viewer: a `Prompt` tab in the result inspector, a `prompt` button on each workbench test card opening a dedicated `#promptModal`, a shared `renderPromptBlueprint(test)` renderer, `blueprintJson` (Copy-as-JSON of the faithful request body), `fallbackCopy`, touch/focus visibility for the prompt button, escaped accent interpolation, modal focus management, and a unique `promptHeading` id. `window.state` exposed for local debugging.
- `tests/server.test.mjs` adds two tests: `/api/tests/prompts` returns exact blueprints for all 7 tests; `buildPromptBlueprint` is the shared source of truth.
- `tests/sandbox.test.mjs` security test upgraded to structurally inspect `AGENT_TOOL_SCHEMA` (forbids command/exec/spawn/shell/eval/system/process names, asserts the allowed name set) instead of regex-scanning source.

## Verification
- `npm run check` clean. `npm test` 19/19 pass.
- Isolated headless Chromium (own profile, not the contended shared MCP browser) verified 11/11: agent modal shows "initial prompt (seed)" heading + full tool parameter schemas, real clipboard copy produces a faithful request body (top-level temperature/tool_choice/tools, system+user seed, no nested params), prompt button visible on touch/no-hover, inspector Prompt tab shows the exact Halo prompt, blueprint h3 has no hardcoded id, zero console errors.

## Codex-Fix result
Ran one scoped pass at task end. Findings about MY code were fixed:
- Copy JSON now mirrors the actual request body shape (top-level temperature/max_tokens/tool_choice/tools) instead of a nested `params` wrapper.
- Both runners now derive messages from `buildPromptBlueprint` so the "single source of truth" claim is actually true.
- Sandbox security test structurally inspects the schema object, not source text.
- Duplicate `promptHeading` id removed; prompt button shown on focus-within and touch; modal focuses the close button on open; full tool parameter JSON now rendered; prompt-load failure surfaces a toast instead of being swallowed; accent interpolation escaped consistently.

Left out of scope (pre-existing uncommitted LM Studio / STL work from the 07-10 session, NOT this session's code): OpenSCAD native-process sandboxing (P0 #3), unauthenticated STL GET endpoint (P0 #4), `(source, model_id)` uniqueness (P1 #7), per-result `stlDownloadBusy` (P1 #8), catalog-source stale-row race (P1 #9), LM Studio health probing (P1 #10), OpenSCAD-availability capability check (P1 #14), STL geometry validation (P1 #15), shutdown `terminateProcessTree` await (P1 #17). Those belong to the LM Studio feature's open work, not the prompt viewer.

## Gotchas
- The shared Playwright MCP browser profile (`mcp-chrome-*`) was contended by multiple concurrent `@playwright/mcp` instances during this session, so `browser_navigate` errored "Browser is already in use". Worked around it with an isolated headless launch using the mcp-tools `playwright` module + the chromium-1223 binary at `C:/Users/mtjoh/AppData/Local/ms-playwright/chromium-1223/chrome-win64/chrome.exe`. Reusable pattern for any future session that hits the same lock.
- A concurrent agent also edited `tests/sandbox.test.mjs` mid-session with an equivalent regex fix; the final version here supersedes it with structural inspection.
- `README.md` and `TASKS.md` show uncommitted changes from the 07-10 LM Studio session (LM Studio routing, STL export). They are not part of the prompt-viewer work and were left untouched.
- Agent-test blueprints show the SEED (system + user + tools). The evolving tool-result and "keep going" messages are deterministic reactions to the model's own actions and are not part of the test prompt. Capturing the full per-run transcript is a clean follow-up if Matt wants it.

## Files touched
- `benchmark-config.mjs`
- `agent-runner.mjs`
- `server.mjs`
- `tester.html`
- `tests/server.test.mjs`
- `tests/sandbox.test.mjs`
