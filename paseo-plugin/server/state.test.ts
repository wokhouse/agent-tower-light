import { describe, expect, it } from "vitest";
import { BRIGHTNESS_RANGE, DEFAULT_BRIGHTNESS } from "../shared/constants";
import { DEFAULT_TOWER_SETTINGS } from "../shared/contracts";
import {
  clampBrightness,
  computeTowerTransition,
  formatChirpCommand,
  formatLampCommand,
  formatStateCommand,
  parseWorkspaceCliOutput,
  summarizeWorkspaces,
  type NormalizedWorkspace,
} from "./state";
import { parseTowerDeviceFromIoreg, parseTowerPortFromIoreg } from "./usb";

const ws = (
  id: string,
  status: string,
  options: { readonly background?: boolean; readonly archived?: boolean } = {},
): NormalizedWorkspace => ({
  id,
  status,
  background: options.background ?? false,
  archived: options.archived ?? false,
});

describe("summarizeWorkspaces", () => {
  it("maps Paseo workspace statuses to blocked, finished, and working bands", () => {
    const snap = summarizeWorkspaces(
      [
        ws("w1", "needs_input"),
        ws("w2", "failed"),
        ws("w3", "attention"),
        ws("w4", "running"),
        ws("w5", "waiting"),
        ws("w6", "done"),
      ],
      false,
    );

    expect(snap.lights).toEqual({ blocked: true, finished: true, working: true });
    expect(snap.counts).toEqual({ blocked: 2, finished: 1, working: 2 });
  });

  it("ignores background and archived workspaces by default, and includes background when enabled", () => {
    const input = [
      ws("bg", "attention", { background: true }),
      ws("arch", "needs_input", { archived: true }),
      ws("ok", "done"),
    ];

    const excluded = summarizeWorkspaces(input, false);
    expect(excluded.lights).toEqual({ blocked: false, finished: false, working: false });
    expect(excluded.counts).toEqual({ blocked: 0, finished: 0, working: 0 });

    const included = summarizeWorkspaces(input, true);
    expect(included.lights).toEqual({ blocked: false, finished: true, working: false });
    expect(included.counts).toEqual({ blocked: 0, finished: 1, working: 0 });
  });
});

describe("parseWorkspaceCliOutput", () => {
  it("prefers indicator over status and rejects invalid JSON or malformed entries", () => {
    const valid = parseWorkspaceCliOutput(
      JSON.stringify([
        { workspaceId: "w1", status: "done", indicator: "attention", background: false },
        { id: "w2", status: "running", archivedAt: "2026-12-22T00:00:00Z" },
      ]),
    );
    expect(valid).toEqual({
      ok: true,
      workspaces: [
        { id: "w1", status: "attention", background: false, archived: false },
        { id: "w2", status: "running", background: false, archived: true },
      ],
    });

    const badJson = parseWorkspaceCliOutput("{not-json");
    expect(badJson.ok).toBe(false);

    const missingId = parseWorkspaceCliOutput(JSON.stringify([{ status: "running" }]));
    expect(missingId.ok).toBe(false);
  });
});

describe("computeTowerTransition", () => {
  it("does not chirp on the initial snapshot", () => {
    const first = computeTowerTransition(
      null,
      [ws("w1", "needs_input"), ws("w2", "attention")],
      DEFAULT_TOWER_SETTINGS,
    );

    expect(first.chirp).toBeNull();
    expect(first.snapshot.lights).toEqual({ blocked: true, finished: true, working: false });
  });

  it("chirps finished when a workspace moves from running to attention, and clears green on done", () => {
    const running = computeTowerTransition(null, [ws("w1", "running")], DEFAULT_TOWER_SETTINGS);
    expect(running.snapshot.lights).toEqual({ blocked: false, finished: false, working: true });

    const finished = computeTowerTransition(
      running.snapshot,
      [ws("w1", "attention")],
      DEFAULT_TOWER_SETTINGS,
    );
    expect(finished.chirp).toBe("finished");
    expect(finished.snapshot.lights).toEqual({ blocked: false, finished: true, working: false });

    const stillFinished = computeTowerTransition(
      finished.snapshot,
      [ws("w1", "attention")],
      DEFAULT_TOWER_SETTINGS,
    );
    expect(stillFinished.chirp).toBeNull();

    const cleared = computeTowerTransition(
      stillFinished.snapshot,
      [ws("w1", "done")],
      DEFAULT_TOWER_SETTINGS,
    );
    expect(cleared.chirp).toBeNull();
    expect(cleared.snapshot.lights).toEqual({ blocked: false, finished: false, working: false });
  });

  it("chirps blocked when a workspace enters needs_input or failed, outranking finished", () => {
    const initial = computeTowerTransition(
      null,
      [ws("w1", "running"), ws("w2", "running")],
      DEFAULT_TOWER_SETTINGS,
    );

    const both = computeTowerTransition(
      initial.snapshot,
      [ws("w1", "needs_input"), ws("w2", "attention")],
      DEFAULT_TOWER_SETTINGS,
    );

    expect(both.chirp).toBe("blocked");
    expect(both.snapshot.lights).toEqual({ blocked: true, finished: true, working: false });
  });

  it("respects sound and per-chirp settings", () => {
    const initial = computeTowerTransition(null, [ws("w1", "running")], DEFAULT_TOWER_SETTINGS);

    const muted = computeTowerTransition(initial.snapshot, [ws("w1", "needs_input")], {
      ...DEFAULT_TOWER_SETTINGS,
      soundEnabled: false,
    });
    expect(muted.chirp).toBeNull();

    const finishedDisabled = computeTowerTransition(initial.snapshot, [ws("w1", "attention")], {
      ...DEFAULT_TOWER_SETTINGS,
      chirpOnFinished: false,
    });
    expect(finishedDisabled.chirp).toBeNull();
  });
});

describe("command formatting and USB discovery", () => {
  it("formats simple on/off LED commands and clamps brightness", () => {
    expect(formatStateCommand({ blocked: false, finished: false, working: false }, 28)).toBe("O\n");
    expect(
      formatStateCommand({ blocked: true, finished: false, working: true }, DEFAULT_BRIGHTNESS),
    ).toBe("S 23 0 28\n");
    expect(clampBrightness(999)).toBe(BRIGHTNESS_RANGE.max);
    expect(clampBrightness(0)).toBe(BRIGHTNESS_RANGE.min);
    expect(formatChirpCommand("blocked")).toBe("C B\n");
    expect(formatChirpCommand("finished")).toBe("C F\n");
    expect(formatLampCommand(DEFAULT_BRIGHTNESS)).toBe("L 28\n");
    expect(formatLampCommand(999)).toBe("L 63\n");
    expect(formatLampCommand(1)).toBe(`L ${BRIGHTNESS_RANGE.min}\n`);
  });

  it.each([
    [4, "3 1 4"],
    [12, "10 4 12"],
    [28, "23 9 28"],
    [52, "43 17 52"],
    [128, "105 42 128"],
  ])("balances all three colors at brightness %i in either orientation", (level, rgb) => {
    const lights = { blocked: true, finished: true, working: true };
    expect(formatStateCommand(lights, level)).toBe(`S ${rgb}\n`);
    expect(formatStateCommand(lights, level, true)).toBe(`S ${rgb} 1\n`);
  });

  it("preserves off channels and clamps high brightness before balancing", () => {
    const lights = { blocked: true, finished: true, working: false };
    expect(formatStateCommand(lights, 255)).toBe("S 105 42 0\n");
    expect(formatStateCommand(lights, 255, true)).toBe("S 105 42 0 1\n");
    expect(formatStateCommand({ blocked: false, finished: false, working: false }, 128, true)).toBe("O\n");
  });

  it("extracts IOCalloutDevice from both AppleUSBACMData and IOUSBHostDevice ioreg output", () => {
    const acmSample = [
      "+-o AppleUSBACMData  <class AppleUSBACMData, id 0x10>",
      '  |   "idProduct" = 294',
      '  |   "idVendor" = 65535',
      "+-o IOSerialBSDClient  <class IOSerialBSDClient, id 0x11>",
      '      "IOCalloutDevice" = "/dev/cu.usbmodem1101"',
    ].join("\n");
    expect(parseTowerPortFromIoreg(acmSample)).toBe("/dev/cu.usbmodem1101");
    expect(parseTowerDeviceFromIoreg(acmSample)).toEqual({
      port: "/dev/cu.usbmodem1101",
      registryId: "0x10",
    });

    const hostSample = [
      "+-o Other@01000000  <class IOUSBHostDevice, id 0x1>",
      '  |   "idVendor" = 1234',
      '  |   "idProduct" = 5678',
      '  |   "IOCalloutDevice" = "/dev/cu.usbmodem9999"',
      "+-o Agent Tower Light@01100000  <class IOUSBHostDevice, id 0x2>",
      '  |   "idProduct" = 294',
      '  |   "idVendor" = 65535',
      '  |   "IOCalloutDevice" = "/dev/cu.usbmodem1101"',
    ].join("\n");
    expect(parseTowerPortFromIoreg(hostSample)).toBe("/dev/cu.usbmodem1101");

    expect(parseTowerPortFromIoreg("+-o Empty <class AppleUSBACMData>\n")).toBeNull();
  });
});
