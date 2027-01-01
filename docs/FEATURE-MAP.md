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
| Fixed battery definitions | [benchmark-config.mjs](../benchmark-config.mjs), [fixtures/](../fixtures/) | Defines the V2 test battery prompts, metadata, and fixture assets. |
| Multi-provider execution & one-shot harness | [agent-runner.mjs](../agent-runner.mjs), [oneshot-cli.mjs](../oneshot-cli.mjs), [oneshot-bundle.mjs](../oneshot-bundle.mjs), [oneshot-routing.mjs](../oneshot-routing.mjs), [oneshot-pi-jail.ts](../oneshot-pi-jail.ts) | Runs provider calls, enforces sandbox isolation for agentic tasks, bundles outputs, and records deterministic metadata. |
| Optional Supabase sync | [supabase-sync.mjs](../supabase-sync.mjs), [supabase/](../supabase/), [20261120000100_proving_ground.sql](../supabase/migrations/20261120000100_proving_ground.sql), [20261130000100_mpg_rows_synced_at.sql](../supabase/migrations/20261130000100_mpg_rows_synced_at.sql) | Incremental keyset pull and dirty-only push to optional shared Supabase storage with server-side `synced_at` LWW watermarks; leaves local SQLite standalone when unconfigured. |
| Public leaderboard metadata projection | [20261230235000_leaderboard_metadata.sql](../supabase/migrations/20261230235000_leaderboard_metadata.sql), [supabase/migrations/](../supabase/migrations/) | Projects lightweight `models` and `results` metadata into `public.mpg_board_rows` via sync triggers and migrates `public.get_public_leaderboard()` to read it without scanning full model outputs. |
| Local secrets & trailers | [studio-secrets.mjs](../studio-secrets.mjs), [trailer-store.mjs](../trailer-store.mjs), [.env.example](../.env.example) | Loads configured provider keys from local secret storage or environment without committing credentials, and stores generated trailer artifacts. |
| Windows launcher scripts | [start-studio.ps1](../start-studio.ps1), [launch-studio.ps1](../launch-studio.ps1), [install-studio-startup.ps1](../install-studio-startup.ps1), [launch-hidden.vbs](../launch-hidden.vbs), [start.bat](../start.bat), [mpg-up.bat](../mpg-up.bat) | Starts and manages the local studio process cleanly on Windows machines. |

## Verification & Guardrails

| Check | Command / File |
| --- | --- |
| Slop Guard | [slop-guard.mjs](../scripts/slop-guard.mjs) via `npm run guard` or `node scripts/slop-guard.mjs --full` (checks secrets, Feature Map links, `AGENTS.md`/`CLAUDE.md` word-count caps, swallowed sync errors, and diff budgets). |
| Syntax check | `npm run check` (`node --check` on core `.mjs` modules). |
| Unit tests | `npm test` (runs `node --experimental-sqlite --test` across [tests/](../tests/)). |
| UI tests | `npm run test:ui` (configured in [playwright.config.mjs](../playwright.config.mjs)). |
