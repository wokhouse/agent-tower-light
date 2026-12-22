import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useHosts, useRpc, useSettings, useWorkspaces } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { Text, View } from "react-native";
import { CLIENT_HEARTBEAT_MS, STATUS_REFETCH_INTERVAL_MS } from "../shared/constants";
import {
  DEFAULT_TOWER_SETTINGS,
  towerSettings,
  towerStatusRpc,
  towerSyncWorkspacesRpc,
  type SyncedWorkspaceInput,
} from "../shared/contracts";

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
  const fetchStatus = useRpc(towerStatusRpc);
  const statusQuery = useQuery({
    queryKey: ["agent-tower-light", "status"],
    queryFn: () => fetchStatus({}),
    refetchInterval: STATUS_REFETCH_INTERVAL_MS,
  });

  const status = statusQuery.data;
  const onlineHosts = hosts.filter((entry) => entry.status === "online");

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
          : (status?.lastError ?? "Disconnected")}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: BRIDGE_UI.bodyFontSize }}>
        {`Sync: ${status?.syncSource === "client" ? "live multi-host" : (status?.syncSource ?? "none")} (${status?.syncedHosts ?? 0} host${status?.syncedHosts === 1 ? "" : "s"})`}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: BRIDGE_UI.bodyFontSize }}>
        {`Blocked ${status?.counts.blocked ?? 0} · Finished ${status?.counts.finished ?? 0} · Working ${status?.counts.working ?? 0}`}
      </Text>
      {onlineHosts.length > 1 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: BRIDGE_UI.bodyFontSize }}>
          {`Hosts: ${onlineHosts.map((entry) => entry.label).join(", ")}`}
        </Text>
      ) : null}
    </View>
  );
}

export function TowerSidebarBridge({ host, openPopover }: PluginSidebarItemProps) {
  const settings = useSettings(towerSettings);
  const hosts = useHosts();
  const syncWorkspaces = useRpc(towerSyncWorkspacesRpc);
  const fetchStatus = useRpc(towerStatusRpc);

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

  const statusQuery = useQuery({
    queryKey: ["agent-tower-light", "status"],
    queryFn: () => fetchStatus({}),
    refetchInterval: STATUS_REFETCH_INTERVAL_MS,
  });

  const lights = statusQuery.data?.lights;
  const dots = [
    { key: "blocked", active: lights?.blocked ?? false, color: BAND_COLORS.blocked },
    { key: "finished", active: lights?.finished ?? false, color: BAND_COLORS.finished },
    { key: "working", active: lights?.working ?? false, color: BAND_COLORS.working },
  ] as const;

  const label =
    payload.hostCount > 1 ? `Tower Light (${payload.hostCount})` : "Tower Light";

  return (
    <SidebarRow
      icon="Lightbulb"
      label={label}
      onPress={() => openPopover(TowerStatusPopover)}
      trailing={
        <View style={{ flexDirection: "row", alignItems: "center", gap: BRIDGE_UI.dotGap }}>
          {dots.map((dot) => (
            <View
              key={dot.key}
              style={{
                width: BRIDGE_UI.dotSize,
                height: BRIDGE_UI.dotSize,
                borderRadius: BRIDGE_UI.dotRadius,
                backgroundColor: dot.color,
                opacity: dot.active ? BRIDGE_UI.activeOpacity : BRIDGE_UI.inactiveOpacity,
              }}
            />
          ))}
        </View>
      }
    />
  );
}
