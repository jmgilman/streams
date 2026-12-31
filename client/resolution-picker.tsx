import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, type PressableStateCallbackType, Text, View } from "react-native";
import type { StreamResolution, StreamStatus, StreamSummary } from "../shared/contracts";

type HoverableState = PressableStateCallbackType & { hovered?: boolean };
type ThemeColors = PluginWorkspacePanelProps["theme"]["colors"];

export interface StreamOutcomeStyle {
  label: string;
  compactLabel: string;
  color: string;
  icon: "CheckCircle2" | "Ban" | "CornerDownRight" | null;
  muted: boolean;
}

export function getStreamOutcomeStyle(
  status: StreamStatus,
  resolution: StreamResolution | null | undefined,
  supersededBy: number | null | undefined,
  colors: ThemeColors,
): StreamOutcomeStyle {
  if (resolution === "completed") {
    return {
      label: "Completed",
      compactLabel: "Completed",
      color: colors.statusSuccess,
      icon: "CheckCircle2",
      muted: false,
    };
  }
  if (resolution === "abandoned") {
    return {
      label: "Abandoned",
      compactLabel: "Abandoned",
      color: colors.foregroundMuted,
      icon: "Ban",
      muted: true,
    };
  }
  if (resolution === "superseded") {
    const suffix = supersededBy ? ` #${String(supersededBy).padStart(3, "0")}` : "";
    return {
      label: `Superseded${suffix}`,
      compactLabel: "Superseded",
      color: colors.statusWarning,
      icon: "CornerDownRight",
      muted: true,
    };
  }
  if (status === "active") {
    return {
      label: "Active",
      compactLabel: "Active",
      color: colors.statusSuccess,
      icon: null,
      muted: false,
    };
  }
  return {
    label: "Archived",
    compactLabel: "Archived",
    color: colors.foregroundMuted,
    icon: null,
    muted: true,
  };
}

export function StreamOutcomeBadge({
  status,
  resolution,
  supersededBy,
  colors,
  fontSize,
}: {
  status: StreamStatus;
  resolution?: StreamResolution | null;
  supersededBy?: number | null;
  colors: ThemeColors;
  fontSize: number;
}) {
  const info = getStreamOutcomeStyle(status, resolution, supersededBy, colors);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        flexShrink: 0,
      }}
    >
      {info.icon ? (
        <Icon name={info.icon} size={Math.max(10, fontSize)} color={info.color} />
      ) : (
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: info.color,
          }}
        />
      )}
      <Text
        style={{
          color: info.color,
          fontSize,
          fontWeight: "500",
        }}
        numberOfLines={1}
      >
        {info.label}
      </Text>
    </View>
  );
}

export function ResolutionTriggerPill({
  status,
  resolution,
  supersededBy,
  open,
  pending,
  compact = false,
  colors,
  fontSize,
  onPress,
}: {
  status: StreamStatus;
  resolution?: StreamResolution | null;
  supersededBy?: number | null;
  open: boolean;
  pending: boolean;
  compact?: boolean;
  colors: ThemeColors;
  fontSize: number;
  onPress: () => void;
}) {
  const info = getStreamOutcomeStyle(status, resolution, supersededBy, colors);
  const hasResolution = resolution != null;
  const displayLabel = compact ? info.compactLabel : info.label;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Stream outcome: ${info.label}. Click to change`}
      accessibilityState={{ expanded: open, busy: pending }}
      disabled={pending}
      onPress={onPress}
      style={({ hovered, pressed }: HoverableState) => [
        {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: hovered || pressed || open ? colors.surface2 : colors.surface0,
          flexShrink: 0,
          opacity: pending ? 0.6 : 1,
        },
      ]}
    >
      {info.icon ? (
        <Icon name={info.icon} size={Math.max(10, fontSize)} color={info.color} />
      ) : (
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: info.color,
          }}
        />
      )}
      <Text
        style={{
          color: hasResolution ? info.color : colors.foreground,
          fontSize,
          fontWeight: "500",
        }}
        numberOfLines={1}
      >
        {displayLabel}
      </Text>
      <Icon
        name={open ? "ChevronUp" : "ChevronDown"}
        size={10}
        color={colors.foregroundMuted}
      />
    </Pressable>
  );
}

export function ResolutionDrawer({
  streamNumber,
  status,
  resolution,
  supersededBy,
  siblingStreams,
  pending,
  colors,
  fsXs,
  fsSm,
  onSave,
  onClose,
}: {
  streamNumber: number;
  status: StreamStatus;
  resolution?: StreamResolution | null;
  supersededBy?: number | null;
  siblingStreams?: readonly StreamSummary[];
  pending: boolean;
  colors: ThemeColors;
  fsXs: number;
  fsSm: number;
  onSave: (next: {
    resolution: StreamResolution | null;
    supersededBy?: number | null;
  }) => void;
  onClose: () => void;
}) {
  const [supersededOpen, setSupersededOpen] = useState(resolution === "superseded");
  const [supersededInput, setSupersededInput] = useState(
    supersededBy ? String(supersededBy) : "",
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    setSupersededOpen(resolution === "superseded");
    setSupersededInput(supersededBy ? String(supersededBy) : "");
    setValidationError(null);
  }, [streamNumber, resolution, supersededBy]);

  const candidates = (siblingStreams ?? [])
    .filter(
      (s) =>
        s.number !== streamNumber &&
        s.resolution !== "abandoned" &&
        s.resolution !== "superseded",
    )
    .slice(0, 5);

  const submitSuperseded = (explicitTarget?: number | null) => {
    if (explicitTarget !== undefined) {
      if (explicitTarget === streamNumber) {
        setValidationError(`Cannot supersede #${streamNumber} with itself.`);
        return;
      }
      setValidationError(null);
      onSave({ resolution: "superseded", supersededBy: explicitTarget });
      return;
    }

    const trimmed = supersededInput.trim().replace(/^#/, "");
    if (!trimmed) {
      setValidationError(null);
      onSave({ resolution: "superseded", supersededBy: null });
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!/^\d+$/.test(trimmed) || !Number.isFinite(parsed) || parsed <= 0) {
      setValidationError("Enter a valid stream number (e.g. 18) or leave blank.");
      return;
    }
    if (parsed === streamNumber) {
      setValidationError(`Cannot supersede #${streamNumber} with itself.`);
      return;
    }
    setValidationError(null);
    onSave({ resolution: "superseded", supersededBy: parsed });
  };

  const lifecycleLabel = status === "active" ? "Active" : "Archived";
  const lifecycleColor = status === "active" ? colors.statusSuccess : colors.foregroundMuted;

  const menuRowBase = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: "space-between" as const,
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  };

  const rowLeft = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: 8,
    flex: 1,
    minWidth: 0,
  };

  const rowRight = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: 6,
    flexShrink: 0,
  };

  const checkSlot = (checked: boolean) => (
    <View style={{ width: 13, alignItems: "center" }}>
      {checked ? <Icon name="Check" size={12} color={colors.accent} /> : null}
    </View>
  );

  return (
    <View
      style={{
        marginTop: 6,
        backgroundColor: colors.surface0,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 7,
        paddingVertical: 4,
        overflow: "hidden",
      }}
    >
      {/* No outcome (clears resolution, keeps lifecycle status) */}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: resolution == null, disabled: pending }}
        disabled={pending}
        style={({ hovered, pressed }: HoverableState) => [
          menuRowBase,
          hovered || pressed ? { backgroundColor: colors.surface2 } : null,
        ]}
        onPress={() => {
          setSupersededOpen(false);
          setValidationError(null);
          if (resolution == null) {
            onClose();
          } else {
            onSave({ resolution: null, supersededBy: null });
          }
        }}
      >
        <View style={rowLeft}>
          <View style={{ width: 13, alignItems: "center" }}>
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: lifecycleColor,
              }}
            />
          </View>
          <Text style={{ color: colors.foreground, fontSize: fsSm, fontWeight: "500" }}>
            No outcome
          </Text>
        </View>
        <View style={rowRight}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>{lifecycleLabel}</Text>
          {checkSlot(resolution == null)}
        </View>
      </Pressable>

      {/* Completed */}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: resolution === "completed", disabled: pending }}
        disabled={pending}
        style={({ hovered, pressed }: HoverableState) => [
          menuRowBase,
          hovered || pressed ? { backgroundColor: colors.surface2 } : null,
        ]}
        onPress={() => {
          setSupersededOpen(false);
          setValidationError(null);
          if (resolution === "completed") {
            onClose();
          } else {
            onSave({ resolution: "completed", supersededBy: null });
          }
        }}
      >
        <View style={rowLeft}>
          <Icon name="CheckCircle2" size={13} color={colors.statusSuccess} />
          <Text style={{ color: colors.foreground, fontSize: fsSm, fontWeight: "500" }}>
            Completed
          </Text>
        </View>
        <View style={rowRight}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>Work done</Text>
          {checkSlot(resolution === "completed")}
        </View>
      </Pressable>

      {/* Abandoned */}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: resolution === "abandoned", disabled: pending }}
        disabled={pending}
        style={({ hovered, pressed }: HoverableState) => [
          menuRowBase,
          hovered || pressed ? { backgroundColor: colors.surface2 } : null,
        ]}
        onPress={() => {
          setSupersededOpen(false);
          setValidationError(null);
          if (resolution === "abandoned") {
            onClose();
          } else {
            onSave({ resolution: "abandoned", supersededBy: null });
          }
        }}
      >
        <View style={rowLeft}>
          <Icon name="Ban" size={13} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foreground, fontSize: fsSm, fontWeight: "500" }}>
            Abandoned
          </Text>
        </View>
        <View style={rowRight}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>Dropped</Text>
          {checkSlot(resolution === "abandoned")}
        </View>
      </Pressable>

      {/* Superseded (disclosure row) */}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{
          selected: resolution === "superseded",
          expanded: supersededOpen,
          disabled: pending,
        }}
        disabled={pending}
        style={({ hovered, pressed }: HoverableState) => [
          menuRowBase,
          hovered || pressed ? { backgroundColor: colors.surface2 } : null,
        ]}
        onPress={() => {
          setValidationError(null);
          setSupersededOpen((v) => !v);
        }}
      >
        <View style={rowLeft}>
          <Icon name="CornerDownRight" size={13} color={colors.statusWarning} />
          <Text style={{ color: colors.foreground, fontSize: fsSm, fontWeight: "500" }}>
            Superseded…
          </Text>
        </View>
        <View style={rowRight}>
          {resolution === "superseded" && supersededBy ? (
            <Text style={{ color: colors.statusWarning, fontSize: fsXs }}>
              #{String(supersededBy).padStart(3, "0")}
            </Text>
          ) : null}
          <View style={{ width: 13, alignItems: "center" }}>
            <Icon
              name={supersededOpen ? "ChevronDown" : "ChevronRight"}
              size={12}
              color={
                resolution === "superseded" ? colors.statusWarning : colors.foregroundMuted
              }
            />
          </View>
        </View>
      </Pressable>

      {supersededOpen ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: colors.border,
            marginTop: 4,
            paddingTop: 8,
            paddingBottom: 4,
            paddingHorizontal: 10,
            gap: 6,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <TextInput
              style={{
                flex: 1,
                backgroundColor: colors.surface1,
                borderColor: colors.border,
                borderWidth: 1,
                borderRadius: 5,
                paddingHorizontal: 8,
                paddingVertical: 4,
                color: colors.foreground,
                fontSize: fsSm,
              }}
              placeholder="# stream (optional)"
              placeholderTextColor={colors.foregroundMuted}
              value={supersededInput}
              onChangeText={(text) => {
                setSupersededInput(text);
                if (validationError) setValidationError(null);
              }}
              autoCapitalize="none"
              autoCorrect={false}
              onKeyPress={(e) => {
                if (e.nativeEvent.key === "Escape") {
                  onClose();
                }
              }}
              onSubmitEditing={() => submitSuperseded()}
            />
            <Pressable
              accessibilityRole="button"
              disabled={pending}
              style={({ hovered, pressed }: HoverableState) => [
                {
                  paddingHorizontal: 9,
                  paddingVertical: 5,
                  borderRadius: 5,
                  backgroundColor: hovered || pressed ? colors.accent : colors.surface2,
                  opacity: pending ? 0.6 : 1,
                },
              ]}
              onPress={() => submitSuperseded()}
            >
              {({ hovered, pressed }: HoverableState) => (
                <Text
                  style={{
                    color: hovered || pressed ? colors.accentForeground : colors.foreground,
                    fontSize: fsSm,
                    fontWeight: "500",
                  }}
                >
                  Save
                </Text>
              )}
            </Pressable>
          </View>

          {candidates.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>Quick:</Text>
              {candidates.map((s) => (
                <Pressable
                  key={s.number}
                  accessibilityRole="button"
                  disabled={pending}
                  style={({ hovered, pressed }: HoverableState) => [
                    {
                      paddingHorizontal: 6,
                      paddingVertical: 2,
                      borderRadius: 4,
                      borderWidth: 1,
                      borderColor:
                        supersededBy === s.number ? colors.statusWarning : colors.border,
                      backgroundColor:
                        hovered || pressed ? colors.surface2 : colors.surface1,
                    },
                  ]}
                  onPress={() => submitSuperseded(s.number)}
                >
                  <Text
                    style={{
                      color: colors.foreground,
                      fontSize: fsXs,
                    }}
                    numberOfLines={1}
                  >
                    #{String(s.number).padStart(3, "0")}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          {validationError ? (
            <Text style={{ color: colors.statusDanger, fontSize: fsXs }}>
              {validationError}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
