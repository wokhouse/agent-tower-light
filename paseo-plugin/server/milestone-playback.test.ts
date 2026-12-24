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
  beginReply?: string | null;

  constructor(private readonly capabilities = "X1 V1") {
    clock.now = 1000;
    clock.sleepLag = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  }

  write = (command: string): void => {
    this.writes.push({ command, at: clock.now });
    if (command === this.failWrite) throw new Error("OS write failed without confirmation");
    if (command === "P") {
      this.response = `OK P v4 01 00 00 01 ${this.capabilities}\n`;
      return;
    }
    const op = command[2];
    switch (op) {
      case "B":
      case "Q":
      case "D":
      case "M":
        if (this.beginReply !== undefined) {
          this.response = this.beginReply;
          return;
        }
        this.state = "l";
        break;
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

describe("X1 square-wave Begin", () => {
  it.each([
    ["missing", null, true],
    ["refused", "ERR X Q state\n", false],
    ["mismatched", "OK X B 0 l\n", true],
    ["nonempty-queue", "OK X Q 1 l\n", true],
  ] as const)("does not Stop or fall back after a %s X Q reply", async (_kind, reply, retire) => {
    const serial = new ScriptedSerial("X1 Q1 V1");
    serial.beginReply = reply;
    expect(await play(serial)).toBe("interrupted");
    expect(serial.writes.map(({ command }) => command)).toEqual(["P", "X Q"]);
    if (retire) expect(serial.retire).toHaveBeenCalledExactlyOnceWith(0);
    else expect(serial.retire).not.toHaveBeenCalled();
  });

  it("uses legacy Begin when Q1 is only part of another token", async () => {
    const serial = new ScriptedSerial("X1 V1 Q10 XQ1");
    serial.beginReply = "ERR X B state\n";
    expect(await play(serial)).toBe("interrupted");
    expect(serial.writes.map(({ command }) => command)).toEqual(["P", "X B"]);
    expect(serial.retire).not.toHaveBeenCalled();
  });
});

describe("X1 direct Begin", () => {
  it.each([
    ["missing", null, true],
    ["refused", "ERR X D state\n", false],
    ["mismatched", "OK X Q 0 l\n", true],
  ] as const)("does not Stop or retry after a %s X D reply", async (_kind, reply, retire) => {
    const serial = new ScriptedSerial("X1 D1 Q1 V1");
    serial.beginReply = reply;
    expect(await playMilestoneScore(serial, new AbortController().signal, undefined, "direct")).toBe("interrupted");
    expect(serial.writes.map(({ command }) => command)).toEqual(["P", "X D"]);
    if (retire) expect(serial.retire).toHaveBeenCalledExactlyOnceWith(0);
    else expect(serial.retire).not.toHaveBeenCalled();
  });
});

describe("X1 mixed Begin", () => {
  it.each([
    ["missing", null, true],
    ["refused", "ERR X M state\n", false],
    ["mismatched", "OK X Q 0 l\n", true],
    ["nonempty-queue", "OK X M 1 l\n", true],
  ] as const)("does not Stop or fall back after a %s X M reply", async (_kind, reply, retire) => {
    const serial = new ScriptedSerial("X1 Q1 D1 M1 V1");
    serial.beginReply = reply;
    expect(await play(serial)).toBe("interrupted");
    expect(serial.writes.map(({ command }) => command)).toEqual(["P", "X M"]);
    if (retire) expect(serial.retire).toHaveBeenCalledExactlyOnceWith(0);
    else expect(serial.retire).not.toHaveBeenCalled();
  });

  it("requires X1 even with M1", async () => {
    const serial = new ScriptedSerial("M1");
    expect(await play(serial)).toBe("unavailable");
    expect(serial.writes.map(({ command }) => command)).toEqual(["P"]);
  });

  it.each([
    ["X1 V1 Q1 D1 M1", "M", "X N 10 1000 0 0"],
    ["X1 V1 Q1 M10 XM1", "Q", "X N 10 1000 0 0 80"],
    ["X1 V1", "B", "X N 10 1000 0 0 80"],
    ["X1 Q1", "Q", "X N 10 1000 0 0"],
  ] as const)("negotiates the gain field with %s", async (caps, op, wireRow) => {
    const serial = new ScriptedSerial(caps);
    serial.failWrite = "X F";
    const notes = Object.freeze([Object.freeze([10, 1000, 0, 0, 80] as const)]);
    expect(await playMilestoneScore(serial, new AbortController().signal, notes)).toBe("unavailable");
    expect(serial.writes.map(({ command }) => command)).toEqual(["P", `X ${op}`, wireRow, "X F", "X S"]);
    expect(notes).toEqual([[10, 1000, 0, 0, 80]]);
  });
});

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
