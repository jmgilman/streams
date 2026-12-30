# Streams Plugin MVP
Goal: Build and dogfood the Streams Paseo plugin (workspace=stream, tab=thread, orphan git branch persistence).
Status: Slice 1 MVP live on `mvp` branch; `jmgilman/streams` created on GitHub; verifying remote orphan-branch sync (`streams/jmgilman`).
Decisions:
- Standalone single-branch orphan clone under `~/.streams/projects/<slug>/`
- `$STREAM_SCRATCH` reserved for small portable working artifacts (never cloned repos or bulky temp files)
- Allowlist mode by default while dogfooding
Blockers: None.
