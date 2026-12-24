import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
import type { MilestoneTuneId } from "../shared/milestones";
import type { BlockedChimeId, SuccessChimeId } from "../shared/chimes";
import { BLOCKED_CHIME_SCORES, MILESTONE_SCORES, SUCCESS_CHIME_SCORES } from "./milestone-score";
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
// A matching attention update usually arrives immediately. Do not carry a
// completion forward to an unrelated success after a source gap or restart.
const MILESTONE_MATCH_MS = 15_000;
const MILESTONE_HOOK_WAIT_MS = 5_000;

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
  lastSentInverted: boolean | null;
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

interface ObservedTurn {
  readonly agentId: string;
  readonly turnId: string;
  readonly workspaceId: string;
  readonly background: boolean;
  readonly startedAt: number;
  readonly waitingFor: Set<string>;
  readonly soleAgentAtStart: Promise<boolean>;
  readonly verifySoleAgent: () => Promise<boolean>;
  ambiguous: boolean;
  pausedSince: number | null;
  pausedMs: number;
  finishedAt: number | null;
  attentionSeen: boolean;
}

type ChimeKind = "blocked" | "finished";
type ShortChimeChoices = { successChime?: SuccessChimeId; blockedChime?: BlockedChimeId };
interface AudioSession {
  readonly kind: ChimeKind | "preview";
  readonly abort: AbortController;
  readonly done: Promise<void>;
  checking: ObservedTurn | null;
}

const activeTurnMs = (turn: ObservedTurn, at: number): number =>
  (turn.pausedSince ?? at) - turn.startedAt - turn.pausedMs;

const isSoleWorkspaceAgent = async (paseo: PaseoApi, workspaceId: string, agentId: string): Promise<boolean> => {
  try {
    const { entries, pageInfo } = await paseo.agents.list({
      includeBackground: true,
      filter: { workspaceId, includeArchived: true, includeInternal: true, includeBackground: true, excludeSubagents: false },
      page: { limit: 2 },
      timeout: MILESTONE_HOOK_WAIT_MS,
    });
    return pageInfo.hasMore === false && entries.length === 1 &&
      entries[0].agent.workspaceId === workspaceId && entries[0].agent.id === agentId;
  } catch {
    // Failure to enumerate all possible owners is not evidence of a lone agent.
    return false;
  }
};

const resolvePaseoBinary = (): string => {
  const candidates = [
    join(homedir(), ".local", "bin", "paseo"),
    PASEO_APP_BIN_PATH,
    HOMEBREW_PASEO_BIN_PATH,
    USR_LOCAL_PASEO_BIN_PATH,
    join(dirname(process.execPath), "paseo"),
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
  const elapsedNow = deps.now ?? (() => performance.now());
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
    lastSentInverted: null,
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

  const turns = new Map<string, ObservedTurn>();
  const candidates = new Map<string, ObservedTurn>();
  let localHostId: string | undefined;
  let hostLookupInFlight = false;
  let successGeneration = 0;
  let pending: { run: ObservedTurn; deadline: number; timer: ReturnType<typeof setTimeout> } | null = null;
  let milestone: AudioSession | null = null;

  const stopMilestone = (explicit = false): Promise<void> | undefined => {
    const current = milestone;
    current?.abort.abort();
    // A roster check owns no audio. Its aborted continuation cannot play.
    const checking = current != null && current.checking !== null;
    if (checking) milestone = null;
    if (explicit && transport.stopMilestone) {
      return transport.stopMilestone().catch((error: unknown) => {
        console.error(`[agent-tower-light] Milestone stop: ${String(error)}`);
      });
    }
    return checking ? undefined : current?.done;
  };

  const audioEnabled = (): boolean => !state.disposed && state.settings.enabled && state.settings.soundEnabled;
  const canChirp = (kind: ChimeKind): boolean =>
    audioEnabled() && (kind === "blocked" ? state.settings.chirpOnBlocked : state.settings.chirpOnFinished);
  const canChirpFinished = (): boolean => canChirp("finished");
  const milestoneMinMs = (): number => state.settings.milestoneMinutes * 60_000;

  const shortScore = (kind: ChimeKind, choices: ShortChimeChoices = {}) => {
    if (kind === "blocked") {
      const id = choices.blockedChime ?? state.settings.blockedChime;
      return id === "stock" ? undefined : BLOCKED_CHIME_SCORES[id];
    }
    const id = choices.successChime ?? state.settings.successChime;
    return id === "stock" ? undefined : SUCCESS_CHIME_SCORES[id];
  };

  const playShort = async (kind: ChimeKind, signal: AbortSignal): Promise<void> => {
    if (signal.aborted || !canChirp(kind)) return;
    const notes = shortScore(kind);
    if (notes && transport.playMilestone) {
      const result = await transport.playMilestone(signal, notes, "direct");
      if (result !== "unavailable" || signal.aborted || !canChirp(kind)) return;
    }
    await transport.sendLine(formatChirpCommand(kind));
  };

  const startShort = async (kind: ChimeKind): Promise<void> => {
    if (!canChirp(kind) || (milestone && !milestone.abort.signal.aborted)) return;
    if (!shortScore(kind) || !transport.playMilestone) {
      await transport.sendLine(formatChirpCommand(kind));
      return;
    }
    const abort = new AbortController();
    const done = Promise.resolve().then(() => playShort(kind, abort.signal)).catch((error: unknown) => {
      console.error(`[agent-tower-light] ${kind} chime: ${String(error)}`);
    }).finally(() => {
      if (milestone?.abort === abort) milestone = null;
    });
    milestone = { kind, abort, done, checking: null };
  };

  const startMilestone = (run: ObservedTurn): void => {
    const abort = new AbortController();
    const generation = successGeneration;
    const done = Promise.resolve().then(async () => {
      if (abort.signal.aborted || !canChirpFinished()) return;
      if (!state.settings.milestoneEnabled || run.finishedAt === null || activeTurnMs(run, run.finishedAt) < milestoneMinMs()) {
        if (milestone?.abort === abort) milestone.checking = null;
        await playShort("finished", abort.signal);
        return;
      }
      // The workspace edge alone cannot name its owner. A complete daemon
      // roster at both ends (including hidden and archived agents) avoids
      // guessing from the relative arrival order of sibling terminal hooks.
      const ownsEdge = await run.soleAgentAtStart && !abort.signal.aborted && await run.verifySoleAgent();
      if (abort.signal.aborted || !canChirpFinished() || now() < state.testHoldUntil ||
          (run.background && !state.settings.includeBackground)) return;
      if (milestone?.abort === abort) milestone.checking = null;
      if (!ownsEdge || run.ambiguous || generation !== successGeneration || !state.settings.milestoneEnabled ||
          activeTurnMs(run, run.finishedAt) < milestoneMinMs()) {
        await playShort("finished", abort.signal);
        return;
      }
      const result = await transport.playMilestone?.(abort.signal, MILESTONE_SCORES[state.settings.milestoneTune]);
      if (result === "unavailable" && !abort.signal.aborted && canChirpFinished()) {
        await playShort("finished", abort.signal);
      }
    }).catch((error: unknown) => {
      console.error(`[agent-tower-light] Milestone playback: ${String(error)}`);
    }).finally(() => {
      if (milestone?.abort === abort) milestone = null;
    });
    milestone = { kind: "finished", abort, done, checking: run };
  };

  const forgetCandidate = (run: ObservedTurn): void => {
    if (candidates.get(run.workspaceId) === run) candidates.delete(run.workspaceId);
  };

  const takePending = (): ObservedTurn | undefined => {
    const cue = pending;
    if (!cue) return;
    pending = null;
    clearTimeout(cue.timer);
    forgetCandidate(cue.run);
    return cue.run;
  };

  const cancelSuccess = (): void => {
    successGeneration += 1;
    takePending();
    for (const run of candidates.values()) if (run.attentionSeen) forgetCandidate(run);
  };

  const settlePending = (long: boolean): void => {
    const run = takePending();
    if (!run || !canChirpFinished() || now() < state.testHoldUntil || milestone !== null ||
        (run.background && !state.settings.includeBackground)) return;
    state.lastChirpAt = now();
    if (long) {
      startMilestone(run);
    } else {
      void startShort("finished").catch((error: unknown) => {
        console.error(`[agent-tower-light] Deferred finished chirp: ${String(error)}`);
      });
    }
  };

  const invalidateCandidate = (workspaceId: string): void => {
    const checking = milestone?.checking;
    if (checking?.workspaceId === workspaceId) checking.ambiguous = true;
    if (pending?.run.workspaceId === workspaceId) settlePending(false);
    candidates.delete(workspaceId);
  };

  const cueForWorkspace = (workspaceId: string): ObservedTurn | null => {
    const checking = milestone?.checking;
    return candidates.get(workspaceId) ?? (checking?.workspaceId === workspaceId ? checking : null);
  };

  const selectSource = (source: Exclude<SyncSource, "none">, workspaces: readonly NormalizedWorkspace[]): boolean => {
    if (state.activeSource === source) return false;
    // The first new-source snapshot cannot correlate turns across sources.
    // Keep the already reserved stock cue unless the new snapshot is blocked.
    if (pending && !computeTowerTransition(null, workspaces, state.settings).snapshot.lights.blocked) {
      settlePending(false);
    }
    cancelSuccess();
    for (const run of candidates.values()) if (run.finishedAt !== null) forgetCandidate(run);
    state.activeSource = source;
    return true;
  };

  const learnLocalHost = (paseo: PaseoApi): void => {
    if (localHostId || hostLookupInFlight) return;
    hostLookupInFlight = true;
    void paseo.hosts.list().then(({ self }) => {
      localHostId = self.serverId;
    }).catch(() => {
      // Without a trusted host ID, sidebar updates can only play stock chirps.
    }).finally(() => {
      hostLookupInFlight = false;
    });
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
    const inverted = state.settings.invertLedOrder;
    const unchanged =
      !force &&
      transport.getStatus().connected &&
      lightsEqual(state.lastSentLights, effectiveLights) &&
      state.lastSentBrightness === brightness && state.lastSentInverted === inverted;
    if (unchanged) {
      return true;
    }

    const wakingFromOff =
      (!isAnyLightOn(state.lastSentLights) || force) && isAnyLightOn(effectiveLights);
    // A routine all-off frame must not stop audio, even after an interrupted
    // Begin when the transport no longer tracks the firmware's playing score.
    const cmd = !isAnyLightOn(effectiveLights)
      ? "S 0 0 0\n"
      : formatStateCommand(effectiveLights, brightness, inverted);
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
      state.lastSentInverted = inverted;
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
    source?: Exclude<SyncSource, "none">,
  ): Promise<void> => {
    if (state.disposed || !state.settingsLoaded) {
      return;
    }

    const stillConnected = await transport.checkConnection();
    if (state.disposed || (source && source !== state.activeSource)) return;
    const previous = state.previousSnapshot;
    const { snapshot, chirp } = computeTowerTransition(
      previous,
      workspaces,
      state.settings,
    );
    state.previousSnapshot = snapshot;
    // A new blocked state stops sound even when chirps are suppressed or USB
    // rejects the LED frame. Do not hold up the mirror for playback cleanup.
    const newlyBlocked = Array.from(snapshot.blockedIds).some((id) => !previous?.blockedIds.has(id));
    const stopping = newlyBlocked ? stopMilestone(true) : undefined;
    if (newlyBlocked) cancelSuccess();
    const generation = successGeneration;

    const observedAt = elapsedNow();
    const inTestHold = !forceWrite && now() < state.testHoldUntil;
    const finishedEdges = Array.from(snapshot.finishedIds).filter((id) => !previous?.finishedIds.has(id));
    let candidate: ObservedTurn | undefined;
    for (const run of candidates.values()) {
      if (run.finishedAt !== null && observedAt - run.finishedAt > MILESTONE_MATCH_MS) {
        forgetCandidate(run);
        continue;
      }
      const id = source === "cli" ? run.workspaceId
        : source === "client" && localHostId ? `${localHostId}:${run.workspaceId}` : undefined;
      if (!id || !finishedEdges.includes(id)) continue;
      if (!run.attentionSeen && !suppressChirp && !inTestHold && !newlyBlocked &&
          chirp === "finished" && finishedEdges.length === 1 && state.settings.milestoneEnabled && transport.playMilestone &&
          (previous?.workingIds.has(id) || previous?.blockedIds.has(id))) {
        run.attentionSeen = true;
        candidate = run;
      } else {
        invalidateCandidate(run.workspaceId);
      }
    }

    if (inTestHold) return;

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
    if (!sent || suppressChirp || chirp === null || state.disposed ||
        !state.settings.enabled || !state.settings.soundEnabled) {
      if (candidate) forgetCandidate(candidate);
      return;
    }

    const timestamp = now();
    if (chirp === "blocked") {
      state.lastChirpAt = timestamp;
      const sendBlocked = () => startShort("blocked");
      if (stopping) {
        void stopping.then(sendBlocked).catch((error: unknown) => {
          console.error(`[agent-tower-light] Deferred blocked chirp: ${String(error)}`);
        });
      } else {
        await sendBlocked();
      }
      return;
    }
    if (generation !== successGeneration || timestamp - state.lastChirpAt < CHIRP_COOLDOWN_MS ||
        milestone !== null || !canChirpFinished()) {
      if (candidate) forgetCandidate(candidate);
      return;
    }
    state.lastChirpAt = timestamp;
    if (pending) {
      // One cue for this burst; retire the older reservation as an ordinary chirp.
      settlePending(false);
      if (candidate) forgetCandidate(candidate);
      return;
    }
    if (state.settings.milestoneEnabled && candidate && candidates.get(candidate.workspaceId) === candidate) {
      const remaining = observedAt + MILESTONE_HOOK_WAIT_MS - elapsedNow();
      if (candidate.finishedAt !== null && remaining > 0 &&
          candidate.finishedAt - observedAt <= MILESTONE_HOOK_WAIT_MS &&
          (!candidate.background || state.settings.includeBackground)) {
        forgetCandidate(candidate);
        startMilestone(candidate);
        return;
      }
      if (candidate.finishedAt === null && remaining > 0 &&
          activeTurnMs(candidate, observedAt) + MILESTONE_HOOK_WAIT_MS >= milestoneMinMs()) {
        // Reserve the existing chirp for this exact turn, outside the LED path.
        pending = { run: candidate, deadline: observedAt + MILESTONE_HOOK_WAIT_MS,
          timer: setTimeout(() => settlePending(false), remaining) };
        return;
      }
      forgetCandidate(candidate);
    }
    await startShort("finished");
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
    const sourceChanged = selectSource("cli", outcome.workspaces);
    state.syncedHosts = LOCAL_HOST_COUNT;
    await applyWorkspaces(outcome.workspaces, forceWrite, suppressChirp || sourceChanged, "cli").finally(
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
    const before = state.settings;
    applySettingsState(updated);
    if (!canChirpFinished()) cancelSuccess();
    else if (before.milestoneEnabled && !state.settings.milestoneEnabled) settlePending(false);
    // These settings can still stop an uncertain session even if a different
    // setting already prevented new audio.
    const globalStop = (before.soundEnabled && !state.settings.soundEnabled) || (before.enabled && !state.settings.enabled);
    const finishedStop = before.chirpOnFinished && !state.settings.chirpOnFinished &&
      (milestone === null || milestone.kind === "finished");
    const blockedStop = before.chirpOnBlocked && !state.settings.chirpOnBlocked && milestone?.kind === "blocked";
    if (globalStop || finishedStop || blockedStop) void stopMilestone(true);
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
    server.addHook("agent.turn.before", ({ agent, turnId }, { paseo }) => {
      if (transport.playMilestone && agent.workspaceId) {
        learnLocalHost(paseo);
        const existing = turns.get(agent.id);
        if (!existing || existing.turnId !== turnId) {
          const overlaps = Array.from(turns.values()).some((run) => run.workspaceId === agent.workspaceId);
          if (existing) invalidateCandidate(existing.workspaceId);
          invalidateCandidate(agent.workspaceId);
          if (turnId) {
            const workspaceId = agent.workspaceId;
            const verifySoleAgent = () => isSoleWorkspaceAgent(paseo, workspaceId, agent.id);
            const eligible = !overlaps && (!agent.background || state.settings.includeBackground);
            const run: ObservedTurn = {
              agentId: agent.id, turnId, workspaceId: agent.workspaceId, background: agent.background,
              startedAt: elapsedNow(), waitingFor: new Set(), pausedSince: null, pausedMs: 0,
              finishedAt: null, attentionSeen: false, ambiguous: false,
              soleAgentAtStart: eligible ? verifySoleAgent() : Promise.resolve(false), verifySoleAgent,
            };
            turns.set(agent.id, run);
            // Workspace attention does not identify the completing agent. Never
            // nominate either of two observed overlapping turns as its source.
            if (eligible) candidates.set(run.workspaceId, run);
          }
        }
      }
      return triggerBackgroundRefresh();
    }),
    server.addHook("agent.turn.after", ({ agent, turnId, outcome }) => {
      const run = turns.get(agent.id);
      if (run && run.turnId === turnId) {
        turns.delete(agent.id);
        if (candidates.get(run.workspaceId) === run) {
          const endedAt = elapsedNow();
          const qualified = state.settings.milestoneEnabled && outcome.kind === "completed" && agent.workspaceId === run.workspaceId &&
            (!agent.background || state.settings.includeBackground) && activeTurnMs(run, endedAt) >= milestoneMinMs();
          if (qualified) run.finishedAt = endedAt;
          if (pending?.run === run) settlePending(qualified && endedAt <= pending.deadline);
          else if (!qualified) forgetCandidate(run);
        }
      } else if (agent.workspaceId) {
        // A sibling may have already been running when the controller started.
        // Its terminal hook makes the aggregate workspace edge ambiguous too.
        const candidate = cueForWorkspace(agent.workspaceId);
        if (candidate && (candidate.agentId !== agent.id || candidate.turnId !== turnId)) {
          invalidateCandidate(agent.workspaceId);
        }
      }
      return triggerBackgroundRefresh();
    }),
    server.addHook("agent.permission.before", ({ agent, request }) => {
      const run = turns.get(agent.id);
      if (run) {
        run.waitingFor.add(request.id);
        run.pausedSince ??= elapsedNow();
      }
      return triggerBackgroundRefresh();
    }),
    server.addHook("agent.permission.after", ({ agent, requestId }) => {
      const run = turns.get(agent.id);
      if (run && run.waitingFor.delete(requestId) && run.waitingFor.size === 0 && run.pausedSince !== null) {
        run.pausedMs += elapsedNow() - run.pausedSince;
        run.pausedSince = null;
      }
      return triggerBackgroundRefresh();
    }),
    server.addHook("agent.create.after", ({ agent }) => {
      if (agent.workspaceId) {
        const run = cueForWorkspace(agent.workspaceId);
        if (run && run.agentId !== agent.id) invalidateCandidate(agent.workspaceId);
      }
      return triggerBackgroundRefresh();
    }),
    server.addHook("agent.close.after", ({ agent }) => {
      turns.delete(agent.id);
      if (agent.workspaceId) invalidateCandidate(agent.workspaceId);
      return triggerBackgroundRefresh();
    }),
    server.addHook("agent.archive.after", ({ agent }) => {
      if (agent.workspaceId) invalidateCandidate(agent.workspaceId);
      return triggerBackgroundRefresh();
    }),
    server.addHook("workspace.create.after", () => triggerBackgroundRefresh()),
    server.addHook("workspace.archive.after", ({ workspace }) => {
      invalidateCandidate(workspace.id);
      for (const [id, run] of turns) if (run.workspaceId === workspace.id) turns.delete(id);
      return triggerBackgroundRefresh();
    }),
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
    const sourceChanged = selectSource("client", normalized);
    state.lastClientSyncAt = now();
    state.lastClientWorkspaces = normalized;
    state.syncedHosts = input.hostCount;
    if (sourceChanged) {
      console.log(`[agent-tower-light] Client sync active (hosts=${input.hostCount})`);
    }
    if (state.settingsLoaded) {
      await applyWorkspaces(normalized, false, sourceChanged, "client");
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
    tune: MilestoneTuneId = state.settings.milestoneTune,
    choices?: ShortChimeChoices,
  ): Promise<{ ok: boolean; message: string }> => {
    if (action === "stop_preview") {
      if (milestone?.kind === "preview") await stopMilestone(true);
      return { ok: true, message: "Preview stop requested" };
    }
    if (action === "preview_tune" || action === "preview_success" || action === "preview_blocked" ||
        action === "chirp_finished" || action === "chirp_blocked") {
      if (!state.settingsLoaded || !audioEnabled()) {
        return { ok: false, message: "Enable tower sound to preview a tune" };
      }
      if (state.previousSnapshot?.lights.blocked) {
        return { ok: false, message: "Clear the blocked workspace before previewing" };
      }
      if (milestone !== null) return { ok: false, message: "Tower already playing" };
      const kind = action === "preview_blocked" || action === "chirp_blocked" ? "blocked" : "finished";
      const milestonePreview = action === "preview_tune";
      const score = milestonePreview ? MILESTONE_SCORES[tune] : shortScore(kind, choices);
      const play = transport.playMilestone;
      if (score && !play) return { ok: false, message: "Tune previews require X1 firmware" };
      cancelSuccess();
      const abort = new AbortController();
      const result = Promise.resolve().then(async () => {
        if (abort.signal.aborted || !audioEnabled()) return "interrupted" as const;
        if (score && play) return milestonePreview ? play(abort.signal, score) : play(abort.signal, score, "direct");
        return await transport.sendLine(formatChirpCommand(kind)) ? "played" as const : "disconnected" as const;
      })
        .catch((error: unknown) => {
          console.error(`[agent-tower-light] Tune preview: ${String(error)}`);
          return "interrupted" as const;
        }).finally(() => {
          if (milestone?.abort === abort) milestone = null;
        });
      milestone = { kind: "preview", abort, done: result.then(() => {}), checking: null };
      switch (await result) {
        case "played": return { ok: true, message: "Preview played" };
        case "disconnected": return { ok: false, message: "Tower not connected" };
        case "unavailable": return { ok: false, message: "Connect a tower with X1 firmware to preview" };
        case "interrupted": return { ok: false, message: "Preview interrupted" };
      }
    }
    cancelSuccess();
    if (milestone !== null) await stopMilestone();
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
    const testLights: TowerLights = {
      blocked: action === "all_on" || action === "blocked",
      finished: action === "all_on" || action === "finished",
      working: action === "all_on" || action === "working",
    };
    state.testHoldUntil = now() + testHoldMs;
    const inverted = state.settings.invertLedOrder;
    const cmd = formatStateCommand(testLights, brightness, inverted);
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
      state.lastSentInverted = inverted;
      state.lampEngaged = false;
      state.lastSentLampBrightness = null;
    }
    return { ok, message: ok ? `Lit ${action === "all_on" ? "all bands" : `${action} band`} (5 s preview)` : "Tower not connected" };
  };

  server.handle(towerTestRpc, (input, context) => runTestAction(input.action, context.paseo, input.tune, input));

  return async () => {
    state.disposed = true;
    cancelSuccess();
    const stopping = stopMilestone();
    if (state.pollTimer !== null) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.keepaliveTimer !== null) {
      clearInterval(state.keepaliveTimer);
      state.keepaliveTimer = null;
    }
    await Promise.all([
      stopping,
      Promise.resolve(unsubscribeSettings()),
      ...hookCleanups.map((cleanup) => Promise.resolve(cleanup())),
    ]);
    await transport.close();
  };
};
