import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureTowerTty, releaseTowerTty } from "./tower-tty";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

afterEach(() => vi.useRealTimers());

describe("tty helper deadlines", () => {
  it.each([
    ["configure", () => configureTowerTty(42, "linux"), 3000],
    ["release", () => releaseTowerTty(42), 300],
  ] as const)("bounds %s even if the helper cannot be reaped", async (_label, run, timeout) => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      stderr: new PassThrough(),
      kill: vi.fn(() => false),
      unref: vi.fn(),
    });
    spawn.mockReturnValueOnce(child);
    let done = false;
    let failure: (Error & { reaped?: Promise<void> }) | undefined;
    void run().catch((error) => { failure = error; done = true; });
    await vi.advanceTimersByTimeAsync(timeout);
    const completedOnTime = done;
    let reaped = false;
    const reaping = failure?.reaped?.then(() => { reaped = true; });
    expect(reaped).toBe(false);
    child.emit("close", null, "SIGKILL");
    await reaping;
    expect(completedOnTime).toBe(true);
    expect(failure?.message).toContain("timed out");
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(reaped).toBe(true);
  });
});
