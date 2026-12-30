import {
  type PluginWorkspacePanelProps,
  useRpc,
  useSettings,
  useSubscription,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, Loading, Markdown, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type ScratchFile,
  type ThreadReachability,
  createScratchFileRpc,
  getWorkspaceStreamRpc,
  streamsSettings,
  syncWorkspaceStreamRpc,
  watchWorkspaceStreamSub,
} from "../shared/contracts";

const BRIEF_COLLAPSED_HEIGHT = 172;
const BRIEF_LONG_LINE_THRESHOLD = 9;
const BRIEF_LONG_CHAR_THRESHOLD = 360;

type TreeDirNode = {
  kind: "dir";
  name: string;
  path: string;
  children: TreeNode[];
};

type TreeFileNode = {
  kind: "file";
  name: string;
  path: string;
  file: ScratchFile;
};

type TreeNode = TreeDirNode | TreeFileNode;

const CODE_EXTENSIONS: Record<string, true> = {
  ts: true,
  tsx: true,
  js: true,
  jsx: true,
  mjs: true,
  cjs: true,
  go: true,
  py: true,
  rs: true,
  c: true,
  cpp: true,
  h: true,
  java: true,
  rb: true,
  sql: true,
  json: true,
  yaml: true,
  yml: true,
  toml: true,
  xml: true,
  html: true,
  css: true,
  cue: true,
};

const SHELL_EXTENSIONS: Record<string, true> = {
  sh: true,
  bash: true,
  zsh: true,
  fish: true,
};

const IMAGE_EXTENSIONS: Record<string, true> = {
  png: true,
  jpg: true,
  jpeg: true,
  gif: true,
  webp: true,
  svg: true,
};

const TEXT_EXTENSIONS: Record<string, true> = {
  md: true,
  mdx: true,
  txt: true,
  log: true,
  csv: true,
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileIconName(name: string): "Terminal" | "FileCode" | "Image" | "FileText" | "File" {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "File";
  const ext = name.slice(dot + 1).toLowerCase();
  if (SHELL_EXTENSIONS[ext]) return "Terminal";
  if (CODE_EXTENSIONS[ext]) return "FileCode";
  if (IMAGE_EXTENSIONS[ext]) return "Image";
  if (TEXT_EXTENSIONS[ext]) return "FileText";
  return "File";
}

function reachabilityColor(
  reachability: ThreadReachability,
  colors: PluginWorkspacePanelProps["theme"]["colors"],
): string {
  if (reachability === "live") return colors.statusSuccess;
  if (reachability === "archived") return colors.foregroundMuted;
  return colors.statusWarning;
}

function sortTreeNodes(nodes: TreeNode[]): TreeNode[] {
  nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  for (const node of nodes) {
    if (node.kind === "dir") sortTreeNodes(node.children);
  }
  return nodes;
}

function buildScratchTree(files: ScratchFile[]): TreeNode[] {
  const root: TreeNode[] = [];
  const dirMap = new Map<string, TreeDirNode>();

  for (const file of files) {
    const parts = file.relPath.split("/").filter(Boolean);
    if (parts.length === 0) continue;

    let currentChildren = root;
    let currentPath = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      const segment = parts[i];
      currentPath = currentPath ? `${currentPath}/${segment}` : segment;
      let dirNode = dirMap.get(currentPath);
      if (!dirNode) {
        dirNode = { kind: "dir", name: segment, path: currentPath, children: [] };
        dirMap.set(currentPath, dirNode);
        currentChildren.push(dirNode);
      }
      currentChildren = dirNode.children;
    }

    const fileName = parts[parts.length - 1];
    currentChildren.push({
      kind: "file",
      name: fileName,
      path: file.relPath,
      file,
    });
  }

  return sortTreeNodes(root);
}

type FlatTreeRow =
  | { kind: "dir"; node: TreeDirNode; depth: number; collapsed: boolean }
  | { kind: "file"; node: TreeFileNode; depth: number };

function flattenTree(
  nodes: TreeNode[],
  collapsedDirs: Record<string, true>,
  depth = 0,
  out: FlatTreeRow[] = [],
): FlatTreeRow[] {
  for (const node of nodes) {
    if (node.kind === "dir") {
      const collapsed = Boolean(collapsedDirs[node.path]);
      out.push({ kind: "dir", node, depth, collapsed });
      if (!collapsed) {
        flattenTree(node.children, collapsedDirs, depth + 1, out);
      }
    } else {
      out.push({ kind: "file", node, depth });
    }
  }
  return out;
}

export function StreamPanel({ theme, layout, workspaceId, openScreen }: PluginWorkspacePanelProps) {
  const { colors } = theme;
  const toast = useToast();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const workspace = useWorkspace(workspaceId, (ws) => ({
    title: ws.title || ws.name,
    projectRootPath: ws.projectRootPath,
    projectDisplayName: ws.projectDisplayName,
  }));

  const settings = useSettings(streamsSettings);
  const getStream = useRpc(getWorkspaceStreamRpc);
  const createScratch = useRpc(createScratchFileRpc);
  const syncStream = useRpc(syncWorkspaceStreamRpc);

  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;

  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFileName, setNewFileName] = useState("");
  const [briefExpanded, setBriefExpanded] = useState(false);
  const [briefNaturalHeight, setBriefNaturalHeight] = useState(0);
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, true>>({});

  const query = useQuery({
    queryKey: ["streams", "workspace", workspaceId],
    queryFn: () => getStream({ workspaceId }),
  });

  useSubscription(watchWorkspaceStreamSub, { workspaceId }, () => {
    void query.refetch();
  });

  useEffect(() => {
    setNewFileOpen(false);
    setNewFileName("");
    setBriefExpanded(false);
    setBriefNaturalHeight(0);
    setCollapsedDirs({});
  }, [workspaceId]);

  const currentBriefText = query.data?.brief ?? "";
  useEffect(() => {
    setBriefNaturalHeight(0);
  }, [currentBriefText]);

  const createFileMutation = useMutation({
    mutationFn: async (filename: string) => {
      const targetWorkspaceId = workspaceId;
      const res = await createScratch({ workspaceId: targetWorkspaceId, filename });
      return { res, targetWorkspaceId };
    },
    onSuccess: ({ res, targetWorkspaceId }) => {
      if (workspaceIdRef.current !== targetWorkspaceId) return;
      setNewFileName("");
      setNewFileOpen(false);
      void query.refetch();
      workspaceLayout.open(
        { panelId: "paseo/file", params: { path: res.absPath } },
        { placement: { type: "beside" } },
      );
    },
    onError: (err) => {
      toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
    },
  });

  const syncMutation = useMutation({
    mutationFn: () => syncStream({ workspaceId }),
    onSuccess: (res) => {
      void query.refetch();
      toast.show(res.message, {
        variant: res.status === "blocked" || res.status === "error" ? "warning" : "success",
      });
    },
    onError: (err) => {
      toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
    },
  });

  const scratchFiles = query.data?.scratchFiles ?? [];
  const treeRows = useMemo(
    () => flattenTree(buildScratchTree(scratchFiles), collapsedDirs),
    [scratchFiles, collapsedDirs],
  );

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        backgroundColor: colors.surface0,
      },
      headerBar: {
        backgroundColor: colors.surface1,
        borderBottomColor: colors.border,
        borderBottomWidth: 1,
        paddingHorizontal: layout.compact ? 12 : 14,
        paddingVertical: 10,
        gap: 4,
      },
      headerTopRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      titleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 7,
        flex: 1,
        minWidth: 0,
      },
      streamNumber: {
        color: colors.accent,
        fontSize: 12,
        fontWeight: "700" as const,
        fontVariant: ["tabular-nums" as const],
      },
      streamTitle: {
        color: colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      metaLine: {
        color: colors.foregroundMuted,
        fontSize: 11,
      },
      scrollContent: {
        paddingBottom: 20,
      },
      section: {
        borderBottomColor: colors.border,
        borderBottomWidth: 1,
        paddingVertical: 10,
        paddingHorizontal: layout.compact ? 12 : 14,
        gap: 8,
      },
      treeSection: {
        borderBottomColor: colors.border,
        borderBottomWidth: 1,
        paddingVertical: 10,
        gap: 6,
      },
      treeHeaderPad: {
        paddingHorizontal: layout.compact ? 12 : 14,
      },
      sectionHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      sectionTitle: {
        color: colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600" as const,
        textTransform: "uppercase" as const,
        letterSpacing: 0.6,
      },
      ghostButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
      },
      ghostButtonText: {
        color: colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "500" as const,
      },
      iconButton: {
        padding: 4,
        borderRadius: 4,
      },
      briefCollapsed: {
        maxHeight: BRIEF_COLLAPSED_HEIGHT,
        overflow: "hidden" as const,
      },
      expandToggle: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        alignSelf: "flex-start" as const,
        paddingVertical: 2,
      },
      expandToggleText: {
        color: colors.accent,
        fontSize: 11,
        fontWeight: "500" as const,
      },
      treeRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        paddingVertical: 4,
        paddingRight: layout.compact ? 12 : 14,
        gap: 6,
      },
      treeLabel: {
        color: colors.foreground,
        fontSize: 13,
        flex: 1,
        minWidth: 0,
      },
      treeMeta: {
        color: colors.foregroundMuted,
        fontSize: 11,
        fontVariant: ["tabular-nums" as const],
      },
      listRow: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        justifyContent: "space-between" as const,
        paddingVertical: 5,
        paddingHorizontal: 6,
        marginHorizontal: -6,
        borderRadius: 5,
        gap: 8,
      },
      rowMain: {
        flex: 1,
        minWidth: 0,
        gap: 2,
      },
      rowTitle: {
        color: colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      rowSub: {
        color: colors.foregroundMuted,
        fontSize: 11,
        lineHeight: 15,
      },
      statusPill: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingTop: 2,
      },
      statusDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
      },
      statusText: {
        fontSize: 11,
        fontWeight: "500" as const,
      },
      muted: {
        color: colors.foregroundMuted,
        fontSize: 12,
      },
      inputRow: {
        flexDirection: "row" as const,
        gap: 6,
        alignItems: "center" as const,
      },
      input: {
        flex: 1,
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 5,
        paddingHorizontal: 8,
        paddingVertical: 5,
        color: colors.foreground,
        fontSize: 12,
      },
      createButton: {
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: 5,
        backgroundColor: colors.surface2,
      },
      createButtonText: {
        color: colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      primaryButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 6,
        backgroundColor: colors.accent,
      },
      primaryButtonText: {
        color: colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      warningBanner: {
        backgroundColor: colors.surface2,
        borderColor: colors.statusWarning,
        borderWidth: 1,
        borderRadius: 5,
        paddingHorizontal: 8,
        paddingVertical: 6,
        marginTop: 4,
      },
      warningText: {
        color: colors.statusWarning,
        fontSize: 11,
      },
      disabledWrap: {
        padding: layout.compact ? 12 : 14,
        gap: 10,
      },
    }),
    [colors, layout.compact],
  );

  const openFileBeside = (absPath: string) => {
    workspaceLayout.open(
      { panelId: "paseo/file", params: { path: absPath } },
      { placement: { type: "beside" } },
    );
  };

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs((prev) => {
      if (prev[dirPath]) {
        const next = { ...prev };
        delete next[dirPath];
        return next;
      }
      return { ...prev, [dirPath]: true };
    });
  };

  if (query.isLoading && !query.data) {
    return <Loading />;
  }

  if (query.isError || !query.data) {
    return (
      <View style={[styles.root, styles.disabledWrap]}>
        <Text style={{ color: colors.statusDanger }}>
          Failed to load stream: {query.error instanceof Error ? query.error.message : "Unknown error"}
        </Text>
      </View>
    );
  }

  const data = query.data;

  if (!data.enabled) {
    const targetRoot = data.projectRoot || workspace?.projectRootPath || null;
    const handleEnableProject = async () => {
      if (!targetRoot || settings.status !== "ready") return;
      const nextAllowed = Array.from(new Set([...settings.values.allowedProjects, targetRoot]));
      const ok = await settings.save(
        { ...settings.values, allowedProjects: nextAllowed },
        settings.revision,
      );
      if (ok) {
        toast.show(`Enabled Streams for ${data.projectName}`, { variant: "success" });
        void query.refetch();
      } else {
        toast.show(settings.saveError ?? "Failed to update settings", { variant: "error" });
      }
    };

    return (
      <ScrollView style={styles.root} contentContainerStyle={styles.disabledWrap}>
        <View style={styles.titleRow}>
          <Icon name="Layers" size={16} color={colors.foreground} />
          <Text style={styles.streamTitle}>Streams disabled for {data.projectName}</Text>
        </View>
        <Text style={styles.muted}>
          Streams is running in allowlist mode. Enable it for this project to bind workspaces,
          expose $STREAM_SCRATCH, and inject stream context into new agent tabs.
        </Text>
        {targetRoot && settings.status === "ready" ? (
          <Pressable
            accessibilityRole="button"
            style={styles.primaryButton}
            disabled={settings.saving}
            onPress={() => void handleEnableProject()}
          >
            <Icon name="Plus" size={14} color={colors.accentForeground} />
            <Text style={styles.primaryButtonText}>Enable for {data.projectName}</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    );
  }

  const otherStreams = data.siblingStreams.filter((s) => !data.stream || s.number !== data.stream.number);
  const briefTrimmed = data.brief.trim();
  const briefLines = briefTrimmed ? briefTrimmed.split(/\r?\n/).length : 0;
  const briefOverflows =
    briefLines > BRIEF_LONG_LINE_THRESHOLD ||
    briefTrimmed.length > BRIEF_LONG_CHAR_THRESHOLD ||
    briefNaturalHeight > BRIEF_COLLAPSED_HEIGHT + 8;

  return (
    <View style={styles.root}>
      {/* Sticky full-bleed stream header */}
      <View style={styles.headerBar}>
        <View style={styles.headerTopRow}>
          <View style={styles.titleRow}>
            <Text style={styles.streamNumber}>
              {data.stream ? `#${String(data.stream.number).padStart(3, "0")}` : "NEW"}
            </Text>
            <Text style={styles.streamTitle} numberOfLines={1}>
              {data.stream?.title || workspace?.title || "Workspace"}
            </Text>
          </View>
          {data.hasRemote ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Sync stream to git"
              style={({ pressed }) => [
                styles.iconButton,
                pressed ? { backgroundColor: colors.surface2 } : null,
              ]}
              disabled={syncMutation.isPending}
              onPress={() => syncMutation.mutate()}
            >
              <Icon
                name="RefreshCw"
                size={13}
                color={syncMutation.isPending ? colors.accent : colors.foregroundMuted}
              />
            </Pressable>
          ) : null}
        </View>

        <Text style={styles.metaLine} numberOfLines={1}>
          {data.projectName} · {data.hasRemote && data.gitBranch ? data.gitBranch : "local-only"}
        </Text>

        {!data.materialized ? (
          <Text style={styles.metaLine}>
            Materializes on first scratch file or thread checkpoint
          </Text>
        ) : null}

        {data.lastSyncWarning ? (
          <View style={styles.warningBanner}>
            <Text style={styles.warningText}>{data.lastSyncWarning}</Text>
          </View>
        ) : null}
      </View>

      <ScrollView style={styles.root} contentContainerStyle={styles.scrollContent}>
        {/* Brief */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>Brief</Text>
            {data.briefPath ? (
              <Pressable
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.ghostButton,
                  pressed ? { backgroundColor: colors.surface2 } : null,
                ]}
                onPress={() => openFileBeside(data.briefPath!)}
              >
                <Icon name="FileEdit" size={11} color={colors.foregroundMuted} />
                <Text style={styles.ghostButtonText}>Open</Text>
              </Pressable>
            ) : null}
          </View>

          {briefTrimmed ? (
            <>
              <View style={!briefExpanded && briefOverflows ? styles.briefCollapsed : undefined}>
                <View
                  onLayout={(e) => {
                    const h = e.nativeEvent.layout.height;
                    if (Math.abs(h - briefNaturalHeight) > 1) {
                      setBriefNaturalHeight(h);
                    }
                  }}
                >
                  <Markdown>{briefTrimmed}</Markdown>
                </View>
              </View>
              {briefOverflows ? (
                <Pressable
                  accessibilityRole="button"
                  style={styles.expandToggle}
                  onPress={() => setBriefExpanded((v) => !v)}
                >
                  <Icon
                    name={briefExpanded ? "ChevronUp" : "ChevronDown"}
                    size={12}
                    color={colors.accent}
                  />
                  <Text style={styles.expandToggleText}>
                    {briefExpanded ? "Show less" : "Show full brief"}
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : (
            <Text style={styles.muted}>No stream brief yet.</Text>
          )}
        </View>

        {/* Scratch File Tree */}
        <View style={styles.treeSection}>
          <View style={[styles.sectionHeader, styles.treeHeaderPad]}>
            <Text style={styles.sectionTitle}>Scratch ({data.scratchFiles.length})</Text>
            <Pressable
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.ghostButton,
                pressed ? { backgroundColor: colors.surface2 } : null,
              ]}
              onPress={() => setNewFileOpen((v) => !v)}
            >
              <Icon name="FilePlus" size={11} color={colors.foregroundMuted} />
              <Text style={styles.ghostButtonText}>New file</Text>
            </Pressable>
          </View>

          {newFileOpen ? (
            <View style={[styles.inputRow, styles.treeHeaderPad]}>
              <TextInput
                style={styles.input}
                placeholder="DESIGN.md or scripts/do.sh"
                placeholderTextColor={colors.foregroundMuted}
                value={newFileName}
                onChangeText={setNewFileName}
                onSubmitEditing={() => {
                  if (newFileName.trim()) createFileMutation.mutate(newFileName.trim());
                }}
              />
              <Pressable
                accessibilityRole="button"
                style={styles.createButton}
                disabled={!newFileName.trim() || createFileMutation.isPending}
                onPress={() => {
                  if (newFileName.trim()) createFileMutation.mutate(newFileName.trim());
                }}
              >
                <Text style={styles.createButtonText}>Add</Text>
              </Pressable>
            </View>
          ) : null}

          {treeRows.length === 0 ? (
            <Text style={[styles.muted, styles.treeHeaderPad]}>
              Empty — agents write working files to $STREAM_SCRATCH.
            </Text>
          ) : (
            <View>
              {treeRows.map((row) => {
                const basePad = layout.compact ? 12 : 14;
                const indent = basePad + row.depth * 14;
                if (row.kind === "dir") {
                  return (
                    <Pressable
                      key={`dir:${row.node.path}`}
                      accessibilityRole="button"
                      style={({ pressed }) => [
                        styles.treeRow,
                        { paddingLeft: indent },
                        pressed ? { backgroundColor: colors.surface2 } : null,
                      ]}
                      onPress={() => toggleDir(row.node.path)}
                    >
                      <Icon
                        name={row.collapsed ? "ChevronRight" : "ChevronDown"}
                        size={12}
                        color={colors.foregroundMuted}
                      />
                      <Icon
                        name={row.collapsed ? "Folder" : "FolderOpen"}
                        size={14}
                        color={colors.foregroundMuted}
                      />
                      <Text style={styles.treeLabel} numberOfLines={1}>
                        {row.node.name}
                      </Text>
                    </Pressable>
                  );
                }

                const { file } = row.node;
                return (
                  <Pressable
                    key={`file:${file.absPath}`}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.treeRow,
                      { paddingLeft: indent + 16 },
                      pressed ? { backgroundColor: colors.surface2 } : null,
                    ]}
                    onPress={() => openFileBeside(file.absPath)}
                  >
                    <Icon
                      name={fileIconName(row.node.name)}
                      size={14}
                      color={colors.foregroundMuted}
                    />
                    <Text style={styles.treeLabel} numberOfLines={1}>
                      {row.node.name}
                    </Text>
                    <Text style={styles.treeMeta}>
                      {file.localOnly ? `local · ${formatBytes(file.size)}` : formatBytes(file.size)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>

        {/* Threads */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Threads ({data.threads.length})</Text>
          {data.threads.length === 0 ? (
            <Text style={styles.muted}>No thread checkpoints recorded yet.</Text>
          ) : (
            <View style={{ gap: 2 }}>
              {data.threads.map((thread) => {
                const statusColor = reachabilityColor(thread.reachability, colors);
                return (
                  <Pressable
                    key={thread.filePath}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.listRow,
                      pressed ? { backgroundColor: colors.surface2 } : null,
                    ]}
                    onPress={() => openFileBeside(thread.filePath)}
                  >
                    <View style={styles.rowMain}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        t{String(thread.number).padStart(2, "0")} · {thread.title}
                      </Text>
                      {thread.summary ? (
                        <Text style={styles.rowSub} numberOfLines={2}>
                          {thread.summary}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.statusPill}>
                      <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
                      <Text style={[styles.statusText, { color: statusColor }]}>
                        {thread.reachability}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>

        {/* Other Streams */}
        {otherStreams.length > 0 ? (
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionTitle}>Project Streams ({otherStreams.length})</Text>
              <Pressable
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.ghostButton,
                  pressed ? { backgroundColor: colors.surface2 } : null,
                ]}
                onPress={() => openScreen({ screenId: "streams" })}
              >
                <Text style={styles.ghostButtonText}>Browse all</Text>
              </Pressable>
            </View>
            <View style={{ gap: 2 }}>
              {otherStreams.slice(0, 6).map((s) => (
                <Pressable
                  key={s.number}
                  accessibilityRole="button"
                  style={({ pressed }) => [
                    styles.listRow,
                    pressed ? { backgroundColor: colors.surface2 } : null,
                  ]}
                  onPress={() =>
                    openScreen({
                      screenId: "streams",
                      params: {
                        projectKey: data.projectKey ?? "",
                        streamNumber: String(s.number),
                      },
                    })
                  }
                >
                  <View style={styles.rowMain}>
                    <Text style={styles.rowTitle} numberOfLines={1}>
                      #{String(s.number).padStart(3, "0")} · {s.title}
                    </Text>
                    {s.briefExcerpt ? (
                      <Text style={styles.rowSub} numberOfLines={1}>
                        {s.briefExcerpt}
                      </Text>
                    ) : null}
                  </View>
                  <Text style={styles.treeMeta}>{s.status}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}
