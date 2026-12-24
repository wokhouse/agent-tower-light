import { afterEach, describe, expect, it, vi } from "vitest";
import { playMilestoneScore } from "./milestone-playback";
import { MILESTONE_DURATION_MS } from "./milestone-score";

const clock = vi.hoisted(() => ({ now: 1000, sleepLag: 0 }));
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number, _value: unknown, { signal }: { signal: AbortSignal }) => {
    signal.throwIfAborted();
    clock.now += ms + clock.sleepLag;
  },
}));

afterEach(() => vi.restoreAllMocks());

class ScriptedSerial {
  readonly writes: Array<{ command: string; at: number }> = [];
  readonly retire = vi.fn();
  private response: string | null = null;
  private count = 0;
  private state = "i";
  holdQueue = false;
  replyLatency = 0;
  failWrite = "";
  loseStop = false;

  constructor() {
    clock.now = 1000;
    clock.sleepLag = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  }

  write = (command: string): void => {
    this.writes.push({ command, at: clock.now });
    if (command === this.failWrite) throw new Error("OS write failed without confirmation");
    if (command === "P") {
      this.response = "OK P v4 01 00 00 01 X1 V1\n";
      return;
    }
    const op = command[2];
    switch (op) {
      case "B": this.state = "l"; break;
      case "N": this.count++; break;
      case "G": this.state = "p"; break;
      case "K": if (!this.holdQueue) this.count = Math.max(0, this.count - 2); break;
      case "S": this.state = "i"; this.count = 0; break;
    }
    this.response = this.loseStop && op === "S" ? null : `OK X ${op} ${this.count} ${this.state}\n`;
  };

  read = () => {
    const response = this.response;
    this.response = null;
    if (response) clock.now += this.replyLatency;
    return response;
  };
}

const play = (serial: ScriptedSerial) => playMilestoneScore(serial, new AbortController().signal);

describe("X1 playback deadlines", () => {
  it("does not retry a write that throws while submitting G, or enable fallback", async () => {
    const serial = new ScriptedSerial();
    serial.failWrite = "X G";
    expect(await play(serial)).toBe("interrupted");
    expect(serial.writes.filter(({ command }) => command === "X G")).toHaveLength(1);
    expect(serial.writes.at(-1)?.command).toBe("X S");
  });

  it("does not issue a late keepalive after falling behind the lease", async () => {
    const serial = new ScriptedSerial();
    serial.holdQueue = true;
    clock.sleepLag = 800;
    expect(await play(serial)).toBe("interrupted");
    expect(serial.writes.slice(-3).map(({ command }) => command)).toEqual(["X G", "X K", "X S"]);
  });

  it("counts time waiting for replies against the lease during slow refills", async () => {
    const serial = new ScriptedSerial();
    serial.replyLatency = 170;
    expect(await play(serial)).toBe("interrupted"); // Fixture never reports done.
    const ticks = serial.writes.filter(({ command }) => command === "X K");
    expect(ticks.length).toBeGreaterThan(20);
    const gaps = ticks.slice(1).map(({ at }, i) => at - ticks[i].at);
    expect(Math.max(...gaps)).toBe(510); // K + at most two refill responses.
    expect(serial.writes.at(-1)?.command).toBe("X S");
  });

  it("stops at the absolute score deadline even as replies keep arriving", async () => {
    const serial = new ScriptedSerial();
    expect(await play(serial)).toBe("interrupted");
    const start = serial.writes.find(({ command }) => command === "X G")!;
    const stop = serial.writes.at(-1)!;
    expect(stop.command).toBe("X S");
    expect(stop.at - start.at).toBe(MILESTONE_DURATION_MS + 1_500);
  });

  it("retires an unconfirmed Stop instead of renewing the possibly live score", async () => {
    const serial = new ScriptedSerial();
    serial.holdQueue = true;
    serial.loseStop = true;
    clock.sleepLag = 800;
    expect(await play(serial)).toBe("interrupted");
    const renew = serial.writes.find(({ command }) => command === "X K")!;
    expect(serial.retire).toHaveBeenCalledOnce();
    expect(serial.retire).toHaveBeenCalledWith(renew.at + 975);
    expect(serial.writes.filter(({ command }) => command === "X S")).toHaveLength(1);
  });
});
