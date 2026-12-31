# Repos and repo diff — UI review of c1e38ef

Fix trust in the diff and the ability to identify files before adding more Git actions. I could review stale code beside the current file, could not tell 28 handlers apart in Explorer, and could not tell which lines had been committed in a mixed file.

Reviewed Paseo 0.21.5 in the isolated web rig (`localhost:8791` → `localhost:6791`), dark theme, managed WebKit, 1365×768, 900×768 and 420×820. Used all four workspaces. Screenshots below are local paths, not stream attachments. The only test data I created was temporary untracked content in the rig's `auth` worktree; I removed it and saw the count return to five changed repos. I didn't follow external PR links, force Git/daemon failures, or run a screen reader. Keyboard and accessibility observations are from real keys, the browser's control tree and rendered elements.

## Ranked findings

### 1. High — The live diff can silently show old code

**Observed in the UI · Diff · `client/repos-panel.tsx:333–354` (`signature`, `diffQuery`).** I changed a one-line untracked file from `First review value` to `Other review value` without changing its length. More than 12 seconds later the diff still showed `First`; clicking the gutter opened the actual file beside it showing `Other`. Refresh fixed it. This is especially risky when an agent is iterating while someone reviews. The key tracks HEAD, paths, status and line totals, not file contents.

**Fix:** Invalidate the visible diff on changes to the compared base, index or affected working files, not just counts. A small first fix is periodic revalidation of the focused dirty diff, with an in-progress/stale indicator and manual refresh. Don't leave the previous file's rows actionable under a new file title during a scope change.

Evidence: `/tmp/streams-rig/review-shots/same-count.png` and `/tmp/streams-rig/review-shots/after-refresh.png`.

### 2. High — The default Explorer hides the only distinctive part of the filename

**Observed in the UI · Panel and diff · `client/repos-panel.tsx:193–224,381–424`.** In the ~320px Explorer the repeated `internal/routing/handlers/v2/experi…` fills the row. The 28 handlers also share `A +6 −0`. No visible filename survives. At 420px the *diff headings* lose the basename too; the comparison line runs off the right edge before the base. `ellipsizeMode="head"` did not preserve the suffix in this build. This makes opening a specific file a guessing game.

**Fix:** Give the basename its own foreground text element and reserve space for it before allocating space to the muted directory. At narrow widths put the directory below or omit common prefixes; expose the full path on hover/focus and in the accessible name. Keep the base on its own shrinkable line, separate from the branch. Use available pane width, not just overall window size. Verify `handler_1.go`, `handler_10.go`, `handler_11.go` are distinguishable in both views.

Evidence: `/tmp/streams-rig/review-shots/deep-paths.webp`, `/tmp/streams-rig/review-shots/420-gateway.png`, `/tmp/streams-rig/review-shots/900-both.webp`.

### 3. High — A combined diff cannot answer “what's left to commit?”

**Observed in the UI · Panel and diff · `client/repos-panel.tsx:159–224,460–507`; `server/repos.ts:155–195,222–245`.** `api` reads `1 commit · 3 uncommitted · not pushed`. Four files appear. Three have unexplained amber dots. In the diff all four look alike with respect to commit state. `README.md` includes a block of additions and `More uncommitted text.` in the same hunk. The UI gives no way to separate the two sources. The native Changes menu explicitly offers All changes / Uncommitted / Committed. The repo's overall additions and deletions are not the uncommitted totals.

**Fix:** Use those three scopes in the plugin diff, defaulting to All changes. Compare base→working tree, HEAD→working tree including untracked files, and base→HEAD respectively; compute stats for the active scope. Give files with local edits a named marker, e.g. `Local`, in both views. A mixed file must appear in both relevant scopes. Keep `3 uncommitted files` distinct from `1 commit` and any unpushed commit count.

Evidence: `/tmp/streams-rig/review-shots/api-diff.webp`, `/tmp/streams-rig/review-shots/native-modes.png`.

### 4. High — A rename looks half committed; an executable-bit change looks empty

**Observed in the UI · Panel and diff · `server/repos.ts:95–117,155–191,230–238`; `shared/diff.ts:65–93`; `client/repos-panel.tsx:381–424`.** `infra` says two uncommitted, but lists three paths: `A ARCHIVE.txt` with a dot, `D LEGACY.txt` without one and `M src/main.go` with a dot. The rename appears as unrelated `+old` and `−old`. The expanded `src/main.go` has absolutely nothing underneath it; collapsing it changes only the chevron. A reviewer can mistake a local deletion for committed work and miss a permission change altogether.

**Fix:** Use the same rename policy in status, stats and patch; retain source and destination for one `R old → new` row and scope the diff to both paths. At minimum mark both halves consistently. Parse and show `old mode → new mode` for a mode-only change. Render metadata-only rows without a disclosure if there are no children; do the same for binary-only rows, which already have a useful `binary` label.

Evidence: `/tmp/streams-rig/review-shots/file-status.webp`, `/tmp/streams-rig/review-shots/infra-ready.webp`, `/tmp/streams-rig/review-shots/420-binary.png`.

### 5. High — The panel can call work unchanged or show a false clean diff

**From reading code only · Panel and diff · `client/repos-panel.tsx:40–44,230–292,512–526`; `server/repos.ts:145–196,230–263`.** `isChanged` ignores `uncommitted` and `unpushed` unless there are net files or commits ahead. For example, a staged change reversed in the working tree can leave the net diff empty but the index dirty. A failed status counts as a changed repo, while failed stats, commit counts or a failed patch command with no stdout can become zeros or `No changes.` A background error can replace the whole list with text and no retry. A user deciding whether to leave a workspace needs to know the difference between clean, no net change, and not checked.

**Fix:** Track local changes independently of net delta. Keep dirty or unpushed repos visible, expose an index/local scope where needed, and say `No net changes against <base>` when appropriate. Propagate failures separately from empty results, handle expected no-index differences separately, count `N unavailable` outside `N changed`, keep the last good data marked stale and offer Retry. Never show a fabricated detached/base state for a failed status.

### 6. High — Push and comparison labels claim more than the data establishes

**From reading code only · Panel and diff · `server/repos.ts:43–71,118–161`; `client/repos-panel.tsx:159–174,281–293,463–477`; `shared/contracts.ts:157–175`.** A branch without an upstream is called `not pushed`; a branch may have been pushed without setting tracking. Zero ahead is silent, as are missing tracking data and some detached cases. A composed comparison normally uses the merge base with a ref that can move, despite the promise of a fixed starting commit. Shared mode can fall back to HEAD while still naming `origin/HEAD`; untracked branches can contain commits that never appear. Local remote-tracking refs are not a fresh check of the server.

**Fix:** Return the effective comparison ref/commit and its reason from base resolution. Say `Since divergence from <ref>` or `Since <start SHA>` as applicable. Use `No upstream`, `2 commits ahead of origin/foo`, `Up to date with origin/foo`, or `Remote status unknown` as supported by the data. Distinguish the stream base from the push target. When no comparison is available, say `Working tree only` rather than asserting that all work is on the remote.

### 7. High — A new folder can hide files and contradict every count in the tab

**Observed in the UI · Panel and diff · `server/repos.ts:180–196,237–267`; `client/repos-panel.tsx:350–367,471–511`.** With 101 small files in one new folder, Explorer reported `1 uncommitted` and offered only the directory. Clicking it produced a tab titled `(auth)`, a header saying `100 files +100 −0`, a `Show all 1 files` action and a warning that the end was cut off. File 101 had no entry point. The warning is real, but the apparently definitive totals and recovery action are wrong.

**Fix:** Enumerate the same paths for status and patch, with a paged or expandable list if necessary. Separate total count from rendered count (`Showing 100 of 101 files`, `+100 −0 shown`). Keep omitted files selectable for a scoped request; explain whether a file or byte limit was hit. If retaining directory scopes, preserve the directory name in the tab and use `All repository changes` instead of a guessed file count. Suppress redundant scope switches for a one-file repo.

Evidence: `/tmp/streams-rig/review-shots/truncated-folder.webp`.

### 8. Medium — PR state is hidden precisely when a branch is fully pushed

**Observed in the UI · Panel · `client/repos-panel.tsx:89–108,159–191,228–251,279–313`.** In `pr check`, the initial list showed no PR indicator while lookup ran. Then `#208 merged` appeared next to `1 uncommitted` for `infra`. `architecture` and its `#1 merged` were invisible until I opened Unchanged. Both actual fixtures were merged, not open. Grouping depends only on local delta, so there is no collapsed hint of PR activity. A merged branch badge next to fresh edits also does not mean those edits were merged. The 15px-tall link sits inside the disclosure button; the control tree reported the second link disabled under the disabled parent even though Tab could reach it.

**Fix:** Show open/draft PRs in a visible group or add `N open PRs` to the collapsed header; historical PRs can stay folded. Label the latter `Last PR #208 · merged`. Put the PR action beside, not inside, the disclosure and use a comfortably padded target. Surface the title on hover/focus. Show `Checking PRs…` once at panel level during initial lookup.

Evidence: `/tmp/streams-rig/review-shots/pr-default.png`, `/tmp/streams-rig/review-shots/pr-collapsed.png`, `/tmp/streams-rig/review-shots/pr-expanded.png`.

### 9. Medium — No badge cannot distinguish no PR from lookup failure

**From reading code only · Panel · `server/repos.ts:270–317`; `shared/contracts.ts:176–201`; `client/repos-panel.tsx:92–108`.** Missing tooling, offline, no match and other failures all produce absent PR data; some branches are skipped altogether. Missing results are cached. A blank row cannot answer whether it's safe to open a new PR.

**Fix:** Return distinct `found`, `none`, `unavailable` and `not checked` outcomes. Show `No PR` only for a confirmed negative on an eligible branch. Group repeated failures under one retryable `PR status unavailable` notice and let users inspect the affected repos. Avoid warning noise on default branches.

### 10. Medium — Large diffs lose location and offer no direct route to the next file

**Observed in the UI · Diff · `client/repos-panel.tsx:358–370,379–458,462–538`.** The gateway tab opens all 31 files. After scrolling past the handlers and into `src/table.txt`, the entire viewport was red lines 118–156 with no filename, file index, collapse control or link to open the file header. One 900-character line occupies roughly 24 display rows on the 420px view. `Show all` gets back to the full patch, not a navigable index. Returning to Repos is expensive if a long list is expanded.

**Fix:** Start with a persistent file picker in the existing toolbar, with basename, `31/31`, Previous and Next. Reuse the existing file-scoped request rather than needing exact scroll offsets for variable-height rows. In All mode keep the current filename visible and offer Collapse all. Keep wrapping as a safe default; fold extremely long lines behind `Show full line` or provide a wrap toggle. Preserve copyable source and line numbers.

Evidence: `/tmp/streams-rig/review-shots/gateway-start.webp`, `/tmp/streams-rig/review-shots/mid-hunk.webp`, `/tmp/streams-rig/review-shots/420-blob.png`.

### 11. Medium — Keyboard review requires tabbing through line numbers

**Observed in the UI · Panel and diff · `client/repos-panel.tsx:193–224,230–249,294–313,381–453`.** After the first file header, Tab moved to Open file, then lines 1, 2 and 3. The rendered list already contained 131 focusable controls named exactly `Open file at this line`. The two `Diff LEGACY.txt` controls in different repos also had identical names. The rendered gateway disclosure and file header had no `aria-expanded` after activation, despite `accessibilityState` in source. This is a traversal problem, not merely a missing shortcut.

**Fix:** Keep file-level controls in the normal Tab order. Use a single keyboard entry point per file for line navigation with arrow keys and Enter, or a keyboard-accessible `Open at line…` alongside clickable gutters. Include repo, path and line in names; include change and local state in file labels. Verify expanded/collapsed state in the actual web control tree, using an explicit stateful label if the bridge drops the attribute. Preserve visible focus.

Evidence for the density of repeated controls: `/tmp/streams-rig/review-shots/gateway-start.webp`.

### 12. Medium — Inactive tabs turn into indistinguishable “Repo Diff” tabs

**Observed in the UI · Diff · `client/repos-panel.tsx:350–360` (`tab.setTitle`).** After leaving and returning to the workspace and opening more diffs, two tabs read `Repo Diff`. Clicking the first restored `infra diff`. Narrow tabs and basename-first file titles make the ambiguity worse. The correct tab cannot be chosen by looking at it.

**Fix:** Derive a stable repo-first title from params at panel registration/restoration if the host permits. Otherwise set it as early as possible when opening or refocusing, and make the Repos list a reliable way to refocus a named diff. Check host title persistence before promising a fix for unmounted tabs. Use `gateway · handler_1.go` and trim a trailing slash before computing the final segment.

Evidence: `/tmp/streams-rig/review-shots/api-diff.webp`, `/tmp/streams-rig/review-shots/restored-tab.png`.

### 13. Medium — Small, dim controls conceal the difference between expanding, reviewing and opening source

**Observed in the UI · Panel and diff · `client/repos-panel.tsx:48–60,193–272,408–453,479–504`.** The row and chevron expand. The small document glyph at the far right opens the repo diff. A file row opens its diff, but the similar document glyph in that diff opens source beside it. The gutter also opens source, with no visual hint. The repo diff hit area is a reasonable 38×62px on `api`; its meaning is the problem. Refresh measured 20×20px. `Show all 31 files` and the `M` marker rendered at 11px in `rgb(32,116,74)` on `rgb(24,27,26)`, about 3.02:1 contrast. The return action looks disabled.

**Fix:** Use `Diff` with the icon where space permits, and hover/focus hints `View repository diff`, `Open file beside`, `Open at line N`, `Refresh diff` where it doesn't. Highlight the active gutter on hover. Keep text in a legible foreground theme token and use accent for supporting icons, not the only action text. Increase small targets with padding, especially in compact layout.

Evidence: `/tmp/streams-rig/review-shots/both.webp`, `/tmp/streams-rig/review-shots/single-file.webp`.

### 14. Medium — The list prioritizes line totals over the size and state of the review

**Observed in the UI · Panel · `client/repos-panel.tsx:159–191,227–292`.** `5 repos changed of 12` is readable but awkward. The collapsed `gateway` says `2 commits · 1 uncommitted · not pushed` and `+302 −142`, without saying it contains 31 files. Expanding it pushes all subsequent repos below the fold. At full width, tiny stats sit almost a screen away from the repo; local and push states move horizontally with branch length. In the Explorer the branch often wraps the metadata onto another line.

**Fix:** Use `5 of 12 repos changed`. Put `31 files` next to the repo name or in the disclosure, then local-file and unpushed-commit counts in predictable positions. Keep branch text secondary, with the full name on hover/focus. In a wide pane align counts in a bounded column. Let people narrow a large expansion to local files without losing the other repos. Preserve changed-first ordering.

Evidence: `/tmp/streams-rig/review-shots/explorer.webp`, `/tmp/streams-rig/review-shots/main.webp`, `/tmp/streams-rig/review-shots/main-files.webp`.

### 15. Low — The feature is easiest to find once you already know its name

**Observed in the UI · Entry points and panel · `client/repos-panel.tsx:145–157,279–293`.** Native Changes in `routing rewrite` says `Not a git repository`. The adjacent `+` is named New tab and offers `Repos` among agents and terminal profiles. The main New tab launcher also says only `Repos`. The command palette finds `Open Repos Panel` when searching `repos`. A person looking for “changes” or “diff” has little reason to choose a repository browser. Conversely, `One repository` tells the user to find Changes but offers no route there.

**Fix:** Keep the short tab title. Where plugin registration allows, use `Repository changes` or `Open Repos — changes and diffs` for the launcher/command. Add a brief route in the plugin's own stream surface (`Explorer → + → Repos`) and in the single-repo panel (`Explorer → Changes`, with an action if supported). Don't change Paseo's native UI.

Evidence: `/tmp/streams-rig/review-shots/launcher.webp`, `/tmp/streams-rig/review-shots/palette.webp`, `/tmp/streams-rig/review-shots/single-native.png`.

### 16. Low — Loading looks like the final count; empty copy assumes too much

**Observed in the UI · Diff · `client/repos-panel.tsx:363–368,471–477,512–526`.** `infra` announced `0 files` beside a `Loading file…` spinner, then changed to three files. The same zero is valid after the last edit is removed. Switching quickly between repos invites a false read.

**Fix:** While loading, withhold totals and label the operation `Loading diff…` if the shared spinner allows it. Show zero only on a successful empty response. Keep the scoped `No changes in <path>` message when a file becomes clean.

Evidence: `/tmp/streams-rig/review-shots/infra.webp`, `/tmp/streams-rig/review-shots/infra-ready.webp`, `/tmp/streams-rig/review-shots/clean-diff.png`.

### 17. Low — Empty panel copy conflates zero, one and clean repositories

**From reading code only · Panel · `server/repos.ts:43–69`; `client/repos-panel.tsx:144–157,279–293`.** An empty target array can mean no detected repositories as well as a lone root. Both say `One repository` and claim native Changes shows everything. A multi-repo clean state concatenates `No changes of 12`.

**Fix:** Distinguish no repositories from one root in the response or say `No additional repositories found` without promising native coverage. Use `No local changes across 12 repos` in shared mode or `No changes since the comparison base` in composed mode, with Unchanged still available.

## Checked and worth keeping

- Explorer `+`, the main New tab launcher and the palette all worked. Explorer and the main tab can coexist and keep independent expansion state. At 900px the host made room for Explorer; no separate mobile-only layout is needed for the list. See `/tmp/streams-rig/review-shots/900-both.webp` and `/tmp/streams-rig/review-shots/phone-list.webp`.
- Changed-first grouping, a collapsed quiet group, the lock and short pinned SHA, small chevrons, theme surfaces and signed red/green counts fit the surrounding Paseo controls. `home (shared checkout)` showed only `web` changed and its diff named `origin/master`. See `/tmp/streams-rig/review-shots/shared.png`.
- File scoping reused the gateway tab. Show all restored the full patch. Ordinary hunks, old/new numbers, deletion styling and binary labeling were readable without syntax highlighting. The gutter opened the file beside the review. No need to replace the renderer to fix the navigation problems.
- Tab focus was visible and the disclosure accepted keyboard activation. A change in file membership updated the list and open diff without a reload. The stale same-count edit in finding 1 is a separate failure.
