Posted 2026-12-30 as https://github.com/getpaseo/paseo/discussions/15707 (Ideas). Patch branch: https://github.com/jmgilman/paseo/tree/spike/panel-root

---

Related: #3254, #4980, and the design record in #4943.

## What I'm trying to do

Work on a project made of several repositories in one workspace. The workspace directory is a plain folder that holds one checkout per repository, and an agent works across them. For each repository I want what Paseo already shows for a single-repository workspace: changed files, the diff, commits, and the pull request.

## How I do it today

I wrote a plugin that lists the repositories in the workspace and renders its own unified diff for each one. That is about 1,270 lines, and it is read-only: no side-by-side view, no syntax colours, no commit or push, no PR checks. Before the plugin I ran `git` in a terminal or opened each checkout in an editor.

## Where Paseo gets in the way

`paseo/diff`, `paseo/changes`, `paseo/commit-diff` and `paseo/pull-request` always read the workspace directory. In a multi-repository workspace that directory is not a git repository, so the Changes panel reports "Not a git repository" and none of the four panels can show a repository inside it. The plugin UI kit has no diff component, so a plugin that wants a per-repository diff has to write its own renderer.

`paseo/file` and `paseo/files` are not affected. Their paths are relative to the workspace directory, so they already reach every repository.

## What would be better

An optional `root` param on the four git panels: the workspace-relative folder of the checkout to show. Without `root`, the panels behave as they do now.

| Panel ID | Params today | Proposed |
| --- | --- | --- |
| `paseo/diff` | none | `{ root? }` |
| `paseo/changes` | none | `{ root? }` |
| `paseo/commit-diff` | `{ sha }` | `{ sha, root? }` |
| `paseo/pull-request` | none | `{ root? }` |

```ts
workspaceLayout.open({ panelId: "paseo/diff", params: { root: "api" } });
```

A plugin then only has to answer "which repositories are in this workspace", and Paseo's own panels do the rest. I think `root` is the same value as a checkout's relative `path` in #4943, so the param could address a checkout once per-checkout git panels exist.

## Evidence

I tried this as a patch on v0.23.2 (`657add946`): https://github.com/jmgilman/paseo/commit/89e6f019a9f9a38457734251c5256dfee5c7e971

- 14 files, +207/−71, all in `packages/app`. The daemon, the protocol and the plugin SDK are unchanged, because checkout requests are already addressed by `cwd`.
- `root` is part of the tab identity, so each repository gets its own tabs, labelled `api · Diff`, `api · Changes`, and so on.
- `npm run format:check:files`, `npm run lint` and `npm run typecheck` pass. The existing tests for the panel manifest, workspace tabs, layout store and plugin workspace layout pass (530 tests). I added no tests.

I ran the web build against a daemon built from the same commit, on macOS, with two workspaces whose directories are plain folders of repositories:

- Diff tab for one repository, with syntax colours.
- Changes in the Explorer for one repository, with its branch, Commit or Push, and Commits. The Commit button created a commit in that repository.
- Commit diff opened from the Commits list.
- "Open file" from a diff opened the file at its workspace-relative path.
- Pull request panel for a repository that has an open PR, with its checks.
- Tabs for two repositories open at the same time, and restored after a reload.

Not covered: the workspace header's git actions and the sidebar PR badge still read the workspace directory. I did not press Push or switch branches. I did not try review comments, dragging a file into chat, or the phone layout. I built and started the packaged desktop app but did not exercise it.

## Question

Would you take an optional param like this as an extension point, or is there another shape you would rather plugins use until per-checkout git panels land? I have not opened a pull request. If this is a direction you want, I can open one with tests and recordings.
