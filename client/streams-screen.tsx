import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, Markdown, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { getStreamDetailRpc, listProjectsStreamsRpc } from "../shared/contracts";

export function StreamsScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const { colors } = theme;
  const listProjects = useRpc(listProjectsStreamsRpc);
  const getDetail = useRpc(getStreamDetailRpc);

  const [queryText, setQueryText] = useState("");
  const [includeArchived, setIncludeArchived] = useState(true);
  const [selected, setSelected] = useState<{ projectKey: string; streamNumber: number } | null>(
    params.projectKey && params.streamNumber
      ? {
          projectKey: params.projectKey,
          streamNumber: Number.parseInt(params.streamNumber, 10),
        }
      : null,
  );

  const listQuery = useQuery({
    queryKey: ["streams", "projects", queryText, includeArchived],
    queryFn: () => listProjects({ query: queryText || undefined, includeArchived }),
  });

  const detailQuery = useQuery({
    queryKey: ["streams", "detail", selected?.projectKey, selected?.streamNumber],
    queryFn: () =>
      selected
        ? getDetail({ projectKey: selected.projectKey, streamNumber: selected.streamNumber })
        : null,
    enabled: Boolean(selected),
  });

  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        backgroundColor: colors.surface0,
      },
      content: {
        padding: layout.compact ? 14 : 24,
        gap: 16,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 10,
      },
      heading: {
        color: colors.foreground,
        fontSize: 20,
        fontWeight: "700" as const,
      },
      searchRow: {
        flexDirection: "row" as const,
        gap: 8,
        alignItems: "center" as const,
      },
      input: {
        flex: 1,
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: colors.foreground,
        fontSize: 13,
      },
      chip: {
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
        backgroundColor: colors.surface2,
        borderColor: colors.border,
        borderWidth: 1,
      },
      chipText: {
        color: colors.foreground,
        fontSize: 12,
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
      projectTitle: {
        color: colors.foreground,
        fontSize: 15,
        fontWeight: "600" as const,
      },
      muted: {
        color: colors.foregroundMuted,
        fontSize: 12,
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        padding: 10,
        borderRadius: 6,
        backgroundColor: colors.surface2,
        gap: 10,
      },
      rowTitle: {
        color: colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
    }),
    [colors, layout.compact],
  );

  if (selected && detailQuery.data) {
    const detail = detailQuery.data;
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <View style={styles.header}>
          <Pressable
            accessibilityRole="button"
            style={styles.chip}
            onPress={() => setSelected(null)}
          >
            <Text style={styles.chipText}>← All Streams</Text>
          </Pressable>
          {navigation && detail.stream.status === "active" ? (
            <Pressable
              accessibilityRole="button"
              style={styles.chip}
              onPress={() => navigation.openWorkspace({ workspaceId: detail.stream.workspaceId })}
            >
              <Text style={styles.chipText}>Open Workspace</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.card}>
          <Text style={styles.heading}>
            #{String(detail.stream.number).padStart(3, "0")} · {detail.stream.title}
          </Text>
          <Text style={styles.muted}>
            {detail.projectName} · {detail.stream.status} · updated {detail.stream.updatedAt.slice(0, 10)}
          </Text>
          {detail.brief.trim() ? (
            <Markdown>{detail.brief}</Markdown>
          ) : (
            <Text style={styles.muted}>No brief written.</Text>
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.projectTitle}>Threads ({detail.threads.length})</Text>
          {detail.threads.length === 0 ? (
            <Text style={styles.muted}>No thread checkpoints.</Text>
          ) : (
            detail.threads.map((t) => (
              <View key={t.filePath} style={styles.row}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={styles.rowTitle}>
                    t{String(t.number).padStart(2, "0")} · {t.title}
                  </Text>
                  {t.summary ? <Text style={styles.muted}>{t.summary}</Text> : null}
                  <Text style={styles.muted}>{t.filePath}</Text>
                </View>
                <Text style={styles.muted}>{t.reachability}</Text>
              </View>
            ))
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.projectTitle}>Scratch Files ({detail.scratchFiles.length})</Text>
          {detail.scratchFiles.length === 0 ? (
            <Text style={styles.muted}>No scratch files.</Text>
          ) : (
            detail.scratchFiles.map((f) => (
              <View key={f.absPath} style={styles.row}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={styles.rowTitle}>{f.relPath}</Text>
                  <Text style={styles.muted}>{f.absPath}</Text>
                </View>
                <Text style={styles.muted}>{f.localOnly ? "local-only" : `${f.size} B`}</Text>
              </View>
            ))
          )}
        </View>
      </ScrollView>
    );
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.header}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="Layers" size={20} color={colors.foreground} />
          <Text style={styles.heading}>Streams</Text>
        </View>
        <Pressable
          accessibilityRole="button"
          style={styles.chip}
          onPress={() => void listQuery.refetch()}
        >
          <Text style={styles.chipText}>Refresh</Text>
        </Pressable>
      </View>

      <View style={styles.searchRow}>
        <TextInput
          style={styles.input}
          placeholder="Filter by #number, title, or brief..."
          placeholderTextColor={colors.foregroundMuted}
          value={queryText}
          onChangeText={setQueryText}
        />
        <Pressable
          accessibilityRole="button"
          style={styles.chip}
          onPress={() => setIncludeArchived((v) => !v)}
        >
          <Text style={styles.chipText}>{includeArchived ? "Showing archived" : "Active only"}</Text>
        </Pressable>
      </View>

      {listQuery.isLoading ? (
        <Loading />
      ) : (
        (listQuery.data?.projects ?? []).map((proj) => (
          <View key={proj.projectKey} style={styles.card}>
            <View style={styles.header}>
              <Text style={styles.projectTitle}>{proj.projectName}</Text>
              <Text style={styles.muted}>
                {proj.enabled ? "enabled" : "disabled"} · {proj.gitBranch ?? "local-only"}
              </Text>
            </View>
            {proj.streams.length === 0 ? (
              <Text style={styles.muted}>No materialized streams yet.</Text>
            ) : (
              proj.streams.map((s) => (
                <Pressable
                  key={s.number}
                  accessibilityRole="button"
                  style={styles.row}
                  onPress={() =>
                    setSelected({ projectKey: proj.projectKey, streamNumber: s.number })
                  }
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={styles.rowTitle}>
                      #{String(s.number).padStart(3, "0")} · {s.title}
                    </Text>
                    {s.briefExcerpt ? (
                      <Text style={styles.muted} numberOfLines={2}>
                        {s.briefExcerpt}
                      </Text>
                    ) : null}
                  </View>
                  <Text style={styles.muted}>
                    {s.status} · {s.threadCount}t · {s.scratchCount}f
                  </Text>
                </Pressable>
              ))
            )}
          </View>
        ))
      )}
    </ScrollView>
  );
}
