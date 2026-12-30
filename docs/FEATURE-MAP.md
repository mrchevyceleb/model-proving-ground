# Stone Labs Proving Ground - Feature Map

Plain-English map of the local AI model benchmark studio, its test harnesses, storage sync, and automated checks. Update this file when a surface moves; [slop-guard.mjs](../scripts/slop-guard.mjs) checks every relative link here.

## Operator Docs & Rules

- [README.md](../README.md): setup, self-hosting, and usage guide.
- [AGENTS.md](../AGENTS.md): active V2 battery rules and workflow.
- [CLAUDE.md](../CLAUDE.md): short pointer to rules and reference docs.
- [docs/OPS-REFERENCE.md](./OPS-REFERENCE.md): architecture, sandbox security, secrets, fairness, and operations reference.

## Core Studio Surfaces

| Surface | Where it lives | What it does |
| --- | --- | --- |
| Local studio HTTP & SQLite server | [server.mjs](../server.mjs) | Serves the studio UI, manages SQLite run storage, routes benchmark executions, and exposes export/import and sync endpoints. |
| Benchmark UI & leaderboard studio | [tester.html](../tester.html) | Browser UI for running fixed V2 tests, inspecting outputs, tagging runs, exporting/importing bundles, and reviewing trailer/result cards. |
| V3 Cybersec inspector | [Viewer](../cybersec-adapter.mjs), [audit and render](../cybersec-explainer.mjs), [speech and captions](../cybersec-narration.mjs) | Artifact leads with the narrated video. Visualizer replays the selected result and saved timeline. |
| Fixed battery definitions | [benchmark-config.mjs](../benchmark-config.mjs), [fixtures/](../fixtures/) | Defines the V2 test battery prompts, metadata, and fixture assets. |
| Multi-provider execution & one-shot harness | [agent-runner.mjs](../agent-runner.mjs), [oneshot-cli.mjs](../oneshot-cli.mjs), [oneshot-bundle.mjs](../oneshot-bundle.mjs), [oneshot-routing.mjs](../oneshot-routing.mjs), [oneshot-pi-jail.ts](../oneshot-pi-jail.ts) | Runs provider calls, enforces sandbox isolation for agentic tasks, bundles outputs, and records deterministic metadata. |
| Optional Supabase sync | [supabase-sync.mjs](../supabase-sync.mjs), [supabase/](../supabase/) | Incremental keyset pull and dirty-only push to optional shared Supabase storage; leaves local SQLite standalone when unconfigured. |
| Local secrets & trailers | [studio-secrets.mjs](../studio-secrets.mjs), [trailer-store.mjs](../trailer-store.mjs), [.env.example](../.env.example) | Loads configured provider keys from local secret storage or environment without committing credentials, and stores generated trailer artifacts. |
| Windows launcher scripts | [start-studio.ps1](../start-studio.ps1), [launch-studio.ps1](../launch-studio.ps1), [install-studio-startup.ps1](../install-studio-startup.ps1), [launch-hidden.vbs](../launch-hidden.vbs), [start.bat](../start.bat), [mpg-up.bat](../mpg-up.bat) | Starts and manages the local studio process cleanly on Windows machines. |

## Verification & Guardrails

| Check | Command / File |
| --- | --- |
| Slop Guard | `npm run guard` (`node scripts/slop-guard.mjs --full`). Workflow YAML is ready in the PR notes pending `workflow`-scoped push. |
| Syntax check | `npm run check` (`node --check` on core `.mjs` modules). |
| Unit tests | `npm test` (runs `node --experimental-sqlite --test` across [tests/](../tests/)). |
| UI tests | `npm run test:ui` (configured in [playwright.config.mjs](../playwright.config.mjs)). |
