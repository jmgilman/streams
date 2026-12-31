import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, type PressableStateCallbackType, Text, View } from "react-native";

type HoverableState = PressableStateCallbackType & { hovered?: boolean };

/** Title row of a Stream panel section: the title collapses the section, `action` stays a separate control. */
export function SectionHeader({ title, open, onToggle, theme, pad, action }: {
  title: string;
  open: boolean;
  onToggle: () => void;
  theme: PluginWorkspacePanelProps["theme"];
  /** Horizontal padding, for sections whose rows run edge to edge. */
  pad?: number;
  action?: ReactNode;
}) {
  const { colors } = theme;
  const fontSize = Math.max(10, (theme.fontSize?.sm ?? 12) - 1);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: pad }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}, ${open ? "collapse" : "expand"}`}
        accessibilityState={{ expanded: open }}
        aria-expanded={open}
        onPress={onToggle}
        style={({ hovered, pressed }: HoverableState) => [
          { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4, marginLeft: -4, paddingLeft: 2, paddingVertical: 3, borderRadius: 4 },
          hovered || pressed ? { backgroundColor: colors.surface2 } : null,
        ]}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
        <Text
          numberOfLines={1}
          style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.6 }}
        >
          {title}
        </Text>
      </Pressable>
      {action}
    </View>
  );
}
