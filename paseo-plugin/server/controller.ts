import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { execCommand } from "@getpaseo/plugin/server";
import {
  CHIRP_COOLDOWN_MS,
  CLIENT_SYNC_TTL_MS,
  CLI_TIMEOUT_MS,
  COLD_WAKE_RESEND_MS,
  HOMEBREW_PASEO_BIN_PATH,
  KEEPALIVE_INTERVAL_MS,
  PASEO_APP_BIN_PATH,
  POLL_INTERVAL_MS,
  TEST_HOLD_MS,
  USR_LOCAL_PASEO_BIN_PATH,
} from "../shared/constants";
import {
  DEFAULT_TOWER_SETTINGS,
  towerSettings,
  towerStatusRpc,
  towerSyncWorkspacesRpc,
  towerTestRpc,
  type SyncSource,
  type TowerLights,
  type TowerSettingsSchema,
  type TowerSettingsValues,
  type TowerStatus,
  type TowerTestAction,
} from "../shared/contracts";
import {
  EMPTY_COUNTS,
  EMPTY_LIGHTS,
  WorkspaceEntrySchema,
  computeTowerTransition,
  formatChirpCommand,
  formatLampCommand,
  formatStateCommand,
  lightsEqual,
  parseWorkspaceCliOutput,
  type NormalizedWorkspace,
  type ParseWorkspacesResult,
  type TowerSnapshot,
} from "./state";
import { createTowerTransport, type TowerTransport } from "./usb";

const LOCAL_HOST_COUNT = 1;

export interface TowerControllerDeps {
  readonly transport?: TowerTransport;
  readonly fetchWorkspaces?: () => Promise<ParseWorkspacesResult>;
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
  readonly testHoldMs?: number;
  readonly coldWakeResendMs?: number;
  readonly clientSyncTtlMs?: number;
  readonly keepaliveIntervalMs?: number;
}

interface ControllerState {
  settings: TowerSettingsValues;
  settingsLoaded: boolean;
  previousSnapshot: TowerSnapshot | null;
  lastSentLights: TowerLights | null;
  lastSentBrightness: number | null;
  lastChirpAt: number;
  testHoldUntil: number;
  lastClientSyncAt: number | null;
  lastClientWorkspaces: readonly NormalizedWorkspace[] | null;
  activeSource: SyncSource;
  syncedHosts: number;
  lampEngaged: boolean;
  lastSentLampBrightness: number | null;
  lastLoggedError: string | null;
  refreshInFlight: boolean;
  disposed: boolean;
  pollTimer: ReturnType<typeof setInterval> | null;
  keepaliveTimer: ReturnType<typeof setInterval> | null;
}

const resolvePaseoBinary = (): string => {
  const candidates = [
    join(homedir(), ".local", "bin", "paseo"),
    PASEO_APP_BIN_PATH,
    HOMEBREW_PASEO_BIN_PATH,
    USR_LOCAL_PASEO_BIN_PATH,
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? "paseo";
};

const fetchWorkspacesFromCli = async (
  paseoBin: string,
  includeBackground: boolean,
): Promise<ParseWorkspacesResult> => {
  const args = includeBackground
    ? ["workspace", "ls", "--background", "--json"]
    : ["workspace", "ls", "--json"];
  const result = await execCommand(paseoBin, args, {
    timeout: CLI_TIMEOUT_MS,
  }).then(
    (res) => ({ ok: true as const, stdout: res.stdout }),
    (error: unknown) => ({
      ok: false as const,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  if (!result.ok) {
    return { ok: false, error: `paseo CLI failed (${paseoBin}): ${result.error}` };
  }
  return parseWorkspaceCliOutput(result.stdout);
};

const fetchWorkspacesFromApi = async (
  paseo: PaseoApi,
): Promise<readonly NormalizedWorkspace[] | null> => {
  const result = await paseo.workspaces.list({ includeBackground: true }).then(
    (res) => ({ ok: true as const, res }),
    () => ({ ok: false as const }),
  );
  if (!result.ok) {
    return null;
  }
  return result.res.entries.reduce<readonly NormalizedWorkspace[]>((acc, entry) => {
    const parsed = WorkspaceEntrySchema.safeParse(entry);
    return parsed.success ? [...acc, parsed.data] : acc;
  }, []);
};

const isAnyLightOn = (lights: TowerLights | null): boolean =>
  lights !== null && (lights.blocked || lights.finished || lights.working);

const sleepMs = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export const startTowerController = (
  server: PluginServerContext,
  deps: TowerControllerDeps = {},
): (() => Promise<void>) => {
  const paseoBin = resolvePaseoBinary();
  const transport = deps.transport ?? createTowerTransport();
  const fetchWorkspaces =
    deps.fetchWorkspaces ??
    (() => fetchWorkspacesFromCli(paseoBin, state.settings.includeBackground));
  const now = deps.now ?? (() => Date.now());
  const pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
  const testHoldMs = deps.testHoldMs ?? TEST_HOLD_MS;
  const coldWakeResendMs = deps.coldWakeResendMs ?? COLD_WAKE_RESEND_MS;
  const clientSyncTtlMs = deps.clientSyncTtlMs ?? CLIENT_SYNC_TTL_MS;
  const keepaliveIntervalMs = deps.keepaliveIntervalMs ?? KEEPALIVE_INTERVAL_MS;

  console.log(`[agent-tower-light] Starting controller (paseo=${paseoBin})`);

  const state: ControllerState = {
    settings: DEFAULT_TOWER_SETTINGS,
    settingsLoaded: false,
    previousSnapshot: null,
    lastSentLights: null,
    lastSentBrightness: null,
    lastChirpAt: 0,
    testHoldUntil: 0,
    lastClientSyncAt: null,
    lastClientWorkspaces: null,
    activeSource: "none",
    syncedHosts: 0,
    lampEngaged: false,
    lastSentLampBrightness: null,
    lastLoggedError: null,
    refreshInFlight: false,
    disposed: false,
    pollTimer: null,
    keepaliveTimer: null,
  };

  const isClientSyncFresh = (): boolean =>
    state.lastClientSyncAt !== null && now() - state.lastClientSyncAt < clientSyncTtlMs;

  const applySettingsState = (
    settingsState: PluginSettingsState<typeof TowerSettingsSchema>,
  ): void => {
    state.settings =
      settingsState.status === "ready" ? settingsState.values : DEFAULT_TOWER_SETTINGS;
  };

  const pushLightsToHardware = async (lights: TowerLights, force: boolean): Promise<boolean> => {
    const effectiveLights: TowerLights = state.settings.enabled ? lights : EMPTY_LIGHTS;
    const brightness = state.settings.brightness;
    const unchanged =
      !force &&
      transport.getStatus().connected &&
      lightsEqual(state.lastSentLights, effectiveLights) &&
      state.lastSentBrightness === brightness;
    if (unchanged) {
      return true;
    }

    const wakingFromOff =
      (!isAnyLightOn(state.lastSentLights) || force) && isAnyLightOn(effectiveLights);
    const cmd = formatStateCommand(effectiveLights, brightness);
    const sent = await transport.sendLine(cmd);
    if (sent && wakingFromOff && coldWakeResendMs > 0 && !state.disposed) {
      await sleepMs(coldWakeResendMs);
      if (!state.disposed) {
        await transport.sendLine(cmd);
      }
    }
    if (sent) {
      state.lastSentLights = effectiveLights;
      state.lastSentBrightness = brightness;
      console.log(`[agent-tower-light] State -> ${cmd.trim()}`);
    } else {
      console.error(
        `[agent-tower-light] Failed to send ${cmd.trim()}: ${transport.getStatus().lastError ?? "unknown"}`,
      );
    }
    return sent;
  };

  const applyWorkspaces = async (
    workspaces: readonly NormalizedWorkspace[],
    forceWrite: boolean,
    suppressChirp = false,
  ): Promise<void> => {
    if (state.disposed || !state.settingsLoaded) {
      return;
    }

    const stillConnected = await transport.checkConnection();
    const { snapshot, chirp } = computeTowerTransition(
      state.previousSnapshot,
      workspaces,
      state.settings,
    );
    state.previousSnapshot = snapshot;

    const inTestHold = !forceWrite && now() < state.testHoldUntil;
    if (inTestHold) {
      return;
    }

    /* A hand-set lamp outranks the mirror until the user turns it off. The lamp frame
       is re-asserted after a drop or a brightness change: that write is what reopens
       the transport, and the board comes back at the set level instead of the firmware
       default. Counts and chirps keep running over a white tower. */
    let sent = true;
    if (state.lampEngaged) {
      if (!stillConnected || state.lastSentLampBrightness !== state.settings.brightness) {
        sent = await transport.sendLine(formatLampCommand(state.settings.brightness));
        if (sent) {
          state.lastSentLampBrightness = state.settings.brightness;
        }
      }
    } else {
      sent = await pushLightsToHardware(snapshot.lights, forceWrite || !stillConnected);
    }
    if (!sent || suppressChirp || chirp === null) {
      return;
    }

    const timestamp = now();
    if (timestamp - state.lastChirpAt < CHIRP_COOLDOWN_MS && chirp !== "blocked") {
      return;
    }
    state.lastChirpAt = timestamp;
    await transport.sendLine(formatChirpCommand(chirp));
  };

  const refreshFromSource = async (
    forceWrite = false,
    suppressChirp = false,
  ): Promise<void> => {
    if (state.disposed || !state.settingsLoaded || state.refreshInFlight) {
      return;
    }
    if (isClientSyncFresh()) {
      if (forceWrite && state.lastClientWorkspaces !== null) {
        await applyWorkspaces(state.lastClientWorkspaces, true, suppressChirp);
      }
      return;
    }

    state.refreshInFlight = true;
    const outcome = await fetchWorkspaces();
    if (state.disposed || isClientSyncFresh()) {
      state.refreshInFlight = false;
      if (forceWrite && !state.disposed && state.lastClientWorkspaces !== null) {
        await applyWorkspaces(state.lastClientWorkspaces, true, suppressChirp);
      }
      return;
    }
    if (!outcome.ok) {
      state.refreshInFlight = false;
      if (state.lastLoggedError !== outcome.error) {
        state.lastLoggedError = outcome.error;
        console.error(`[agent-tower-light] ${outcome.error}`);
      }
      return;
    }
    state.lastLoggedError = null;
    const sourceChanged = state.activeSource !== "cli";
    state.activeSource = "cli";
    state.syncedHosts = LOCAL_HOST_COUNT;
    await applyWorkspaces(outcome.workspaces, forceWrite, suppressChirp || sourceChanged).finally(
      () => {
        state.refreshInFlight = false;
      },
    );
  };

  const triggerBackgroundRefresh = (): Promise<void> => {
    void refreshFromSource(false);
    return Promise.resolve();
  };

  const startPolling = (): void => {
    if (state.disposed || state.pollTimer !== null) {
      return;
    }
    state.pollTimer = setInterval(() => {
      void refreshFromSource(false);
    }, pollIntervalMs);
    if (keepaliveIntervalMs > 0) {
      state.keepaliveTimer = setInterval(() => {
        if (state.disposed) {
          return;
        }
        void transport.checkConnection().then((connected) => {
          if (state.disposed) {
            return;
          }
          if (connected) {
            void transport.sendLine("K\n");
          } else {
            void refreshFromSource(true, true);
          }
        });
      }, keepaliveIntervalMs);
    }
  };

  const settingsHandle = server.registerSettings(towerSettings);
  void settingsHandle
    .read()
    .then(
      (initial) => {
        applySettingsState(initial);
      },
      () => {
        state.settings = DEFAULT_TOWER_SETTINGS;
      },
    )
    .then(() => {
      if (state.disposed) {
        return;
      }
      state.settingsLoaded = true;
      startPolling();
      return refreshFromSource(true);
    });

  const unsubscribeSettings = settingsHandle.subscribe((updated) => {
    applySettingsState(updated);
    state.testHoldUntil = 0;
    if (!state.settingsLoaded) {
      return;
    }
    if (!state.settings.enabled) {
      state.lampEngaged = false;
      state.lastSentLampBrightness = null;
      void pushLightsToHardware(EMPTY_LIGHTS, true);
      return;
    }
    void refreshFromSource(true, true);
  });

  const hookCleanups = [
    server.addHook("agent.turn.before", () => triggerBackgroundRefresh()),
    server.addHook("agent.turn.after", () => triggerBackgroundRefresh()),
    server.addHook("agent.permission.before", () => triggerBackgroundRefresh()),
    server.addHook("agent.permission.after", () => triggerBackgroundRefresh()),
    server.addHook("agent.close.after", () => triggerBackgroundRefresh()),
    server.addHook("workspace.create.after", () => triggerBackgroundRefresh()),
    server.addHook("workspace.archive.after", () => triggerBackgroundRefresh()),
  ];

  server.handle(towerStatusRpc, (): TowerStatus => {
    const hardware = transport.getStatus();
    return {
      connected: hardware.connected,
      port: hardware.port,
      lastError: hardware.lastError,
      lights: state.previousSnapshot?.lights ?? EMPTY_LIGHTS,
      counts: state.previousSnapshot?.counts ?? EMPTY_COUNTS,
      syncSource: state.activeSource,
      syncedHosts: state.syncedHosts,
      lamp: state.lampEngaged,
    };
  });

  server.handle(towerSyncWorkspacesRpc, async (input) => {
    const normalized: readonly NormalizedWorkspace[] = input.workspaces.map((entry) => ({
      id: entry.id,
      status: entry.status,
      background: entry.background,
      archived: false,
    }));
    const sourceChanged = state.activeSource !== "client";
    state.lastClientSyncAt = now();
    state.lastClientWorkspaces = normalized;
    state.activeSource = "client";
    state.syncedHosts = input.hostCount;
    if (sourceChanged) {
      console.log(`[agent-tower-light] Client sync active (hosts=${input.hostCount})`);
    }
    if (state.settingsLoaded) {
      await applyWorkspaces(normalized, false, sourceChanged);
    }
    return { ok: true };
  });

  const renderCurrentState = async (paseo: PaseoApi): Promise<void> => {
    if (isClientSyncFresh() && state.lastClientWorkspaces !== null) {
      await applyWorkspaces(state.lastClientWorkspaces, true, true);
      return;
    }
    const apiWorkspaces = await fetchWorkspacesFromApi(paseo);
    if (apiWorkspaces !== null) {
      await applyWorkspaces(apiWorkspaces, true, true);
    } else {
      await refreshFromSource(true, true);
    }
  };

  const runTestAction = async (
    action: TowerTestAction,
    paseo: PaseoApi,
  ): Promise<{ ok: boolean; message: string }> => {
    const brightness = state.settings.brightness;
    if (action === "lamp_on") {
      const ok = await transport.sendLine(formatLampCommand(brightness));
      if (ok) {
        state.lampEngaged = true;
        state.lastSentLampBrightness = brightness;
      }
      return {
        ok,
        message: ok ? "Lamp mode on; mirroring paused" : "Tower not connected",
      };
    }
    if (action === "lamp_off") {
      state.lampEngaged = false;
      state.lastSentLampBrightness = null;
      state.testHoldUntil = 0;
      await renderCurrentState(paseo);
      const connected = transport.getStatus().connected;
      return {
        ok: connected,
        message: connected ? "Lamp mode off; mirroring resumed" : "Tower not connected",
      };
    }
    if (action === "sync") {
      state.testHoldUntil = 0;
      state.lampEngaged = false;
      state.lastSentLampBrightness = null;
      await renderCurrentState(paseo);
      const connected = transport.getStatus().connected;
      return {
        ok: connected,
        message: connected ? "Synced tower to Paseo state" : "Tower not connected",
      };
    }
    if (action === "off") {
      state.testHoldUntil = now() + testHoldMs;
      const ok = await transport.sendLine("O\n");
      if (ok) {
        state.lastSentLights = EMPTY_LIGHTS;
        state.lampEngaged = false;
        state.lastSentLampBrightness = null;
      }
      return { ok, message: ok ? "Tower turned off (5 s preview)" : "Tower not connected" };
    }
    if (action === "chirp_blocked") {
      const ok = await transport.sendLine(formatChirpCommand("blocked"));
      return { ok, message: ok ? "Played blocked chirp" : "Tower not connected" };
    }
    if (action === "chirp_finished") {
      const ok = await transport.sendLine(formatChirpCommand("finished"));
      return { ok, message: ok ? "Played finished chirp" : "Tower not connected" };
    }
    const testLights: TowerLights = {
      blocked: action === "blocked",
      finished: action === "finished",
      working: action === "working",
    };
    state.testHoldUntil = now() + testHoldMs;
    const cmd = formatStateCommand(testLights, brightness);
    const waking = !isAnyLightOn(state.lastSentLights);
    const ok = await transport.sendLine(cmd);
    if (ok && waking && coldWakeResendMs > 0 && !state.disposed) {
      await sleepMs(coldWakeResendMs);
      if (!state.disposed) {
        await transport.sendLine(cmd);
      }
    }
    if (ok) {
      state.lastSentLights = testLights;
      state.lastSentBrightness = brightness;
      state.lampEngaged = false;
      state.lastSentLampBrightness = null;
    }
    return { ok, message: ok ? `Lit ${action} band (5 s preview)` : "Tower not connected" };
  };

  server.handle(towerTestRpc, (input, context) => runTestAction(input.action, context.paseo));

  return async () => {
    state.disposed = true;
    if (state.pollTimer !== null) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.keepaliveTimer !== null) {
      clearInterval(state.keepaliveTimer);
      state.keepaliveTimer = null;
    }
    await Promise.all([
      Promise.resolve(unsubscribeSettings()),
      ...hookCleanups.map((cleanup) => Promise.resolve(cleanup())),
    ]);
    await transport.close();
  };
};
