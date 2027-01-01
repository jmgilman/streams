import {
  type PluginWorkspacePanelProps,
  useRpc,
  useSettings,
  useSubscription,
  useTabState,
  useWorkspace,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, Loading, Markdown, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, type PressableStateCallbackType, Text, View } from "react-native";
import { z } from "zod";
import {
  type ScratchFile,
  type StreamResolution,
  type ThreadReachability,
  createScratchFileRpc,
  getWorkspaceStreamRpc,
  initStreamBriefRpc,
  setStreamResolutionRpc,
  streamsSettings,
  syncWorkspaceStreamRpc,
  watchWorkspaceStreamSub,
} from "../shared/contracts";
import { ReposSection } from "./repos-panel";
import {
  ResolutionDrawer,
  ResolutionTriggerPill,
  StreamOutcomeBadge,
} from "./resolution-picker";
import { SectionHeader } from "./section-header";

type HoverableState = PressableStateCallbackType & { hovered?: boolean };

/** Which sections are open; saved with the tab, so each workspace keeps its own. */
const SectionsSchema = z.object({
  repos: z.boolean(),
  brief: z.boolean(),
  scratch: z.boolean(),
  threads: z.boolean(),
  streams: z.boolean(),
});
type Sections = z.infer<typeof SectionsSchema>;
const DEFAULT_SECTIONS: Sections = { repos: true, brief: false, scratch: false, threads: true, streams: false };
const TREE_INDENT_PER_LEVEL = 12;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function reachabilityColor(
  r: ThreadReachability,
  colors: PluginWorkspacePanelProps["theme"]["colors"],
): string {
  if (r === "live") return colors.statusSuccess;
  if (r === "archived") return colors.foregroundMuted;
  return colors.accent;
}

function fileIconName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".txt") || lower.endsWith(".log")) {
    return "FileText";
  }
  if (lower.endsWith(".sh") || lower.endsWith(".bash") || lower.endsWith(".zsh")) {
    return "Terminal";
  }
  if (
    lower.endsWith(".ts") ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".js") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".json") ||
    lower.endsWith(".yaml") ||
    lower.endsWith(".yml") ||
    lower.endsWith(".toml") ||
    lower.endsWith(".py") ||
    lower.endsWith(".go") ||
    lower.endsWith(".rs") ||
    lower.endsWith(".sql")
  ) {
    return "FileCode";
  }
  if (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".webp") ||
    lower.endsWith(".svg")
  ) {
    return "Image";
  }
  return "File";
}

interface TreeDirNode {
  kind: "dir";
  name: string;
  path: string;
  children: TreeNode[];
}

interface TreeFileNode {
  kind: "file";
  name: string;
  path: string;
  file: ScratchFile;
}

type TreeNode = TreeDirNode | TreeFileNode;

function buildScratchTree(files: readonly ScratchFile[]): TreeNode[] {
  const root: TreeDirNode = { kind: "dir", name: "", path: "", children: [] };

  for (const file of files) {
    const parts = file.relPath.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let current = root;
    let accPath = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      accPath = accPath ? `${accPath}/${seg}` : seg;
      let dir = current.children.find(
        (c): c is TreeDirNode => c.kind === "dir" && c.name === seg,
      );
      if (!dir) {
        dir = { kind: "dir", name: seg, path: accPath, children: [] };
        current.children.push(dir);
      }
      current = dir;
    }
    const leafName = parts[parts.length - 1];
    current.children.push({
      kind: "file",
      name: leafName,
      path: file.relPath,
      file,
    });
  }

  const sortNodes = (nodes: TreeNode[]): TreeNode[] => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });
    for (const node of nodes) {
      if (node.kind === "dir") sortNodes(node.children);
    }
    return nodes;
  };

  return sortNodes(root.children);
}

type FlatTreeRow =
  | { kind: "dir"; depth: number; node: TreeDirNode; collapsed: boolean }
  | { kind: "file"; depth: number; node: TreeFileNode };

function flattenTree(
  nodes: readonly TreeNode[],
  collapsedDirs: Record<string, true>,
  depth = 0,
): FlatTreeRow[] {
  const rows: FlatTreeRow[] = [];
  for (const node of nodes) {
    if (node.kind === "dir") {
      const collapsed = Boolean(collapsedDirs[node.path]);
      rows.push({ kind: "dir", depth, node, collapsed });
      if (!collapsed) {
        rows.push(...flattenTree(node.children, collapsedDirs, depth + 1));
      }
    } else {
      rows.push({ kind: "file", depth, node });
    }
  }
  return rows;
}

function matchesProjectRoot(entry: string, rootPath: string): boolean {
  const normEntry = entry.replace(/\/+$/, "");
  const normRoot = rootPath.replace(/\/+$/, "");
  if (normEntry === normRoot) return true;
  if (normEntry.startsWith("~/")) {
    return normRoot.endsWith(normEntry.slice(1));
  }
  return false;
}

function findBlockedScratchFile(
  warning: string | null,
  scratchFiles: readonly ScratchFile[],
): ScratchFile | null {
  if (!warning) return null;
  const byRelPath = scratchFiles.find((file) => warning.includes(file.relPath));
  if (byRelPath) return byRelPath;
  return scratchFiles.find((file) => warning.includes(file.name)) ?? null;
}

export function StreamPanel({
  workspaceId,
  navigation,
  theme,
  layout,
  tab,
  openScreen,
}: PluginWorkspacePanelProps) {
  const { colors } = theme;
  const fsXs = Math.max(10, (theme.fontSize?.sm ?? 12) - 1);
  const fsSm = theme.fontSize?.sm ?? 12;
  const fsBase = theme.fontSize?.base ?? 13;

  const toast = useToast();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const workspace = useWorkspace(workspaceId, (w) => ({
    title: w.title || w.name,
    projectDisplayName: w.projectDisplayName,
    projectRootPath: w.projectRootPath,
  }));
  const settings = useSettings(streamsSettings);

  const getStream = useRpc(getWorkspaceStreamRpc);
  const createScratch = useRpc(createScratchFileRpc);
  const initBrief = useRpc(initStreamBriefRpc);
  const setResolution = useRpc(setStreamResolutionRpc);
  const syncStream = useRpc(syncWorkspaceStreamRpc);

  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;

  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFileName, setNewFileName] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, true>>({});
  const [resolutionOpen, setResolutionOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [sections, setSections] = useTabState(tab, SectionsSchema, DEFAULT_SECTIONS);
  const toggleSection = (id: keyof Sections) => setSections({ ...sections, [id]: !sections[id] });
  const openNewFile = () => {
    setNewFileOpen(true);
    if (!sections.scratch) setSections({ ...sections, scratch: true });
  };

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
    setCollapsedDirs({});
    setResolutionOpen(false);
    setProjectMenuOpen(false);
  }, [workspaceId]);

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

  const initBriefMutation = useMutation({
    mutationFn: async () => {
      const targetWorkspaceId = workspaceId;
      const res = await initBrief({ workspaceId: targetWorkspaceId });
      return { res, targetWorkspaceId };
    },
    onSuccess: ({ res, targetWorkspaceId }) => {
      if (workspaceIdRef.current !== targetWorkspaceId) return;
      void query.refetch();
      workspaceLayout.open(
        { panelId: "paseo/file", params: { path: res.briefPath } },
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

  const resolutionMutation = useMutation({
    mutationFn: async (next: {
      projectKey: string;
      streamNumber: number;
      resolution: StreamResolution | null;
      supersededBy?: number | null;
    }) => setResolution(next),
    onSuccess: () => {
      setResolutionOpen(false);
      void query.refetch();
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
        fontSize: fsSm,
        fontWeight: "700" as const,
        fontVariant: ["tabular-nums" as const],
        flexShrink: 0,
      },
      streamTitle: {
        color: colors.foreground,
        fontSize: fsBase,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      metaRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        minWidth: 0,
      },
      metaLine: {
        color: colors.foregroundMuted,
        fontSize: fsXs,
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
        gap: 4,
      },
      treeHeaderPad: {
        paddingHorizontal: layout.compact ? 12 : 14,
      },
      ghostButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 6,
        paddingVertical: 3,
        borderRadius: 4,
      },
      ghostButtonText: {
        color: colors.foregroundMuted,
        fontSize: fsXs,
        fontWeight: "500" as const,
      },
      iconButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 5,
        paddingVertical: 4,
        borderRadius: 4,
      },
      expandToggle: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        alignSelf: "flex-start" as const,
        paddingHorizontal: 4,
        paddingVertical: 2,
        marginHorizontal: -4,
        borderRadius: 4,
      },
      expandToggleText: {
        color: colors.accent,
        fontSize: fsXs,
        fontWeight: "500" as const,
      },
      treeRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        paddingVertical: 6,
        paddingRight: layout.compact ? 12 : 14,
        gap: 8,
      },
      treeLabel: {
        color: colors.foreground,
        fontSize: fsBase,
        flex: 1,
        minWidth: 0,
      },
      treeMetaWrap: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        flexShrink: 0,
      },
      treeMeta: {
        color: colors.foregroundMuted,
        fontSize: fsXs,
        fontVariant: ["tabular-nums" as const],
      },
      listRow: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        justifyContent: "space-between" as const,
        paddingVertical: 6,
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
        fontSize: fsSm,
        fontWeight: "500" as const,
      },
      rowSub: {
        color: colors.foregroundMuted,
        fontSize: fsXs,
        lineHeight: 15,
      },
      threadRight: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flexShrink: 0,
      },
      statusPill: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        flexShrink: 0,
      },
      statusDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
      },
      statusText: {
        fontSize: fsXs,
        fontWeight: "500" as const,
      },
      muted: {
        color: colors.foregroundMuted,
        fontSize: fsSm,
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
        fontSize: fsSm,
      },
      createButton: {
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: 5,
        backgroundColor: colors.surface2,
      },
      createButtonText: {
        color: colors.foreground,
        fontSize: fsSm,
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
        fontSize: fsBase,
        fontWeight: "600" as const,
      },
      secondaryButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 9,
        paddingVertical: 6,
        borderRadius: 5,
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
      },
      secondaryButtonText: {
        color: colors.foreground,
        fontSize: fsSm,
        fontWeight: "500" as const,
      },
      onboardingCard: {
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 6,
        padding: 10,
        gap: 8,
      },
      actionRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      warningBanner: {
        backgroundColor: colors.surface2,
        borderColor: colors.statusWarning,
        borderWidth: 1,
        borderRadius: 5,
        paddingHorizontal: 8,
        paddingVertical: 6,
        marginTop: 4,
        gap: 6,
      },
      warningRow: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 6,
      },
      warningText: {
        color: colors.statusWarning,
        fontSize: fsXs,
        flex: 1,
      },
      disabledWrap: {
        padding: layout.compact ? 12 : 14,
        gap: 10,
      },
    }),
    [colors, layout.compact, fsXs, fsSm, fsBase],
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

  const closeNewFileInput = () => {
    setNewFileOpen(false);
    setNewFileName("");
  };

  if (query.isLoading && !query.data) {
    return <Loading />;
  }

  if (query.isError || !query.data) {
    return (
      <View style={[styles.root, styles.disabledWrap]}>
        <Text style={{ color: colors.statusDanger, fontSize: fsSm }}>
          Failed to load stream:{" "}
          {query.error instanceof Error ? query.error.message : "Unknown error"}
        </Text>
        <Pressable
          accessibilityRole="button"
          style={({ hovered, pressed }: HoverableState) => [
            styles.secondaryButton,
            { alignSelf: "flex-start" },
            hovered || pressed ? { backgroundColor: colors.surface2 } : null,
          ]}
          onPress={() => void query.refetch()}
        >
          <Icon name="RefreshCw" size={12} color={colors.foreground} />
          <Text style={styles.secondaryButtonText}>Retry</Text>
        </Pressable>
      </View>
    );
  }

  const data = query.data;
  const targetRoot = data.projectRoot || workspace?.projectRootPath || null;
  const isComposeEnabled =
    targetRoot !== null &&
    settings.status === "ready" &&
    settings.values.composeProjects.some((p) => matchesProjectRoot(p, targetRoot));

  const handleSetProjectEnabled = async (enabled: boolean) => {
    if (!targetRoot || settings.status !== "ready") return;
    const { values } = settings;
    const nextValues =
      values.scopeMode === "all"
        ? {
            ...values,
            excludedProjects: enabled
              ? values.excludedProjects.filter((p) => !matchesProjectRoot(p, targetRoot))
              : [...values.excludedProjects.filter((p) => !matchesProjectRoot(p, targetRoot)), targetRoot],
          }
        : {
            ...values,
            allowedProjects: enabled
              ? [...values.allowedProjects.filter((p) => !matchesProjectRoot(p, targetRoot)), targetRoot]
              : values.allowedProjects.filter((p) => !matchesProjectRoot(p, targetRoot)),
          };
    const ok = await settings.save(nextValues, settings.revision);
    if (ok) {
      setProjectMenuOpen(false);
      toast.show(
        `${enabled ? "Enabled" : "Disabled"} Workstreams for ${data.projectName}`,
        { variant: "success" },
      );
      void query.refetch();
    } else {
      toast.show(settings.saveError ?? "Failed to update settings", { variant: "error" });
    }
  };

  const handleToggleCompose = async () => {
    if (!targetRoot || settings.status !== "ready") return;
    const { values } = settings;
    const nextCompose = isComposeEnabled
      ? values.composeProjects.filter((p) => !matchesProjectRoot(p, targetRoot))
      : [...values.composeProjects.filter((p) => !matchesProjectRoot(p, targetRoot)), targetRoot];
    const ok = await settings.save(
      { ...values, composeProjects: nextCompose },
      settings.revision,
    );
    if (ok) {
      toast.show(
        `${isComposeEnabled ? "Disabled" : "Enabled"} multi-repo workspaces for ${data.projectName}`,
        { variant: "success" },
      );
    } else {
      toast.show(settings.saveError ?? "Failed to update settings", { variant: "error" });
    }
  };

  if (!data.enabled) {
    const autoEnableOn = settings.status === "ready" && settings.values.scopeMode === "all";
    return (
      <ScrollView style={styles.root} contentContainerStyle={styles.disabledWrap}>
        <View style={styles.titleRow}>
          <Icon name="Layers" size={16} color={colors.foreground} />
          <Text style={styles.streamTitle}>Workstreams disabled for {data.projectName}</Text>
        </View>
        <Text style={styles.muted}>
          {autoEnableOn
            ? "Workstreams was disabled for this project. Re-enable it to bind workspaces, expose $STREAM_SCRATCH, and inject stream context into new agent tabs."
            : "Auto-enable is off. Enable Workstreams for this project to bind workspaces, expose $STREAM_SCRATCH, and inject stream context into new agent tabs."}
        </Text>
        <View style={styles.actionRow}>
          {targetRoot && settings.status === "ready" ? (
            <Pressable
              accessibilityRole="button"
              style={({ hovered, pressed }: HoverableState) => [
                styles.primaryButton,
                hovered || pressed ? { opacity: 0.9 } : null,
                settings.saving ? { opacity: 0.6 } : null,
              ]}
              disabled={settings.saving}
              onPress={() => void handleSetProjectEnabled(true)}
            >
              <Icon name="Plus" size={14} color={colors.accentForeground} />
              <Text style={styles.primaryButtonText}>Enable for {data.projectName}</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open Workstreams settings"
            style={({ hovered, pressed }: HoverableState) => [
              styles.secondaryButton,
              hovered || pressed ? { backgroundColor: colors.surface2 } : null,
            ]}
            onPress={() => openScreen({ screenId: "settings" })}
          >
            <Icon name="Settings" size={12} color={colors.foreground} />
            <Text style={styles.secondaryButtonText}>Settings</Text>
          </Pressable>
        </View>
        {!targetRoot ? (
          <Text style={styles.muted}>
            This workspace has no project directory on disk, so Workstreams cannot be enabled for it.
          </Text>
        ) : null}
      </ScrollView>
    );
  }

  const otherStreams = data.siblingStreams.filter((s) => !data.stream || s.number !== data.stream.number);
  const briefTrimmed = data.brief.trim();
  const blockedFile = findBlockedScratchFile(data.lastSyncWarning, data.scratchFiles);
  const canSubmitNewFile = newFileName.trim().length > 0 && !createFileMutation.isPending;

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
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
            {data.hasRemote ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  syncMutation.isPending ? "Syncing stream to git" : "Sync stream to git"
                }
                accessibilityState={{ busy: syncMutation.isPending, disabled: syncMutation.isPending }}
                style={({ hovered, pressed }: HoverableState) => [
                  styles.iconButton,
                  hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                  syncMutation.isPending ? { opacity: 0.7 } : null,
                ]}
                disabled={syncMutation.isPending}
                onPress={() => syncMutation.mutate()}
              >
                <Icon
                  name="RefreshCw"
                  size={13}
                  color={syncMutation.isPending ? colors.accent : colors.foregroundMuted}
                />
                {syncMutation.isPending ? (
                  <Text style={[styles.ghostButtonText, { color: colors.accent }]}>Syncing...</Text>
                ) : null}
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Project and Workstreams settings"
              accessibilityState={{ expanded: projectMenuOpen }}
              style={({ hovered, pressed }: HoverableState) => [
                styles.iconButton,
                projectMenuOpen || hovered || pressed ? { backgroundColor: colors.surface2 } : null,
              ]}
              onPress={() => {
                setProjectMenuOpen((v) => !v);
                setResolutionOpen(false);
              }}
            >
              <Icon
                name="Settings"
                size={13}
                color={projectMenuOpen ? colors.foreground : colors.foregroundMuted}
              />
            </Pressable>
          </View>
        </View>
        <View style={[styles.metaRow, { justifyContent: "space-between", gap: 6 }]}>
          <View style={[styles.metaRow, { flex: 1 }]}>
            <Text style={[styles.metaLine, { flexShrink: 1 }]} numberOfLines={1}>
              {data.projectName}
            </Text>
            <Text style={styles.metaLine}>·</Text>
            <Text style={[styles.metaLine, { flexShrink: 0 }]} numberOfLines={1}>
              {data.gitBranch ?? "local-only"}
            </Text>
          </View>
          {data.materialized && data.stream && data.projectKey ? (
            <ResolutionTriggerPill
              status={data.stream.status}
              resolution={data.stream.resolution}
              supersededBy={data.stream.supersededBy}
              open={resolutionOpen}
              pending={resolutionMutation.isPending}
              compact
              colors={colors}
              fontSize={fsXs}
              onPress={() => {
                setResolutionOpen((v) => !v);
                setProjectMenuOpen(false);
              }}
            />
          ) : null}
        </View>
        {projectMenuOpen ? (
          <View
            style={{
              backgroundColor: colors.surface0,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 4,
              marginTop: 4,
            }}
          >
            {targetRoot && settings.status === "ready" ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ checked: isComposeEnabled, disabled: settings.saving }}
                  disabled={settings.saving}
                  style={({ hovered, pressed }: HoverableState) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    borderRadius: 5,
                    backgroundColor: hovered || pressed ? colors.surface2 : "transparent",
                    opacity: settings.saving ? 0.6 : 1,
                  })}
                  onPress={() => void handleToggleCompose()}
                >
                  <Icon
                    name="GitFork"
                    size={13}
                    color={isComposeEnabled ? colors.accent : colors.foregroundMuted}
                  />
                  <Text style={{ color: colors.foreground, fontSize: fsSm, flex: 1 }} numberOfLines={1}>
                    Multi-repo workspaces
                  </Text>
                  <Text
                    style={{
                      color: isComposeEnabled ? colors.accent : colors.foregroundMuted,
                      fontSize: fsXs,
                    }}
                  >
                    {isComposeEnabled ? "On" : "Off"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: settings.saving }}
                  disabled={settings.saving}
                  style={({ hovered, pressed }: HoverableState) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    borderRadius: 5,
                    backgroundColor: hovered || pressed ? colors.surface2 : "transparent",
                    opacity: settings.saving ? 0.6 : 1,
                  })}
                  onPress={() => void handleSetProjectEnabled(false)}
                >
                  <Icon name="Ban" size={13} color={colors.foregroundMuted} />
                  <Text style={{ color: colors.foreground, fontSize: fsSm, flex: 1 }} numberOfLines={1}>
                    Disable for {data.projectName}
                  </Text>
                </Pressable>
                <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 3 }} />
              </>
            ) : null}
            <Pressable
              accessibilityRole="button"
              style={({ hovered, pressed }: HoverableState) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 8,
                paddingVertical: 6,
                borderRadius: 5,
                backgroundColor: hovered || pressed ? colors.surface2 : "transparent",
              })}
              onPress={() => {
                setProjectMenuOpen(false);
                openScreen({ screenId: "settings" });
              }}
            >
              <Icon name="Settings" size={13} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foreground, fontSize: fsSm, flex: 1 }} numberOfLines={1}>
                All Settings…
              </Text>
              <Icon name="ChevronRight" size={12} color={colors.foregroundMuted} />
            </Pressable>
          </View>
        ) : null}
        {resolutionOpen && data.materialized && data.stream && data.projectKey ? (
          <ResolutionDrawer
            streamNumber={data.stream.number}
            status={data.stream.status}
            resolution={data.stream.resolution}
            supersededBy={data.stream.supersededBy}
            siblingStreams={otherStreams}
            pending={resolutionMutation.isPending}
            colors={colors}
            fsXs={fsXs}
            fsSm={fsSm}
            onSave={(next) =>
              resolutionMutation.mutate({
                projectKey: data.projectKey!,
                streamNumber: data.stream!.number,
                resolution: next.resolution,
                supersededBy: next.supersededBy,
              })
            }
            onClose={() => setResolutionOpen(false)}
          />
        ) : null}
        {data.lastSyncWarning ? (
          <View style={styles.warningBanner}>
            <View style={styles.warningRow}>
              <Icon name="AlertTriangle" size={13} color={colors.statusWarning} />
              <Text style={styles.warningText}>{data.lastSyncWarning}</Text>
            </View>
            <View style={styles.actionRow}>
              {blockedFile ? (
                <Pressable
                  accessibilityRole="button"
                  style={({ hovered, pressed }: HoverableState) => [
                    styles.ghostButton,
                    hovered || pressed ? { backgroundColor: colors.surface1 } : null,
                  ]}
                  onPress={() => openFileBeside(blockedFile.absPath)}
                >
                  <Icon name="FileEdit" size={11} color={colors.foreground} />
                  <Text style={[styles.ghostButtonText, { color: colors.foreground }]}>
                    Open {blockedFile.name}
                  </Text>
                </Pressable>
              ) : null}
              {data.hasRemote ? (
                <Pressable
                  accessibilityRole="button"
                  style={({ hovered, pressed }: HoverableState) => [
                    styles.ghostButton,
                    hovered || pressed ? { backgroundColor: colors.surface1 } : null,
                  ]}
                  disabled={syncMutation.isPending}
                  onPress={() => syncMutation.mutate()}
                >
                  <Icon name="RefreshCw" size={11} color={colors.foreground} />
                  <Text style={[styles.ghostButtonText, { color: colors.foreground }]}>Retry</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}
      </View>

      <ScrollView style={styles.root} contentContainerStyle={styles.scrollContent}>
        <ReposSection
          workspaceId={workspaceId}
          theme={theme}
          layout={layout}
          open={sections.repos}
          onToggle={() => toggleSection("repos")}
        />

        {/* Unmaterialized stream onboarding */}
        {!data.materialized ? (
          <View style={styles.section}>
            <View style={styles.onboardingCard}>
              <Text style={styles.rowTitle}>Stream pending first artifact</Text>
              <Text style={styles.muted}>
                Streams materialize automatically when an agent checkpoints, updates the brief, or
                writes a file into $STREAM_SCRATCH.
              </Text>
              <View style={styles.actionRow}>
                <Pressable
                  accessibilityRole="button"
                  style={({ hovered, pressed }: HoverableState) => [
                    styles.secondaryButton,
                    hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                    initBriefMutation.isPending ? { opacity: 0.6 } : null,
                  ]}
                  disabled={initBriefMutation.isPending}
                  onPress={() => initBriefMutation.mutate()}
                >
                  <Icon name="FileEdit" size={12} color={colors.foreground} />
                  <Text style={styles.secondaryButtonText}>
                    {initBriefMutation.isPending ? "Creating..." : "Create brief"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={({ hovered, pressed }: HoverableState) => [
                    styles.secondaryButton,
                    hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                  ]}
                  onPress={openNewFile}
                >
                  <Icon name="FilePlus" size={12} color={colors.foreground} />
                  <Text style={styles.secondaryButtonText}>New scratch file</Text>
                </Pressable>
              </View>
            </View>
          </View>
        ) : (
          /* Brief */
          <View style={styles.section}>
            <SectionHeader
              title="Brief"
              open={sections.brief}
              onToggle={() => toggleSection("brief")}
              theme={theme}
              action={
                data.briefPath ? (
                  <Pressable
                    accessibilityRole="button"
                    style={({ hovered, pressed }: HoverableState) => [
                      styles.ghostButton,
                      hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                    ]}
                    onPress={() => openFileBeside(data.briefPath!)}
                  >
                    <Icon name="FileEdit" size={11} color={colors.foregroundMuted} />
                    <Text style={styles.ghostButtonText}>Open</Text>
                  </Pressable>
                ) : null
              }
            />
            {!sections.brief ? null : briefTrimmed ? (
              <Markdown>{briefTrimmed}</Markdown>
            ) : (
              <Text style={styles.muted}>No stream brief yet.</Text>
            )}
          </View>
        )}

        {/* Scratch File Tree */}
        <View style={styles.treeSection}>
          <SectionHeader
            title={`Scratch (${data.scratchFiles.length})`}
            open={sections.scratch}
            onToggle={() => toggleSection("scratch")}
            theme={theme}
            pad={layout.compact ? 12 : 14}
            action={
              <Pressable
                accessibilityRole="button"
                style={({ hovered, pressed }: HoverableState) => [
                  styles.ghostButton,
                  hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                ]}
                onPress={() => {
                  if (newFileOpen) {
                    closeNewFileInput();
                  } else {
                    openNewFile();
                  }
                }}
              >
                <Icon
                  name={newFileOpen ? "X" : "FilePlus"}
                  size={11}
                  color={colors.foregroundMuted}
                />
                <Text style={styles.ghostButtonText}>{newFileOpen ? "Cancel" : "New file"}</Text>
              </Pressable>
            }
          />

          {sections.scratch && newFileOpen ? (
            <View style={[styles.inputRow, styles.treeHeaderPad]}>
              <TextInput
                style={styles.input}
                placeholder="DESIGN.md or scripts/do.sh"
                placeholderTextColor={colors.foregroundMuted}
                value={newFileName}
                onChangeText={setNewFileName}
                autoFocus
                autoCapitalize="none"
                autoCorrect={false}
                onKeyPress={(e) => {
                  if (e.nativeEvent.key === "Escape") {
                    closeNewFileInput();
                  }
                }}
                onSubmitEditing={() => {
                  if (canSubmitNewFile) createFileMutation.mutate(newFileName.trim());
                }}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityState={{
                  disabled: !canSubmitNewFile,
                  busy: createFileMutation.isPending,
                }}
                style={({ hovered, pressed }: HoverableState) => [
                  styles.createButton,
                  !canSubmitNewFile ? { opacity: 0.45 } : null,
                  canSubmitNewFile && (hovered || pressed)
                    ? { backgroundColor: colors.accent }
                    : null,
                ]}
                disabled={!canSubmitNewFile}
                onPress={() => {
                  if (canSubmitNewFile) createFileMutation.mutate(newFileName.trim());
                }}
              >
                {({ hovered, pressed }: HoverableState) => (
                  <Text
                    style={[
                      styles.createButtonText,
                      canSubmitNewFile && (hovered || pressed)
                        ? { color: colors.accentForeground }
                        : null,
                    ]}
                  >
                    {createFileMutation.isPending ? "Adding..." : "Add"}
                  </Text>
                )}
              </Pressable>
            </View>
          ) : null}

          {!sections.scratch ? null : treeRows.length === 0 ? (
            <Text style={[styles.muted, styles.treeHeaderPad]}>
              Empty — agents write working files to $STREAM_SCRATCH.
            </Text>
          ) : (
            <View>
              {treeRows.map((row) => {
                const basePad = layout.compact ? 12 : 14;
                const indent = basePad + row.depth * TREE_INDENT_PER_LEVEL;
                if (row.kind === "dir") {
                  return (
                    <Pressable
                      key={`dir:${row.node.path}`}
                      accessibilityRole="button"
                      accessibilityState={{ expanded: !row.collapsed }}
                      style={({ hovered, pressed }: HoverableState) => [
                        styles.treeRow,
                        { paddingLeft: indent },
                        hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                      ]}
                      onPress={() => toggleDir(row.node.path)}
                    >
                      {({ hovered }: HoverableState) => (
                        <>
                          <Icon
                            name={row.collapsed ? "ChevronRight" : "ChevronDown"}
                            size={14}
                            color={colors.foregroundMuted}
                          />
                          <Text
                            style={[styles.treeLabel, { opacity: hovered ? 1 : 0.85 }]}
                            numberOfLines={1}
                          >
                            {row.node.name}
                          </Text>
                        </>
                      )}
                    </Pressable>
                  );
                }

                const { file } = row.node;
                return (
                  <Pressable
                    key={`file:${file.absPath}`}
                    accessibilityRole="button"
                    style={({ hovered, pressed }: HoverableState) => [
                      styles.treeRow,
                      { paddingLeft: indent },
                      hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                    ]}
                    onPress={() => openFileBeside(file.absPath)}
                  >
                    {({ hovered }: HoverableState) => (
                      <>
                        <Icon
                          name={fileIconName(row.node.name)}
                          size={14}
                          color={colors.foregroundMuted}
                        />
                        <Text
                          style={[styles.treeLabel, { opacity: hovered ? 1 : 0.85 }]}
                          numberOfLines={1}
                        >
                          {row.node.name}
                        </Text>
                        <View style={styles.treeMetaWrap}>
                          {file.localOnly ? (
                            <Icon name="Lock" size={11} color={colors.foregroundMuted} />
                          ) : null}
                          <Text style={styles.treeMeta}>{formatBytes(file.size)}</Text>
                        </View>
                      </>
                    )}
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>

        {/* Threads */}
        {data.materialized || data.threads.length > 0 ? (
          <View style={styles.section}>
            <SectionHeader
              title={`Threads (${data.threads.length})`}
              open={sections.threads}
              onToggle={() => toggleSection("threads")}
              theme={theme}
            />
            {!sections.threads ? null : data.threads.length === 0 ? (
              <Text style={styles.muted}>No thread checkpoints recorded yet.</Text>
            ) : (
              <View style={{ gap: 2 }}>
                {data.threads.map((thread) => {
                  const statusColor = reachabilityColor(thread.reachability, colors);
                  const canOpenLiveAgent = Boolean(
                    navigation && thread.reachability === "live" && thread.agentId,
                  );
                  return (
                    <View key={thread.filePath} style={[styles.listRow, { paddingVertical: 0, paddingHorizontal: 0, marginHorizontal: -6 }]}>
                      <Pressable
                        accessibilityRole="button"
                        style={({ hovered, pressed }: HoverableState) => [
                          {
                            flex: 1,
                            minWidth: 0,
                            flexDirection: "row",
                            alignItems: "flex-start",
                            justifyContent: "space-between",
                            gap: 8,
                            paddingVertical: 6,
                            paddingHorizontal: 6,
                            borderRadius: 5,
                          },
                          hovered || pressed ? { backgroundColor: colors.surface2 } : null,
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
                      {canOpenLiveAgent ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Switch to live thread t${thread.number}`}
                          style={({ hovered, pressed }: HoverableState) => [
                            styles.iconButton,
                            { alignSelf: "center", marginRight: 2 },
                            hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                          ]}
                          onPress={() => navigation!.openAgent({ agentId: thread.agentId })}
                        >
                          <Icon name="MessageSquare" size={12} color={colors.foregroundMuted} />
                        </Pressable>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            )}
          </View>
        ) : null}

        {/* Other Streams */}
        <View style={styles.section}>
          <SectionHeader
            title={otherStreams.length > 0 ? `Project Streams (${otherStreams.length})` : "Project Streams"}
            open={sections.streams}
            onToggle={() => toggleSection("streams")}
            theme={theme}
            action={
              <Pressable
                accessibilityRole="button"
                style={({ hovered, pressed }: HoverableState) => [
                  styles.ghostButton,
                  hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                ]}
                onPress={() => openScreen({ screenId: "streams" })}
              >
                <Text style={styles.ghostButtonText}>Browse all</Text>
              </Pressable>
            }
          />
          {!sections.streams ? null : otherStreams.length === 0 ? (
            <Text style={styles.muted}>No other streams in {data.projectName} yet.</Text>
          ) : (
            <View style={{ gap: 2 }}>
              {otherStreams.slice(0, 6).map((s) => {
                const isStale = s.resolution === "abandoned" || s.resolution === "superseded";
                return (
                  <Pressable
                    key={s.number}
                    accessibilityRole="button"
                    style={({ hovered, pressed }: HoverableState) => [
                      styles.listRow,
                      isStale ? { opacity: 0.7 } : null,
                      hovered || pressed ? { backgroundColor: colors.surface2, opacity: 1 } : null,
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
                    <StreamOutcomeBadge
                      status={s.status}
                      resolution={s.resolution}
                      supersededBy={s.supersededBy}
                      colors={colors}
                      fontSize={fsXs}
                    />
                  </Pressable>
                );
              })}
              {otherStreams.length > 6 ? (
                <Pressable
                  accessibilityRole="button"
                  style={({ hovered, pressed }: HoverableState) => [
                    styles.expandToggle,
                    hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                  ]}
                  onPress={() => openScreen({ screenId: "streams" })}
                >
                  <Text style={styles.expandToggleText}>
                    View all {otherStreams.length} streams →
                  </Text>
                </Pressable>
              ) : null}
            </View>
          )}
        </View>
      </ScrollView>
    </View>
  );
}
