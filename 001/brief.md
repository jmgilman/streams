# Streams Plugin MVP
Goal: Build and dogfood the Streams Paseo plugin (workspace=stream, tab=thread, orphan git branch persistence).

Status: MVP shipped on `main` (`5b658ee`, PR #1 squash-merged; `mvp` branch deleted). Store branch `streams/jmgilman` live on GitHub.
- Core loop: lazy materialization, `$STREAM_SCRATCH`, secret/size sync guardrails, debounced push, 60s throttled auto-pull.
- Background auto-distillation for top-level tabs; subagents inherit parent thread notes with read-only stream tools.
- UI: Stream Explorer panel (sticky header, project gear menu, outcome picker, collapsible Repos/Brief/Scratch/Threads/Other Streams), global Streams screen, and clean global Settings (no project lists; global auto-enable switch + per-project opt-in/out from panel).
- Multi-repo: composed workspaces (opt-in per project from Stream panel menu), Repos panel with refresh, PR badges, and per-repo live diff tabs. See `scratch/MULTI_REPO.md`.
- Paseo fork spike: 14-file patch (`jmgilman/paseo@spike/panel-root`, `streams@spike/native-panels`), upstream Discussion #15707 open.

Post-MVP:
- Trial composed workspaces + Repos panel on `wormhole` and `dntls` (reconcile their root `AGENTS.md`).
- Watch getpaseo/paseo #15707 to decide fork vs plugin Repos panel.
- Install on a second machine via `paseo plugin install git:jmgilman/streams`.

Blockers: None.
