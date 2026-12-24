import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  BLOCKED_CHIME_OPTIONS,
  MAX_MILESTONE_MINUTES,
  MIN_MILESTONE_MINUTES,
  SUCCESS_CHIME_OPTIONS,
  type BlockedChimeId,
  type SuccessChimeId,
} from "../shared/chimes";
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
  headingFontSize: 16,
  labelFontSize: 14,
  bodyFontSize: 13,
  captionFontSize: 12,
  disabledOpacity: 0.5,
  enabledOpacity: 1,
  inactiveBandOpacity: 0.35,
  bandDotSize: 8,
  thresholdInputWidth: 64,
} as const;

const BAND_COLORS = {
  blocked: "#ef4444",
  finished: "#22c55e",
  working: "#3b82f6",
} as const;

interface ToggleRowProps {
  readonly label: string;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly colors: PluginSurfaceProps["theme"]["colors"];
}

function ToggleRow({
  label,
  value,
  disabled,
  onToggle,
  colors,
}: ToggleRowProps) {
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

type SoundChoiceField = "milestoneTune" | "successChime" | "blockedChime";
type SoundPreview =
  | { action: "preview_tune"; tune: MilestoneTuneId }
  | { action: "preview_success"; successChime: SuccessChimeId }
  | { action: "preview_blocked"; blockedChime: BlockedChimeId };

function previewActionError(result: { error: unknown; data?: { ok: boolean; message: string } }): string | null {
  if (result.error != null) {
    return result.error instanceof Error ? result.error.message : String(result.error);
  }
  return result.data?.ok === false ? result.data.message : null;
}

const parseThreshold = (text: string): number => /^\d+$/.test(text.trim()) ? Number(text) : Number.NaN;

export function TowerSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(towerSettings);
  const runTest = useRpc(towerTestRpc);
  const { status, unavailableReason, refetch } = useTowerStatusView();
  const [thresholdDraft, setThresholdDraft] = useState<{ text: string; revision: string } | null>(null);

  const testMutation = useMutation({
    mutationFn: (action: TowerTestAction) => runTest({ action }),
    onSuccess: () => {
      void refetch();
    },
  });

  const values: TowerSettingsValues =
    settings.status === "ready" ? settings.values : DEFAULT_TOWER_SETTINGS;
  const revision = settings.status === "ready" ? settings.revision : null;
  const controlsDisabled = settings.status !== "ready" || settings.saving;
  const canPreview = settings.status === "ready" && values.enabled && values.soundEnabled;
  // A second tap can arrive before the disabled controls have rendered.
  const previewRequest = useRef({ id: 0, canPreview, savingChoice: false, previewing: false, stopping: false });
  previewRequest.current.canPreview = canPreview;
  const soundRequestPending = () => {
    const { savingChoice, previewing, stopping } = previewRequest.current;
    return savingChoice || previewing || stopping;
  };

  const previewMutation = useMutation({
    mutationFn: (preview: SoundPreview) => runTest(preview),
    onSettled: () => { previewRequest.current.previewing = false; },
  });
  const stopMutation = useMutation({
    mutationFn: () => runTest({ action: "stop_preview" }),
    onSettled: () => { previewRequest.current.stopping = false; },
  });
  const soundChoicesDisabled = controlsDisabled || previewMutation.isPending || stopMutation.isPending;

  const startPreview = (preview: SoundPreview): void => {
    const request = previewRequest.current;
    if (!request.canPreview || soundRequestPending()) return;
    request.previewing = true;
    stopMutation.reset();
    previewMutation.mutate(preview);
  };

  const selectSound = async <Field extends SoundChoiceField>(
    field: Field,
    id: TowerSettingsValues[Field],
    preview: SoundPreview,
  ): Promise<void> => {
    if (soundChoicesDisabled || soundRequestPending() || revision === null || id === values[field]) {
      return;
    }
    const request = previewRequest.current;
    const requestId = ++request.id;
    request.savingChoice = true;
    const saved = await settings.save({ ...values, [field]: id }, revision);
    request.savingChoice = false;
    if (saved && canPreview && request.id === requestId) startPreview(preview);
  };

  const stopPreview = (): void => {
    const request = previewRequest.current;
    if (request.stopping) return;
    request.id++;
    request.stopping = true;
    stopMutation.mutate();
  };

  const updateSettings = (patch: Partial<TowerSettingsValues>): void => {
    if (controlsDisabled || revision === null) {
      return;
    }
    void settings.save({ ...values, ...patch }, revision);
  };

  const savedThreshold = String(values.milestoneMinutes);
  const thresholdText = thresholdDraft?.revision === revision ? thresholdDraft.text : savedThreshold;
  const minutes = parseThreshold(thresholdText);
  const validThreshold = minutes >= MIN_MILESTONE_MINUTES && minutes <= MAX_MILESTONE_MINUTES;
  const thresholdUnchanged = minutes === values.milestoneMinutes;
  const thresholdSaveDisabled = controlsDisabled || !validThreshold || thresholdUnchanged;
  const saveThreshold = (): void => {
    if (thresholdSaveDisabled) return;
    setThresholdDraft(null);
    updateSettings({ milestoneMinutes: minutes });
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
      previewBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: UI.rowGap,
        paddingVertical: UI.rowGap,
        paddingHorizontal: layout.compact ? UI.compactPadding : UI.regularPadding,
        borderTopWidth: UI.borderWidth,
        borderColor: theme.colors.border,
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
      cardHeader: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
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

  const previewDisabled = soundChoicesDisabled || !canPreview;
  const stopDisabled = stopMutation.isPending;
  const previewError = previewActionError(previewMutation);
  const stoppedPreview =
    previewError === "Preview interrupted" && (stopMutation.isPending || stopMutation.data?.ok);
  const previewErrorMessage = previewActionError(stopMutation) ?? (stoppedPreview ? null : previewError);
  const testErrorMessage =
    testMutation.error instanceof Error ? testMutation.error.message : null;

  function renderSoundChoice<Field extends SoundChoiceField>(
    label: string,
    field: Field,
    options: readonly { id: TowerSettingsValues[Field]; label: string }[],
    toPreview: (id: TowerSettingsValues[Field]) => SoundPreview,
    details?: ReactNode,
  ) {
    const selected = values[field];
    return (
      <View style={styles.card}>
        <View style={styles.cardHeader}>
          <Text style={styles.heading}>{label}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Preview ${label}`}
            disabled={previewDisabled}
            onPress={() => {
              if (!previewDisabled) startPreview(toPreview(selected));
            }}
            style={[styles.chip(false), previewDisabled && { opacity: UI.disabledOpacity }]}
          >
            <Text style={styles.chipText(false)}>Preview</Text>
          </Pressable>
        </View>
        <View accessibilityRole="radiogroup" accessibilityLabel={label} style={styles.row}>
          {options.map(({ id, label }) => {
            const active = selected === id;
            return (
              <Pressable
                key={id}
                accessibilityRole="radio"
                accessibilityState={{ checked: active, disabled: soundChoicesDisabled }}
                disabled={soundChoicesDisabled}
                onPress={() => {
                  void selectSound(field, id, toPreview(id));
                }}
                style={styles.chip(active)}
              >
                <Text style={styles.chipText(active)}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
        {details}
      </View>
    );
  }

  const content = (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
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
        value={values.enabled}
        disabled={controlsDisabled}
        onToggle={() => updateSettings({ enabled: !values.enabled })}
        colors={theme.colors}
      />

      <ToggleRow
        label="Piezo Sound"
        value={values.soundEnabled}
        disabled={controlsDisabled}
        onToggle={() => updateSettings({ soundEnabled: !values.soundEnabled })}
        colors={theme.colors}
      />

      <ToggleRow
        label="Chirp on Blocked"
        value={values.chirpOnBlocked}
        disabled={controlsDisabled || !values.soundEnabled}
        onToggle={() => updateSettings({ chirpOnBlocked: !values.chirpOnBlocked })}
        colors={theme.colors}
      />

      <ToggleRow
        label="Chirp on Finished"
        value={values.chirpOnFinished}
        disabled={controlsDisabled || !values.soundEnabled}
        onToggle={() => updateSettings({ chirpOnFinished: !values.chirpOnFinished })}
        colors={theme.colors}
      />

      <ToggleRow
        label="Milestone Tunes"
        value={values.milestoneEnabled}
        disabled={controlsDisabled}
        onToggle={() => updateSettings({ milestoneEnabled: !values.milestoneEnabled })}
        colors={theme.colors}
      />

      {renderSoundChoice(
        "Milestone Tune", "milestoneTune", MILESTONE_OPTIONS, (tune) => ({ action: "preview_tune", tune }),
        <View style={{ gap: UI.rowGap }}>
          <View style={[styles.row, { alignItems: "center" }]}>
            <Text style={styles.body}>Threshold (minutes)</Text>
            <TextInput
              accessibilityLabel="Threshold (minutes)"
              inputMode="numeric"
              editable={!controlsDisabled}
              value={thresholdText}
              onChangeText={(text) => {
                if (revision !== null) setThresholdDraft({ text, revision });
              }}
              onBlur={() => {
                setThresholdDraft(draft => draft && draft.revision === revision &&
                  parseThreshold(draft.text) === values.milestoneMinutes ? null : draft);
              }}
              style={[styles.chip(false), styles.chipText(false), { minWidth: UI.thresholdInputWidth }]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Save Threshold"
              disabled={thresholdSaveDisabled}
              onPress={saveThreshold}
              style={[styles.chip(false), thresholdSaveDisabled && { opacity: UI.disabledOpacity }]}
            >
              <Text style={styles.chipText(false)}>Save</Text>
            </Pressable>
          </View>
          {!validThreshold ? (
            <Text accessibilityLiveRegion="polite" style={styles.errorText}>
              Enter a whole number from {MIN_MILESTONE_MINUTES} to {MAX_MILESTONE_MINUTES}.
            </Text>
          ) : null}
        </View>,
      )}
      {renderSoundChoice("Success Chime", "successChime", SUCCESS_CHIME_OPTIONS, (successChime) => ({
        action: "preview_success", successChime,
      }))}
      {renderSoundChoice("Blocked Chime", "blockedChime", BLOCKED_CHIME_OPTIONS, (blockedChime) => ({
        action: "preview_blocked", blockedChime,
      }))}

      <ToggleRow
        label="Include Remote Hosts"
        value={values.includeRemoteHosts}
        disabled={controlsDisabled}
        onToggle={() => updateSettings({ includeRemoteHosts: !values.includeRemoteHosts })}
        colors={theme.colors}
      />

      <ToggleRow
        label="Include Background Workspaces"
        value={values.includeBackground}
        disabled={controlsDisabled}
        onToggle={() => updateSettings({ includeBackground: !values.includeBackground })}
        colors={theme.colors}
      />

      <View style={styles.card}>
        <Text style={styles.heading}>Brightness</Text>
        <View accessibilityRole="radiogroup" accessibilityLabel="Brightness" style={styles.row}>
          {BRIGHTNESS_PRESETS.map((preset) => {
            const active = values.brightness === preset.value;
            return (
              <Pressable
                key={preset.label}
                accessibilityRole="radio"
                accessibilityLabel={preset.label}
                accessibilityState={{ checked: active, disabled: controlsDisabled }}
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

      <ToggleRow
        label="Invert LED Order"
        value={values.invertLedOrder}
        disabled={controlsDisabled}
        onToggle={() => updateSettings({ invertLedOrder: !values.invertLedOrder })}
        colors={theme.colors}
      />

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

  return (
    <View style={styles.container}>
      {content}
      <View style={styles.previewBar}>
        {previewErrorMessage ? (
          <Text accessibilityLiveRegion="polite" style={[styles.errorText, { flex: 1 }]}>
            {previewErrorMessage}
          </Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          disabled={stopDisabled}
          onPress={stopPreview}
          style={[styles.chip(false), stopDisabled && { opacity: UI.disabledOpacity }]}
        >
          <Text style={styles.chipText(false)}>Stop Preview</Text>
        </Pressable>
      </View>
    </View>
  );
}
