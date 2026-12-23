import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useHosts, useRpc, useSettings, useWorkspaces } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { CLIENT_HEARTBEAT_MS } from "../shared/constants";
import {
  DEFAULT_TOWER_SETTINGS,
  towerSettings,
  towerSyncWorkspacesRpc,
  towerTestRpc,
  type SyncedWorkspaceInput,
} from "../shared/contracts";
import { SwitchRow } from "./switch-row";
import { useTowerStatusView } from "./status-query";

const BRIDGE_UI = {
  dotSize: 7,
  dotRadius: 999,
  dotGap: 4,
  inactiveOpacity: 0.25,
  activeOpacity: 1,
  popoverPadding: 14,
  popoverGap: 8,
  headingFontSize: 14,
  bodyFontSize: 12,
} as const;

const BAND_COLORS = {
  blocked: "#ef4444",
  finished: "#22c55e",
  working: "#3b82f6",
} as const;

const ACTIVE_INDICATORS: ReadonlySet<string> = new Set([
  "needs_input",
  "failed",
  "attention",
  "running",
  "waiting",
]);

function TowerStatusPopover({ theme }: PluginPopoverProps) {
  const hosts = useHosts();
  const { status, unavailableReason, refetch } = useTowerStatusView();
  const settings = useSettings(towerSettings);
  const runTest = useRpc(towerTestRpc);
  const [actionError, setActionError] = useState<string | null>(null);
  const onlineHosts = hosts.filter((entry) => entry.status === "online");

  const values = settings.status === "ready" ? settings.values : DEFAULT_TOWER_SETTINGS;
  const revision = settings.status === "ready" ? settings.revision : null;
  const hardwareReady = status !== null && status.connected;

  const togglePiezo = (): void => {
    if (revision === null) {
      return;
    }
    void settings.save({ ...values, soundEnabled: !values.soundEnabled }, revision);
  };

  const toggleLamp = async (): Promise<void> => {
    /* Turning a held lamp off must stay possible while the board is unreachable. */
    if (status === null || (!hardwareReady && !status.lamp)) {
      return;
    }
    const result = await runTest({
      action: status.lamp ? "lamp_off" : "lamp_on",
    }).catch((error: unknown) => ({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    }));
    setActionError(result.ok ? null : result.message);
    await refetch();
  };

  return (
    <View style={{ padding: BRIDGE_UI.popoverPadding, gap: BRIDGE_UI.popoverGap }}>
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: BRIDGE_UI.headingFontSize,
          fontWeight: "600",
        }}
      >
        Agent Tower Light
      </Text>
      <Text
        style={{
          color: status?.connected ? theme.colors.statusSuccess : theme.colors.statusWarning,
          fontSize: BRIDGE_UI.bodyFontSize,
          fontWeight: "600",
        }}
      >
        {status?.connected
          ? `Connected on ${status.port ?? "USB"}`
          : (unavailableReason ?? status?.lastError ?? "Disconnected")}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: BRIDGE_UI.bodyFontSize }}>
        {`Sync: ${status?.syncSource === "client" ? "live multi-host" : (status?.syncSource ?? "none")} (${status?.syncedHosts ?? 0} host${status?.syncedHosts === 1 ? "" : "s"})`}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: BRIDGE_UI.bodyFontSize }}>
        {`Blocked ${status?.counts.blocked ?? 0} · Finished ${status?.counts.finished ?? 0} · Working ${status?.counts.working ?? 0}`}
      </Text>
      <SwitchRow
        label="Desk Lamp"
        value={status?.lamp ?? false}
        disabled={!hardwareReady && !status?.lamp}
        onToggle={() => {
          void toggleLamp();
        }}
        colors={theme.colors}
      />
      <SwitchRow
        label="Piezo Sound"
        value={values.soundEnabled}
        disabled={settings.status !== "ready" || settings.saving}
        onToggle={togglePiezo}
        colors={theme.colors}
      />
      {(actionError ?? settings.saveError) ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: BRIDGE_UI.bodyFontSize }}>
          {actionError ?? settings.saveError}
        </Text>
      ) : null}
      {onlineHosts.length > 1 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: BRIDGE_UI.bodyFontSize }}>
          {`Hosts: ${onlineHosts.map((entry) => entry.label).join(", ")}`}
        </Text>
      ) : null}
    </View>
  );
}

export function TowerSidebarBridge({ host, openPopover, theme }: PluginSidebarItemProps) {
  const settings = useSettings(towerSettings);
  const hosts = useHosts();
  const syncWorkspaces = useRpc(towerSyncWorkspacesRpc);

  const values = settings.status === "ready" ? settings.values : DEFAULT_TOWER_SETTINGS;
  const includeBackground = values.includeBackground;
  const includeRemoteHosts = values.includeRemoteHosts;
  const localHostId = host.id;

  const onlineHostIds = useMemo(
    () =>
      new Set(
        hosts.filter((entry) => entry.status === "online").map((entry) => entry.serverId),
      ),
    [hosts],
  );

  const grouped = useWorkspaces({
    where: (workspace) =>
      workspace.archivingAt === null &&
      (includeBackground || !workspace.background) &&
      (includeRemoteHosts
        ? workspace.hostId === localHostId || onlineHostIds.has(workspace.hostId)
        : workspace.hostId === localHostId),
    groupBy: (workspace) => workspace.indicator,
  });

  const payload = useMemo(() => {
    const workspaces: SyncedWorkspaceInput[] = grouped
      .filter((group) => ACTIVE_INDICATORS.has(group.key))
      .flatMap((group) =>
        group.items.map((ref) => ({
          id: `${ref.hostId}:${ref.id}`,
          status: group.key,
          background: false,
        })),
      );
    const onlineCount = includeRemoteHosts
      ? Math.max(1, hosts.filter((entry) => entry.status === "online").length)
      : 1;
    const signature = `${onlineCount}|${workspaces
      .map((entry) => `${entry.id}=${entry.status}`)
      .sort()
      .join(",")}`;
    return { workspaces, hostCount: onlineCount, signature };
  }, [grouped, hosts, includeRemoteHosts]);

  const latestPayloadRef = useRef(payload);
  latestPayloadRef.current = payload;

  useEffect(() => {
    void syncWorkspaces({
      workspaces: payload.workspaces,
      hostCount: payload.hostCount,
    }).catch(() => undefined);
  }, [payload.signature, syncWorkspaces]);

  useEffect(() => {
    const timer = setInterval(() => {
      const current = latestPayloadRef.current;
      void syncWorkspaces({
        workspaces: current.workspaces,
        hostCount: current.hostCount,
      }).catch(() => undefined);
    }, CLIENT_HEARTBEAT_MS);
    return () => clearInterval(timer);
  }, [syncWorkspaces]);

  const { status } = useTowerStatusView();

  const lights = status?.lights;
  const dots = [
    { key: "blocked", active: lights?.blocked ?? false, color: BAND_COLORS.blocked },
    { key: "finished", active: lights?.finished ?? false, color: BAND_COLORS.finished },
    { key: "working", active: lights?.working ?? false, color: BAND_COLORS.working },
  ] as const;

  const dotStyle = (color: string, active: boolean) => ({
    width: BRIDGE_UI.dotSize,
    height: BRIDGE_UI.dotSize,
    borderRadius: BRIDGE_UI.dotRadius,
    backgroundColor: color,
    opacity: active ? BRIDGE_UI.activeOpacity : BRIDGE_UI.inactiveOpacity,
  });

  return (
    <SidebarRow
      icon="Lightbulb"
      label="Tower Light"
      onPress={() => openPopover(TowerStatusPopover)}
      trailing={
        <View style={{ flexDirection: "row", alignItems: "center", gap: BRIDGE_UI.dotGap }}>
          {status === null ? (
            <View style={dotStyle(theme.colors.statusWarning, true)} />
          ) : (
            dots.map((dot) => <View key={dot.key} style={dotStyle(dot.color, dot.active)} />)
          )}
        </View>
      }
    />
  );
}
