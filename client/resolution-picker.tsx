import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, type PressableStateCallbackType, Text, View } from "react-native";
import type { StreamResolution, StreamStatus, StreamSummary } from "../shared/contracts";

type HoverableState = PressableStateCallbackType & { hovered?: boolean };
type ThemeColors = PluginWorkspacePanelProps["theme"]["colors"];

export interface StreamOutcomeStyle {
  label: string;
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
      color: colors.statusSuccess,
      icon: "CheckCircle2",
      muted: false,
    };
  }
  if (resolution === "abandoned") {
    return {
      label: "Abandoned",
      color: colors.foregroundMuted,
      icon: "Ban",
      muted: true,
    };
  }
  if (resolution === "superseded") {
    const suffix = supersededBy ? ` #${String(supersededBy).padStart(3, "0")}` : "";
    return {
      label: `Superseded${suffix}`,
      color: colors.statusWarning,
      icon: "CornerDownRight",
      muted: true,
    };
  }
  if (status === "active") {
    return {
      label: "Active",
      color: colors.statusSuccess,
      icon: null,
      muted: false,
    };
  }
  return {
    label: "Archived",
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
  colors,
  fontSize,
  onPress,
}: {
  status: StreamStatus;
  resolution?: StreamResolution | null;
  supersededBy?: number | null;
  open: boolean;
  pending: boolean;
  colors: ThemeColors;
  fontSize: number;
  onPress: () => void;
}) {
  const info = getStreamOutcomeStyle(status, resolution, supersededBy, colors);
  const hasResolution = resolution != null;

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
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: open
            ? colors.accent
            : hasResolution
              ? info.color
              : colors.border,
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
        {info.label}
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
  const [supersededMode, setSupersededMode] = useState(resolution === "superseded");
  const [supersededInput, setSupersededInput] = useState(
    supersededBy ? String(supersededBy) : "",
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    setSupersededMode(resolution === "superseded");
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

  const options: Array<{
    value: StreamResolution;
    label: string;
    icon: "CheckCircle2" | "Ban" | "CornerDownRight";
    color: string;
  }> = [
    { value: "completed", label: "Completed", icon: "CheckCircle2", color: colors.statusSuccess },
    { value: "abandoned", label: "Abandoned", icon: "Ban", color: colors.foregroundMuted },
    { value: "superseded", label: "Superseded", icon: "CornerDownRight", color: colors.statusWarning },
  ];

  return (
    <View
      style={{
        marginTop: 6,
        backgroundColor: colors.surface0,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 6,
        padding: 8,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        }}
      >
        <Text
          style={{
            color: colors.foregroundMuted,
            fontSize: fsXs,
            fontWeight: "600",
            textTransform: "uppercase",
            letterSpacing: 0.5,
          }}
        >
          Outcome · {status}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {resolution != null ? (
            <Pressable
              accessibilityRole="button"
              disabled={pending}
              style={({ hovered, pressed }: HoverableState) => [
                {
                  paddingHorizontal: 5,
                  paddingVertical: 2,
                  borderRadius: 4,
                },
                hovered || pressed ? { backgroundColor: colors.surface2 } : null,
              ]}
              onPress={() => onSave({ resolution: null, supersededBy: null })}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>Clear</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close outcome picker"
            style={({ hovered, pressed }: HoverableState) => [
              { padding: 2, borderRadius: 4 },
              hovered || pressed ? { backgroundColor: colors.surface2 } : null,
            ]}
            onPress={onClose}
          >
            <Icon name="X" size={12} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {options.map((opt) => {
          const active =
            opt.value === "superseded"
              ? supersededMode || resolution === "superseded"
              : resolution === opt.value && !supersededMode;
          return (
            <Pressable
              key={opt.value}
              accessibilityRole="button"
              accessibilityState={{ selected: active, disabled: pending }}
              disabled={pending}
              style={({ hovered, pressed }: HoverableState) => [
                {
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: active ? opt.color : colors.border,
                  backgroundColor:
                    hovered || pressed || active ? colors.surface2 : colors.surface1,
                },
              ]}
              onPress={() => {
                setValidationError(null);
                if (opt.value === "superseded") {
                  setSupersededMode(true);
                  return;
                }
                setSupersededMode(false);
                if (resolution === opt.value) {
                  onSave({ resolution: null, supersededBy: null });
                } else {
                  onSave({ resolution: opt.value, supersededBy: null });
                }
              }}
            >
              <Icon name={opt.icon} size={12} color={opt.color} />
              <Text
                style={{
                  color: active ? opt.color : colors.foreground,
                  fontSize: fsSm,
                  fontWeight: active ? "600" : "500",
                }}
              >
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {supersededMode ? (
        <View style={{ gap: 6 }}>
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
              placeholder="Replaced by stream # (optional)"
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
              <Text style={{ color: colors.foregroundMuted, fontSize: fsXs }}>Quick pick:</Text>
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
