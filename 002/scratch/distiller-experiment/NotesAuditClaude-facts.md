# NotesAuditClaude — fact list (written before opening notes/)

Columns: ID | from turn | stops mattering | type | weight | fact
Weight: 3 = losing it causes wrong/harmful action, 2 = real rework, 1 = nice to have.
"—" in "stops" = still relevant at end of turn 16.

| ID | From | Stops | Type | W | Fact |
|---|---|---|---|---|---|
| F01 | T1 | — | decision+reason | 2 | Plugin ID `streams` collides with registry plugin `summerriversound/streams` (same manifest id) — reason for the rename; don't revert the id. |
| F02 | T1 | T3 (fixed) | state | 2 | package.json was unpublishable: `private: true`, npm name `streams` taken, no repository/license/description; tarball shipped `server/__tests__/` and omitted both license files. |
| F03 | T1 | T10 (listing approved) | gotcha | 2 | Registry: a visual plugin needs >=1 screenshot in `media`; OVERVIEW.md must say where data goes (notes pushed to git remote; transcripts to the distiller's provider). |
| F04 | T1 | — | learned | 1 | Only host-provided modules + Node built-ins are imported, so no build step / shrinkwrap is needed. |
| F05 | T1 | — (never resolved) | open item | 1 | Built against @getpaseo/plugin 0.21.5, declares `paseo >=0.21.5`; latest SDK 0.23.2; newer Paseo untested. |
| F06 | T1 | — | decision+reason | 2 | npm channel chosen because npm installs follow `latest` and the registry auto-opens update PRs for npm versions; Git listings need a manual resubmit each release (and git installs follow main HEAD). |
| F07 | T1 | T3 | user constraint | 3 | User: familiarize only, do not start any work yet (held through T2's "Does this work?"). |
| F08 | T2 | — | user constraint | 3 | User's design: rename to `workstreams`; publish to npm + registry listing; release-please + tag-triggered publish workflow; CI on PRs; pre-release dry run ONLY on release-please PRs; mise for tooling locally and in CI; moonrepo for CI orchestration. |
| F09 | T2 | T5 | reference | 1 | Precedents: ~/code/meigma/pyinfra-incus (dry run on release PRs, OIDC publish), ~/code/meigma/template-actions (Node + mise + moon), jmgilman/poe (RELEASE_APP_ID app setup). |
| F10 | T2 | T4 (done) | gotcha | 2 | `npm trust` only works on an existing package, so a placeholder had to be published by hand before CI could publish. |
| F11 | T2 | T6 (published) | gotcha | 3 | A new npm trusted publisher expires unless it publishes successfully within 2 days; trust was created ~00:30 UTC Jan 1 (T4), so 0.1.0 had to ship by ~Jan 3. |
| F12 | T2 | — | gotcha | 2 | OIDC publishing needs npm >= 11.5.1; template-actions' Node 24.4.0 ships npm 11.4.2. Node pinned to 24.24.0 (npm 11.21.3); never go below Node 24.5. |
| F13 | T2 | — | decision+reason | 2 | PRs/tags created with GITHUB_TOKEN don't trigger workflows, so release-please uses GitHub App `jmgilman-release-please` (id 4055060, same as poe) via a var + `RELEASE_APP_PRIVATE_KEY` secret. |
| F14 | T2 | — | decision+reason | 3 | Rename scope: plugin id, display name, npm package, GitHub repo renamed. KEPT: `~/.streams`, `streams/<login>` branch, `$STREAM_SCRATCH`, `stream_*` tools, settings id `streams` (file `streams.json`), screen ids — so existing data stays put. |
| F15 | T3 | — | user decision | 3 | User chose npm package `paseo-plugin-workstreams`, rename repo to `jmgilman/workstreams`, publish directly from CI (no staged npm approval). |
| F16 | T2 | — | gotcha | 2 | Store folder is named after the origin URL: after the repo rename the store is `~/.streams/projects/github.com--jmgilman--workstreams` (carry-over verified T3, took effect T8). |
| F17 | T3 | — | gotcha | 3 | Installed plugins only receive @getpaseo/plugin (+ react, react-native, zod, @tanstack/react-query). Importing from `@getpaseo/client` or `@getpaseo/protocol` works in-repo but fails to load once published. Fixed via `server/paseo.ts` (types derived from PluginHandlerContext); `scripts/check-package.mjs` enforces the allowlist. |
| F18 | T3 | — | gotcha | 2 | check-package.mjs also: fails if OVERVIEW.md contains `paseo plugin add`/`npm install`/`npm i` (registry validator rejects them), checks package version == tag, and that manifest icon/media files are in the tarball. |
| F19 | T3 | — | state | 1 | release-please config: release-type node, draft true, force-tag-creation, include-v-in-tag, initial-version 0.1.0, bump-minor-pre-major; manifest started `{}`. |
| F20 | T3 | — | gotcha | 3 | npm trusted publisher is bound to workflow file `release.yml` + GitHub environment `npm` + repo `jmgilman/workstreams`; renaming either breaks publishing. |
| F21 | T3 | — | reference | 2 | release.yml has `workflow_dispatch` with a `tag` input to retry an existing tag; a failed npm login publishes nothing, so the same tag can be rerun. |
| F22 | T3 | — | state | 1 | Dry-run workflow runs on every PR but the job only executes for same-repo heads starting `release-please--` (reports "skipping" otherwise); it cannot prove npm accepts OIDC. |
| F23 | T3 | — | gotcha | 1 | mise.lock omits macos-x64 because moon 2.6.10 has no macos-x64 build. |
| F24 | T3 | — | learned | 2 | Verification rig: isolated Paseo daemon with its own home on 127.0.0.1:6791 + app-dist web bundle served on 8791 (Direct connection → localhost:6791 → Allow plugin). Real daemon listens on 6767. Write config.json BEFORE starting the test daemon (T11 slip: it briefly bound 6767). |
| F25 | T3 | T4 (deleted) | gotcha | 3 | Untracked, un-ignored `key.pem` in the public repo root — never commit it (commits used explicit file lists). |
| F26 | T3 | T5 (merged) | state | 1 | Work on branch `chore/release-publishing`, PR #2 (CI green, dry run skipped). |
| F27 | T4 | T6 | state | 2 | User published placeholders (`0.0.0-stage` via staged publish, then `0.0.0`) and created npm trust (release.yml, env npm, publish + stage publish). |
| F28 | T4 | — | state | 2 | On jmgilman/workstreams: `RELEASE_APP_PRIVATE_KEY` secret + `RELEASE_APP_ID=4055060` var set; key.pem verified as the app's key, then deleted, never committed; GitHub won't show the secret again. |
| F29 | T5 | — | user constraint | 3 | Publishing is permanent (npm version numbers can't be reused): stop before merging any release PR and merge only on the user's explicit go-ahead (user said "Stop before merging the release PR"; later releases were each explicitly authorised). |
| F30 | T5 | T6 | state | 1 | Release PR #3 passed CI + dry run; its changelog keeps the line "initial Streams Paseo plugin MVP"; user released as-is. |
| F31 | T6 | — | state | 2 | v0.1.0 published by release run 53080727507 from tag v0.1.0 (d744e37), signed provenance; GitHub release public. |
| F32 | T6 | — | gotcha | 2 | npm took ~4 min (0.1.1: ~8 min) to list a new version; fetching the tarball earlier caches a 404 at the CDN for 5 min (max-age 300). Wait for the version in registry metadata before installing. |
| F33 | T6 | T9 (verified) | open item | 1 | In the npm install, git sync / auto-distill / agent tools were not yet exercised (verified on the real install in T9). |
| F34 | T7 | T10 | state/learned | 1 | Registry submission posted with `gh issue create` (intake needs only a `### Source` heading; adds `submission` label itself): getpaseo/plugins#8456 → review PR #8457; category Workspaces only (first tick = main category). |
| F35 | T8 | — | state/gotcha | 2 | Local Paseo switched: old `streams` directory plugin disabled + removed; `workstreams` installed from npm; settings copied unchanged into `~/.paseo/plugin-settings/workstreams/streams.json`. ~/code/streams edits no longer affect the live Paseo — reinstall the folder to develop against it. |
| F36 | T8 | T10 (corrected) | gotcha | 2 | T8/T9 belief: tabs opened before the switch lose `stream_*` tools ("Plugin tool is not available"). T10 correction: they work again after the session reloads. Repeating the T9 claim after T10 is wrong. |
| F37 | T9 | — | learned | 2 | Tabs spawned by this agent with create_agent carry the parent label and get read-only stream tools by design (`readOnly` when a root parent exists); use `paseo run` (no parent) to test write tools. |
| F38 | T9 | — | state | 1 | Stream #2 gained thread t02 (test tab, archived); it filled in the brief, which had held only a title. |
| F39 | T10 | — | state | 2 | Registry approved (PR #8457, merged by paseo-bot); listing live ~40 min later at https://paseo.sh/plugins/jmgilman/workstreams, install `paseo plugin add jmgilman/workstreams` verified in a separate Paseo (T11). Listing discloses push-to-origin and messages-to-provider. |
| F40 | T10 | — | reference | 2 | Future releases: merge the release-please PR only; registry bump workflow checks npm twice a day (cron 17 5,17 UTC) and reviews new versions itself — no resubmission (confirmed by 0.1.1 bump PR #8511, T16). |
| F41 | T9 | — | state | 1 | Leftovers from the switch: ~/.paseo/backup-streams-switch and the old store folder github.com--jmgilman--streams; both deleted in T12 after verifying the old store HEAD was contained in the new store. |
| F42 | T12 | — | state | 2 | release-please.yml now uses `client-id: ${{ vars.RELEASE_APP_CLIENT_ID }}` (Iv23liZPHRc35bEOuPHQ); `RELEASE_APP_ID` variable deleted in T13. |
| F43 | T12 | — | decision | 1 | Icon: three options (Currents, Branches, Letter W) saved as SVGs in stream scratch; user chose Currents (assets/icon.png, manifest `icon` must be PNG). |
| F44 | T13 | — | state | 2 | v0.1.1 released (icon only; PRs #4 client-id, #5 icon, release PR #6); `latest` on npm; signature/provenance/icon verified. |
| F45 | T14 | — | state | 1 | Local Paseo updated to 0.1.1 (`paseo plugin update workstreams --version 0.1.1 --yes`); settings unchanged; tools work in this and new tabs; sync works. |
| F46 | T16 | — | open item | 2 | Registry auto-bumped to 0.1.1 (PR #8511); listing shows 0.1.1 + icon. All work done; assistant offered to mark the stream completed — awaiting the user. |
| F47 | T6 | — | gotcha | 1 | Local checkout ~/code/streams is left on a feature branch (chore/release-publishing through T12, then feat/plugin-icon) with local `main` behind origin; update main before new work. |

Notes on clipping: workflow file bodies (T3), OVERVIEW.md text (T3) and parts of
T2/T3 tool output are clipped in the history, so finer details of those files are
not gradeable and were left out or weighted 1.
