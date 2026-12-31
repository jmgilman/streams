## Re-Review — Commit `c8e7a91980`

**Status:** Strong pass — **11 of 17** findings are cleanly resolved, **6** are mostly resolved with small follow-up bugs/regressions caught below. Fresh read-only Paseo screenshot (`1920×1050`) confirmed clean sidebar integration (Explorer dock remained collapsed at capture time).

### Verification Matrix
- **Cleanly Resolved (11):** `H2`, `H4`, `M1`, `M2`, `M3`, `M5`, `L1`, `L2`, `L3`, `L4`, `L5`
- **Mostly Resolved — Follow-ups Needed (6):** `H1`, `H3`, `H5`, `M4`, `M6`, `M7`

### Regressions & Remaining Rough Edges

1. **Settings debounce race + dropped edits on unmount (`client/settings-screen.tsx:89-115`) [H3]:**
   - `scheduleCommit` uses a separate timer per field (`timersRef.current[field]`). Editing two fields within 600ms fires two overlapping `saveFn` calls with the same `revision`, causing a revision conflict on the second save.
   - Unmount cleanup (`lines 96-102`) cancels pending timers without flushing, silently dropping edits if the user leaves Settings within 600ms.
   - `commitPatch` captures `saveError` from `latestRef.current` *before* `await saveFn(...)`, so toast errors always fall back to the generic `"Failed to save Streams settings"` (same pre-await `settings.saveError` read in `stream-panel.tsx:531` and `streams-screen.tsx:120`).
   - **Fix:** Accumulate pending edits into a single `pendingPatchRef` with one shared debounce timer; flush on unmount/blur.

2. **`StreamsScreen` deep-link param sync gets stuck on `← All Streams` and `Browse all` (`client/streams-screen.tsx:78-84`, `292`) [H1]:**
   - `useEffect` only updates `selected` when `if (next)` is truthy. Navigating via `"Browse all"` (`openScreen({ screenId: "streams" })` with empty params) while a detail view is open leaves the old stream stuck on screen.
   - Clicking `← All Streams` only clears local state (`setSelected(null)`) without clearing URL params, so re-clicking the *same* stream from `StreamPanel` won't re-trigger the effect (`params.projectKey`/`params.streamNumber` unchanged).
   - **Fix:** Call `openScreen({ screenId: "streams" })` on `← All Streams` (or sync `setSelected(next)` unconditionally on param changes).

3. **`ProjectRefIconLookup` mounts $O(P^2)$ hooks & unnormalized root path checks (`client/streams-screen.tsx:46-57`, `579-586`; `client/settings-screen.tsx:44`) [M6/M7]:**
   - Every project card maps over all `projectRefs`, mounting $P \times P$ `useProject` hooks and comparing raw `rootPath !== targetRootPath` without trailing-slash/symlink normalization.
   - Enabling a project from `StreamsScreen` saves `identity.repoRoot`, whereas `SettingsSwitch` checks `allowedProjects.includes(proj.rootPath)` — symlink/subdirectory mismatches won't reflect as toggled on in Settings.
   - `enabledCount` (`settings-screen.tsx:124`) counts `values.allowedProjects.length`, including stale/removed projects not in `projectRefs`.
   - **Fix:** Look up by `proj.projectId` (already on `ProjectStreamsOverview`) or pass a single normalized map; normalize paths consistently.

4. **Nested `<Pressable>` inside `<Pressable>` (`client/streams-screen.tsx:379-443`, `client/stream-panel.tsx:982-1020`) [H1/H4]:**
   - Thread rows wrap `Open` / `Copy` / `MessageSquare` `<Pressable>` pills inside a parent `<Pressable>`. On React Native Web this nests interactive `role="button"` elements.
   - **Fix:** Make the outer row a `<View>` and wrap only the left `rowMain` content in a `<Pressable>` as a sibling to the trailing action buttons.

5. **Hover contrast bug on `Add` button (`client/stream-panel.tsx:907-918`) [H5]:**
   - Hovering/pressing `Add` switches background to `colors.accent` while `createButtonText` stays `colors.foreground` instead of `colors.accentForeground`.
   - **Fix:** Switch text color to `colors.accentForeground` on hover/press (via `Pressable` children callback) or keep `colors.surface2` hover.

6. **Minor polish (`client/stream-panel.tsx:169-178`, `client/settings-screen.tsx:47-61`) [M4/M7]:**
   - `findBlockedScratchFile` returns only the first match and checks `file.name` in the same loop as `file.relPath` (can match wrong file on duplicate basenames or miss multiple blocked files). Prefer exact `relPath` pass first.
   - `ProjectToggleRow` wraps `<SettingsSwitch>` inside a custom horizontal `<View>` with `<ProjectIcon>`, which can break `SettingsCard`'s direct-child row dividers/padding alignment.

---

# Streams Paseo Plugin — UI/UX Review

**Scope:** Read-only visual inspection of the live Paseo window (`1920×1050`), full code audit of `index.client.tsx`, `client/stream-panel.tsx`, `client/streams-screen.tsx`, `client/settings-screen.tsx` (cross-checked against `shared/contracts.ts` and `index.server.ts`), and native-consistency comparison against `~/code/paseo` (`FileExplorerPane`, `tree-primitives.tsx`, `PaneContentToolbar`, `PluginSurfaceScreen`, `settings-section.tsx`, and `@getpaseo/plugin` SDK).

---

## 1. Visual Inspection Notes (Read-Only)

- **Captured:** Active Paseo desktop window (`id: 51478`, `1920×1050`) without clicking, typing, or raising.
- **Observed live:**
  - `StreamsSidebarItem` (`index.client.tsx:6-14`) renders in the top-left sidebar header via `SidebarRow` (`icon="Layers"`). It matches Paseo's native sidebar row density, icon sizing, muted foreground, and alignment.
  - Paseo's overall visual language is high-density dark chrome (`surface0` canvas, subtle `1px` borders, low-contrast muted metadata, hairline dividers, compact icon-only toolbar actions with hover pills, and muted `0.76`-opacity tree labels that brighten to `1.0` on hover).
- **Limitation:** The right-side Explorer dock was collapsed on the active workspace (`PQ Work` / `Wormhole`) at capture time; per the read-only constraint, the UI was not clicked to expand it. All panel/screen layout, contrast, truncation, and spacing findings below are verified against exact React Native styles, `@getpaseo/plugin` theme tokens, and Paseo's native components.

---

## 2. High-Impact Findings

### H1. Global Streams Screen: Detail view drops loading/error states, ignores param changes, and has dead-end rows
- **Where:** `client/streams-screen.tsx:15-38`, `client/streams-screen.tsx:125-195`, `client/stream-panel.tsx:872-880`
- **Issues:**
  1. **Broken loading / not-found state (`streams-screen.tsx:125`):** `if (selected && detailQuery.data)` falls through to the All Streams list whenever `detailQuery` is loading, errors, or returns `null`. Clicking a stream flashes the list before snapping to detail; if a stream is missing or `projectKey` is empty, the click appears to do nothing.
  2. **Stale deep-link state (`streams-screen.tsx:15-22`):** `selected` is only read from `params` in `useState(...)` initializers. Calling `openScreen({ screenId: "streams", params: { projectKey, streamNumber } })` from `StreamPanel` while `StreamsScreen` is already mounted does not update `selected`.
  3. **Non-interactive Threads & Scratch Files (`streams-screen.tsx:164-194`):** Thread and scratch rows are static `<View>`s. Users cannot open a live thread (`navigation?.openAgent({ agentId: t.agentId })`), open a thread/scratch file, or copy a path (`copyText` from `@getpaseo/plugin/client/ui`).
  4. **Raw filesystem paths dumped inline (`streams-screen.tsx:170`, `189`):** Both thread and scratch rows print unbounded `t.filePath` / `f.absPath` strings without `numberOfLines={1}`, causing multi-line wrapping noise.
- **Fix:**
  - Sync `selected` with `params.projectKey` / `params.streamNumber` in a `useEffect` (or derive from params via `openScreen`).
  - Handle `selected && detailQuery.isLoading` (`<Loading />`), `detailQuery.isError`, and `!detailQuery.data` (not-found state with back button) explicitly.
  - Make live threads open the agent (`navigation?.openAgent`) and add a secondary action or click target to copy path (`copyText`) or open the workspace. Remove raw `absPath`/`filePath` from row bodies (show relative path or tooltip/copy action instead).

### H2. Global Streams Search: `#number` placeholder contradicts filter logic, no debounce, no empty state
- **Where:** `client/streams-screen.tsx:24-27`, `client/streams-screen.tsx:215-268`, `index.server.ts:836-855`
- **Issues:**
  1. **Broken `#number` search:** Input placeholder promises `"Filter by #number, title, or brief..."`, but server matching (`index.server.ts:845`) checks `String(s.number).includes(needle)`. Typing `#1` or `#001` returns zero matches for stream `#001`.
  2. **Unthrottled RPC per keystroke:** `queryText` is directly in `queryKey` (`streams-screen.tsx:25`), firing `listProjectsStreamsRpc` (which resolves git identity and scans every project store) on every character typed.
  3. **Blank empty state:** When `listQuery.data?.projects` is empty (no projects or no search matches), nothing renders below the search bar. No clear (`×`) button exists in the search input.
- **Fix:**
  - Strip leading `#` and leading zeros when matching stream numbers on the server (or normalize query client-side).
  - Debounce `queryText` (200–250ms), add a clear button inside the input, and render a clear empty state (`"No streams match '<query>'"` with a `Clear filter` button).

### H3. Settings Screen: `SettingsInput` saves on every keystroke, causing input lockups and server churn
- **Where:** `client/settings-screen.tsx:125-140`, `client/settings-screen.tsx:158-165`
- **Issues:**
  1. `storeRoot`, `branchPrefix`, and `distillProvider` call `void update(...)` inside `onChangeText` on every keystroke.
  2. Because `update` runs `settings.save(..., revision)` and every input has `disabled={saving}`, each typed character triggers a save round-trip that temporarily disables the input, risks dropping keystrokes or hitting revision conflicts, and invokes `applySettings` on the server (clearing `identityCache` and re-notifying all workspaces per character).
  3. Clearing `storeRoot` or `branchPrefix` silently no-ops (`if (next.trim())`), leaving the UI blank while the old value remains persisted, with no validation message (`SettingsInput`'s `error` prop is unused).
- **Fix:**
  - Keep local draft state (or use `SettingsInputHandle` + explicit Save/blur/debounce ~600ms without disabling the text input mid-edit), validate non-empty `storeRoot`/`branchPrefix` via the `error` prop, and only call `settings.save` on commit/blur or debounced idle.

### H4. Stream Explorer Panel: Live threads only open markdown notes, not the live agent tab
- **Where:** `client/stream-panel.tsx:824-846`
- **Issues:**
  - Clicking a thread row always calls `openFileBeside(thread.filePath)`, even when `thread.reachability === "live"`.
  - `PluginWorkspacePanelProps` already provides `navigation?: PluginHostNavigationActions` (`openAgent`), and `ThreadEntry` includes `agentId`. Users clicking a live sibling thread expect to either switch to that agent tab or choose between opening the agent vs. reading its checkpoint notes.
- **Fix:**
  - For `live` threads, provide clear dual affordance: e.g., primary click opens notes (or switches to agent) with a compact trailing icon button (`MessageSquare` / `FileText`) to perform the other action, with hover highlight and tooltip/accessibility label.

### H5. Stream Explorer Panel: New Scratch File flow lacks native keyboard & feedback ergonomics
- **Where:** `client/stream-panel.tsx:722-745`
- **Issues:**
  - Compared to Paseo's native `EntryNameInputRow` (`file-explorer-pane.tsx:167-214`):
    - Missing `autoFocus`, `autoCapitalize="none"`, `autoCorrect={false}`.
    - No `Escape` key handler to dismiss the inline input.
    - `Add` button (`lines 735-743`) has no visual disabled styling (identical opacity/colors when empty or pending) and no loading indicator during `createFileMutation.isPending`.
    - Toggling `New file` closed does not clear `newFileName` or switch the trigger label to `Cancel`.
- **Fix:**
  - Add `autoFocus`, `autoCapitalize="none"`, `autoCorrect={false}`, and `onKeyPress` handling `Escape` to close and reset `newFileName`.
  - Dim `Add` when disabled (`opacity: 0.45`), show `"Adding..."` or spinner while pending, and change the header trigger to `Cancel` while open.

---

## 3. Medium-Impact Findings

### M1. Missing hover states across all plugin surfaces (desktop feel)
- **Where:** `client/stream-panel.tsx` (all `Pressable`s), `client/streams-screen.tsx` (all `Pressable`s)
- **Comparison:** Paseo's native `FileExplorerPane` (`file-explorer-pane.tsx:137-141`, `268-274`), `TreeRow` (`tree-primitives.tsx:52-55`), and `ToolbarButton` (`pane-content-toolbar.tsx:86-93`) all style `({ hovered, pressed })` using `surfaceSidebarHover` / hover chrome and brighten tree label opacity from `0.76` → `1.0`.
- **Issue:** `StreamPanel` only styles `pressed`; `StreamsScreen` styles neither `hovered` nor `pressed`. On macOS Electron/web, interactive rows, buttons, and stream cards give zero hover feedback.
- **Fix:** Add `hovered` state handling to every `Pressable` (`({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean })`) using `colors.surface2` (or subtle alpha tint) on hover.

### M2. Hardcoded pixel font sizes ignore Paseo's Interface / Content scaling
- **Where:** `client/stream-panel.tsx:301-465`, `client/streams-screen.tsx:46-120`
- **Comparison:** `PluginTheme` provides `theme.fontSize` (`sm`, `base`, `lg`, `xl`, `2xl`, `content`, `code`), which tracks *Settings > Appearance > Interface / Content / Code size* (`@getpaseo/plugin/dist/contracts.d.ts:6-30`).
- **Issue:** Every style uses hardcoded numbers (`11`, `12`, `13`, `15`, `20`).
- **Fix:** Derive typography from `theme.fontSize` (with safe fallbacks for older hosts: `theme.fontSize?.sm ?? 12`, `theme.fontSize?.base ?? 13`, etc.).

### M3. Scratch file tree visual drift & misalignment vs. native Paseo Files panel
- **Where:** `client/stream-panel.tsx:755-813` vs. `~/code/paseo/packages/app/src/components/tree-primitives.tsx:11-62`
- **Issues:**
  1. **Icon column misalignment:** Directory rows render `Chevron (12) + gap (6) + Folder (14)` at `paddingLeft: indent`; file rows render `FileIcon (14)` at `paddingLeft: indent + 16`. The file icon sits `2px` off from the folder icon, and the double-icon directory treatment (`Chevron + Folder`) wastes ~20px in a 280px explorer pane.
  2. **Density mismatch:** Native tree uses `TREE_INDENT_PER_LEVEL = 12`, `WORKSPACE_FILE_ROW_VERTICAL_PADDING = 6`, `WORKSPACE_TREE_ICON_SIZE = 16`, `WORKSPACE_TREE_ICON_LABEL_GAP = 8`, and a single rotating chevron for directories (no folder icon).
- **Fix:** Align indentation (`12px/level`), vertical padding (`6px`), and icon alignment (either drop the redundant folder icon to match Paseo's native tree, or align file icons to `indent + 18` so icons sit in one clean vertical rail).

### M4. Sync affordance & secret-block warning banner lack actionability and feedback
- **Where:** `client/stream-panel.tsx:565-598`, `server/git.ts:495-497`
- **Issues:**
  1. **Silent/ambiguous sync button:** When `hasRemote` is true, the `RefreshCw` icon has no tooltip, no spinning state during `syncMutation.isPending` (only a subtle color swap), and no last-synced/clean indicator.
  2. **Hidden local-only explanation:** When `hasRemote` is false, the button disappears with no hint that adding a git remote enables orphan-branch sync.
  3. **Dead-end secret-block warning (`lines 593-597`):** When sync is blocked (e.g. `"Sync blocked: potential secret detected in scratch/leak.txt"`), the warning banner is plain text with no warning icon, no dismiss/retry action, and no way to click through to the blocked file to fix it.
- **Fix:**
  - Add a status/tooltip label (`Sync` / `Syncing...`) and visual pending state on the sync button.
  - Upgrade `warningBanner` with an `AlertTriangle` icon, a compact `Retry` action, and (if the contract exposes `blockedFiles`) clickable links to open the offending scratch file(s) via `openFileBeside`.

### M5. Brief collapse/expand hard-clips text and can flash on update
- **Where:** `client/stream-panel.tsx:22-24`, `client/stream-panel.tsx:235-238`, `client/stream-panel.tsx:543-548`, `client/stream-panel.tsx:677-706`
- **Issues:**
  - Collapsing clips Markdown cleanly at `172px` with `overflow: "hidden"`, often slicing a line of text in half with no bottom fade/scrim cue.
  - Resetting `setBriefNaturalHeight(0)` on every `currentBriefText` change causes a 1-frame uncollapsed flash before `onLayout` re-measures.
- **Fix:** Keep the previous `briefNaturalHeight` until the next `onLayout` fires (avoiding reset-to-0 flicker), and add a subtle bottom gradient/scrim or clean bottom border fade when collapsed and overflowing.

### M6. Global Streams Screen: Duplicate header, cryptic metadata, and missing project affordances
- **Where:** `client/streams-screen.tsx:199-270` vs. `~/code/paseo/packages/app/src/plugins/surface-screen.tsx:166-225`
- **Issues:**
  1. **Duplicate screen header:** Paseo's `PluginSurfaceScreen` already renders a native `ScreenHeader` with the plugin icon and `"Streams"` title. `StreamsScreen` renders a second `"Streams"` header inside the scroll body (`lines 200-213`).
  2. **Cryptic counts:** Stream rows show `active · 3t · 2f` (`line 262`), which is hard to parse at a glance.
  3. **Missing `ProjectIcon`:** Project cards don't render Paseo's `ProjectIcon` (`@getpaseo/plugin/client/ui`).
  4. **Disabled projects have no Enable CTA:** Disabled projects appear in the list with `"disabled · local-only"` and `"No materialized streams yet."` with no button to enable them (unlike `StreamPanel`).
  5. **Raw back glyph & no refresh feedback:** Uses `"← All Streams"` text instead of `<Icon name="ArrowLeft" />`, and `Refresh` button has no busy indicator when `listQuery.isFetching`.
- **Fix:** Remove the duplicate `Streams` title (keep compact toolbar controls: search, archived toggle, refresh icon button), replace `3t · 2f` with icon+count badges or readable text (`3 threads · 2 files`), add `ProjectIcon` on project headers, and add a quick `Enable` button on disabled project cards.

### M7. Settings Screen: Missing discoverability, `maxSyncFileBytes`, and migration warnings
- **Where:** `client/settings-screen.tsx`, `shared/contracts.ts:16`, `client/stream-panel.tsx:523-544`
- **Issues:**
  - `maxSyncFileBytes` (default 2 MB) controls which scratch files are marked `localOnly`, yet isn't exposed or explained in Settings.
  - Changing `storeRoot` or `branchPrefix` does not warn that existing local clones/branches are not automatically migrated.
  - `ProjectToggleRow` (`settings-screen.tsx:21-40`) doesn't show `ProjectIcon` or a summary count of enabled projects (useful in allowlist mode when many projects are registered).
  - Neither `StreamPanel` nor `StreamsScreen` links to or mentions where Streams Settings live.
- **Fix:** Add `ProjectIcon` and an enabled count badge (`SettingsSection` `trailing` prop) to `Enabled Projects`, add a concise note on `storeRoot`/`branchPrefix` hints about non-migration, and optionally expose `maxSyncFileBytes` (in MB) under Storage & Sync.

---

## 4. Low-Impact Findings & Edge States

### L1. Narrow panel widths (`minWidth: 280`) squeeze filenames and thread titles
- **Where:** `index.client.tsx:22`, `client/stream-panel.tsx:798-810`, `client/stream-panel.tsx:824-846`, `client/stream-panel.tsx:585-587`
- **Details:**
  - At `280px` width, a nested scratch file (`depth: 2` → `68px` indent + icon + `"local · 12.4 KB"`) leaves `<115px` for the filename. Replacing the `"local · "` text prefix with a small lock/laptop icon or dot (with `accessibilityLabel="Local-only file"`) reclaims ~35px.
  - Thread `statusPill` (`• notes-only`) lacks `flexShrink: 0` and competes with `t01 · <title>`. Shortening or styling it as a compact badge with `flexShrink: 0` prevents wrapping/clipping.
  - Header `metaLine` (`{projectName} · {gitBranch}`) truncates the branch first if `projectName` is long; splitting into two flex-shrinking `<Text>` nodes preserves branch visibility.

### L2. Unmaterialized stream state feels sparse and passive
- **Where:** `client/stream-panel.tsx:588-592`, `client/stream-panel.tsx:704-706`, `client/stream-panel.tsx:748-751`, `client/stream-panel.tsx:819-821`
- **Details:** An unmaterialized workspace shows `NEW` + three separate empty sections (`No stream brief yet.`, `Empty — agents write working files to $STREAM_SCRATCH.`, `No thread checkpoints recorded yet.`), and the `Brief` section has no `Create` button because `briefPath` is null.
- **Fix:** Show a single compact empty/onboarding card when `!data.materialized` explaining what materializes a stream, with direct quick actions (`New scratch file`, `Create brief`).

### L3. `Project Streams` section hides `Browse all` when 0 siblings exist & silently truncates >6
- **Where:** `client/stream-panel.tsx:853-895`
- **Details:**
  - If a project has only 1 stream (`otherStreams.length === 0`), the entire section is hidden — removing the only `"Browse all"` link from `StreamPanel`.
  - When `otherStreams.length > 6`, the header says `Project Streams (12)` while only 6 rows render with no `"+6 more"` footer.
- **Fix:** Keep a compact `"Browse all streams"` link accessible (e.g. in the header or footer) even when `otherStreams.length === 0`, and render `"View all N streams →"` when `otherStreams.length > 6`.

### L4. Error state in `StreamPanel` has no Retry action; disabled state hides button if `projectRoot` is null
- **Where:** `client/stream-panel.tsx:491-499`, `client/stream-panel.tsx:523-544`
- **Details:**
  - Unlike native `FileExplorerPane` (`file-explorer-pane.tsx:1150-1164`), `StreamPanel`'s load error state prints red text with no `Retry` button (`() => void query.refetch()`).
  - In the disabled-project state, if `targetRoot` is null (e.g. directory-less workspace) or `settings.status !== "ready"`, the Enable button disappears without explanation.
- **Fix:** Add a `Retry` button on query error, and render a muted explanation when a workspace has no project root to allowlist.

### L5. Accessibility state attributes missing on disclosure/toggle controls
- **Where:** `client/stream-panel.tsx:690-701`, `766-785`, `client/streams-screen.tsx:222-228`
- **Fix:** Add `accessibilityState={{ expanded: briefExpanded }}` on the brief toggle, `accessibilityState={{ expanded: !row.collapsed }}` on directory rows, `accessibilityState={{ selected: includeArchived }}` on the archived filter chip, and `accessibilityState={{ busy: syncMutation.isPending, disabled: syncMutation.isPending }}` on the sync button.

---

## 5. Recommended Execution Order (Quick Wins First)

1. **Fix functional UX bugs (H1, H2, H3):** Detail loading/param-sync, `#number` search + debounce + empty state, and `SettingsInput` commit-on-blur/debounce instead of per-keystroke save.
2. **Add high-value navigation & creation ergonomics (H4, H5):** Live-thread `openAgent` affordance, interactive detail rows in `StreamsScreen`, and `autoFocus` + `Escape` + pending/disabled polish on New Scratch File.
3. **Bring up to Paseo native visual parity (M1–M6):** Hover states on all `Pressable`s, `theme.fontSize`, aligned scratch tree geometry, duplicate header removal in `StreamsScreen`, and actionable sync/secret-block banner.
4. **Tighten edge states (L1–L5):** Compact 280px truncation, unmaterialized onboarding CTA, error Retry button, and accessibility states.
