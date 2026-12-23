import { describe, expect, it } from "vitest";
import { resolveTowerStatusView } from "./status-query";
import type { TowerStatus } from "../shared/contracts";

const LIVE_STATUS: TowerStatus = {
  connected: true,
  port: "/dev/cu.usbmodem101",
  lastError: null,
  lights: { blocked: false, finished: false, working: true },
  counts: { blocked: 0, finished: 0, working: 1 },
  syncSource: "client",
  syncedHosts: 1,
  lamp: false,
};

describe("resolveTowerStatusView", () => {
  it("passes through a live status", () => {
    expect(
      resolveTowerStatusView({ isError: false, error: null, data: LIVE_STATUS }),
    ).toEqual({ status: LIVE_STATUS, unavailableReason: null });
  });

  it("clears the cached payload once the plugin server stops answering", () => {
    // react-query leaves `data` holding the last success after a refetch fails; the
    // surfaces must not keep rendering it as if the board were still being driven.
    const view = resolveTowerStatusView({
      isError: true,
      error: new Error("Plugins are globally disabled"),
      data: LIVE_STATUS,
    });
    expect(view.status).toBeNull();
    expect(view.unavailableReason).toBe("Plugins are globally disabled");
  });

  it("reports unknown rather than disconnected while the first fetch is pending", () => {
    expect(resolveTowerStatusView({ isError: false, error: null, data: undefined })).toEqual({
      status: null,
      unavailableReason: null,
    });
  });

  it("stringifies a non-Error RPC rejection", () => {
    expect(
      resolveTowerStatusView({ isError: true, error: "plugin unavailable", data: undefined })
        .unavailableReason,
    ).toBe("plugin unavailable");
  });
});
