import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookEvents, PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHIRP_COOLDOWN_MS,
  CLIENT_SYNC_TTL_MS,
  DEFAULT_BRIGHTNESS,
} from "../shared/constants";
import {
  DEFAULT_TOWER_SETTINGS,
  type SyncedWorkspaceInput,
  type TowerSettingsSchema,
  type TowerSettingsValues,
  type TowerStatus,
  type TowerTestAction,
} from "../shared/contracts";
import { MILESTONE_TUNE_IDS, type MilestoneTuneId } from "../shared/milestones";
import type { BlockedChimeId, SuccessChimeId } from "../shared/chimes";
import { startTowerController } from "./controller";
import { BLOCKED_CHIME_SCORES, MILESTONE_SCORES, SUCCESS_CHIME_SCORES } from "./milestone-score";
import type { NormalizedWorkspace, ParseWorkspacesResult } from "./state";
import type { TowerTransport } from "./usb";

const POLL_MS = 1000;
const TEST_HOLD_MS = 5000;
const INITIAL_TIME_MS = 10_000;
type ChimeOverrides = { successChime?: SuccessChimeId; blockedChime?: BlockedChimeId };
type TestInput = ChimeOverrides & { action: TowerTestAction; tune?: MilestoneTuneId };
type Playback = NonNullable<TowerTransport["playMilestone"]>;

interface FakeHarness {
  readonly server: PluginServerContext;
  readonly transport: TowerTransport;
  readonly sentLines: string[];
  readonly setWorkspaces: (workspaces: readonly NormalizedWorkspace[]) => void;
  readonly setConnected: (connected: boolean) => void;
  readonly emitSettings: (values: TowerSettingsValues) => void;
  readonly advanceClock: (deltaMs: number) => void;
  readonly getStatusRpc: () => TowerStatus;
  readonly callTestRpc: (
    action: TowerTestAction,
    apiEntries?: readonly unknown[],
    tune?: MilestoneTuneId,
    chimes?: ChimeOverrides,
  ) => Promise<{ ok: boolean; message: string }>;
  readonly callSyncWorkspacesRpc: (
    workspaces: readonly SyncedWorkspaceInput[],
    hostCount: number,
  ) => Promise<{ ok: boolean }>;
  readonly cliFetchCount: () => number;
  readonly setRoster: (agents: readonly { id: string; workspaceId: string }[], hasMore?: boolean) => void;
  readonly deferNextRoster: (until: Promise<void>) => void;
  readonly resolveInitialSettings: (values: TowerSettingsValues) => void;
  readonly closeCount: () => number;
  readonly emitHook: <Name extends keyof PluginHookEvents>(name: Name, event: PluginHookEvents[Name]) => Promise<void>;
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const createHarness = (
  initialWorkspaces: readonly NormalizedWorkspace[],
  playMilestone?: Playback,
  stopMilestone?: () => Promise<void>,
): FakeHarness => {
  const mutable = {
    workspaces: initialWorkspaces,
    connected: true,
    nowMs: INITIAL_TIME_MS,
    closeCalls: 0,
    cliFetchCalls: 0,
    settingsListener: null as ((state: PluginSettingsState<typeof TowerSettingsSchema>) => void) | null,
    resolveRead: null as ((state: PluginSettingsState<typeof TowerSettingsSchema>) => void) | null,
    statusHandler: null as (() => TowerStatus) | null,
    syncHandler: null as
      | ((input: {
          workspaces: readonly SyncedWorkspaceInput[];
          hostCount: number;
        }) => Promise<{ ok: boolean }>)
      | null,
    testHandler: null as
      | ((input: TestInput, ctx: { paseo: PaseoApi }) => Promise<{ ok: boolean; message: string }>)
      | null,
  };

  const sentLines: string[] = [];

  let roster: { agents: readonly { id: string; workspaceId: string }[]; hasMore: boolean } | null = null;
  let nextRosterDelay: Promise<void> | undefined;
  const hookContext = {
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "local", label: "Local" }, hosts: [] }) },
      agents: { list: async ({ filter }: { filter: { workspaceId: string } }) => {
        const delay = nextRosterDelay;
        nextRosterDelay = undefined;
        if (delay) await delay;
        return {
          entries: (roster?.agents ?? [{ id: `agent-${filter.workspaceId}`, workspaceId: filter.workspaceId }])
            .filter((agent) => agent.workspaceId === filter.workspaceId).map((agent) => ({ agent })),
          pageInfo: { hasMore: roster?.hasMore ?? false },
        };
      } },
    },
    signal: new AbortController().signal,
  };
  const hooks = new Map<string, (payload: never, context: typeof hookContext) => Promise<void>>();
  const transport: TowerTransport & { playMilestone?: typeof playMilestone; stopMilestone?: typeof stopMilestone } = {
    ...(playMilestone ? { playMilestone } : {}),
    ...(stopMilestone ? { stopMilestone } : {}),
    checkConnection: async () => mutable.connected,
    sendLine: async (line) => {
      sentLines.push(line);
      mutable.connected = true;
      return true;
    },
    getStatus: () => ({
      connected: mutable.connected,
      port: mutable.connected ? "/dev/cu.usbmodem1101" : null,
      lastError: mutable.connected ? null : "Tower USB device disconnected",
    }),
    close: async () => {
      mutable.closeCalls += 1;
      mutable.connected = false;
    },
  };

  const initialReadPromise = new Promise<PluginSettingsState<typeof TowerSettingsSchema>>((resolve) => {
    mutable.resolveRead = resolve;
  });

  const server = {
    registerSettings: () => ({
      read: () => initialReadPromise,
      subscribe: (listener: (state: PluginSettingsState<typeof TowerSettingsSchema>) => void) => {
        mutable.settingsListener = listener;
        return () => {
          mutable.settingsListener = null;
        };
      },
    }),
    addHook: (name: string, run: (payload: never, context: typeof hookContext) => Promise<void>) => {
      hooks.set(name, run);
      return () => hooks.delete(name);
    },
    handle: (contract: { readonly name: string }, handler: unknown) => {
      if (contract.name === "tower.status") {
        mutable.statusHandler = handler as () => TowerStatus;
      }
      if (contract.name === "tower.sync_workspaces") {
        mutable.syncHandler = handler as (input: {
          workspaces: readonly SyncedWorkspaceInput[];
          hostCount: number;
        }) => Promise<{ ok: boolean }>;
      }
      if (contract.name === "tower.test") {
        mutable.testHandler = handler as (
          input: TestInput,
          ctx: { paseo: PaseoApi },
        ) => Promise<{ ok: boolean; message: string }>;
      }
    },
  } as unknown as PluginServerContext;

  const fetchWorkspaces = async (): Promise<ParseWorkspacesResult> => {
    mutable.cliFetchCalls += 1;
    return {
      ok: true,
      workspaces: mutable.workspaces,
    };
  };

  return {
    server,
    transport,
    sentLines,
    setRoster: (agents, hasMore = false) => { roster = { agents, hasMore }; },
    deferNextRoster: (until) => { nextRosterDelay = until; },
    setWorkspaces: (workspaces) => {
      mutable.workspaces = workspaces;
    },
    setConnected: (connected) => {
      mutable.connected = connected;
    },
    emitSettings: (values) => {
      mutable.settingsListener?.({ status: "ready", values, revision: "rev-2" });
    },
    advanceClock: (deltaMs) => {
      mutable.nowMs += deltaMs;
    },
    getStatusRpc: () => {
      if (!mutable.statusHandler) {
        throw new Error("tower.status handler not registered");
      }
      return mutable.statusHandler();
    },
    callTestRpc: async (action, apiEntries = [], tune, chimes) => {
      if (!mutable.testHandler) {
        throw new Error("tower.test handler not registered");
      }
      const fakePaseo = {
        workspaces: {
          list: async () => ({ entries: apiEntries }),
        },
      } as unknown as PaseoApi;
      return mutable.testHandler({ action, tune, ...chimes }, { paseo: fakePaseo });
    },
    callSyncWorkspacesRpc: async (workspaces, hostCount) => {
      if (!mutable.syncHandler) {
        throw new Error("tower.syncWorkspaces handler not registered");
      }
      return mutable.syncHandler({ workspaces, hostCount });
    },
    cliFetchCount: () => mutable.cliFetchCalls,
    resolveInitialSettings: (values) => {
      mutable.resolveRead?.({ status: "ready", values, revision: "rev-1" });
    },
    closeCount: () => mutable.closeCalls,
    emitHook: async (name, payload) => {
      const handler = hooks.get(name);
      if (!handler) throw new Error(`Unregistered hook: ${name}`);
      await handler(payload as never, hookContext);
    },
    ...((): { readonly _start: (s: PluginServerContext) => () => Promise<void> } => ({
      _start: (s) =>
        startTowerController(s, {
          transport,
          fetchWorkspaces,
          now: () => mutable.nowMs,
          pollIntervalMs: POLL_MS,
          testHoldMs: TEST_HOLD_MS,
          coldWakeResendMs: 0,
          keepaliveIntervalMs: 0,
        }),
    }))(),
  } as FakeHarness & { readonly _start: (s: PluginServerContext) => () => Promise<void> };
};

const startWithHarness = (
  initialWorkspaces: readonly NormalizedWorkspace[],
  playMilestone?: Playback,
  stopMilestone?: () => Promise<void>,
): { readonly harness: FakeHarness; readonly dispose: () => Promise<void> } => {
  const harness = createHarness(initialWorkspaces, playMilestone, stopMilestone) as FakeHarness & {
    readonly _start: (s: PluginServerContext) => () => Promise<void>;
  };
  const dispose = harness._start(harness.server);
  return { harness, dispose };
};

const ws = (
  id: string,
  status: string,
  background = false,
): NormalizedWorkspace => ({
  id,
  status,
  background,
  archived: false,
});

const turn = (workspaceId = "w1", turnId = "turn-1") => ({
  agent: { id: `agent-${workspaceId}`, workspaceId, parentAgentId: null, provider: "hermes",
    cwd: "/work", title: null, background: false, metadata: {} },
  turnId,
});

afterEach(() => {
  vi.useRealTimers();
});

describe("startTowerController", () => {
  it("applies inverted LED order to live frames and single-band tests without changing sounds", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "running")]);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    expect(harness.sentLines.at(-1)).toBe(`S 0 0 ${DEFAULT_BRIGHTNESS}\n`);
    harness.emitSettings({ ...DEFAULT_TOWER_SETTINGS, invertLedOrder: true });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.at(-1)).toBe(`S 0 0 ${DEFAULT_BRIGHTNESS} 1\n`);
    expect(await harness.callTestRpc("blocked")).toMatchObject({ ok: true });
    expect(harness.sentLines.at(-1)).toBe(`S 23 0 0 1\n`);
    expect(harness.sentLines.some(line => line.startsWith("C "))).toBe(false);
    await dispose();
  });

  it("previews explicit short chimes without changing saved choices or pretending stock was the selected one", async () => {
    const play = vi.fn<Playback>().mockResolvedValue("played");
    const { harness, dispose } = startWithHarness([], play);
    harness.resolveInitialSettings({ ...DEFAULT_TOWER_SETTINGS, successChime: "glint", blockedChime: "knock" });
    await flushMicrotasks();
    expect(await harness.callTestRpc("preview_success", [], undefined, { successChime: "rise" })).toMatchObject({ ok: true });
    expect(await harness.callTestRpc("preview_blocked", [], undefined, { blockedChime: "drop" })).toMatchObject({ ok: true });
    expect(await harness.callTestRpc("preview_success")).toMatchObject({ ok: true });
    play.mockResolvedValueOnce("unavailable");
    expect(await harness.callTestRpc("preview_blocked", [], undefined, { blockedChime: "drop" })).toMatchObject({ ok: false });
    expect(await harness.callTestRpc("chirp_finished")).toMatchObject({ ok: true });
    expect(await harness.callTestRpc("chirp_blocked")).toMatchObject({ ok: true });
    expect(play.mock.calls).toEqual([
      [expect.any(AbortSignal), SUCCESS_CHIME_SCORES.rise, "direct"],
      [expect.any(AbortSignal), BLOCKED_CHIME_SCORES.drop, "direct"],
      [expect.any(AbortSignal), SUCCESS_CHIME_SCORES.glint, "direct"],
      [expect.any(AbortSignal), BLOCKED_CHIME_SCORES.drop, "direct"],
      [expect.any(AbortSignal), SUCCESS_CHIME_SCORES.glint, "direct"],
      [expect.any(AbortSignal), BLOCKED_CHIME_SCORES.knock, "direct"],
    ]);
    expect(harness.sentLines.some(line => line.startsWith("C "))).toBe(false);
    await dispose();
  });

  it("can audition stock chimes on hardware without X1", async () => {
    const { harness, dispose } = startWithHarness([]);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    expect(await harness.callTestRpc("preview_success")).toMatchObject({ ok: true });
    expect(await harness.callTestRpc("preview_blocked")).toMatchObject({ ok: true });
    expect(harness.sentLines.filter(line => line.startsWith("C "))).toEqual(["C F\n", "C B\n"]);
    await dispose();
  });

  it.each([
    [5 * 60_000 - 1, true, false],
    [5 * 60_000, true, true],
    [35 * 60_000, false, false],
  ] as const)("applies the five-minute floor and milestone switch (%i ms, enabled=%s)", async (elapsed, enabled, long) => {
    vi.useFakeTimers();
    const play = vi.fn<Playback>().mockResolvedValue("played");
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings({ ...DEFAULT_TOWER_SETTINGS, milestoneMinutes: 5, milestoneEnabled: enabled, successChime: "rise" });
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(elapsed);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play.mock.calls).toEqual([long
      ? [expect.any(AbortSignal), MILESTONE_SCORES[DEFAULT_TOWER_SETTINGS.milestoneTune]]
      : [expect.any(AbortSignal), SUCCESS_CHIME_SCORES.rise, "direct"]]);
    expect(harness.sentLines).not.toContain("C F\n");
    await dispose();
  });

  it.each([
    ["attention", "unavailable", { successChime: "rise" }, SUCCESS_CHIME_SCORES.rise, "C F\n"],
    ["attention", "interrupted", { successChime: "rise" }, SUCCESS_CHIME_SCORES.rise, "C F\n"],
    ["needs_input", "unavailable", { blockedChime: "drop" }, BLOCKED_CHIME_SCORES.drop, "C B\n"],
    ["needs_input", "interrupted", { blockedChime: "drop" }, BLOCKED_CHIME_SCORES.drop, "C B\n"],
  ] as const)("routes the saved short chime for %s with safe fallback (%s)", async (status, result, choice, notes, wire) => {
    vi.useFakeTimers();
    const play = vi.fn<Playback>().mockResolvedValue(result);
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings({ ...DEFAULT_TOWER_SETTINGS, ...choice });
    await flushMicrotasks();
    harness.setWorkspaces([ws("w1", status)]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), notes, "direct");
    expect(notes.reduce((total, [ms]) => total + ms, 0)).toBeLessThan(500);
    expect(harness.sentLines.filter(line => line === wire)).toHaveLength(result === "unavailable" ? 1 : 0);
    await dispose();
  });

  it("uses the saved tune for a qualified completion", async () => {
    vi.useFakeTimers();
    const play = vi.fn<Playback>().mockResolvedValue("played");
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings({ ...DEFAULT_TOWER_SETTINGS, milestoneTune: "mozart-march" });
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), MILESTONE_SCORES["mozart-march"]);
    await dispose();
  });

  it.each(MILESTONE_TUNE_IDS)("previews the entire milestone track: %s", async (tune) => {
    const play = vi.fn<Playback>().mockResolvedValue("played");
    const { harness, dispose } = startWithHarness([], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    expect(await harness.callTestRpc("preview_tune", [], tune)).toMatchObject({ ok: true });
    expect(play).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), MILESTONE_SCORES[tune]);
    await dispose();
  });

  it("can stop a full milestone preview without a success chirp", async () => {
    vi.useFakeTimers();
    const play = vi.fn<Playback>((signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve("interrupted"), { once: true });
    }));
    const { harness, dispose } = startWithHarness([], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    const preview = harness.callTestRpc("preview_tune", [], "amaryllis");
    await flushMicrotasks();
    expect(play).toHaveBeenCalledOnce();
    const [signal] = play.mock.calls[0];
    expect(await harness.callTestRpc("stop_preview")).toMatchObject({ ok: true });
    expect(signal.aborted).toBe(true);
    expect(await preview).toMatchObject({ ok: false, message: "Preview interrupted" });
    expect(harness.sentLines).not.toContain("C F\n");
    await dispose();
  });

  it("does not send a demo while muted or change the saved cue during a preview", async () => {
    const play = vi.fn<Playback>().mockResolvedValue("played");
    const { harness, dispose } = startWithHarness([], play);
    harness.resolveInitialSettings({ ...DEFAULT_TOWER_SETTINGS, soundEnabled: false });
    await flushMicrotasks();
    expect(await harness.callTestRpc("preview_tune", [], "mozart-march")).toMatchObject({ ok: false });
    expect(play).not.toHaveBeenCalled();
    harness.emitSettings(DEFAULT_TOWER_SETTINGS);
    expect(await harness.callTestRpc("preview_tune", [], "mozart-march")).toMatchObject({ ok: true });
    expect(await harness.callTestRpc("preview_tune")).toMatchObject({ ok: true });
    expect(play.mock.calls[1][1]?.[0]).toEqual(MILESTONE_SCORES["die-forelle"][0]);
    await dispose();
  });

  it("does not start a preview until an existing block clears", async () => {
    vi.useFakeTimers();
    const play = vi.fn<Playback>().mockResolvedValue("played");
    const { harness, dispose } = startWithHarness([ws("w1", "needs_input")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await harness.callTestRpc("preview_tune")).toMatchObject({ ok: false });
    expect(play).not.toHaveBeenCalled();
    harness.setWorkspaces([ws("w1", "done")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await harness.callTestRpc("preview_tune")).toMatchObject({ ok: true });
    expect(play).toHaveBeenCalledOnce();
    await dispose();
  });

  it("lights all three bands for five seconds and then restores live status without chirping", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "running")]);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    const on = `S 23 9 ${DEFAULT_BRIGHTNESS}\n`;
    expect(await harness.callTestRpc("all_on")).toMatchObject({ ok: true });
    expect(harness.sentLines.at(-1)).toBe(on);
    harness.advanceClock(TEST_HOLD_MS - 1);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.at(-1)).toBe(on);
    harness.advanceClock(1);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.at(-1)).toBe(`S 0 0 ${DEFAULT_BRIGHTNESS}\n`);
    expect(harness.sentLines.some(line => line.startsWith("C "))).toBe(false);
    await dispose();
  });

  it.each([
    [30 * 60_000 - 1, "completed", false],
    [30 * 60_000, "completed", true],
    [31 * 60_000, "canceled", false],
  ] as const)("selects the milestone for a matching observed turn (%i ms, %s)", async (elapsed, outcomeKind, long) => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    await flushMicrotasks();
    harness.advanceClock(elapsed);
    harness.setWorkspaces([ws("w1", outcomeKind === "completed" ? "attention" : "done")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: outcomeKind === "completed"
      ? { kind: "completed" } : { kind: "canceled", reason: "operator canceled" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenCalledTimes(Number(long));
    expect(harness.sentLines.filter((line) => line === "C F\n")).toHaveLength(outcomeKind === "completed" && !long ? 1 : 0);
    await dispose();
  });

  it("does not count time waiting for permission toward the milestone", async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(20 * 60_000);
    const { agent } = turn();
    await harness.emitHook("agent.permission.before", { agent,
      request: { id: "allow-1", provider: "hermes", name: "Approval", kind: "tool" } });
    harness.advanceClock(15 * 60_000);
    await harness.emitHook("agent.permission.after", { agent, requestId: "allow-1", resolution: { behavior: "allow" } });
    harness.advanceClock(5 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).not.toHaveBeenCalled();
    expect(harness.sentLines.at(-1)).toBe("C F\n");
    await dispose();
  });

  it("matches a local completion even when the sidebar publishes attention before the end hook", async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    const local = { id: "local:w1", status: "running", background: false };
    await harness.callSyncWorkspacesRpc([local], 2);
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    const finishing = harness.callSyncWorkspacesRpc([{ ...local, status: "attention" }], 2);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    harness.advanceClock(POLL_MS);
    await finishing;
    const updating = harness.callSyncWorkspacesRpc([
      { ...local, status: "attention" }, { id: "remote:w2", status: "running", background: false },
    ], 2);
    await vi.advanceTimersByTimeAsync(0);
    await updating;
    expect(harness.sentLines.at(-1)).toBe(`S 0 9 ${DEFAULT_BRIGHTNESS}\n`);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(play).toHaveBeenCalledOnce();
    expect(harness.sentLines).not.toContain("C F\n");
    await dispose();
  });

  it("ignores a client locality claim for a row on another host", async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    const remote = { id: "remote:w1", status: "running", background: false, localWorkspaceId: "w1" };
    await harness.callSyncWorkspacesRpc([remote], 2);
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    await harness.callSyncWorkspacesRpc([remote], 2);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await harness.callSyncWorkspacesRpc([{ ...remote, status: "attention" }], 2);
    expect(play).not.toHaveBeenCalled();
    expect(harness.sentLines.at(-1)).toBe("C F\n");
    await dispose();
  });

  it("keeps the normal chirp when overlapping turns share a workspace", async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    const long = turn();
    const short = { ...turn("w1", "turn-2"), agent: { ...long.agent, id: "other-agent" } };
    await harness.emitHook("agent.turn.before", long);
    harness.advanceClock(31 * 60_000);
    await harness.emitHook("agent.turn.before", short);
    await harness.emitHook("agent.turn.after", { ...long, outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...short, outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).not.toHaveBeenCalled();
    expect(harness.sentLines.at(-1)).toBe("C F\n");
    await dispose();
  });

  it.each([false, true])("preserves a reserved stock chirp on ordinary handoff, not a blocked one (%s)", async (blocked) => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines).not.toContain("C F\n");
    await harness.callSyncWorkspacesRpc([{ id: "local:w1", status: blocked ? "needs_input" : "attention", background: false }], 2);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(harness.sentLines.filter((line) => line === "C F\n")).toHaveLength(blocked ? 0 : 1);
    expect(play).not.toHaveBeenCalled();
    await dispose();
  });

  it("keeps a routine all-off light-only after an interrupted Begin", async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "interrupted" as const);
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenCalledOnce();
    harness.setWorkspaces([ws("w1", "done")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.at(-1)).toBe("S 0 0 0\n");
    expect(harness.sentLines).not.toContain("C F\n");
    await dispose();
  });

  it("expires an unmatched attention cue once without arming the later hook", async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines).not.toContain("C F\n");
    harness.advanceClock(6_000);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(harness.sentLines.filter((line) => line === "C F\n")).toHaveLength(1);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    harness.setWorkspaces([ws("w1", "running")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    harness.advanceClock(CHIRP_COOLDOWN_MS + 1);
    harness.setWorkspaces([ws("w1", "attention")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).not.toHaveBeenCalled();
    expect(harness.sentLines.filter((line) => line === "C F\n")).toHaveLength(2);
    await dispose();
  });

  it("does not turn an unobserved sibling's attention edge into a milestone", async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    const sibling = { ...turn("w1", "other-turn"), agent: { ...turn().agent, id: "other-agent" } };
    await harness.emitHook("agent.turn.after", { ...sibling, outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(play).not.toHaveBeenCalled();
    expect(harness.sentLines.filter((line) => line === "C F\n")).toHaveLength(1);
    await dispose();
  });

  it("keeps a measured first turn when its own create hook arrives after the turn starts", async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    const own = turn();
    await harness.emitHook("agent.turn.before", own);
    await harness.emitHook("agent.create.after", { agent: own.agent });
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...own, outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenCalledOnce();
    expect(harness.sentLines).not.toContain("C F\n");
    await dispose();
  });

  it.each(["existing sibling", "new sibling", "incomplete roster"])("keeps the stock chirp when the daemon cannot prove sole ownership (%s)", async (reason) => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    const own = turn();
    const sibling = { ...turn("w1", "other-turn"), agent: { ...own.agent, id: "other-agent" } };
    if (reason === "existing sibling") harness.setRoster([own.agent, sibling.agent]);
    if (reason === "incomplete roster") harness.setRoster([own.agent], true);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", own);
    await flushMicrotasks();
    if (reason === "new sibling") harness.setRoster([own.agent, sibling.agent]);
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    // The long turn's hook gets here first, even though the sibling produced
    // the observed workspace edge. Archived siblings remain in the roster.
    await harness.emitHook("agent.turn.after", { ...own, outcome: { kind: "completed" } });
    await flushMicrotasks();
    expect(play).not.toHaveBeenCalled();
    await harness.emitHook("agent.turn.after", { ...sibling, outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(harness.sentLines.filter((line) => line === "C F\n")).toHaveLength(1);
    await dispose();
  });

  it.each(["mute", "blocked"])("explicitly stops after an interrupted session on %s", async (event) => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "interrupted" as const);
    const stop = vi.fn(async () => {});
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play, stop);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    if (event === "mute") {
      harness.emitSettings({ ...DEFAULT_TOWER_SETTINGS, soundEnabled: false });
      await flushMicrotasks();
    } else {
      const send = vi.spyOn(harness.transport, "sendLine").mockResolvedValueOnce(false);
      harness.setWorkspaces([ws("w1", "attention"), ws("w2", "needs_input")]);
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(send).toHaveBeenCalledWith(`S 23 9 0\n`);
      expect(stop.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
    }
    expect(stop).toHaveBeenCalledOnce();
    await dispose();
  });

  it("requests a fresh stop when sound is muted after disabling success chirps failed to stop it", async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "interrupted" as const);
    const stop = vi.fn(async () => {}).mockRejectedValueOnce(new Error("stop write failed"));
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play, stop);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenCalledOnce();
    const chirpsOff = { ...DEFAULT_TOWER_SETTINGS, chirpOnFinished: false };
    harness.emitSettings(chirpsOff);
    await flushMicrotasks();
    expect(stop).toHaveBeenCalledOnce();
    vi.spyOn(harness.transport, "sendLine").mockResolvedValueOnce(false);
    harness.emitSettings({ ...chirpsOff, soundEnabled: false });
    await flushMicrotasks();
    expect(stop).toHaveBeenCalledTimes(2);
    await dispose();
  });

  it("does not start a reserved cue after blocked preempts an in-flight LED write", async () => {
    vi.useFakeTimers();
    const play = vi.fn(async () => "played" as const);
    const { harness, dispose } = startWithHarness([], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    const running = { id: "local:w1", status: "running", background: false };
    const attention = { ...running, status: "attention" };
    await harness.callSyncWorkspacesRpc([running], 2);
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    let completeWrite!: (sent: boolean) => void;
    const write = new Promise<boolean>((resolve) => { completeWrite = resolve; });
    const send = vi.spyOn(harness.transport, "sendLine").mockImplementationOnce(() => write).mockResolvedValueOnce(false);
    const finish = harness.callSyncWorkspacesRpc([attention], 2);
    await flushMicrotasks();
    expect(send).toHaveBeenCalledWith(`S 0 9 0\n`);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await harness.callSyncWorkspacesRpc([attention, { id: "remote:w2", status: "needs_input", background: false }], 2);
    expect(send).toHaveBeenCalledWith(`S 23 9 0\n`);
    completeWrite(true);
    await finish;
    await flushMicrotasks();
    expect(play).not.toHaveBeenCalled();
    expect(send.mock.calls.map(([line]) => line)).toEqual([
      `S 0 9 0\n`, `S 23 9 0\n`,
    ]);
    await dispose();
  });

  it.each([
    ["unavailable", "stock"], ["interrupted", "stock"], ["unavailable", "rise"], ["interrupted", "rise"],
  ] as const)("falls back only when safe (milestone %s, saved cue %s)", async (result, successChime) => {
    vi.useFakeTimers();
    const play = vi.fn<Playback>().mockResolvedValueOnce(result).mockResolvedValue("played");
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings({ ...DEFAULT_TOWER_SETTINGS, successChime });
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    await flushMicrotasks();
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenNthCalledWith(1, expect.any(AbortSignal), MILESTONE_SCORES[DEFAULT_TOWER_SETTINGS.milestoneTune]);
    const customFallback = result === "unavailable" && successChime !== "stock";
    if (customFallback) expect(play).toHaveBeenNthCalledWith(2, expect.any(AbortSignal), SUCCESS_CHIME_SCORES.rise, "direct");
    expect(play).toHaveBeenCalledTimes(customFallback ? 2 : 1);
    expect(harness.sentLines.filter(line => line === "C F\n")).toHaveLength(result === "unavailable" && successChime === "stock" ? 1 : 0);
    await dispose();
  });

  it("plays a blocked chime without waiting for a canceled milestone's roster check", async () => {
    vi.useFakeTimers();
    const play = vi.fn<Playback>().mockResolvedValue("played");
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings({ ...DEFAULT_TOWER_SETTINGS, blockedChime: "drop", milestoneMinutes: 5 });
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    await flushMicrotasks();
    let finishRoster!: () => void;
    harness.deferNextRoster(new Promise<void>(resolve => { finishRoster = resolve; }));
    harness.advanceClock(5 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).not.toHaveBeenCalled();
    harness.setWorkspaces([ws("w1", "attention"), ws("w2", "needs_input")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const callsBeforeReply = play.mock.calls.slice();
    finishRoster();
    await flushMicrotasks();
    expect(callsBeforeReply).toEqual([[expect.any(AbortSignal), BLOCKED_CHIME_SCORES.drop, "direct"]]);
    expect(play).toHaveBeenCalledOnce();
    await dispose();
  });

  it("continues mirroring during a milestone and stops the melody before a blocked chirp", async () => {
    vi.useFakeTimers();
    const play = vi.fn((signal: AbortSignal) => new Promise<"interrupted">((resolve) => {
      signal.addEventListener("abort", () => resolve("interrupted"), { once: true });
    }));
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    await flushMicrotasks();
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenCalledOnce();
    const signal = play.mock.calls[0][0];
    harness.setWorkspaces([ws("w1", "done")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.at(-1)).toBe("S 0 0 0\n");
    expect(signal.aborted).toBe(false);
    harness.setWorkspaces([ws("w2", "needs_input")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(signal.aborted).toBe(true);
    expect(harness.sentLines.at(-1)).toBe("C B\n");
    await dispose();
  });

  it("aborts a playing milestone even if the blocked LED write fails", async () => {
    vi.useFakeTimers();
    const play = vi.fn((signal: AbortSignal) => new Promise<"interrupted">((resolve) => {
      signal.addEventListener("abort", () => resolve("interrupted"), { once: true });
    }));
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenCalledOnce();
    const send = vi.spyOn(harness.transport, "sendLine").mockResolvedValueOnce(false);
    harness.setWorkspaces([ws("w2", "needs_input")]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(send).toHaveBeenCalledWith(`S 23 0 0\n`);
    expect(play.mock.calls[0][0].aborted).toBe(true);
    await dispose();
  });

  it("mutes a playing milestone without emitting a fallback chirp", async () => {
    vi.useFakeTimers();
    const play = vi.fn((signal: AbortSignal) => new Promise<"interrupted">((resolve) => {
      signal.addEventListener("abort", () => resolve("interrupted"), { once: true });
    }));
    const { harness, dispose } = startWithHarness([ws("w1", "running")], play);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    await harness.emitHook("agent.turn.before", turn());
    await flushMicrotasks();
    harness.advanceClock(31 * 60_000);
    harness.setWorkspaces([ws("w1", "attention")]);
    await harness.emitHook("agent.turn.after", { ...turn(), outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(play).toHaveBeenCalledOnce();
    harness.emitSettings({ ...DEFAULT_TOWER_SETTINGS, soundEnabled: false });
    await flushMicrotasks();
    expect(play.mock.calls[0][0].aborted).toBe(true);
    expect(harness.getStatusRpc().lights.finished).toBe(true);
    expect(harness.sentLines).not.toContain("C F\n");
    await dispose();
  });

  it("waits for initial settings before sending the first command and honors enabled=false", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "running")]);

    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(harness.sentLines).toEqual([]);

    harness.resolveInitialSettings({ ...DEFAULT_TOWER_SETTINGS, enabled: false });
    await flushMicrotasks();
    expect(harness.sentLines).toEqual(["S 0 0 0\n"]);

    await dispose();
    expect(harness.closeCount()).toBe(1);
  });

  it("tracks running -> attention (with chirp) -> done (off) and respects chirp cooldown except blocked", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "running"), ws("w2", "running")]);

    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    expect(harness.sentLines).toEqual([`S 0 0 ${DEFAULT_BRIGHTNESS}\n`]);

    harness.setWorkspaces([ws("w1", "attention"), ws("w2", "running")]);
    harness.advanceClock(POLL_MS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines).toEqual([
      `S 0 0 ${DEFAULT_BRIGHTNESS}\n`,
      `S 0 9 ${DEFAULT_BRIGHTNESS}\n`,
      "C F\n",
    ]);

    /* Second finished chirp within cooldown is suppressed */
    harness.setWorkspaces([ws("w1", "attention"), ws("w2", "attention")]);
    harness.advanceClock(CHIRP_COOLDOWN_MS / 2);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines).toEqual([
      `S 0 0 ${DEFAULT_BRIGHTNESS}\n`,
      `S 0 9 ${DEFAULT_BRIGHTNESS}\n`,
      "C F\n",
      `S 0 9 0\n`,
    ]);

    /* Blocked chirp overrides cooldown */
    harness.setWorkspaces([ws("w1", "needs_input"), ws("w2", "attention")]);
    harness.advanceClock(100);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.at(-1)).toBe("C B\n");

    /* Moving both to done turns off immediately with no chirp */
    harness.setWorkspaces([ws("w1", "done"), ws("w2", "done")]);
    harness.advanceClock(POLL_MS * 2);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.at(-1)).toBe("S 0 0 0\n");

    await dispose();
  });

  it("holds hardware test previews for TEST_HOLD_MS and clears immediately on sync", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "running")]);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    expect(harness.sentLines).toEqual([`S 0 0 ${DEFAULT_BRIGHTNESS}\n`]);

    const res = await harness.callTestRpc("blocked");
    expect(res.ok).toBe(true);
    expect(harness.sentLines.at(-1)).toBe(`S 23 0 0\n`);

    /* Poll during hold window does not clobber the red test preview */
    harness.advanceClock(POLL_MS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.at(-1)).toBe(`S 23 0 0\n`);

    /* Sync Live cancels hold immediately and restores Blue */
    const syncRes = await harness.callTestRpc("sync", [
      { workspaceId: "w1", status: "running", background: false },
    ]);
    expect(syncRes.ok).toBe(true);
    expect(harness.sentLines.at(-1)).toBe(`S 0 0 ${DEFAULT_BRIGHTNESS}\n`);

    await dispose();
  });

  it("re-pushes steady lights after USB detach/reattach and re-evaluates on includeBackground toggle", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "running"), ws("bg1", "attention", true)]);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    expect(harness.sentLines).toEqual([`S 0 0 ${DEFAULT_BRIGHTNESS}\n`]);

    /* Simulate USB unplug/replug while workspace status is unchanged */
    harness.setConnected(false);
    harness.advanceClock(POLL_MS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines).toEqual([
      `S 0 0 ${DEFAULT_BRIGHTNESS}\n`,
      `S 0 0 ${DEFAULT_BRIGHTNESS}\n`,
    ]);

    /* Enabling includeBackground immediately turns Green on too */
    harness.emitSettings({ ...DEFAULT_TOWER_SETTINGS, includeBackground: true });
    await flushMicrotasks();
    expect(harness.sentLines.at(-1)).toBe(`S 0 9 ${DEFAULT_BRIGHTNESS}\n`);

    await dispose();
  });

  it("mirrors remote gateway workspaces via client sync, suppresses handoff chirps, and falls back to CLI after TTL", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "attention")]);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    expect(harness.sentLines).toEqual([`S 0 9 0\n`]);
    const fetchesBeforeClient = harness.cliFetchCount();

    /* Initial handoff from CLI -> client carries host-prefixed IDs without a spurious chirp */
    await harness.callSyncWorkspacesRpc(
      [{ id: "local:w1", status: "attention", background: false }],
      2,
    );
    expect(harness.sentLines).toEqual([`S 0 9 0\n`]);
    expect(harness.getStatusRpc().syncSource).toBe("client");
    expect(harness.getStatusRpc().syncedHosts).toBe(2);

    /* Remote host workspace blocking immediately turns Red + plays blocked chirp */
    harness.advanceClock(200);
    await harness.callSyncWorkspacesRpc(
      [
        { id: "local:w1", status: "attention", background: false },
        { id: "remote-gpu:w9", status: "needs_input", background: false },
      ],
      2,
    );
    expect(harness.sentLines).toEqual([
      `S 0 9 0\n`,
      `S 23 9 0\n`,
      "C B\n",
    ]);

    /* While client sync is fresh, poll timer skips redundant CLI fetches */
    harness.advanceClock(POLL_MS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.cliFetchCount()).toBe(fetchesBeforeClient);

    /* Once client sync expires, server falls back cleanly to local CLI without spurious chirp */
    harness.advanceClock(CLIENT_SYNC_TTL_MS + POLL_MS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.cliFetchCount()).toBeGreaterThan(fetchesBeforeClient);
    expect(harness.getStatusRpc().syncSource).toBe("cli");
    expect(harness.sentLines.at(-1)).toBe(`S 0 9 0\n`);

    await dispose();
  });

  it("sends periodic keepalive frames while connected so firmware stays out of lamp mode", async () => {
    vi.useFakeTimers();
    const harness = createHarness([ws("w1", "running")]);
    const dispose = startTowerController(harness.server, {
      transport: harness.transport,
      fetchWorkspaces: async () => ({ ok: true, workspaces: [ws("w1", "running")] }),
      pollIntervalMs: POLL_MS,
      testHoldMs: TEST_HOLD_MS,
      coldWakeResendMs: 0,
      keepaliveIntervalMs: 500,
    });
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1100);
    const keepalives = harness.sentLines.filter((line) => line === "K\n");
    expect(keepalives.length).toBe(2);

    await dispose();
  });

  it("holds a hand-set desk lamp across state changes and resumes mirroring when turned off", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "running")]);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    expect(harness.sentLines).toEqual([`S 0 0 ${DEFAULT_BRIGHTNESS}\n`]);
    expect(harness.getStatusRpc().lamp).toBe(false);

    const on = await harness.callTestRpc("lamp_on");
    expect(on.ok).toBe(true);
    expect(harness.sentLines.at(-1)).toBe(`L ${DEFAULT_BRIGHTNESS}\n`);
    expect(harness.getStatusRpc().lamp).toBe(true);

    /* Mirroring stays quiet so the white channels survive, but counts still track */
    harness.setWorkspaces([ws("w1", "attention")]);
    harness.advanceClock(POLL_MS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.filter((line) => line.startsWith("S "))).toHaveLength(1);
    expect(harness.getStatusRpc().counts.finished).toBe(1);

    const off = await harness.callTestRpc("lamp_off", [
      { workspaceId: "w1", status: "attention", background: false },
    ]);
    expect(off.ok).toBe(true);
    expect(harness.sentLines.at(-1)).toBe(`S 0 9 0\n`);
    expect(harness.getStatusRpc().lamp).toBe(false);

    await dispose();
  });

  it("re-asserts a held lamp after a USB drop and follows brightness changes", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "running")]);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();

    await harness.callTestRpc("lamp_on");
    expect(harness.sentLines.filter((line) => line === `L ${DEFAULT_BRIGHTNESS}\n`)).toHaveLength(1);

    /* A drop must not silence the plugin: the lamp frame is what reopens the port */
    harness.setConnected(false);
    harness.advanceClock(POLL_MS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.filter((line) => line === `L ${DEFAULT_BRIGHTNESS}\n`)).toHaveLength(2);
    expect(harness.sentLines.filter((line) => line.startsWith("S "))).toHaveLength(1);
    expect(harness.getStatusRpc().lamp).toBe(true);

    /* Raising brightness re-asserts at the new level rather than the firmware default */
    harness.emitSettings({ ...DEFAULT_TOWER_SETTINGS, brightness: 52 });
    await flushMicrotasks();
    expect(harness.sentLines.at(-1)).toBe("L 52\n");
    expect(harness.getStatusRpc().lamp).toBe(true);

    await dispose();
  });

  it("mutes chirps when Piezo Sound is turned off without stopping light updates", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "running")]);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();

    harness.emitSettings({ ...DEFAULT_TOWER_SETTINGS, soundEnabled: false });
    await flushMicrotasks();

    harness.setWorkspaces([ws("w1", "attention")]);
    harness.advanceClock(POLL_MS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.at(-1)).toBe(`S 0 9 0\n`);
    expect(harness.sentLines.filter((line) => line.startsWith("C "))).toEqual([]);

    await dispose();
  });
});
