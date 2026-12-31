import {
  type PluginWorkspacePanelProps,
  openExternalUrl,
  useRpc,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { FlatList, Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, type PressableStateCallbackType, Text, View } from "react-native";
import {
  type DiffScope,
  type RepoFileChange,
  type RepoPullRequest,
  type RepoState,
  getRepoDiffRpc,
  getWorkspacePullRequestsRpc,
  getWorkspaceReposRpc,
  refreshWorkspaceReposRpc,
} from "../shared/contracts";
import { type DiffFileRow, type DiffRow, parseUnifiedDiff } from "../shared/diff";
import { SectionHeader } from "./section-header";

type HoverableState = PressableStateCallbackType & { hovered?: boolean };
type Theme = PluginWorkspacePanelProps["theme"];

const STATUS_POLL_MS = 5_000;
const PR_POLL_MS = 60_000;
/** Pane width from which there is room for labels beside icons. */
const WIDE_PANE = 520;
/** Longer diff lines are cut until asked for, so one minified line cannot fill the screen. */
const LONG_LINE = 400;
const MONO = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
});
const PR_ICON: Record<RepoPullRequest["state"], string> = {
  open: "GitPullRequest",
  draft: "GitPullRequestDraft",
  merged: "GitMerge",
  closed: "GitPullRequestClosed",
};
const SCOPES: ReadonlyArray<{ id: DiffScope; label: string }> = [
  { id: "all", label: "All" },
  { id: "uncommitted", label: "Uncommitted" },
  { id: "committed", label: "Committed" },
];

export const REPO_DIFF_PANEL_ID = "repo-diff";

function reposQueryKey(workspaceId: string) {
  return ["streams", "repos", workspaceId] as const;
}

function repoLabel(rel: string): string {
  return rel === "." ? "(root)" : rel;
}

function isChanged(repo: RepoState): boolean {
  return repo.files.length > 0 || repo.ahead > 0 || repo.uncommitted > 0 || repo.error !== null;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/", path.length - 2) + 1);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

/** Hover text on web, where React Native has no tooltip prop; does nothing on native. */
function tip(text: string) {
  return (node: unknown) => {
    (node as { setAttribute?: (name: string, value: string) => void } | null)?.setAttribute?.("title", text);
  };
}

function statusColor(status: string, colors: Theme["colors"]): string {
  if (status === "A" || status === "?") return colors.statusSuccess;
  if (status === "D") return colors.statusDanger;
  if (status === "U") return colors.statusWarning;
  return colors.accent;
}

function prColor(state: RepoPullRequest["state"], colors: Theme["colors"]): string {
  if (state === "open") return colors.statusSuccess;
  if (state === "merged") return colors.accent;
  if (state === "closed") return colors.statusDanger;
  return colors.foregroundMuted;
}

function DiffStat({ additions, deletions, theme }: { additions: number; deletions: number; theme: Theme }) {
  const fontSize = Math.max(10, (theme.fontSize?.sm ?? 12) - 1);
  if (additions === 0 && deletions === 0) return null;
  return (
    <View style={{ flexDirection: "row", gap: 6, flexShrink: 0 }}>
      <Text style={{ color: theme.colors.statusSuccess, fontSize, fontVariant: ["tabular-nums"] }}>+{additions}</Text>
      <Text style={{ color: theme.colors.statusDanger, fontSize, fontVariant: ["tabular-nums"] }}>−{deletions}</Text>
    </View>
  );
}

/** The file name first and never cut, then as much of its directory as fits. */
function PathText({ path, theme, fontSize, mono = false, bold = false }: {
  path: string;
  theme: Theme;
  fontSize: number;
  mono?: boolean;
  bold?: boolean;
}) {
  const name = baseName(path);
  const dir = path.slice(0, path.length - name.length).replace(/\/$/, "");
  const fontFamily = mono ? MONO : undefined;
  return (
    <View ref={tip(path)} style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: 6 }}>
      <Text numberOfLines={1} style={{ flexShrink: 0, maxWidth: "100%", color: theme.colors.foreground, fontSize, fontFamily, fontWeight: bold ? "600" : "400" }}>
        {name}
      </Text>
      {dir ? (
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: theme.colors.foregroundMuted, fontSize: Math.max(10, fontSize - 1), fontFamily }}>
          {dir}
        </Text>
      ) : null}
    </View>
  );
}

function UncommittedDot({ theme }: { theme: Theme }) {
  return (
    <View
      accessibilityLabel="Uncommitted"
      style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.statusWarning, flexShrink: 0 }}
    />
  );
}

// --- Repos list ---------------------------------------------------------------------------

/** The Repos section of the Stream panel. Renders nothing for a workspace that is a single repository. */
export function ReposSection({ workspaceId, theme, layout, open, onToggle }: Pick<PluginWorkspacePanelProps, "workspaceId" | "theme" | "layout"> & {
  open: boolean;
  onToggle: () => void;
}) {
  const { colors } = theme;
  const fsXs = Math.max(10, (theme.fontSize?.sm ?? 12) - 1);
  const fsSm = theme.fontSize?.sm ?? 12;
  const fsBase = theme.fontSize?.base ?? 13;
  const pad = layout.compact ? 12 : 14;

  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const getRepos = useRpc(getWorkspaceReposRpc);
  const getPullRequests = useRpc(getWorkspacePullRequestsRpc);
  const refreshRepos = useRpc(refreshWorkspaceReposRpc);
  const toast = useToast();
  const [expanded, setExpanded] = useState<Record<string, true>>({});
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [width, setWidth] = useState(0);
  const wide = width >= WIDE_PANE;

  const query = useQuery({
    queryKey: reposQueryKey(workspaceId),
    queryFn: () => getRepos({ workspaceId }),
    refetchInterval: STATUS_POLL_MS,
  });
  const repos = query.data?.repos ?? [];
  const composed = query.data?.composed ?? false;
  const pushedBranches = repos
    .filter((r) => r.branch && r.upstream && !r.pinned)
    .map((r) => `${r.rel}:${r.branch}`)
    .join(",");
  const prQuery = useQuery({
    queryKey: ["streams", "repo-prs", workspaceId, pushedBranches],
    queryFn: () => getPullRequests({ workspaceId }),
    enabled: open && pushedBranches.length > 0,
    refetchInterval: PR_POLL_MS,
  });
  const pullRequests = prQuery.data?.pullRequests ?? {};

  useEffect(() => {
    setExpanded({});
    setShowUnchanged(false);
  }, [workspaceId]);

  const openDiff = (repo: string, path?: string) => {
    workspaceLayout.open(
      { panelId: REPO_DIFF_PANEL_ID, params: path ? { repo, path } : { repo } },
      { placement: { type: "focused" } },
    );
  };
  const refresh = async () => {
    setRefreshing(true);
    try {
      const { added, skipped } = await refreshRepos({ workspaceId });
      await query.refetch();
      if (added.length > 0) {
        // A new repository has no changes yet, so it would land out of sight.
        setShowUnchanged(true);
        toast.show(`Added ${added.map(repoLabel).join(", ")}`, { variant: "success" });
      }
      for (const item of skipped) toast.show(`Could not add ${item.rel}: ${item.reason}`, { variant: "error" });
    } catch (error) {
      toast.show(errorText(error), { variant: "error" });
    } finally {
      setRefreshing(false);
    }
  };
  const toggle = (rel: string) => {
    setExpanded((prev) => {
      if (!prev[rel]) return { ...prev, [rel]: true };
      const next = { ...prev };
      delete next[rel];
      return next;
    });
  };

  const hover = ({ hovered, pressed }: HoverableState) =>
    hovered || pressed ? { backgroundColor: colors.surface2 } : null;

  if (!query.data && !query.isError) return null;
  if (query.data && repos.length === 0) return null;

  const changed = repos.filter(isChanged);
  const unchanged = repos.filter((r) => !isChanged(r));
  const activePrs = unchanged.filter((r) => {
    const state = pullRequests[r.rel]?.state;
    return state === "open" || state === "draft";
  }).length;

  const renderMeta = (repo: RepoState) => {
    const parts: ReactNode[] = [];
    // Outside a composed workspace the base is the remote, so every commit counted is unpushed.
    if (!composed && repo.ahead > 0) parts.push(plural(repo.ahead, "unpushed commit"));
    if (composed && repo.ahead > 0) parts.push(plural(repo.ahead, "commit"));
    if (repo.uncommitted > 0) {
      parts.push(
        <View key="uncommitted" style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <UncommittedDot theme={theme} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>{repo.uncommitted} uncommitted</Text>
        </View>,
      );
    }
    if (composed && repo.branch && repo.ahead > 0) {
      if (!repo.upstream) parts.push("not pushed");
      else parts.push(repo.unpushed ? `${repo.unpushed} unpushed` : "pushed");
    }
    // A detached HEAD is the normal state of a fresh worktree, so it is only worth a word once commits sit on it.
    if (!repo.branch && !repo.pinned && repo.ahead > 0) parts.push("no branch");
    const branch = repo.pinned ? `pinned ${repo.head.slice(0, 8)}` : repo.branch;
    if (!branch && parts.length === 0) return null;
    return (
      <View style={{ gap: 3 }}>
        {branch ? (
          <View ref={tip(branch)} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Icon name={repo.pinned ? "Lock" : "GitBranch"} size={11} color={colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ flexShrink: 1, color: repo.branch ? colors.foreground : colors.foregroundMuted, fontSize: fsXs }}>
              {branch}
            </Text>
          </View>
        ) : null}
        {parts.length > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 5, rowGap: 2 }}>
            {parts.map((part, index) => (
              // The separator trails its item, so a wrapped line never starts with one.
              <View key={index} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                {typeof part === "string" ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>{part}</Text>
                ) : (
                  part
                )}
                {index < parts.length - 1 ? <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>·</Text> : null}
              </View>
            ))}
          </View>
        ) : null}
      </View>
    );
  };

  const renderPullRequest = (repo: RepoState) => {
    const pr = pullRequests[repo.rel];
    if (!pr) return null;
    return (
      <Pressable
        ref={tip(`#${pr.number} ${pr.state}: ${pr.title}`)}
        accessibilityRole="link"
        accessibilityLabel={`${repoLabel(repo.rel)} pull request ${pr.number}, ${pr.state}: ${pr.title}`}
        onPress={() => void openExternalUrl(pr.url)}
        style={(state: HoverableState) => [
          { flexDirection: "row", alignItems: "center", alignSelf: "center", gap: 4, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 6 },
          hover(state),
        ]}
      >
        <Icon name={PR_ICON[pr.state]} size={12} color={prColor(pr.state, colors)} />
        <Text style={{ color: colors.foreground, fontSize: fsXs, fontWeight: "500" }}>
          #{pr.number}
          {wide ? ` ${pr.state}` : ""}
        </Text>
      </Pressable>
    );
  };

  const renderFile = (repo: RepoState, file: RepoFileChange) => (
    <Pressable
      key={file.path}
      accessibilityRole="button"
      accessibilityLabel={`Diff ${file.path} in ${repoLabel(repo.rel)}${file.uncommitted ? ", uncommitted" : ""}`}
      onPress={() => openDiff(repo.rel, file.path)}
      style={(state: HoverableState) => [
        { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4, paddingLeft: pad + 18, paddingRight: pad },
        hover(state),
      ]}
    >
      <Text style={{ color: statusColor(file.status, colors), fontSize: fsXs, fontFamily: MONO, width: 10 }}>
        {file.status}
      </Text>
      <PathText path={file.path} theme={theme} fontSize={fsSm} />
      {file.uncommitted ? <UncommittedDot theme={theme} /> : null}
      <DiffStat additions={file.additions ?? 0} deletions={file.deletions ?? 0} theme={theme} />
    </Pressable>
  );

  const renderRepo = (repo: RepoState) => {
    const open = Boolean(expanded[repo.rel]);
    const hasFiles = repo.files.length > 0;
    const name = repoLabel(repo.rel);
    return (
      <View key={repo.rel}>
        <View style={{ flexDirection: "row", alignItems: "stretch" }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={hasFiles ? `${name}, ${open ? "hide" : "show"} changed files` : name}
            accessibilityState={{ expanded: open }}
            aria-expanded={hasFiles ? open : undefined}
            disabled={!hasFiles}
            onPress={() => toggle(repo.rel)}
            style={(state: HoverableState) => [
              { flex: 1, minWidth: 0, flexDirection: "row", gap: 6, paddingVertical: 7, paddingLeft: pad - 4, paddingRight: 8 },
              hasFiles ? hover(state) : null,
            ]}
          >
            <View style={{ width: 14, paddingTop: 2 }}>
              {hasFiles ? (
                <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
              ) : null}
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fsBase, fontWeight: "600" }}>
                  {name}
                </Text>
                <DiffStat additions={repo.additions} deletions={repo.deletions} theme={theme} />
              </View>
              {renderMeta(repo)}
              {repo.error ? <Text style={{ color: colors.statusDanger, fontSize: fsXs }}>{repo.error}</Text> : null}
            </View>
          </Pressable>
          {renderPullRequest(repo)}
          {hasFiles ? (
            <Pressable
              ref={tip(`Open the diff of ${name}`)}
              accessibilityRole="button"
              accessibilityLabel={`Open the diff of ${name}`}
              onPress={() => openDiff(repo.rel)}
              style={(state: HoverableState) => [
                { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: pad - 2 },
                hover(state),
              ]}
            >
              <Icon name="FileDiff" size={14} color={colors.foregroundMuted} />
              {wide ? <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>Diff</Text> : null}
            </Pressable>
          ) : (
            <View style={{ width: pad }} />
          )}
        </View>
        {open ? repo.files.map((file) => renderFile(repo, file)) : null}
      </View>
    );
  };

  return (
    <View
      style={{ borderBottomColor: colors.border, borderBottomWidth: 1, paddingVertical: 10, gap: 4 }}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <SectionHeader
        title={changed.length > 0 ? `Repos (${changed.length} changed)` : "Repos"}
        open={open}
        onToggle={onToggle}
        theme={theme}
        pad={pad}
        action={
          <Pressable
            ref={tip("Refresh, and add repositories cloned into the project folder since")}
            accessibilityRole="button"
            accessibilityLabel="Refresh repositories"
            accessibilityState={{ busy: refreshing, disabled: refreshing }}
            disabled={refreshing}
            onPress={() => void refresh()}
            style={(state: HoverableState) => [{ padding: 4, borderRadius: 4, opacity: refreshing ? 0.4 : 1 }, hover(state)]}
          >
            <Icon name="RefreshCw" size={12} color={colors.foregroundMuted} />
          </Pressable>
        }
      />
      {open ? (
        <>
          {query.isError ? (
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, paddingHorizontal: pad }}>
              <Text style={{ color: colors.statusWarning, fontSize: fsXs, flexShrink: 1 }}>
                {query.data ? "Could not refresh, so this may be out of date" : "Could not read the repositories"}:{" "}
                {errorText(query.error)}
              </Text>
              <Text accessibilityRole="button" onPress={() => void query.refetch()} style={{ color: colors.foreground, fontSize: fsXs, fontWeight: "600" }}>
                Retry
              </Text>
            </View>
          ) : null}
          {changed.map(renderRepo)}
          {unchanged.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showUnchanged }}
              aria-expanded={showUnchanged}
              onPress={() => setShowUnchanged((v) => !v)}
              style={(state: HoverableState) => [
                { flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 6, paddingLeft: pad - 4, paddingRight: pad },
                hover(state),
              ]}
            >
              <Icon name={showUnchanged ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>{unchanged.length} unchanged</Text>
              {activePrs > 0 && !showUnchanged ? (
                <Text style={{ color: colors.foreground, fontSize: fsXs }}>· {plural(activePrs, "open PR")}</Text>
              ) : null}
            </Pressable>
          ) : null}
          {showUnchanged ? unchanged.map(renderRepo) : null}
        </>
      ) : null}
    </View>
  );
}

// --- Diff tab -----------------------------------------------------------------------------

export interface RepoDiffParams {
  repo: string;
  path?: string;
}

export function RepoDiffPanel({ workspaceId, params, theme, layout, tab }: PluginWorkspacePanelProps<RepoDiffParams>) {
  const { colors } = theme;
  const fsXs = Math.max(10, (theme.fontSize?.sm ?? 12) - 1);
  const fsSm = theme.fontSize?.sm ?? 12;
  const fsCode = theme.fontSize?.code ?? 12;
  const pad = layout.compact ? 10 : 14;
  const { repo, path } = params;
  const name = repoLabel(repo);

  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const getRepos = useRpc(getWorkspaceReposRpc);
  const getDiff = useRpc(getRepoDiffRpc);
  const [collapsed, setCollapsed] = useState<Record<string, true>>({});
  const [unfolded, setUnfolded] = useState<Record<string, true>>({});
  const [chosenScope, setChosenScope] = useState<DiffScope>("all");

  // Shares the list panel's query, so an open diff notices new work without re-reading the diff.
  const reposQuery = useQuery({
    queryKey: reposQueryKey(workspaceId),
    queryFn: () => getRepos({ workspaceId }),
    refetchInterval: STATUS_POLL_MS,
  });
  const state = reposQuery.data?.repos.find((r) => r.rel === repo) ?? null;
  // With only committed or only uncommitted work, the three scopes show the same thing.
  const mixed = state !== null && state.ahead > 0 && state.uncommitted > 0;
  const scope = mixed ? chosenScope : "all";
  const diffQuery = useQuery({
    queryKey: ["streams", "repo-diff", workspaceId, repo, path ?? "", scope, state?.fingerprint ?? ""],
    queryFn: () => getDiff({ workspaceId, repo, scope, ...(path ? { path } : {}) }),
    // Keeps the rows up while the same view re-reads, never rows that belong to another view.
    placeholderData: (previous, previousQuery) => {
      const key = previousQuery?.queryKey;
      return key && key[3] === repo && key[4] === (path ?? "") && key[5] === scope ? previous : undefined;
    },
  });

  const { setTitle } = tab;
  useEffect(() => {
    setTitle(path ? `${name} · ${baseName(path)}` : `${name} diff`);
  }, [setTitle, name, path]);
  useEffect(() => {
    setCollapsed({});
    setUnfolded({});
  }, [repo, path, scope]);

  const rows = useMemo(() => parseUnifiedDiff(diffQuery.data?.diff ?? ""), [diffQuery.data?.diff]);
  const visible = useMemo(
    () => rows.filter((row) => row.kind === "file" || !collapsed[row.path]),
    [rows, collapsed],
  );
  const stickyIndices = useMemo(
    () => visible.flatMap((row, index) => (row.kind === "file" ? [index] : [])),
    [visible],
  );
  const files = useMemo(() => rows.filter((row): row is DiffFileRow => row.kind === "file"), [rows]);
  const withBody = useMemo(() => {
    const paths: Record<string, true> = {};
    for (const row of rows) if (row.kind === "hunk") paths[row.path] = true;
    return paths;
  }, [rows]);
  const uncommittedPaths = useMemo(() => {
    const paths: Record<string, true> = {};
    for (const file of state?.files ?? []) if (file.uncommitted) paths[file.path] = true;
    return paths;
  }, [state]);
  const additions = files.reduce((n, f) => n + f.additions, 0);
  const deletions = files.reduce((n, f) => n + f.deletions, 0);
  const dir = diffQuery.data?.dir;
  const total = state?.files.length ?? 0;
  const allCollapsed = files.length > 0 && files.every((f) => collapsed[f.path] || !withBody[f.path]);
  const compared =
    scope === "uncommitted"
      ? "compared with the last commit"
      : state?.baseRef === "HEAD"
        ? "uncommitted work only (nothing to compare with)"
        : state
          ? `compared with ${state.baseRef}`
          : "";

  const hover = ({ hovered, pressed }: HoverableState) =>
    hovered || pressed ? { backgroundColor: colors.surface2 } : null;
  const openFile = (filePath: string, line?: number | null) => {
    if (!dir) return;
    workspaceLayout.open(
      { panelId: "paseo/file", params: { path: `${dir}/${filePath}`, ...(line ? { lineStart: line } : {}) } },
      { placement: { type: "beside" } },
    );
  };
  const toggleFile = (filePath: string) =>
    setCollapsed((prev) => {
      if (!prev[filePath]) return { ...prev, [filePath]: true };
      const next = { ...prev };
      delete next[filePath];
      return next;
    });
  const gutter = { width: 40, fontSize: fsXs, fontFamily: MONO, textAlign: "right" as const };
  const toolbarButton = (state: HoverableState) => [
    { flexDirection: "row" as const, alignItems: "center" as const, gap: 5, borderRadius: 4, paddingHorizontal: 7, paddingVertical: 6 },
    hover(state),
  ];

  const renderRow = ({ item }: { item: DiffRow }) => {
    if (item.kind === "file") {
      const isCollapsed = Boolean(collapsed[item.path]);
      const hasBody = Boolean(withBody[item.path]);
      return (
        <View style={{ flexDirection: "row", alignItems: "stretch", backgroundColor: colors.surface1,
          borderTopColor: colors.border, borderTopWidth: 1, borderBottomColor: colors.border, borderBottomWidth: 1 }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${item.path}, ${item.status}${hasBody ? (isCollapsed ? ", show changes" : ", hide changes") : ""}`}
            accessibilityState={{ expanded: !isCollapsed }}
            aria-expanded={hasBody ? !isCollapsed : undefined}
            disabled={!hasBody}
            onPress={() => toggleFile(item.path)}
            style={(s: HoverableState) => [
              { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 7, paddingLeft: pad - 4 },
              hasBody ? hover(s) : null,
            ]}
          >
            <View style={{ width: 14 }}>
              {hasBody ? (
                <Icon name={isCollapsed ? "ChevronRight" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
              ) : null}
            </View>
            <PathText path={item.path} theme={theme} fontSize={fsSm} mono bold />
            {item.status !== "modified" ? (
              <Text style={{ color: item.status === "added" ? colors.statusSuccess : colors.statusDanger, fontSize: fsXs }}>
                {item.status}
              </Text>
            ) : null}
            {item.binary ? <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>binary</Text> : null}
            {item.mode ? <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>mode {item.mode}</Text> : null}
            {mixed && scope === "all" && uncommittedPaths[item.path] ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <UncommittedDot theme={theme} />
                {layout.compact ? null : (
                  <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>uncommitted</Text>
                )}
              </View>
            ) : null}
            <DiffStat additions={item.additions} deletions={item.deletions} theme={theme} />
          </Pressable>
          {item.status !== "deleted" ? (
            <Pressable
              ref={tip("Open this file beside the diff")}
              accessibilityRole="button"
              accessibilityLabel={`Open ${item.path} beside the diff`}
              onPress={() => openFile(item.path)}
              style={(s: HoverableState) => [{ justifyContent: "center", paddingHorizontal: pad }, hover(s)]}
            >
              <Icon name="FileText" size={13} color={colors.foregroundMuted} />
            </Pressable>
          ) : (
            <View style={{ width: pad }} />
          )}
        </View>
      );
    }
    if (item.kind === "hunk") {
      return (
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fsXs, fontFamily: MONO, backgroundColor: colors.surface1, paddingVertical: 3, paddingLeft: 88 + 16, paddingRight: pad }}>
          {item.text}
        </Text>
      );
    }
    const tint = item.kind === "add" ? colors.statusSuccess : item.kind === "del" ? colors.statusDanger : null;
    const lineKey = `${item.path}\0${item.oldNo}\0${item.newNo}`;
    const folded = item.text.length > LONG_LINE && !unfolded[lineKey];
    return (
      <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
        {tint ? (
          <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: tint, opacity: 0.13 }} />
        ) : null}
        {/* Reachable by mouse only: a tab stop per line would bury the file controls. */}
        <Pressable
          ref={item.newNo === null ? undefined : tip(`Open the file at line ${item.newNo}`)}
          accessibilityRole="button"
          accessibilityLabel={`Open ${item.path} at line ${item.newNo}`}
          focusable={false}
          tabIndex={-1}
          disabled={item.newNo === null}
          onPress={() => openFile(item.path, item.newNo)}
          style={{ flexDirection: "row", gap: 8, paddingRight: 8, paddingVertical: 1 }}
        >
          {({ hovered }: HoverableState) => {
            const color = hovered ? colors.foreground : colors.foregroundMuted;
            return (
              <>
                <Text style={[gutter, { color: colors.foregroundMuted }]}>{item.oldNo ?? ""}</Text>
                <Text style={[gutter, { color, textDecorationLine: hovered ? "underline" : "none" }]}>{item.newNo ?? ""}</Text>
              </>
            );
          }}
        </Pressable>
        <Text style={{ width: 12, color: tint ?? colors.foregroundMuted, fontSize: fsCode, fontFamily: MONO, paddingVertical: 1 }}>
          {item.kind === "add" ? "+" : item.kind === "del" ? "−" : " "}
        </Text>
        <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fsCode, fontFamily: MONO, paddingVertical: 1, paddingRight: pad }}>
          {folded ? item.text.slice(0, LONG_LINE) : item.text || " "}
          {folded ? (
            <Text
              accessibilityRole="button"
              onPress={() => setUnfolded((prev) => ({ ...prev, [lineKey]: true }))}
              style={{ color: colors.foregroundMuted, textDecorationLine: "underline" }}
            >
              {` … show ${item.text.length - LONG_LINE} more characters`}
            </Text>
          ) : null}
        </Text>
      </View>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", paddingLeft: pad, paddingRight: pad - 6, paddingVertical: 4,
        borderBottomColor: colors.border, borderBottomWidth: 1 }}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 10, rowGap: 4, paddingVertical: 4 }}>
          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fsSm, fontWeight: "600" }}>{name}</Text>
          {state && (state.branch || state.pinned) ? (
            <View ref={tip(state.branch ?? "pinned")} style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1, minWidth: 0 }}>
              <Icon name={state.pinned ? "Lock" : "GitBranch"} size={11} color={colors.foregroundMuted} />
              <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: fsXs }}>
                {state.branch ?? "pinned"}
              </Text>
            </View>
          ) : null}
          {compared ? (
            <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: fsXs }}>{compared}</Text>
          ) : null}
          {diffQuery.data ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>
                {!path && scope === "all" && files.length < total ? `${files.length} of ${total} files` : plural(files.length, "file")}
              </Text>
              <DiffStat additions={additions} deletions={deletions} theme={theme} />
            </View>
          ) : null}
          {mixed ? (
            <View accessibilityRole="radiogroup" style={{ flexDirection: "row", borderRadius: 5, borderWidth: 1, borderColor: colors.border, overflow: "hidden" }}>
              {SCOPES.map((option) => {
                const selected = option.id === scope;
                return (
                  <Pressable
                    key={option.id}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                    aria-checked={selected}
                    onPress={() => setChosenScope(option.id)}
                    style={(s: HoverableState) => [
                      { paddingHorizontal: 8, paddingVertical: 3 },
                      selected ? { backgroundColor: colors.surface2 } : hover(s),
                    ]}
                  >
                    <Text style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fsXs, fontWeight: selected ? "600" : "400" }}>
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
          {path ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => workspaceLayout.open({ panelId: REPO_DIFF_PANEL_ID, params: { repo } })}
              style={toolbarButton}
            >
              <Icon name="Files" size={12} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foreground, fontSize: fsXs, fontWeight: "500" }}>
                {total > 1 ? `Show all ${total} files` : "Show whole repo"}
              </Text>
            </Pressable>
          ) : null}
          {files.length > 1 ? (
            <Pressable
              ref={tip(allCollapsed ? "Expand all files" : "Collapse all files")}
              accessibilityRole="button"
              accessibilityLabel={allCollapsed ? "Expand all files" : "Collapse all files"}
              onPress={() =>
                setCollapsed(allCollapsed ? {} : Object.fromEntries(files.map((f) => [f.path, true as const])))
              }
              style={toolbarButton}
            >
              <Icon name={allCollapsed ? "ChevronsUpDown" : "ChevronsDownUp"} size={13} color={colors.foregroundMuted} />
            </Pressable>
          ) : null}
          <Pressable
            ref={tip("Refresh")}
            accessibilityRole="button"
            accessibilityLabel="Refresh diff"
            onPress={() => {
              void reposQuery.refetch();
              void diffQuery.refetch();
            }}
            style={toolbarButton}
          >
            <Icon name="RefreshCw" size={13} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>
      {diffQuery.data?.truncated ? (
        <Text style={{ color: colors.statusWarning, fontSize: fsXs, paddingHorizontal: pad, paddingVertical: 5 }}>
          Too large to show in full, so some files are missing below. Open a file from the Repos list to see it on its own.
        </Text>
      ) : null}
      {!diffQuery.data && !diffQuery.isError ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Loading />
        </View>
      ) : diffQuery.isError ? (
        <Text style={{ color: colors.statusDanger, fontSize: fsSm, padding: pad }}>
          Could not read the diff: {errorText(diffQuery.error)}
        </Text>
      ) : rows.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: fsSm, padding: pad }}>
          No {scope === "all" ? "" : `${scope} `}changes{path ? ` in ${path}` : ""}.
        </Text>
      ) : (
        <FlatList
          data={visible}
          renderItem={renderRow}
          keyExtractor={(_, index) => String(index)}
          stickyHeaderIndices={stickyIndices}
          initialNumToRender={80}
          maxToRenderPerBatch={120}
          windowSize={9}
          style={{ flex: 1 }}
        />
      )}
    </View>
  );
}
