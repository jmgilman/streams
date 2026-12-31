import {
  type PluginWorkspacePanelProps,
  openExternalUrl,
  useRpc,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { FlatList, Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, type PressableStateCallbackType, Text, View } from "react-native";
import {
  type RepoFileChange,
  type RepoPullRequest,
  type RepoState,
  getRepoDiffRpc,
  getWorkspacePullRequestsRpc,
  getWorkspaceReposRpc,
} from "../shared/contracts";
import { type DiffFileRow, type DiffRow, parseUnifiedDiff } from "../shared/diff";

type HoverableState = PressableStateCallbackType & { hovered?: boolean };
type Theme = PluginWorkspacePanelProps["theme"];

const STATUS_POLL_MS = 5_000;
const PR_POLL_MS = 60_000;
const MONO = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
});

export const REPO_DIFF_PANEL_ID = "repo-diff";

function reposQueryKey(workspaceId: string) {
  return ["streams", "repos", workspaceId] as const;
}

function repoLabel(rel: string): string {
  return rel === "." ? "(root)" : rel;
}

function isChanged(repo: RepoState): boolean {
  return repo.files.length > 0 || repo.ahead > 0 || repo.error !== null;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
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

// --- Repos list ---------------------------------------------------------------------------

export function ReposPanel({ workspaceId, theme, layout }: PluginWorkspacePanelProps) {
  const { colors } = theme;
  const fsXs = Math.max(10, (theme.fontSize?.sm ?? 12) - 1);
  const fsSm = theme.fontSize?.sm ?? 12;
  const fsBase = theme.fontSize?.base ?? 13;
  const pad = layout.compact ? 12 : 14;

  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const getRepos = useRpc(getWorkspaceReposRpc);
  const getPullRequests = useRpc(getWorkspacePullRequestsRpc);
  const [expanded, setExpanded] = useState<Record<string, true>>({});
  const [showUnchanged, setShowUnchanged] = useState(false);

  const query = useQuery({
    queryKey: reposQueryKey(workspaceId),
    queryFn: () => getRepos({ workspaceId }),
    refetchInterval: STATUS_POLL_MS,
  });
  const repos = query.data?.repos ?? [];
  const pushedBranches = repos
    .filter((r) => r.branch && r.upstream && !r.pinned)
    .map((r) => `${r.rel}:${r.branch}`)
    .join(",");
  const prQuery = useQuery({
    queryKey: ["streams", "repo-prs", workspaceId, pushedBranches],
    queryFn: () => getPullRequests({ workspaceId }),
    enabled: pushedBranches.length > 0,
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
  const muted = { color: colors.foregroundMuted, fontSize: fsSm };

  if (query.isLoading) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0, alignItems: "center", justifyContent: "center" }}>
        <Loading />
      </View>
    );
  }
  if (query.isError) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0, padding: pad, gap: 8 }}>
        <Text style={{ color: colors.statusDanger, fontSize: fsSm }}>
          Failed to load repositories: {query.error instanceof Error ? query.error.message : "Unknown error"}
        </Text>
      </View>
    );
  }
  if (repos.length === 0) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0, padding: pad, gap: 6 }}>
        <Text style={{ color: colors.foreground, fontSize: fsBase, fontWeight: "600" }}>One repository</Text>
        <Text style={muted}>
          This workspace holds a single repository, so Paseo's own Changes panel already shows everything.
        </Text>
      </View>
    );
  }

  const changed = repos.filter(isChanged);
  const unchanged = repos.filter((r) => !isChanged(r));

  const renderMeta = (repo: RepoState) => {
    const pr = pullRequests[repo.rel];
    const parts: string[] = [];
    if (repo.ahead > 0) parts.push(plural(repo.ahead, "commit"));
    if (repo.uncommitted > 0) parts.push(`${repo.uncommitted} uncommitted`);
    if (repo.unpushed) parts.push(`${repo.unpushed} unpushed`);
    else if (repo.branch && !repo.upstream && repo.ahead > 0) parts.push("not pushed");
    return (
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 8, rowGap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1, minWidth: 0 }}>
          <Icon name={repo.pinned ? "Lock" : "GitBranch"} size={11} color={colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ color: repo.branch ? colors.foreground : colors.foregroundMuted, fontSize: fsXs }}>
            {repo.pinned ? `pinned ${repo.head.slice(0, 8)}` : (repo.branch ?? `detached at ${repo.baseRef}`)}
          </Text>
        </View>
        {parts.length > 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>{parts.join(" · ")}</Text> : null}
        {pr ? (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={`Pull request ${pr.number}, ${pr.state}: ${pr.title}`}
            onPress={() => void openExternalUrl(pr.url)}
            style={(state: HoverableState) => [
              { flexDirection: "row", alignItems: "center", gap: 3, borderRadius: 4, paddingHorizontal: 4, paddingVertical: 1 },
              hover(state),
            ]}
          >
            <Icon name="GitPullRequest" size={11} color={prColor(pr.state, colors)} />
            <Text style={{ color: prColor(pr.state, colors), fontSize: fsXs, fontWeight: "500" }}>
              #{pr.number} {pr.state}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  const renderFile = (repo: RepoState, file: RepoFileChange) => {
    const slash = file.path.lastIndexOf("/", file.path.length - 2);
    return (
      <Pressable
        key={file.path}
        accessibilityRole="button"
        accessibilityLabel={`Diff ${file.path}`}
        onPress={() => openDiff(repo.rel, file.path)}
        style={(state: HoverableState) => [
          { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4, paddingLeft: pad + 18, paddingRight: pad },
          hover(state),
        ]}
      >
        <Text style={{ color: statusColor(file.status, colors), fontSize: fsXs, fontFamily: MONO, width: 10 }}>
          {file.status}
        </Text>
        <Text numberOfLines={1} ellipsizeMode="head" style={{ flex: 1, minWidth: 0, fontSize: fsSm }}>
          <Text style={{ color: colors.foregroundMuted }}>{file.path.slice(0, slash + 1)}</Text>
          <Text style={{ color: colors.foreground }}>{file.path.slice(slash + 1)}</Text>
        </Text>
        {file.uncommitted ? (
          <View
            accessibilityLabel="Uncommitted"
            style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.statusWarning }}
          />
        ) : null}
        <DiffStat additions={file.additions ?? 0} deletions={file.deletions ?? 0} theme={theme} />
      </Pressable>
    );
  };

  const renderRepo = (repo: RepoState) => {
    const open = Boolean(expanded[repo.rel]);
    const hasFiles = repo.files.length > 0;
    return (
      <View key={repo.rel}>
        <View style={{ flexDirection: "row", alignItems: "stretch" }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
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
                  {repoLabel(repo.rel)}
                </Text>
                <DiffStat additions={repo.additions} deletions={repo.deletions} theme={theme} />
              </View>
              {renderMeta(repo)}
              {repo.error ? <Text style={{ color: colors.statusDanger, fontSize: fsXs }}>{repo.error}</Text> : null}
            </View>
          </Pressable>
          {isChanged(repo) && !repo.error ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Open diff for ${repoLabel(repo.rel)}`}
              onPress={() => openDiff(repo.rel)}
              style={(state: HoverableState) => [
                { justifyContent: "center", paddingHorizontal: pad - 2 },
                hover(state),
              ]}
            >
              <Icon name="FileDiff" size={14} color={colors.foregroundMuted} />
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
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ paddingHorizontal: pad, paddingTop: 12, paddingBottom: 6, gap: 2 }}>
        <Text style={{ color: colors.foreground, fontSize: fsBase, fontWeight: "600" }}>
          {changed.length === 0 ? "No changes" : `${plural(changed.length, "repo")} changed`}
          <Text style={{ color: colors.foregroundMuted, fontWeight: "400" }}> of {repos.length}</Text>
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>
          {query.data?.composed
            ? "Work in this stream, since each repository's starting commit."
            : "Shared checkout: work that is not on the remote yet."}
        </Text>
      </View>
      {changed.map(renderRepo)}
      {unchanged.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showUnchanged }}
          onPress={() => setShowUnchanged((v) => !v)}
          style={(state: HoverableState) => [
            { flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 8, paddingLeft: pad - 4, paddingRight: pad,
              borderTopColor: colors.border, borderTopWidth: changed.length > 0 ? 1 : 0, marginTop: changed.length > 0 ? 6 : 0 },
            hover(state),
          ]}
        >
          <Icon name={showUnchanged ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fsXs, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.6 }}>
            Unchanged ({unchanged.length})
          </Text>
        </Pressable>
      ) : null}
      {showUnchanged ? unchanged.map(renderRepo) : null}
      <View style={{ height: 16 }} />
    </ScrollView>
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

  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const getRepos = useRpc(getWorkspaceReposRpc);
  const getDiff = useRpc(getRepoDiffRpc);
  const [collapsed, setCollapsed] = useState<Record<string, true>>({});

  // Shares the list panel's query, so an open diff notices new work without re-reading the diff.
  const reposQuery = useQuery({
    queryKey: reposQueryKey(workspaceId),
    queryFn: () => getRepos({ workspaceId }),
    refetchInterval: STATUS_POLL_MS,
  });
  const state = reposQuery.data?.repos.find((r) => r.rel === repo) ?? null;
  const signature = state
    ? `${state.head}:${state.files.map((f) => `${f.path}${f.status}${f.additions}${f.deletions}`).join("|")}`
    : "";
  const diffQuery = useQuery({
    queryKey: ["streams", "repo-diff", workspaceId, repo, path ?? "", signature],
    queryFn: () => getDiff({ workspaceId, repo, ...(path ? { path } : {}) }),
    placeholderData: (previous) => previous,
  });

  const { setTitle } = tab;
  useEffect(() => {
    setTitle(path ? `${path.slice(path.lastIndexOf("/") + 1)} (${repoLabel(repo)})` : `${repoLabel(repo)} diff`);
  }, [setTitle, repo, path]);
  useEffect(() => {
    setCollapsed({});
  }, [repo, path]);

  const rows = useMemo(() => parseUnifiedDiff(diffQuery.data?.diff ?? ""), [diffQuery.data?.diff]);
  const visible = useMemo(
    () => rows.filter((row) => row.kind === "file" || !collapsed[row.path]),
    [rows, collapsed],
  );
  const files = useMemo(() => rows.filter((row): row is DiffFileRow => row.kind === "file"), [rows]);
  const additions = files.reduce((n, f) => n + f.additions, 0);
  const deletions = files.reduce((n, f) => n + f.deletions, 0);
  const dir = diffQuery.data?.dir;

  const hover = ({ hovered, pressed }: HoverableState) =>
    hovered || pressed ? { backgroundColor: colors.surface2 } : null;
  const openFile = (filePath: string, line?: number | null) => {
    if (!dir) return;
    workspaceLayout.open(
      { panelId: "paseo/file", params: { path: `${dir}/${filePath}`, ...(line ? { lineStart: line } : {}) } },
      { placement: { type: "beside" } },
    );
  };
  const gutter = { width: 40, color: colors.foregroundMuted, fontSize: fsXs, fontFamily: MONO, textAlign: "right" as const };

  const renderRow = ({ item }: { item: DiffRow }) => {
    if (item.kind === "file") {
      const isCollapsed = Boolean(collapsed[item.path]);
      return (
        <View style={{ flexDirection: "row", alignItems: "stretch", backgroundColor: colors.surface1,
          borderTopColor: colors.border, borderTopWidth: 1, borderBottomColor: colors.border, borderBottomWidth: 1 }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: !isCollapsed }}
            onPress={() =>
              setCollapsed((prev) => {
                if (!prev[item.path]) return { ...prev, [item.path]: true };
                const next = { ...prev };
                delete next[item.path];
                return next;
              })
            }
            style={(s: HoverableState) => [
              { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 7, paddingLeft: pad - 4 },
              hover(s),
            ]}
          >
            <Icon name={isCollapsed ? "ChevronRight" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
            <Text numberOfLines={1} ellipsizeMode="head" style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fsSm, fontFamily: MONO, fontWeight: "600" }}>
              {item.path}
            </Text>
            {item.status !== "modified" ? (
              <Text style={{ color: item.status === "added" ? colors.statusSuccess : colors.statusDanger, fontSize: fsXs }}>
                {item.status}
              </Text>
            ) : null}
            {item.binary ? <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>binary</Text> : null}
            <View style={{ flex: 1 }} />
            <DiffStat additions={item.additions} deletions={item.deletions} theme={theme} />
          </Pressable>
          {item.status !== "deleted" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Open ${item.path}`}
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
    return (
      <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
        {tint ? (
          <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: tint, opacity: 0.13 }} />
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open file at this line"
          disabled={item.newNo === null}
          onPress={() => openFile(item.path, item.newNo)}
          style={{ flexDirection: "row", gap: 8, paddingRight: 8, paddingVertical: 1 }}
        >
          <Text style={gutter}>{item.oldNo ?? ""}</Text>
          <Text style={gutter}>{item.newNo ?? ""}</Text>
        </Pressable>
        <Text style={{ width: 12, color: tint ?? colors.foregroundMuted, fontSize: fsCode, fontFamily: MONO, paddingVertical: 1 }}>
          {item.kind === "add" ? "+" : item.kind === "del" ? "−" : " "}
        </Text>
        <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fsCode, fontFamily: MONO, paddingVertical: 1, paddingRight: pad }}>
          {item.text || " "}
        </Text>
      </View>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 10, rowGap: 4,
        paddingHorizontal: pad, paddingVertical: 8, borderBottomColor: colors.border, borderBottomWidth: 1 }}
      >
        <Text style={{ color: colors.foreground, fontSize: fsSm, fontWeight: "600" }}>{repoLabel(repo)}</Text>
        {state ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Icon name={state.pinned ? "Lock" : "GitBranch"} size={11} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>
              {state.branch ?? "detached"} · compared with {state.baseRef}
            </Text>
          </View>
        ) : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>{plural(files.length, "file")}</Text>
        <DiffStat additions={additions} deletions={deletions} theme={theme} />
        <View style={{ flex: 1 }} />
        {path ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => workspaceLayout.open({ panelId: REPO_DIFF_PANEL_ID, params: { repo } })}
            style={(s: HoverableState) => [
              { flexDirection: "row", alignItems: "center", gap: 4, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 3 },
              hover(s),
            ]}
          >
            <Icon name="Files" size={12} color={colors.accent} />
            <Text style={{ color: colors.accent, fontSize: fsXs, fontWeight: "500" }}>
              Show all{state ? ` ${state.files.length}` : ""} files
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh diff"
          onPress={() => void diffQuery.refetch()}
          style={(s: HoverableState) => [{ borderRadius: 4, padding: 4 }, hover(s)]}
        >
          <Icon name="RefreshCw" size={12} color={colors.foregroundMuted} />
        </Pressable>
      </View>
      {diffQuery.data?.truncated ? (
        <Text style={{ color: colors.statusWarning, fontSize: fsXs, paddingHorizontal: pad, paddingVertical: 5 }}>
          This diff is too large to show in full; the end is cut off.
        </Text>
      ) : null}
      {diffQuery.isLoading ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Loading />
        </View>
      ) : diffQuery.isError ? (
        <Text style={{ color: colors.statusDanger, fontSize: fsSm, padding: pad }}>
          Failed to load the diff: {diffQuery.error instanceof Error ? diffQuery.error.message : "Unknown error"}
        </Text>
      ) : rows.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: fsSm, padding: pad }}>
          No changes{path ? ` in ${path}` : ""}.
        </Text>
      ) : (
        <FlatList
          data={visible}
          renderItem={renderRow}
          keyExtractor={(_, index) => String(index)}
          initialNumToRender={80}
          maxToRenderPerBatch={120}
          windowSize={9}
          style={{ flex: 1 }}
        />
      )}
    </View>
  );
}
