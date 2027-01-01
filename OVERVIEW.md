Workstreams keeps the context of a piece of work with the repository instead of inside one chat. Each Paseo workspace becomes a numbered stream with a short brief, a shared scratch folder, and notes for each agent tab. Another agent, or another machine, can read them and continue.

## How it works

Streams are stored on a separate branch of the project's git repository, named `streams/<your GitHub login>` by default. The branch has its own history and its own clone under `~/.streams`, so your checkout, branches and `git status` are not touched.

New agent tabs receive the brief, summaries of the other tabs, a `$STREAM_SCRATCH` folder for working files, and tools to save notes and to read or search other streams. A stream is only created once an agent saves something to it.

## Setup

- Git must be installed on the daemon host. The GitHub CLI (`gh`) is optional. It supplies the login used in the branch name and the pull request status shown for each repository.
- Workstreams is off for every project until you enable it from the Stream panel, or turn on automatic enabling in the settings.

## What you can do

- Read and manage the brief, scratch files and thread notes from the Stream panel.
- Browse and search streams from all projects on the Workstreams screen, and mark them completed, abandoned or superseded.
- Optionally give each workspace its own checkout of every repository in a multi-repository project, with a status and a diff view for each one.

## Where your data goes

- **Git remote.** Briefs, notes and scratch files are committed and pushed to the project's `origin` remote after changes. If that repository is public, they are public. Turn off automatic sync in the settings to stop background pushes.
- **Agent providers.** After substantial turns, and when a tab is archived, a hidden background agent turns recent messages from that tab into notes. This sends those messages to an agent provider, by default the one the tab uses. You can choose the provider and model, or turn this off, in the settings.
- **Agent prompts.** The brief and thread summaries are added to the prompts of new agent tabs.

## Limitations

- Changed files are scanned for common secret formats before each commit, and matching files are held back. This is a safety net, so do not put secrets in scratch files.
- Scratch files over 2 MB stay on the machine that created them. The limit can be changed.
- A project without an `origin` remote keeps its streams on one machine.
