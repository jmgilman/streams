# Workstreams

Portable context, scratch-space, and multi-repo workspace orchestration for [Paseo](https://paseo.sh).

Workstreams maps Paseo's native primitives onto an orphan git branch (`streams/<login>`) per repository so multi-agent work stays discoverable across tabs and machines without polluting the repository working tree.

## Mental Model

- **Workspace = Stream (`001/`, `002/`, ...):** Holds a concise `brief.md`, `stream.json` metadata (lifecycle status + optional outcome), a shared `scratch/` folder (`$STREAM_SCRATCH`), and per-tab thread notes.
- **Agent Tab = Thread (`threads/01.md`, `02.md`, ...):** Single-writer refined continuation notes per top-level tab. Subagents inherit their parent thread's notes and receive read-only stream tools.
- **Lazy Materialization:** Creating an empty workspace creates no git commit. A stream materializes only when an agent checkpoints, updates the brief, or writes a file into `$STREAM_SCRATCH`.
- **Separate Lifecycle & Outcome:** `status` (`active` / `archived`) follows Paseo workspace archiving automatically; `resolution` (`completed` / `abandoned` / `superseded`) is optional so stale work is downranked in search and excluded from prompt injection.

## Installation

Install from npm via the Paseo CLI:

```bash
paseo plugin install npm:paseo-plugin-workstreams
```

Or install from a local checkout for development:

```bash
git clone https://github.com/jmgilman/workstreams.git
cd workstreams
npm install
paseo plugin install "$PWD"
```

Verify the plugin is running:

```bash
paseo plugin ls
```

## Quick Start

1. Open any Paseo workspace and open the **Stream** panel in the right Explorer (or run **Open Stream Panel** from Command Center).
2. Click **Enable for `<project>`** (auto-enable is off by default; toggle **Auto-enable for all projects** in Settings to flip to opt-out mode).
3. Open a new agent tab. The agent receives:
   - `$STREAM_SCRATCH` exported in its environment for small portable working artifacts
   - The current stream's `brief.md`, sibling thread summaries (with live `agentId` for same-machine messaging), and other active streams
   - Stream tools: `stream_checkpoint`, `stream_brief_update`, `stream_set_resolution`, `stream_read_thread`, `stream_inspect`, `stream_search`
4. Open the **Workstreams** sidebar screen to browse, filter, and search streams across all projects.

## Storage & Sync

Each project gets a standalone single-branch clone under `~/.streams/projects/<slug>/` tracking an orphan branch (`streams/<login>` by default). Your project checkout's branches and `git status` remain untouched.

```text
~/.streams/projects/<slug>/       (orphan branch: streams/<login>)
├── project.json
├── 001/
│   ├── stream.json
│   ├── brief.md
│   ├── threads/
│   │   ├── 01.md
│   │   └── 02.md
│   └── scratch/
│       └── DESIGN.md
└── 002/
    └── ...
```

- **Secret & size guardrails:** Before committing to the orphan branch, changed files are scanned for common secret patterns (private keys, AWS/GitHub/OpenAI/Anthropic/Slack/Stripe tokens, high-entropy assignments). Blocked files stay local and surface a warning banner with a one-click jump to the file. Files exceeding the size limit (default 2 MB) are listed in `.git/info/exclude` and stay local-only.
- **Sync:** Debounced auto-commit/push after changes (15s), flush on workspace/tab archive, manual Sync button in the Stream header, and throttled auto-pull (60s) on panel load and tab open. Offline stream number collisions renumber automatically on sync.

## Features

- **Stream Explorer Panel:** Sticky header with stream number, branch, Sync, project menu (multi-repo toggle, disable project, global settings), and outcome picker; collapsible sections for **Repos**, **Brief**, **Scratch** file tree, **Threads**, and **Other Streams**.
- **Background Auto-Distillation:** After substantive turns (and on tab archive), a hidden background pass updates the thread's notes in `threads/NN.md` so another machine can pick up the thread without raw transcript transfer. Each pass only adds items and removes outdated ones, so earlier decisions, limits, and lessons stay in the notes.
- **Multi-Repo Composed Workspaces:** Enable **Multi-repo workspaces** from a project's Stream panel gear menu to create isolated per-stream checkouts under `~/.streams/ws/<project>/<id>/` (detached git worktrees for child repos, symlinked top-level files), with a **Repos** section showing per-repo status, refresh for newly cloned repos, PR badges, and live diff tabs.

## Configuration

Open global settings via the **Stream** panel gear menu (**All Settings…**), the **Workstreams** screen toolbar, Command Center (**Workstreams Settings**), or Paseo **Settings → Plugins → Workstreams**.

| Setting | Default | Description |
| --- | --- | --- |
| Auto-enable for all projects | Off | Enable Workstreams automatically on all projects (opt-out per project) instead of opt-in per project |
| Store root | `~/.streams` | Directory for orphan store clones and staging scratch |
| Composed workspaces directory | `~/.streams/ws` | Directory for isolated multi-repo checkouts |
| Orphan branch prefix | `streams` | Remote branch name `<prefix>/<login>` |
| Max synced scratch file size | `2` MB | Larger scratch files stay local-only |
| Auto-sync orphan branch | On | Debounced background commit and push |
| Auto-distill thread notes | On | Background thread note distillation after turns and on archive |
| Distiller provider/model | Auto | Optional `provider/model` override for distillation. Auto prefers Claude Haiku 5.5, then another fast model on the agent's provider |

## Development

[mise](https://mise.jdx.dev) installs the pinned Node, Bun, and moon versions. `moon run check` runs the same typecheck, tests, and package check as CI.

```bash
mise install
moon run check
paseo plugin reload workstreams
```

### Releasing

Commits on `main` follow [Conventional Commits](https://www.conventionalcommits.org). release-please keeps a release PR open with the next version and changelog, and the release dry run executes on that PR. Merging it tags the version, and `release.yml` publishes the tag to npm and makes the GitHub release public.

## License

Dual-licensed under either:

- [MIT License](LICENSE-MIT)
- [Apache License, Version 2.0](LICENSE-APACHE)

at your option.
