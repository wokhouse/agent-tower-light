import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { BRIGHTNESS_PRESETS } from "../shared/constants";
import {
  DEFAULT_TOWER_SETTINGS,
  towerSettings,
  towerTestRpc,
  type TowerSettingsValues,
  type TowerTestAction,
} from "../shared/contracts";
import { MILESTONE_OPTIONS, type MilestoneTuneId } from "../shared/milestones";
import { useTowerStatusView } from "./status-query";

const UI = {
  borderWidth: 1,
  cardRadius: 10,
  chipRadius: 8,
  pillRadius: 999,
  cardPadding: 14,
  compactPadding: 16,
  regularPadding: 24,
  sectionGap: 16,
  rowGap: 8,
  togglePaddingY: 12,
  togglePaddingX: 14,
  toggleTextPaddingRight: 12,
  badgePaddingX: 10,
  badgePaddingY: 4,
  chipPaddingX: 12,
  chipPaddingY: 8,
  descriptionMarginTop: 2,
  headingFontSize: 16,
  labelFontSize: 14,
  bodyFontSize: 13,
  captionFontSize: 12,
  disabledOpacity: 0.5,
  enabledOpacity: 1,
  inactiveBandOpacity: 0.35,
  bandDotSize: 8,
} as const;

const BAND_COLORS = {
  blocked: "#ef4444",
  finished: "#22c55e",
  working: "#3b82f6",
} as const;

interface ToggleRowProps {
  readonly label: string;
  readonly description: string;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly colors: PluginSurfaceProps["theme"]["colors"];
}

function ToggleRow({
  label,
  description,
  value,
  disabled,
  onToggle,
  colors,
}: ToggleRowProps) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onToggle}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingVertical: UI.togglePaddingY,
        paddingHorizontal: UI.togglePaddingX,
        borderRadius: UI.cardRadius,
        borderWidth: UI.borderWidth,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        opacity: disabled ? UI.disabledOpacity : UI.enabledOpacity,
      }}
    >
      <View style={{ flex: 1, paddingRight: UI.toggleTextPaddingRight }}>
        <Text
          style={{
            color: colors.foreground,
            fontWeight: "600",
            fontSize: UI.labelFontSize,
          }}
        >
          {label}
        </Text>
        <Text
          style={{
            color: colors.foregroundMuted,
            fontSize: UI.captionFontSize,
            marginTop: UI.descriptionMarginTop,
          }}
        >
          {description}
        </Text>
      </View>
      <View
        style={{
          paddingHorizontal: UI.badgePaddingX,
          paddingVertical: UI.badgePaddingY,
          borderRadius: UI.pillRadius,
          backgroundColor: value ? colors.accent : colors.surface2,
        }}
      >
        <Text
          style={{
            color: value ? colors.accentForeground : colors.foregroundMuted,
            fontSize: UI.captionFontSize,
            fontWeight: "600",
          }}
        >
          {value ? "On" : "Off"}
        </Text>
      </View>
    </Pressable>
  );
}

const TEST_ACTIONS: readonly { readonly action: TowerTestAction; readonly label: string }[] = [
  { action: "blocked", label: "Red (Blocked)" },
  { action: "finished", label: "Green (Finished)" },
  { action: "working", label: "Blue (Working)" },
  { action: "chirp_blocked", label: "Blocked Chirp" },
  { action: "chirp_finished", label: "Finished Chirp" },
  { action: "all_on", label: "All On" },
  { action: "off", label: "All Off" },
  { action: "sync", label: "Sync Live" },
];

function tuneActionError(result: { error: unknown; data?: { ok: boolean; message: string } }): string | null {
  if (result.error != null) {
    return result.error instanceof Error ? result.error.message : String(result.error);
  }
  return result.data?.ok === false ? result.data.message : null;
}

export function TowerSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(towerSettings);
  const runTest = useRpc(towerTestRpc);
  const { status, unavailableReason, refetch } = useTowerStatusView();

  const testMutation = useMutation({
    mutationFn: (action: TowerTestAction) => runTest({ action }),
    onSuccess: () => {
      void refetch();
    },
  });

  const previewMutation = useMutation({
    mutationFn: (tune: MilestoneTuneId) => runTest({ action: "preview_tune", tune }),
  });
  const stopMutation = useMutation({
    mutationFn: () => runTest({ action: "stop_preview" }),
  });

  const values: TowerSettingsValues =
    settings.status === "ready" ? settings.values : DEFAULT_TOWER_SETTINGS;
  const revision = settings.status === "ready" ? settings.revision : null;
  const controlsDisabled = settings.status !== "ready" || settings.saving;
  const tuneChoicesDisabled = controlsDisabled || previewMutation.isPending || stopMutation.isPending;
  const canPreview = settings.status === "ready" && values.enabled && values.soundEnabled;
  const previewRequest = useRef({ id: 0, canPreview });
  previewRequest.current.canPreview = canPreview;

  const startPreview = (tune: MilestoneTuneId): void => {
    stopMutation.reset();
    previewMutation.mutate(tune);
  };

  const selectMilestoneTune = async (tune: MilestoneTuneId): Promise<void> => {
    if (tuneChoicesDisabled || revision === null || tune === values.milestoneTune) {
      return;
    }
    const requestId = ++previewRequest.current.id;
    const saved = await settings.save({ ...values, milestoneTune: tune }, revision);
    if (
      saved && canPreview && previewRequest.current.canPreview && previewRequest.current.id === requestId
    ) {
      startPreview(tune);
    }
  };

  const stopPreview = (): void => {
    previewRequest.current.id++;
    stopMutation.mutate();
  };

  const updateSettings = (patch: Partial<TowerSettingsValues>): void => {
    if (revision === null) {
      return;
    }
    void settings.save({ ...values, ...patch }, revision);
  };

  const styles = useMemo(
    () => ({
      container: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
      },
      content: {
        padding: layout.compact ? UI.compactPadding : UI.regularPadding,
        gap: UI.sectionGap,
      },
      card: {
        padding: UI.cardPadding,
        borderRadius: UI.cardRadius,
        borderWidth: UI.borderWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: UI.rowGap,
      },
      heading: {
        color: theme.colors.foreground,
        fontSize: UI.headingFontSize,
        fontWeight: "600" as const,
      },
      body: {
        color: theme.colors.foregroundMuted,
        fontSize: UI.bodyFontSize,
      },
      errorText: {
        color: theme.colors.statusWarning,
        fontSize: UI.captionFontSize,
      },
      row: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: UI.rowGap,
      },
      bandPill: (active: boolean) => ({
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: UI.rowGap,
        paddingHorizontal: UI.badgePaddingX,
        paddingVertical: UI.badgePaddingY,
        borderRadius: UI.pillRadius,
        borderWidth: UI.borderWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        opacity: active ? UI.enabledOpacity : UI.inactiveBandOpacity,
      }),
      chip: (active: boolean) => ({
        paddingHorizontal: UI.chipPaddingX,
        paddingVertical: UI.chipPaddingY,
        borderRadius: UI.chipRadius,
        borderWidth: UI.borderWidth,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
      }),
      chipText: (active: boolean) => ({
        color: active ? theme.colors.accentForeground : theme.colors.foreground,
        fontSize: UI.bodyFontSize,
        fontWeight: "500" as const,
      }),
    }),
    [layout.compact, theme.colors],
  );

  const syncSummary =
    status?.syncSource === "client"
      ? `Live sync · ${status.syncedHosts} host${status.syncedHosts === 1 ? "" : "s"}`
      : status?.syncSource === "cli"
        ? "Local CLI fallback"
        : null;
  const connectionSummary = status?.connected
    ? `Connected on ${status.port ?? "USB"}${syncSummary ? ` (${syncSummary})` : ""}`
    : (unavailableReason ?? status?.lastError ?? "Disconnected");

  const bands = [
    {
      key: "blocked",
      label: `Blocked: ${status?.counts.blocked ?? 0}`,
      active: status?.lights.blocked ?? false,
      color: BAND_COLORS.blocked,
    },
    {
      key: "finished",
      label: `Finished: ${status?.counts.finished ?? 0}`,
      active: status?.lights.finished ?? false,
      color: BAND_COLORS.finished,
    },
    {
      key: "working",
      label: `Working: ${status?.counts.working ?? 0}`,
      active: status?.lights.working ?? false,
      color: BAND_COLORS.working,
    },
  ] as const;

  const previewDisabled = tuneChoicesDisabled || !canPreview;
  const stopDisabled = stopMutation.isPending;
  const previewError = tuneActionError(previewMutation);
  const stoppedPreview =
    previewError === "Preview interrupted" && (stopMutation.isPending || stopMutation.data?.ok);
  const previewErrorMessage = tuneActionError(stopMutation) ?? (stoppedPreview ? null : previewError);
  const testErrorMessage =
    testMutation.error instanceof Error ? testMutation.error.message : null;

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <View style={styles.card}>
        <Text style={styles.heading}>Hardware Status</Text>
        <Text
          style={{
            color: status?.connected ? theme.colors.statusSuccess : theme.colors.statusWarning,
            fontSize: UI.bodyFontSize,
            fontWeight: "600",
          }}
        >
          {connectionSummary}
        </Text>
        <View style={styles.row}>
          {bands.map((band) => (
            <View key={band.key} style={styles.bandPill(band.active)}>
              <View
                style={{
                  width: UI.bandDotSize,
                  height: UI.bandDotSize,
                  borderRadius: UI.pillRadius,
                  backgroundColor: band.color,
                }}
              />
              <Text style={styles.body}>{band.label}</Text>
            </View>
          ))}
        </View>
        {settings.saveError ? (
          <Text style={styles.errorText}>Settings error: {settings.saveError}</Text>
        ) : null}
      </View>

      <ToggleRow
        label="Tower Light Enabled"
        description="Mirror Paseo workspace statuses to the USB tower"
        value={values.enabled}
        disabled={controlsDisabled}
        onToggle={() => updateSettings({ enabled: !values.enabled })}
        colors={theme.colors}
      />

      <ToggleRow
        label="Piezo Sound"
        description="Play audio chirps when workspaces change state"
        value={values.soundEnabled}
        disabled={controlsDisabled}
        onToggle={() => updateSettings({ soundEnabled: !values.soundEnabled })}
        colors={theme.colors}
      />

      <ToggleRow
        label="Chirp on Blocked"
        description="Inquisitive 4-note motif when a workspace needs input or fails"
        value={values.chirpOnBlocked}
        disabled={controlsDisabled || !values.soundEnabled}
        onToggle={() => updateSettings({ chirpOnBlocked: !values.chirpOnBlocked })}
        colors={theme.colors}
      />

      <ToggleRow
        label="Chirp on Finished"
        description="Rising 4-note arpeggio when a workspace finishes and needs review"
        value={values.chirpOnFinished}
        disabled={controlsDisabled || !values.soundEnabled}
        onToggle={() => updateSettings({ chirpOnFinished: !values.chirpOnFinished })}
        colors={theme.colors}
      />

      <View style={styles.card}>
        <Text style={styles.heading}>Milestone Tune</Text>
        <View accessibilityRole="radiogroup" accessibilityLabel="Milestone Tune" style={styles.row}>
          {MILESTONE_OPTIONS.map(({ id, label }) => {
            const active = values.milestoneTune === id;
            return (
              <Pressable
                key={id}
                accessibilityRole="radio"
                accessibilityState={{ checked: active, disabled: tuneChoicesDisabled }}
                disabled={tuneChoicesDisabled}
                onPress={() => {
                  void selectMilestoneTune(id);
                }}
                style={styles.chip(active)}
              >
                <Text style={styles.chipText(active)}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            disabled={previewDisabled}
            onPress={() => startPreview(values.milestoneTune)}
            style={[styles.chip(false), previewDisabled && { opacity: UI.disabledOpacity }]}
          >
            <Text style={styles.chipText(false)}>Preview</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={stopDisabled}
            onPress={stopPreview}
            style={[styles.chip(false), stopDisabled && { opacity: UI.disabledOpacity }]}
          >
            <Text style={styles.chipText(false)}>Stop Preview</Text>
          </Pressable>
        </View>
        {previewErrorMessage ? <Text style={styles.errorText}>{previewErrorMessage}</Text> : null}
      </View>

      <ToggleRow
        label="Include Remote Hosts"
        description="Mirror sessions running on remote Paseo gateway machines"
        value={values.includeRemoteHosts}
        disabled={controlsDisabled}
        onToggle={() => updateSettings({ includeRemoteHosts: !values.includeRemoteHosts })}
        colors={theme.colors}
      />

      <ToggleRow
        label="Include Background Workspaces"
        description="Count background helper workspaces on the tower"
        value={values.includeBackground}
        disabled={controlsDisabled}
        onToggle={() => updateSettings({ includeBackground: !values.includeBackground })}
        colors={theme.colors}
      />

      <View style={styles.card}>
        <Text style={styles.heading}>Brightness</Text>
        <View style={styles.row}>
          {BRIGHTNESS_PRESETS.map((preset) => {
            const active = values.brightness === preset.value;
            return (
              <Pressable
                key={preset.label}
                disabled={controlsDisabled}
                onPress={() => updateSettings({ brightness: preset.value })}
                style={styles.chip(active)}
              >
                <Text style={styles.chipText(active)}>{preset.label}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.heading}>Hardware Test</Text>
        <View style={styles.row}>
          {TEST_ACTIONS.map((item) => (
            <Pressable
              key={item.action}
              disabled={testMutation.isPending}
              onPress={() => testMutation.mutate(item.action)}
              style={styles.chip(false)}
            >
              <Text style={styles.chipText(false)}>{item.label}</Text>
            </Pressable>
          ))}
        </View>
        {testMutation.data ? <Text style={styles.body}>{testMutation.data.message}</Text> : null}
        {testErrorMessage ? <Text style={styles.errorText}>{testErrorMessage}</Text> : null}
      </View>
    </ScrollView>
  );
}
