# Stone Labs Proving Ground - Feature Map

Plain-English map of the local AI model benchmark studio, its V3/V2 test harnesses, storage sync, and automated checks. Update this file when a surface moves; [slop-guard.mjs](../scripts/slop-guard.mjs) checks every relative link here.

## Operator Docs & Rules

- [README.md](../README.md): setup, active 9-test V3 battery overview, Voice Editor playback, Cybersec explainer video, and operator usage guide.
- [AGENTS.md](../AGENTS.md): active V3 (`v3.0`) battery rules, historical V2 preservation rules, and workflow.
- [CLAUDE.md](../CLAUDE.md): short pointer to rules and reference docs.
- [docs/OPS-REFERENCE.md](./OPS-REFERENCE.md): architecture, sandbox security, secrets, fairness, and operations reference.

## Core Studio Surfaces

| Surface | Where it lives | What it does |
| --- | --- | --- |
| Local studio HTTP & SQLite server | [server.mjs](../server.mjs) | Serves the studio UI, manages SQLite run storage (`results`, `result_index`, `result_outputs`), runs the durable AFK benchmark queue, serves isolated playback & artifacts, and exposes export/import and sync endpoints. |
| Benchmark UI & leaderboard studio | [tester.html](../tester.html) | No-build browser UI for running active V3 (`v3.0`) and historical V2 (`v2.0`) batteries, inspecting outputs/prompts/videos, scoring and tagging runs, exporting/importing bundles, and comparing results. |
| Fixed battery definitions | [benchmark-config.mjs](../benchmark-config.mjs), [fixtures/](../fixtures/) | Defines the active 9-test V3 (`v3.0`) battery, retired V3 test metadata, historical 8-test V2 (`v2.0`) battery, prompts, tool schemas, and fixture assets. |
| Test scheduler | [test-scheduler.mjs](../test-scheduler.mjs) | Shared global test-worker pool with fair cross-job scheduling and slowest-first V3 test ordering. |
| Multi-provider execution & one-shot harness | [agent-runner.mjs](../agent-runner.mjs), [oneshot-cli.mjs](../oneshot-cli.mjs), [oneshot-bundle.mjs](../oneshot-bundle.mjs), [oneshot-routing.mjs](../oneshot-routing.mjs), [oneshot-pi-jail.ts](../oneshot-pi-jail.ts) | Runs API and subscription one-shot executions, enforces sandbox isolation for agentic tasks, folds multi-file workspaces into HTML bundles, and records deterministic metadata. |
| Grok Build CLI & V3 subscription runner | [subscription-cli-ext.mjs](../subscription-cli-ext.mjs) | Runs V3 subscription CLI lanes (Grok Build CLI with Ultra OAuth isolation and Day-0 model discovery, Codex CLI, and Antigravity CLI) across one-shot, tooling, and `cybersec-2026` tests. |
| V3 tooling & host tool discovery | [v3-tooling.mjs](../v3-tooling.mjs), [tool-discovery.mjs](../tool-discovery.mjs) | Builds runtime prompt blueprints, runs workspace-jailed shell commands with secret scrubbing, enforces V3 time budgets, proxies ElevenLabs audio generation, and discovers local binaries dynamically. |
| MCP servers | [elevenlabs-mcp.mjs](../elevenlabs-mcp.mjs), [cybersec-mcp.mjs](../cybersec-mcp.mjs) | Zero-dependency stdio MCP servers exposing host-proxied ElevenLabs audio tools (without leaking API keys) and per-challenge `cybersec-2026` interactive sandbox tools to CLI agents. |
| V3 Cybersec inspector & explainer | [cybersec-adapter.mjs](../cybersec-adapter.mjs), [cybersec-explainer.mjs](../cybersec-explainer.mjs), [cybersec-narration.mjs](../cybersec-narration.mjs) | Runs and audits `cybersec-2026`, generates ElevenLabs `eleven_v4` narrated 1080p HyperFrames recaps with synced captions, and binds the standalone Visualizer to the selected run. |
| Image & workspace helpers | [oneshot-images.mjs](../oneshot-images.mjs), [workspace-zip.mjs](../workspace-zip.mjs) | Compresses inline image previews to fit provider payload budgets and packages safe PKZIP 2.0 workspace downloads with symlink containment and shared secret-filename filtering. |
| Optional Supabase sync | [supabase-sync.mjs](../supabase-sync.mjs), [supabase/](../supabase/) | Incremental keyset pull and dirty-only push to optional shared Supabase storage; leaves local SQLite standalone when unconfigured. |
| Local secrets & trailers | [studio-secrets.mjs](../studio-secrets.mjs), [trailer-store.mjs](../trailer-store.mjs), [.env.example](../.env.example) | Loads configured provider keys from local secret storage or environment without committing credentials, and publishes/retrieves chunked MP4 trailer artifacts. |
| Windows Studio launchers | [start-studio.ps1](../start-studio.ps1), [launch-studio.ps1](../launch-studio.ps1), [install-studio-startup.ps1](../install-studio-startup.ps1), [launch-hidden.vbs](../launch-hidden.vbs), [start.bat](../start.bat), [mpg-up.bat](../mpg-up.bat) | Starts and manages the local Studio process cleanly on Windows machines. |
| V3 launchers | [start-v3.ps1](../start-v3.ps1), [run-v3-service.ps1](../run-v3-service.ps1), [launch-v3-hidden.vbs](../launch-v3-hidden.vbs) | Starts, restarts, and runs the dedicated V3 Studio service cleanly on Windows. |

## Verification & Guardrails

| Check | Command / File |
| --- | --- |
| Slop Guard | `npm run guard -- --base origin/feat/v3-battery` (add `--full` for whole-repo scan; plain `npm run guard` diffs against `origin/main`). |
| Syntax check | `npm run check` (`node --check` on core `.mjs` modules). |
| Unit tests | `npm test` (runs `node --experimental-sqlite --test` across [tests/](../tests/)). |
| UI tests | `npm run test:ui` (configured in [playwright.config.mjs](../playwright.config.mjs)). |
