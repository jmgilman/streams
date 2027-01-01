import {
  type PluginScreenProps,
  useProjects,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  Markdown,
  ProjectIcon,
  ScrollView,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, type PressableStateCallbackType, Text, View } from "react-native";
import {
  type ProjectStreamsOverview,
  type StreamResolution,
  type StreamSummary,
  getStreamDetailRpc,
  listProjectsStreamsRpc,
  setStreamResolutionRpc,
  streamsSettings,
} from "../shared/contracts";
import {
  ResolutionDrawer,
  ResolutionTriggerPill,
  StreamOutcomeBadge,
} from "./resolution-picker";

type HoverableState = PressableStateCallbackType & { hovered?: boolean };
type OutcomeFilter = "all" | "active" | "archived" | "completed" | "abandoned" | "superseded";

const LIFECYCLE_FILTERS: Array<{ id: OutcomeFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "archived", label: "Archived" },
];

const RESOLUTION_FILTERS: Array<{ id: OutcomeFilter; label: string }> = [
  { id: "completed", label: "Completed" },
  { id: "abandoned", label: "Abandoned" },
  { id: "superseded", label: "Superseded" },
];

function matchesOutcomeFilter(stream: StreamSummary, filter: OutcomeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "active") {
    return stream.status === "active" && stream.resolution == null;
  }
  if (filter === "archived") return stream.status === "archived";
  return stream.resolution === filter;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function pluralize(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

function parseSelectedParams(
  params: Record<string, string>,
): { projectKey: string; streamNumber: number } | null {
  if (!params.projectKey || !params.streamNumber) return null;
  const num = Number.parseInt(params.streamNumber, 10);
  if (!Number.isFinite(num) || num <= 0) return null;
  return { projectKey: params.projectKey, streamNumber: num };
}

export function StreamsScreen({ theme, layout, params, navigation, openScreen }: PluginScreenProps) {
  const { colors } = theme;
  const fsXs = Math.max(10, (theme.fontSize?.sm ?? 12) - 1);
  const fsSm = theme.fontSize?.sm ?? 12;
  const fsBase = theme.fontSize?.base ?? 13;
  const fsLg = theme.fontSize?.lg ?? 15;
  const fsXl = theme.fontSize?.xl ?? 18;

  const listProjects = useRpc(listProjectsStreamsRpc);
  const getDetail = useRpc(getStreamDetailRpc);
  const setResolution = useRpc(setStreamResolutionRpc);
  const settings = useSettings(streamsSettings);
  const projectRefs = useProjects();
  const projectRefById = useMemo(
    () => new Map(projectRefs.map((ref) => [ref.id, ref])),
    [projectRefs],
  );
  const toast = useToast();

  const [queryText, setQueryText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>("all");
  const [detailResolutionOpen, setDetailResolutionOpen] = useState(false);
  const [selected, setSelected] = useState<{ projectKey: string; streamNumber: number } | null>(() =>
    parseSelectedParams(params),
  );

  // Keep selection strictly synced with URL params (including clearing back to All Streams).
  useEffect(() => {
    setSelected(parseSelectedParams(params));
    setDetailResolutionOpen(false);
  }, [params.projectKey, params.streamNumber]);

  const navigateToAllStreams = () => {
    setSelected(null);
    openScreen({ screenId: "streams" });
  };

  const navigateToStream = (projectKey: string, streamNumber: number) => {
    setSelected({ projectKey, streamNumber });
    openScreen({
      screenId: "streams",
      params: { projectKey, streamNumber: String(streamNumber) },
    });
  };

  // Debounce search filter to avoid firing git/store scans per keystroke.
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(queryText.trim());
    }, 220);
    return () => clearTimeout(timer);
  }, [queryText]);

  const listQuery = useQuery({
    queryKey: ["streams", "projects", debouncedQuery],
    queryFn: () => listProjects({ query: debouncedQuery || undefined, includeArchived: true }),
  });

  const detailQuery = useQuery({
    queryKey: ["streams", "detail", selected?.projectKey, selected?.streamNumber],
    queryFn: () =>
      selected
        ? getDetail({ projectKey: selected.projectKey, streamNumber: selected.streamNumber })
        : null,
    enabled: Boolean(selected),
  });

  const resolutionMutation = useMutation({
    mutationFn: async (next: {
      projectKey: string;
      streamNumber: number;
      resolution: StreamResolution | null;
      supersededBy?: number | null;
    }) => setResolution(next),
    onSuccess: () => {
      setDetailResolutionOpen(false);
      void detailQuery.refetch();
      void listQuery.refetch();
    },
    onError: (err) => {
      toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
    },
  });

  const handleCopyPath = async (path: string, label: string) => {
    try {
      await copyText(path);
      toast.show(`Copied ${label} path`, { variant: "success" });
    } catch {
      toast.show("Clipboard unavailable", { variant: "warning" });
    }
  };

  const handleEnableProject = async (proj: ProjectStreamsOverview) => {
    if (settings.status !== "ready") return;
    const nextAllowed = Array.from(new Set([...settings.values.allowedProjects, proj.projectRoot]));
    const ok = await settings.save(
      { ...settings.values, allowedProjects: nextAllowed },
      settings.revision,
    );
    if (ok) {
      toast.show(`Enabled Workstreams for ${proj.projectName}`, { variant: "success" });
      void listQuery.refetch();
    } else {
      toast.show(settings.saveError ?? "Failed to update settings", { variant: "error" });
    }
  };

  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        backgroundColor: colors.surface0,
      },
      content: {
        padding: layout.compact ? 14 : 20,
        gap: 14,
      },
      toolbar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      heading: {
        color: colors.foreground,
        fontSize: fsXl,
        fontWeight: "700" as const,
      },
      searchWrap: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 6,
        paddingHorizontal: 10,
        gap: 6,
      },
      input: {
        flex: 1,
        paddingVertical: 7,
        color: colors.foreground,
        fontSize: fsBase,
      },
      chip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 6,
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
      },
      chipActive: {
        borderColor: colors.accent,
      },
      chipText: {
        color: colors.foreground,
        fontSize: fsSm,
        fontWeight: "500" as const,
      },
      card: {
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 14,
        gap: 10,
      },
      projectHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      projectTitleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        flex: 1,
        minWidth: 0,
      },
      projectTitle: {
        color: colors.foreground,
        fontSize: fsLg,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 10,
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderRadius: 6,
        borderColor: colors.border,
        borderWidth: 1,
        backgroundColor: colors.surface0,
      },
      rowTitle: {
        color: colors.foreground,
        fontSize: fsBase,
        fontWeight: "500" as const,
      },
      muted: {
        color: colors.foregroundMuted,
        fontSize: fsSm,
      },
      inlineActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flexShrink: 0,
      },
      iconPill: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 7,
        paddingVertical: 4,
        borderRadius: 5,
        borderColor: colors.border,
        borderWidth: 1,
        backgroundColor: colors.surface1,
      },
      emptyCard: {
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 20,
        alignItems: "center" as const,
        gap: 10,
      },
      statusDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
      },
    }),
    [colors, layout.compact, fsSm, fsBase, fsLg, fsXl],
  );

  // Explicit detail view handling for loading, error, not-found, and ready states.
  if (selected) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <View style={styles.toolbar}>
          <Pressable
            accessibilityRole="button"
            style={({ hovered, pressed }: HoverableState) => [
              styles.chip,
              hovered || pressed ? { backgroundColor: colors.surface2 } : null,
            ]}
            onPress={navigateToAllStreams}
          >
            <Icon name="ArrowLeft" size={14} color={colors.foreground} />
            <Text style={styles.chipText}>All Streams</Text>
          </Pressable>

          {detailQuery.data && navigation && detailQuery.data.stream.status === "active" ? (
            <Pressable
              accessibilityRole="button"
              style={({ hovered, pressed }: HoverableState) => [
                styles.chip,
                hovered || pressed ? { backgroundColor: colors.surface2 } : null,
              ]}
              onPress={() =>
                navigation.openWorkspace({ workspaceId: detailQuery.data!.stream.workspaceId })
              }
            >
              <Icon name="ExternalLink" size={13} color={colors.foreground} />
              <Text style={styles.chipText}>Open Workspace</Text>
            </Pressable>
          ) : null}
        </View>

        {detailQuery.isLoading ? (
          <Loading />
        ) : detailQuery.isError ? (
          <View style={styles.emptyCard}>
            <Text style={{ color: colors.statusDanger, fontSize: fsBase }}>
              Failed to load stream #{selected.streamNumber}:{" "}
              {detailQuery.error instanceof Error ? detailQuery.error.message : "Unknown error"}
            </Text>
            <Pressable
              accessibilityRole="button"
              style={({ hovered, pressed }: HoverableState) => [
                styles.chip,
                hovered || pressed ? { backgroundColor: colors.surface2 } : null,
              ]}
              onPress={() => void detailQuery.refetch()}
            >
              <Icon name="RefreshCw" size={13} color={colors.foreground} />
              <Text style={styles.chipText}>Retry</Text>
            </Pressable>
          </View>
        ) : !detailQuery.data ? (
          <View style={styles.emptyCard}>
            <Text style={styles.muted}>
              Stream #{String(selected.streamNumber).padStart(3, "0")} was not found.
            </Text>
            <Pressable
              accessibilityRole="button"
              style={({ hovered, pressed }: HoverableState) => [
                styles.chip,
                hovered || pressed ? { backgroundColor: colors.surface2 } : null,
              ]}
              onPress={navigateToAllStreams}
            >
              <Text style={styles.chipText}>Back to All Streams</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <View style={styles.card}>
              <View style={styles.projectHeader}>
                <Text style={[styles.heading, { flex: 1 }]} numberOfLines={2}>
                  #{String(detailQuery.data.stream.number).padStart(3, "0")} ·{" "}
                  {detailQuery.data.stream.title}
                </Text>
                <ResolutionTriggerPill
                  status={detailQuery.data.stream.status}
                  resolution={detailQuery.data.stream.resolution}
                  supersededBy={detailQuery.data.stream.supersededBy}
                  open={detailResolutionOpen}
                  pending={resolutionMutation.isPending}
                  colors={colors}
                  fontSize={fsSm}
                  onPress={() => setDetailResolutionOpen((v) => !v)}
                />
              </View>
              <Text style={styles.muted}>
                {detailQuery.data.projectName} · {detailQuery.data.stream.status} · updated{" "}
                {detailQuery.data.stream.updatedAt.slice(0, 10)}
              </Text>
              {detailQuery.data.stream.resolutionNote ? (
                <Text style={styles.muted}>{detailQuery.data.stream.resolutionNote}</Text>
              ) : null}
              {detailQuery.data.stream.resolution === "superseded" &&
              detailQuery.data.stream.supersededBy ? (
                <Pressable
                  accessibilityRole="button"
                  style={({ hovered, pressed }: HoverableState) => [
                    {
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      alignSelf: "flex-start",
                      paddingHorizontal: 9,
                      paddingVertical: 5,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.statusWarning,
                      backgroundColor: hovered || pressed ? colors.surface2 : colors.surface0,
                    },
                  ]}
                  onPress={() =>
                    navigateToStream(
                      detailQuery.data!.projectKey,
                      detailQuery.data!.stream.supersededBy!,
                    )
                  }
                >
                  <Icon name="CornerDownRight" size={13} color={colors.statusWarning} />
                  <Text style={{ color: colors.statusWarning, fontSize: fsSm, fontWeight: "500" }}>
                    Superseded by Stream #
                    {String(detailQuery.data.stream.supersededBy).padStart(3, "0")}
                  </Text>
                </Pressable>
              ) : null}
              {detailResolutionOpen ? (
                <ResolutionDrawer
                  streamNumber={detailQuery.data.stream.number}
                  status={detailQuery.data.stream.status}
                  resolution={detailQuery.data.stream.resolution}
                  supersededBy={detailQuery.data.stream.supersededBy}
                  siblingStreams={
                    detailQuery.data.siblingStreams ??
                    listQuery.data?.projects.find(
                      (p) => p.projectKey === detailQuery.data?.projectKey,
                    )?.streams
                  }
                  pending={resolutionMutation.isPending}
                  colors={colors}
                  fsXs={fsXs}
                  fsSm={fsSm}
                  onSave={(next) =>
                    resolutionMutation.mutate({
                      projectKey: detailQuery.data!.projectKey,
                      streamNumber: detailQuery.data!.stream.number,
                      resolution: next.resolution,
                      supersededBy: next.supersededBy,
                    })
                  }
                  onClose={() => setDetailResolutionOpen(false)}
                />
              ) : null}
              {detailQuery.data.brief.trim() ? (
                <Markdown>{detailQuery.data.brief}</Markdown>
              ) : (
                <Text style={styles.muted}>No brief written.</Text>
              )}
            </View>

            <View style={styles.card}>
              <Text style={styles.projectTitle}>
                Threads ({detailQuery.data.threads.length})
              </Text>
              {detailQuery.data.threads.length === 0 ? (
                <Text style={styles.muted}>No thread checkpoints.</Text>
              ) : (
                detailQuery.data.threads.map((t) => {
                  const canOpenAgent = Boolean(navigation && t.reachability === "live" && t.agentId);
                  const dotColor =
                    t.reachability === "live"
                      ? colors.statusSuccess
                      : t.reachability === "archived"
                        ? colors.foregroundMuted
                        : colors.accent;
                  return (
                    <View key={t.filePath} style={styles.row}>
                      <Pressable
                        accessibilityRole="button"
                        style={({ hovered, pressed }: HoverableState) => [
                          { flex: 1, minWidth: 0, gap: 2, borderRadius: 4, padding: 2, margin: -2 },
                          hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                        ]}
                        onPress={() => {
                          if (canOpenAgent) {
                            navigation!.openAgent({ agentId: t.agentId });
                          } else {
                            void handleCopyPath(t.filePath, `t${String(t.number).padStart(2, "0")}`);
                          }
                        }}
                      >
                        <Text style={styles.rowTitle} numberOfLines={1}>
                          t{String(t.number).padStart(2, "0")} · {t.title}
                        </Text>
                        {t.summary ? (
                          <Text style={styles.muted} numberOfLines={2}>
                            {t.summary}
                          </Text>
                        ) : null}
                      </Pressable>
                      <View style={styles.inlineActions}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                          <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
                          <Text style={[styles.muted, { color: dotColor }]}>{t.reachability}</Text>
                        </View>
                        {canOpenAgent ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Open live thread t${t.number}`}
                            style={({ hovered, pressed }: HoverableState) => [
                              styles.iconPill,
                              hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                            ]}
                            onPress={() => navigation!.openAgent({ agentId: t.agentId })}
                          >
                            <Icon name="MessageSquare" size={12} color={colors.foreground} />
                            <Text style={styles.chipText}>Open</Text>
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Copy path for thread t${t.number}`}
                          style={({ hovered, pressed }: HoverableState) => [
                            styles.iconPill,
                            hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                          ]}
                          onPress={() =>
                            void handleCopyPath(t.filePath, `t${String(t.number).padStart(2, "0")}`)
                          }
                        >
                          <Icon name="Copy" size={12} color={colors.foregroundMuted} />
                        </Pressable>
                      </View>
                    </View>
                  );
                })
              )}
            </View>

            <View style={styles.card}>
              <Text style={styles.projectTitle}>
                Scratch Files ({detailQuery.data.scratchFiles.length})
              </Text>
              {detailQuery.data.scratchFiles.length === 0 ? (
                <Text style={styles.muted}>No scratch files.</Text>
              ) : (
                detailQuery.data.scratchFiles.map((f) => (
                  <Pressable
                    key={f.absPath}
                    accessibilityRole="button"
                    accessibilityLabel={`Copy path for ${f.relPath}`}
                    style={({ hovered, pressed }: HoverableState) => [
                      styles.row,
                      hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                    ]}
                    onPress={() => void handleCopyPath(f.absPath, f.relPath)}
                  >
                    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <Icon name="FileText" size={14} color={colors.foregroundMuted} />
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {f.relPath}
                      </Text>
                    </View>
                    <View style={styles.inlineActions}>
                      {f.localOnly ? (
                        <Icon name="Lock" size={12} color={colors.foregroundMuted} />
                      ) : null}
                      <Text style={styles.muted}>{formatBytes(f.size)}</Text>
                      <Icon name="Copy" size={12} color={colors.foregroundMuted} />
                    </View>
                  </Pressable>
                ))
              )}
            </View>
          </>
        )}
      </ScrollView>
    );
  }

  const rawProjects = listQuery.data?.projects ?? [];
  const projects = useMemo(() => {
    if (outcomeFilter === "all") return rawProjects;
    return rawProjects
      .map((proj) => ({
        ...proj,
        streams: proj.streams.filter((s) => matchesOutcomeFilter(s, outcomeFilter)),
      }))
      .filter((proj) => proj.streams.length > 0);
  }, [rawProjects, outcomeFilter]);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={{ gap: 8 }}>
        <View style={styles.toolbar}>
          <View style={styles.searchWrap}>
            <Icon name="Search" size={14} color={colors.foregroundMuted} />
            <TextInput
              style={styles.input}
              placeholder="Filter by #number, title, brief, or outcome..."
              placeholderTextColor={colors.foregroundMuted}
              value={queryText}
              onChangeText={setQueryText}
              autoCapitalize="none"
              autoCorrect={false}
            />
            {queryText.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear search filter"
                onPress={() => {
                  setQueryText("");
                  setDebouncedQuery("");
                }}
              >
                <Icon name="X" size={14} color={colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh streams list"
            accessibilityState={{ busy: listQuery.isFetching }}
            style={({ hovered, pressed }: HoverableState) => [
              styles.chip,
              hovered || pressed ? { backgroundColor: colors.surface2 } : null,
              listQuery.isFetching ? { opacity: 0.6 } : null,
            ]}
            disabled={listQuery.isFetching}
            onPress={() => void listQuery.refetch()}
          >
            <Icon
              name="RefreshCw"
              size={13}
              color={listQuery.isFetching ? colors.accent : colors.foreground}
            />
            <Text style={styles.chipText}>
              {listQuery.isFetching ? "Refreshing..." : "Refresh"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Workstreams settings"
            style={({ hovered, pressed }: HoverableState) => [
              styles.chip,
              hovered || pressed ? { backgroundColor: colors.surface2 } : null,
            ]}
            onPress={() => openScreen({ screenId: "settings" })}
          >
            <Icon name="Settings" size={13} color={colors.foreground} />
            <Text style={styles.chipText}>Settings</Text>
          </Pressable>
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {LIFECYCLE_FILTERS.map((f) => {
            const active = outcomeFilter === f.id;
            return (
              <Pressable
                key={f.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={({ hovered, pressed }: HoverableState) => [
                  {
                    paddingHorizontal: 9,
                    paddingVertical: 4,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: active ? colors.accent : colors.border,
                    backgroundColor:
                      active || hovered || pressed ? colors.surface2 : colors.surface1,
                  },
                ]}
                onPress={() => setOutcomeFilter(f.id)}
              >
                <Text
                  style={{
                    color: active ? colors.accent : colors.foregroundMuted,
                    fontSize: fsSm,
                    fontWeight: active ? "600" : "500",
                  }}
                >
                  {f.label}
                </Text>
              </Pressable>
            );
          })}
          <View
            style={{
              width: 1,
              height: 16,
              backgroundColor: colors.border,
              marginHorizontal: 2,
            }}
          />
          {RESOLUTION_FILTERS.map((f) => {
            const active = outcomeFilter === f.id;
            return (
              <Pressable
                key={f.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={({ hovered, pressed }: HoverableState) => [
                  {
                    paddingHorizontal: 9,
                    paddingVertical: 4,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: active ? colors.accent : colors.border,
                    backgroundColor:
                      active || hovered || pressed ? colors.surface2 : colors.surface1,
                  },
                ]}
                onPress={() => setOutcomeFilter(f.id)}
              >
                <Text
                  style={{
                    color: active ? colors.accent : colors.foregroundMuted,
                    fontSize: fsSm,
                    fontWeight: active ? "600" : "500",
                  }}
                >
                  {f.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {listQuery.isLoading ? (
        <Loading />
      ) : listQuery.isError ? (
        <View style={styles.emptyCard}>
          <Text style={{ color: colors.statusDanger, fontSize: fsBase }}>
            Failed to load streams:{" "}
            {listQuery.error instanceof Error ? listQuery.error.message : "Unknown error"}
          </Text>
          <Pressable
            accessibilityRole="button"
            style={({ hovered, pressed }: HoverableState) => [
              styles.chip,
              hovered || pressed ? { backgroundColor: colors.surface2 } : null,
            ]}
            onPress={() => void listQuery.refetch()}
          >
            <Icon name="RefreshCw" size={13} color={colors.foreground} />
            <Text style={styles.chipText}>Retry</Text>
          </Pressable>
        </View>
      ) : projects.length === 0 ? (
        <View style={styles.emptyCard}>
          <Icon name="Layers" size={20} color={colors.foregroundMuted} />
          <Text style={styles.muted}>
            {debouncedQuery
              ? `No streams match "${debouncedQuery}".`
              : outcomeFilter !== "all"
                ? `No ${outcomeFilter} streams found.`
                : "No projects or streams found."}
          </Text>
          {debouncedQuery || outcomeFilter !== "all" ? (
            <Pressable
              accessibilityRole="button"
              style={({ hovered, pressed }: HoverableState) => [
                styles.chip,
                hovered || pressed ? { backgroundColor: colors.surface2 } : null,
              ]}
              onPress={() => {
                setQueryText("");
                setDebouncedQuery("");
                setOutcomeFilter("all");
              }}
            >
              <Text style={styles.chipText}>Clear filters</Text>
            </Pressable>
          ) : null}
        </View>
      ) : (
        projects.map((proj) => (
          <View key={proj.projectKey} style={styles.card}>
            <View style={styles.projectHeader}>
              <View style={styles.projectTitleRow}>
                {proj.projectId && projectRefById.get(proj.projectId) ? (
                  <ProjectIcon
                    project={projectRefById.get(proj.projectId)!}
                    size={16}
                    displayName={proj.projectName}
                  />
                ) : null}
                <Text style={styles.projectTitle} numberOfLines={1}>
                  {proj.projectName}
                </Text>
              </View>
              <View style={styles.inlineActions}>
                <Text style={styles.muted}>
                  {proj.enabled ? "enabled" : "disabled"} · {proj.gitBranch ?? "local-only"}
                </Text>
                {!proj.enabled && settings.status === "ready" ? (
                  <Pressable
                    accessibilityRole="button"
                    style={({ hovered, pressed }: HoverableState) => [
                      styles.iconPill,
                      hovered || pressed ? { backgroundColor: colors.surface2 } : null,
                    ]}
                    disabled={settings.saving}
                    onPress={() => void handleEnableProject(proj)}
                  >
                    <Icon name="Plus" size={12} color={colors.accent} />
                    <Text style={[styles.chipText, { color: colors.accent }]}>Enable</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
            {proj.streams.length === 0 ? (
              <Text style={styles.muted}>No materialized streams yet.</Text>
            ) : (
              proj.streams.map((s) => {
                const isStale = s.resolution === "abandoned" || s.resolution === "superseded";
                return (
                  <Pressable
                    key={s.number}
                    accessibilityRole="button"
                    style={({ hovered, pressed }: HoverableState) => [
                      styles.row,
                      isStale ? { opacity: 0.72 } : null,
                      hovered || pressed ? { backgroundColor: colors.surface2, opacity: 1 } : null,
                    ]}
                    onPress={() => navigateToStream(proj.projectKey, s.number)}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        #{String(s.number).padStart(3, "0")} · {s.title}
                      </Text>
                      {s.briefExcerpt ? (
                        <Text style={styles.muted} numberOfLines={2}>
                          {s.briefExcerpt}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.inlineActions}>
                      <StreamOutcomeBadge
                        status={s.status}
                        resolution={s.resolution}
                        supersededBy={s.supersededBy}
                        colors={colors}
                        fontSize={fsSm}
                      />
                      <Text style={[styles.muted, { flexShrink: 0 }]}>
                        · {pluralize(s.threadCount, "thread")} ·{" "}
                        {pluralize(s.scratchCount, "file")}
                      </Text>
                    </View>
                  </Pressable>
                );
              })
            )}
          </View>
        ))
      )}
    </ScrollView>
  );
}
