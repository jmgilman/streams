# Streams Plugin MVP
Goal: Build and dogfood the Streams Paseo plugin (workspace=stream, tab=thread, orphan git branch persistence).

Status: MVP live on `mvp` (11 commits ahead of `origin/mvp`, unpushed). Store branch `streams/jmgilman` syncs to GitHub. Latest work:
- Stream resolution tagging + vertical-menu picker (8bc3f3d); awaiting Josh's feel-check.
- Multi-repo: composed workspaces (4090358, off by default) and a Repos panel with per-repo diff tabs (c1e38ef, always on), UI review applied (bd0041e). See `scratch/MULTI_REPO.md`.
- Paseo fork spike (not merged anywhere): a 14-file app patch lets Paseo's own Changes/diff/commit-diff/PR tabs take a `root` folder, so they work per repo. Built and checked in an isolated rig. Patch `scratch/paseo-panel-root.patch`, rig `scratch/paseo-fork-rig.sh`, Streams branch `spike/native-panels`.

Decisions:
- Standalone single-branch orphan clone under `~/.streams/projects/<slug>/`
- `$STREAM_SCRATCH` reserved for small portable working artifacts (never cloned repos or bulky temp files)
- Allowlist mode by default while dogfooding
- `status` (active/archived, follows Paseo) and `resolution` (completed/abandoned/superseded) are separate fields
- Multi-repo direction: per-stream directory mirroring the project root, every repo a worktree; project root need not be a git repo
- UI checks run against an isolated daemon + web bundle (`scratch/ui-test-rig.sh`, `scratch/paseo-fork-rig.sh`), not the real desktop window

Open:
- Decide: carry the Paseo fork patch (own desktop builds, updater off, move to 0.23.x) vs keep the plugin-rendered Repos panel vs ask upstream
- Trial composed workspaces and the Repos panel on wormhole or dntls
- Throttled auto-pull of the store branch (second-machine gap)
- Live-test archive hooks; packaging (push mvp, merge to main, README, second-machine install)

Blockers: None.
