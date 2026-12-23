import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";

const SWITCH_UI = {
  borderWidth: 1,
  radius: 8,
  pillRadius: 999,
  paddingX: 12,
  paddingY: 8,
  labelFontSize: 13,
  captionFontSize: 11,
  disabledOpacity: 0.5,
} as const;

interface SwitchRowProps {
  readonly label: string;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly colors: PluginSurfaceProps["theme"]["colors"];
}

/** One-line switch for dense surfaces like popovers; Settings uses the roomier ToggleRow. */
export function SwitchRow({ label, value, disabled, onToggle, colors }: SwitchRowProps) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={onToggle}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: SWITCH_UI.paddingX,
        paddingVertical: SWITCH_UI.paddingY,
        paddingHorizontal: SWITCH_UI.paddingX,
        borderRadius: SWITCH_UI.radius,
        borderWidth: SWITCH_UI.borderWidth,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        opacity: disabled ? SWITCH_UI.disabledOpacity : 1,
      }}
    >
      <Text
        style={{
          flex: 1,
          color: colors.foreground,
          fontSize: SWITCH_UI.labelFontSize,
        }}
      >
        {label}
      </Text>
      <View
        style={{
          paddingHorizontal: SWITCH_UI.paddingX,
          paddingVertical: 3,
          borderRadius: SWITCH_UI.pillRadius,
          backgroundColor: value ? colors.accent : colors.surface2,
        }}
      >
        <Text
          style={{
            color: value ? colors.accentForeground : colors.foregroundMuted,
            fontSize: SWITCH_UI.captionFontSize,
            fontWeight: "600",
          }}
        >
          {value ? "On" : "Off"}
        </Text>
      </View>
    </Pressable>
  );
}
