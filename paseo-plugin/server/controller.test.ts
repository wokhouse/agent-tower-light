import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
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
import { startTowerController } from "./controller";
import type { NormalizedWorkspace, ParseWorkspacesResult } from "./state";
import type { TowerTransport } from "./usb";

const POLL_MS = 1000;
const TEST_HOLD_MS = 5000;
const INITIAL_TIME_MS = 10_000;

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
  ) => Promise<{ ok: boolean; message: string }>;
  readonly callSyncWorkspacesRpc: (
    workspaces: readonly SyncedWorkspaceInput[],
    hostCount: number,
  ) => Promise<{ ok: boolean }>;
  readonly cliFetchCount: () => number;
  readonly resolveInitialSettings: (values: TowerSettingsValues) => void;
  readonly closeCount: () => number;
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const createHarness = (
  initialWorkspaces: readonly NormalizedWorkspace[],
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
      | ((input: { action: TowerTestAction }, ctx: { paseo: PaseoApi }) => Promise<{ ok: boolean; message: string }>)
      | null,
  };

  const sentLines: string[] = [];

  const transport: TowerTransport = {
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
    addHook: () => () => undefined,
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
          input: { action: TowerTestAction },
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
    callTestRpc: async (action, apiEntries = []) => {
      if (!mutable.testHandler) {
        throw new Error("tower.test handler not registered");
      }
      const fakePaseo = {
        workspaces: {
          list: async () => ({ entries: apiEntries }),
        },
      } as unknown as PaseoApi;
      return mutable.testHandler({ action }, { paseo: fakePaseo });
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
): { readonly harness: FakeHarness; readonly dispose: () => Promise<void> } => {
  const harness = createHarness(initialWorkspaces) as FakeHarness & {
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

afterEach(() => {
  vi.useRealTimers();
});

describe("startTowerController", () => {
  it("waits for initial settings before sending the first command and honors enabled=false", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "running")]);

    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(harness.sentLines).toEqual([]);

    harness.resolveInitialSettings({ ...DEFAULT_TOWER_SETTINGS, enabled: false });
    await flushMicrotasks();
    expect(harness.sentLines).toEqual(["O\n"]);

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
      `S 0 ${DEFAULT_BRIGHTNESS} ${DEFAULT_BRIGHTNESS}\n`,
      "C F\n",
    ]);

    /* Second finished chirp within cooldown is suppressed */
    harness.setWorkspaces([ws("w1", "attention"), ws("w2", "attention")]);
    harness.advanceClock(CHIRP_COOLDOWN_MS / 2);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines).toEqual([
      `S 0 0 ${DEFAULT_BRIGHTNESS}\n`,
      `S 0 ${DEFAULT_BRIGHTNESS} ${DEFAULT_BRIGHTNESS}\n`,
      "C F\n",
      `S 0 ${DEFAULT_BRIGHTNESS} 0\n`,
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
    expect(harness.sentLines.at(-1)).toBe("O\n");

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
    expect(harness.sentLines.at(-1)).toBe(`S ${DEFAULT_BRIGHTNESS} 0 0\n`);

    /* Poll during hold window does not clobber the red test preview */
    harness.advanceClock(POLL_MS);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(harness.sentLines.at(-1)).toBe(`S ${DEFAULT_BRIGHTNESS} 0 0\n`);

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
    expect(harness.sentLines.at(-1)).toBe(`S 0 ${DEFAULT_BRIGHTNESS} ${DEFAULT_BRIGHTNESS}\n`);

    await dispose();
  });

  it("mirrors remote gateway workspaces via client sync, suppresses handoff chirps, and falls back to CLI after TTL", async () => {
    vi.useFakeTimers();
    const { harness, dispose } = startWithHarness([ws("w1", "attention")]);
    harness.resolveInitialSettings(DEFAULT_TOWER_SETTINGS);
    await flushMicrotasks();
    expect(harness.sentLines).toEqual([`S 0 ${DEFAULT_BRIGHTNESS} 0\n`]);
    const fetchesBeforeClient = harness.cliFetchCount();

    /* Initial handoff from CLI -> client carries host-prefixed IDs without a spurious chirp */
    await harness.callSyncWorkspacesRpc(
      [{ id: "local:w1", status: "attention", background: false }],
      2,
    );
    expect(harness.sentLines).toEqual([`S 0 ${DEFAULT_BRIGHTNESS} 0\n`]);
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
      `S 0 ${DEFAULT_BRIGHTNESS} 0\n`,
      `S ${DEFAULT_BRIGHTNESS} ${DEFAULT_BRIGHTNESS} 0\n`,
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
    expect(harness.sentLines.at(-1)).toBe(`S 0 ${DEFAULT_BRIGHTNESS} 0\n`);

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
    expect(harness.sentLines.at(-1)).toBe(`S 0 ${DEFAULT_BRIGHTNESS} 0\n`);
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
    expect(harness.sentLines.at(-1)).toBe(`S 0 ${DEFAULT_BRIGHTNESS} 0\n`);
    expect(harness.sentLines.filter((line) => line.startsWith("C "))).toEqual([]);

    await dispose();
  });
});
