# Multi-repo projects: composed workspaces (spike)

Status: working prototype on `mvp`, off by default (`composeProjects` setting is empty).

## Idea

A multi-repo project behaves like a single repo does in Paseo: the project root is the shared
checkout, and an isolated workspace is a private copy of the *whole set of repos*.

- Project root: any folder holding N clones. It does not have to be a git repo.
- Composed workspace: `~/.streams/ws/<project>/<id>/`, same layout as the project root.
  - every repo found under the root (depth <= 2) is a detached `git worktree` at `origin/HEAD`
  - a top-level linked worktree (dntls `dntls-libs/`, `dntls-lab/`) is mirrored at its pinned commit
  - every other top-level entry (AGENTS.md, docs, .env, mise.local.toml, .omp) is a symlink
  - if the root is a git repo, the workspace root is a worktree of it (meta repo still works)
- Creation: `workspace.create.before` rewrites the request to `source: {kind: "directory", path, projectId}`.
  Paseo accepts a directory outside the project root when `projectId` is given.
  - git root: only `worktree` workspaces are composed; `local` stays the shared checkout
  - plain-folder root: every new workspace after the first is composed
- Archive: `workspace.archive.after` removes clean worktrees, keeps dirty ones, and saves commits
  made on a detached HEAD under `refs/streams/kept/<id>` in the base clone.
- Agents: `agent.open.before` appends a "Multi-Repo Workspace" section (repo list, branch rule,
  no extra worktrees).

## Evidence (2026-12-30)

- Tracked trees are small: all dntls repos = 595 MB, all wormhole repos = 192 MB. The multi-GB
  sizes on disk are `.wt/` worktrees and build output.
- Real dntls: 25 worktrees composed in 3.3 s (no fetch), removed in 2.7 s, nothing left behind.
- `trust-validator` built in the composed copy; its `../dntls-libs` and `../dntls-lab` replace
  paths resolved through the mirrored pinned worktrees.
- Stock Paseo 0.21.5, fixture projects: plain-folder project and git-root project both created,
  ran an omp agent (branched and committed in two repos, same branch name, no extra worktrees),
  archived, cleaned up.
- Old journals (298 sessions, proxy: `<repo>/.wt/` paths in NOTES/SUMMARY): about 40% used a
  worktree in one repo, 10% in two or more, half in none; most sessions mention 2-5 repos.

## Paseo / omp facts that shaped it

- Paseo: one directory and at most one native SCM checkout per workspace. `registerWorktreeManager`
  cannot return a plain folder (it validates a worktree of the source repo). No
  `workspace.archive.before`, no restore hook. Changes/PR panels resolve git from the workspace
  directory only.
- omp: AGENTS.md discovery walks up from cwd; `commit.draft(repo=...)` targets a child repo;
  task isolation needs cwd inside a git repo.

## Per-repo status (2026-12-30, second pass)

Paseo's `paseo/changes`, `paseo/diff` and `paseo/pull-request` panels take no directory, so they
cannot be aimed at a sub-repo. Streams ships its own:

- `repos` workspace panel (Explorer tab or main tab): changed repos first, each with branch,
  commits since base, uncommitted count, +/- lines, PR badge; expand for files; unchanged repos
  collapsed. Polls every 5 s (25 dntls repos: 200-360 ms per poll).
- `repo-diff` tab, one per repo (`params: {repo, path?}`): unified diff incl. untracked files,
  collapsible files, open-file and open-at-line into `paseo/file`. Re-reads when the repo's
  status changes.
- Base: composed workspace = merge-base with the recorded start ref (start sha when no remote);
  any other multi-repo directory = the branch's upstream, so it shows what is not on the remote.
- PRs: `gh pr view` per repo on a pushed non-default branch, cached 60 s.
- Code: `server/repos.ts`, `shared/diff.ts`, `client/repos-panel.tsx`.
- Checked in the real app UI through `scratch/ui-test-rig.sh` (isolated daemon + web bundle).

## Independent UI review (2026-12-30, third pass)

GPT-6.3 Astra reviewed the rendered UI in the rig: `scratch/REPOS_UI_REVIEW.md`, 17 findings,
screenshots in `/tmp/streams-rig/review-shots/` (not portable). Applied in the commit after
`c1e38ef`:

- 1 stale diff: `RepoState.fingerprint` (head + base + size/mtime of uncommitted files) keys the
  diff query; placeholder rows only survive a re-read of the same repo/path/scope.
- 2 hidden file names: `PathText` puts the base name first, unshrinkable; numeric sort.
- 3 scopes: `getRepoDiffRpc` takes `scope` (all | uncommitted | committed); control shown only
  when a repo has both commits and uncommitted work.
- 4 rename/mode: both rename paths count as uncommitted; diff parser reads `old/new mode`.
  Renames are still a delete plus an add (`--no-renames`).
- 5/6: dirty repos always count as changed; failed `git diff` becomes an error; `origin/<branch>`
  stands in for a missing upstream; "pushed" / "N unpushed" / "not pushed"; base label is the ref
  actually used.
- 7: status uses `--untracked-files=all`, matching the diff's file list.
- 8: PR link is a sibling of the row button, state-specific icon; collapsed Unchanged header
  counts open PRs.
- 10/11/13/14/16/17: sticky file headers, collapse all, long-line fold, gutter out of tab order,
  hover titles, `aria-expanded`, wording, loading and empty states.

Not applied: 9 (distinct PR lookup outcomes), prev/next file picker from 10, 12 (inactive diff
tabs read "Repo Diff": the host only applies `setTitle` while the tab is mounted), wide-pane
column alignment from 14, launcher naming from 15 beyond the command title.

## Fork instead of duplicating? (2026-12-30, assessment only, nothing built)

Read upstream at v0.23.2 (`/tmp/paseo-up`, not portable). Question: patch Paseo so its own
Changes / diff / PR panels can target a sub-repo, instead of the plugin's own renderer.

- Daemon needs no change: every checkout request is addressed by `cwd`
  (`server/session/checkout/checkout-session.ts`, `workspace-git-service.ts` `ensureWorkspaceTarget`).
- App: panels are thin wrappers that pass `useWorkspaceDirectory()` as `cwd` into cwd-keyed
  components (`ChangesSurface`, `PullRequestContent`). An optional `root` on the `working_diff`,
  `changes_tree`, `pull_request`, `commit_diff` tab targets would cover it: `workspace-tabs/model.ts`,
  `identity.ts`, `stores/workspace-layout-storage.ts`, `panels/panel-manifest.ts` (public params are
  strict objects today), `panels/diff-panel-content.tsx`, `panels/pull-request-panel.tsx`,
  `git/diff-pane.tsx` (`useDiffTabNavigation`), `panels/tab-title.ts`. Estimate ~10 files.
- Files panel and `paseo/file` already work across repos; no change needed.
- Not covered by that patch: workspace header git actions, branch switcher, sidebar row PR badge.
- Cost is ownership, not the patch: own desktop build, no auto-update, stock mobile client rejects
  the new params, upstream lands ~58 commits/day (`git/diff-pane.tsx` 15 times in 30 days).
- Upstream intent: design record getpaseo/paseo#4943 lists "organization directory" backings with
  several checkouts and "per-checkout git panels" as a later step, unscheduled. Discussions #3254
  and #4980 (12 upvotes each) ask for multi-repo workspaces. CONTRIBUTING: PRs closed by default,
  missing extension points go to Discussions.

## Fork spike: git panels take a `root` folder (2026-12-30, built and run)

Patch: `scratch/paseo-panel-root.patch` (one commit on upstream `657add946`, v0.23.2; 14 files,
+207/-71, `packages/app` only). Working copy: `/tmp/paseo-up` branch `spike/panel-root` (not
portable). Streams side: branch `spike/native-panels` (`daa1bac`), worktree `/tmp/streams-spike`.
Rig: `scratch/paseo-fork-rig.sh fixture|run` (fork daemon :6792, fork web bundle :8792).

- Shape: `working_diff`, `changes_tree`, `commit_diff`, `pull_request` targets carry an optional
  workspace-relative `root`; the panel reads `<workspace dir>/<root>`. Root is part of tab id and
  resource key (`working_diff@api`), so each repo gets its own tabs. Public params: `root` on
  `paseo/diff`, `paseo/changes`, `paseo/commit-diff`, `paseo/pull-request`. New file
  `workspace-tabs/root.ts` holds the five helpers.
- Daemon and plugin SDK unchanged, as predicted. Streams built against SDK 0.21.5 loaded as is on
  0.23.2.
- Checked in the rig UI: repo diff (syntax colours, split view toggle); Changes for a repo in the
  Explorer with branch menu, Commit, Push, Commits; a commit made with the Commit button landed in
  `api`; commit diff; "Open file" from a diff opens `api/src/main.go`; PR panel for a sub-repo
  (#289, 19 checks); two repos open side by side; rooted tabs survive a reload.
- Upstream's pre-commit (format, lint, typecheck of all packages) passes; 530 existing tests in the
  touched areas pass. No new tests written.
- Desktop: `expo export` with `PASEO_WEB_PLATFORM=electron`, then
  `npm run build:package -w @getpaseo/desktop -- --dir --arm64 -c.mac.identity=- -c.mac.notarize=false -c.mac.hardenedRuntime=false -c.mac.icon=assets/icon.icns`.
  Two stock settings fail locally: the icon needs Xcode 26 (`actool`), and ad-hoc signing with the
  hardened runtime dies at launch (dyld library validation). Result is a 574 MB unsigned
  `Paseo.app`; it started against the rig home with `PASEO_HOME` and
  `PASEO_ELECTRON_USER_DATA_DIR` set and listed the rig workspaces. Not driven further.
- Ownership items seen: the build still checks upstream releases for updates (must be turned off
  in a fork); the installed app and daemon are 0.21.5, so adopting the fork also means moving to
  0.23.x; a rebase touches `git/diff-pane.tsx` and `panels/panel-manifest.ts`, both busy upstream.
- Layout is stored per client, and Streams falls back when `root` is rejected, so a stock phone
  client keeps the plugin diff. Fallback on stock Paseo was not run.
- Gaps left in the spike: no public param to focus one file (a file click opens the repo diff);
  workspace header git actions and sidebar PR badge still read the workspace root; review
  comments, drag-to-chat and the phone layout were not tried with a root; phone tab switcher
  labels do not name the repo.
- Seen on the way (plugin, not the fork): in a shared checkout, a repo with commits on a branch
  that was never pushed is listed under Unchanged.

## Upstream ask (2026-12-30)

Posted as getpaseo/paseo Discussion #15707 (Ideas): optional `root` param on the four git panels,
with the patch as evidence. Text: `scratch/UPSTREAM_DISCUSSION.md`. Patch is public at
`jmgilman/paseo` branch `spike/panel-root` (`89e6f019a`). No screenshots attached. No reply yet.

## Refresh (2026-12-31)

The Repos section header has a refresh button. In a composed workspace it calls
`syncComposedWorkspace` (`server/compose.ts`): re-scan the project root, add a worktree for every
repo cloned there since, link new top-level entries, rewrite the manifest. A folder that was linked
whole and now holds a repo becomes a real directory. A path that already exists in the workspace is
skipped and reported. Nothing is removed. In a shared checkout the list is scanned on every poll, so
the button only re-reads. The first workspace of a plain-folder project is not composed because the
project does not exist yet when the create hook runs.

## Not done yet

- Repos panel: commit/push/open-PR actions, sidebar badge, side-by-side diff, syntax colours.
- Store remote for a plain-folder project (identity falls back to a local-only store).
- Settings UI for `composeProjects`; restoring an archived composed workspace.
- Per-repo start branch override (`buzz@dntls`, `electrum-ltc@dntls` use a non-default branch).
- Ignored per-repo files (.env) and per-repo setup are not carried into worktrees.
- Cloning missing repos on a fresh machine from `project.json` `repos` (replaces sync.sh).
- Old `<repo>/.wt/` worktrees are not listed as repos (linked worktrees inside a repo are skipped).
- dntls/wormhole root AGENTS.md still mandates the old `.session.md` / `wt` protocol, which
  contradicts the composed-workspace instructions.
