# Streams Plugin MVP
Goal: Build and dogfood the Streams Paseo plugin (workspace=stream, tab=thread, orphan git branch persistence).

Status: MVP live on `mvp` (11 commits ahead of `origin/mvp`, unpushed). Store branch `streams/jmgilman` syncs to GitHub. Latest work:
- Stream resolution tagging + vertical-menu picker (8bc3f3d); awaiting Josh's feel-check.
- Multi-repo: composed workspaces (4090358, off by default) and a Repos panel with per-repo diff tabs (c1e38ef, always on). See `scratch/MULTI_REPO.md`.
- Independent UI review of the Repos panel applied (bd0041e). Review: `scratch/REPOS_UI_REVIEW.md`.

Decisions:
- Standalone single-branch orphan clone under `~/.streams/projects/<slug>/`
- `$STREAM_SCRATCH` reserved for small portable working artifacts (never cloned repos or bulky temp files)
- Allowlist mode by default while dogfooding
- `status` (active/archived, follows Paseo) and `resolution` (completed/abandoned/superseded) are separate fields
- Multi-repo direction: per-stream directory mirroring the project root, every repo a worktree; project root need not be a git repo
- Per-repo status is plugin-rendered (Paseo's Changes/diff/PR panels cannot target a sub-repo)
- UI checks run against an isolated daemon + web bundle (`scratch/ui-test-rig.sh`), not the real desktop window

Open:
- Trial composed workspaces and the Repos panel on wormhole or dntls
- Throttled auto-pull of the store branch (second-machine gap)
- Live-test archive hooks; packaging (push mvp, merge to main, README, second-machine install)

Blockers: None.
