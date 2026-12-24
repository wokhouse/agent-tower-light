import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BLOCKED_CHIME_SCORES, MILESTONE_DURATION_MS, MILESTONE_NOTES, MILESTONE_SCORES, SUCCESS_CHIME_SCORES } from "./milestone-score";
import { createTowerTransport, discoverTowerDevice, type TowerTransport } from "./usb";
import * as tty from "./tower-tty";

// The child owns only the PTY master, never a real serial device. Commands and
// scripted replies travel through the kernel's tty, not through a mocked fs API.
const PTY = `
import errno, os, pty, select, sys, time
master, slave = pty.openpty()
print(os.ttyname(slave), flush=True)
os.close(slave)
buf = incoming = b''
while True:
    ready, _, _ = select.select([0, master], [], [], .01)
    if 0 in ready:
        chunk = os.read(0, 4096)
        if not chunk:
            break
        incoming += chunk
        while b'\\n' in incoming:
            cmd, incoming = incoming.split(b'\\n', 1)
            os.write(master, bytes.fromhex(cmd.decode()))
    if master in ready:
        try:
            buf += os.read(master, 4096)
        except OSError as e:
            if e.errno != errno.EIO:
                raise
            time.sleep(.005)
            continue
        while b'\\n' in buf:
            line, buf = buf.split(b'\\n', 1)
            if line and all(32 <= b < 127 for b in line):
                print(line.decode(), flush=True)
`;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
});

class FakeTower {
  readonly lines: string[] = [];
  readonly renewals: number[] = [];
  port = "";
  drop: string | null = null;
  refuse: string | null = null;
  state = "i";
  private waiting = 0;
  private sealed = false;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly capabilities: string,
    private readonly exited: Promise<unknown>,
  ) {}

  async disconnect(): Promise<void> {
    this.child.stdin.end();
    await this.exited;
  }

  reply(value: string): void {
    this.child.stdin.write(`${Buffer.from(value, "ascii").toString("hex")}\n`);
  }

  receive(line: string): void {
    this.lines.push(line);
    if (line === "P") {
      if (this.drop !== "P") {
        // Exercise partial frames and ignoring unrelated input on the same handle.
        this.reply("unrelated\r\nOK P v4 01 ");
        this.reply(`00 00 01${this.capabilities}\r\n`);
      }
    } else if (line.startsWith("X ")) {
      const op = line[2];
      const isBegin = op === "B" || op === "Q" || op === "D" || op === "M";
      if (this.refuse === op || (isBegin && this.state === "p")) {
        if (this.drop !== op) this.reply(`ERR X ${op} state\r\n`);
        return;
      }
      switch (op) {
        case "B":
        case "Q":
        case "D":
        case "M": this.state = "l"; this.waiting = 0; this.sealed = false; break;
        case "N":
          if (++this.waiting > 16) throw new Error("queue overflow");
          break;
        case "G": this.state = "p"; break;
        case "F": this.sealed = true; break;
        case "K":
          this.renewals.push(performance.now());
          this.waiting = Math.max(0, this.waiting - 2);
          if (!this.waiting) this.state = this.sealed ? "d" : "u";
          break;
        case "S": this.state = "i"; this.waiting = 0; break;
      }
      if (this.drop !== op) this.reply(`OK X ${op} ${this.waiting} ${this.state}\r\n`);
    }
  }
}

const BEGIN_CAPABILITIES = {
  B: " X1 H5300 V1",
  Q: " X1 H5300 V1 Q1",
  D: " X1 H5300 V1 Q1 D1",
  M: " X1 H5300 V1 Q1 D1 M1",
};
const BEGIN_OPS = ["B", "Q", "D", "M"] as const;

const makeTower = async (capabilities = BEGIN_CAPABILITIES.B) => {
  const child = spawn("/usr/bin/python3", ["-u", "-c", PTY]);
  child.stdin.on("error", () => undefined);
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const fixture = new FakeTower(child, capabilities, exited);
  cleanups.push(() => fixture.disconnect());
  [fixture.port] = await once(lines, "line");
  lines.on("line", (line) => fixture.receive(line));
  return fixture;
};

const makeTransport = (fixture: FakeTower, registry = { id: "1:1" }): TowerTransport => {
  // Optional discovery injection is the only production dependency replaced.
  const transport = createTowerTransport(async () => ({ port: fixture.port, registryId: registry.id }), "linux");
  cleanups.push(() => transport.close());
  return transport;
};

const play = (transport: TowerTransport, signal = new AbortController().signal) => {
  expect(transport.playMilestone).toBeTypeOf("function");
  return transport.playMilestone!(signal);
};

const playBegin = (transport: TowerTransport, op: typeof BEGIN_OPS[number]) => op === "D"
  ? transport.playMilestone!(new AbortController().signal, SUCCESS_CHIME_SCORES.skip, "direct")
  : play(transport);

const stop = (transport: TowerTransport) => {
  expect(transport.stopMilestone).toBeTypeOf("function");
  return transport.stopMilestone!();
};

const waitForLine = (fixture: FakeTower, line: string) =>
  vi.waitFor(() => expect(fixture.lines).toContain(line), { timeout: 2500, interval: 5 });


describe.skipIf(process.platform !== "linux")("tower serial transport on a Linux PTY", () => {
  it("finds the matching ACM USB device and tracks attachment identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "tower-sysfs-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const tty = join(root, "sys-class-tty");
    const dev = join(root, "dev");
    await mkdir(join(tty, "ttyACM1"), { recursive: true });
    await mkdir(join(tty, "ttyACM2"));
    const attach = async (number: number, product: string) => {
      const usb = join(root, `1-${number}`);
      const iface = join(usb, "interface");
      const ttyNode = join(tty, `ttyACM${number}`);
      await mkdir(iface, { recursive: true });
      await symlink(iface, join(ttyNode, "device"));
      await writeFile(join(ttyNode, "dev"), `166:${number}\n`);
      await Promise.all(Object.entries({ idVendor: "ffff", idProduct: product, busnum: "1", devnum: "8" })
        .map(([key, value]) => writeFile(join(usb, key), `${value}\n`)));
    };
    await attach(1, "5432");
    await attach(2, "0126");
    const discover = () => discoverTowerDevice("linux", tty, dev);
    expect(await discover()).toEqual({ port: join(dev, "ttyACM2"), registryId: "1:8", deviceNumber: "166:2" });
    await writeFile(join(root, "1-2", "devnum"), "12\n");
    expect(await discover()).toEqual({ port: join(dev, "ttyACM2"), registryId: "1:12", deviceNumber: "166:2" });
  });

  it.each([
    [BEGIN_CAPABILITIES.M, false, "X M"],
    [BEGIN_CAPABILITIES.D, true, "X Q"],
    [BEGIN_CAPABILITIES.Q, true, "X Q"],
    [BEGIN_CAPABILITIES.B, true, "X B"],
    [" X1", false, "X B"],
  ])("streams the approved catalog with capabilities%s alongside status traffic", async (caps, withGain, begin) => {
    const fixture = await makeTower(caps);
    const transport = makeTransport(fixture);
    expect(await transport.sendLine("S 0 2 4")).toBe(true);
    const result = play(transport);
    await waitForLine(fixture, "X G");
    expect(await transport.checkConnection()).toBe(true);
    expect(await transport.sendLine("S 1 2 3\n")).toBe(true);
    expect(await transport.sendLine("S 0 0 0\n")).toBe(true);
    expect(await transport.sendLine("K\n")).toBe(true);
    expect(await result).toBe("played");
    expect(fixture.lines.filter((line) => /^X [BQDM]$/.test(line))).toEqual([begin]);
    const notes = fixture.lines.filter((line) => line.startsWith("X N "));
    expect(notes).toEqual(MILESTONE_NOTES.map(row => `X N ${(withGain ? row : row.slice(0, 4)).join(" ")}`));
    expect(notes.reduce((ms, line) => ms + Number(line.split(" ")[2]), 0)).toBe(MILESTONE_DURATION_MS);
    const duringPlayback = fixture.lines.slice(fixture.lines.indexOf("X G") + 1);
    expect(duringPlayback.indexOf("S 1 2 3")).toBeLessThan(duringPlayback.indexOf("X F"));
    expect(duringPlayback).toContain("S 0 0 0");
    expect(duringPlayback).toContain("K");
    expect(duringPlayback).not.toContain("O");
    expect(duringPlayback).not.toContain("X S");
    expect(duringPlayback.join("\n").split("X K").every((segment) =>
      segment.split("\n").filter((line) => /^X [NF]/.test(line)).length <= 2)).toBe(true);
    expect(fixture.renewals.slice(1).every((ts, i) => ts - fixture.renewals[i] < 800)).toBe(true);
  });

  it.each([
    ["B", " X1 D1"], ["Q", " X1 Q1 D1 M10 XM1"], ["M", " X1 M1"],
  ] as const)("sends only the requested preview rows with X %s", async (op, caps) => {
    const fixture = await makeTower(caps);
    const transport = makeTransport(fixture);
    const notes = MILESTONE_SCORES["mozart-march"].slice(0, 4);
    expect(await transport.playMilestone?.(new AbortController().signal, notes)).toBe("played");
    expect(fixture.lines.filter(line => line !== "X K")).toEqual([
      "P", `X ${op}`, ...notes.map(row => `X N ${row.join(" ")}`), "X F", "X G",
    ]);
  });

  it.each([
    ["success", "B", " X1 M1", SUCCESS_CHIME_SCORES.rise],
    ["success", "Q", " X1 Q1 D10 XD1", SUCCESS_CHIME_SCORES.rise],
    ["success", "D", BEGIN_CAPABILITIES.M, SUCCESS_CHIME_SCORES.skip],
    ["blocked", "B", " X1", BLOCKED_CHIME_SCORES.drop],
    ["blocked", "Q", " X1 Q1 M1", BLOCKED_CHIME_SCORES.drop],
    ["blocked", "D", " X1 D1", BLOCKED_CHIME_SCORES.knock],
  ] as const)("sends the exact short %s chime with X %s (capabilities%s)", async (_kind, op, caps, notes) => {
    const fixture = await makeTower(caps);
    const transport = makeTransport(fixture);
    expect(await transport.playMilestone?.(new AbortController().signal, notes, "direct")).toBe("played");
    expect(fixture.lines.filter(line => line !== "X K")).toEqual([
      "P", `X ${op}`, ...notes.map(row => `X N ${row.join(" ")}`), "X F", "X G",
    ]);
  });

  it("refuses a port already owned by another process", async () => {
    const fixture = await makeTower();
    const owner = spawn("/usr/bin/python3", ["-u", "-c",
      "import os, sys; fd = os.open(sys.argv[1], os.O_RDWR | os.O_NOCTTY); print('ready'); sys.stdin.read()",
      fixture.port,
    ]);
    const ownerExit = once(owner, "exit");
    cleanups.push(async () => { owner.stdin.end(); await ownerExit; });
    await once(owner.stdout, "data");
    const transport = makeTransport(fixture);
    expect(await play(transport)).toBe("unavailable");
    expect(transport.getStatus().lastError).toContain("already in use");
    expect(fixture.lines).toEqual([]);
  });

  it("does not configure a replacement that appeared before the first stat", async () => {
    const fixture = await makeTower();
    const mode = () => execFileSync("/bin/stty", ["-F", fixture.port, "-g"], { encoding: "utf8" });
    const originalMode = mode();
    const configure = vi.spyOn(tty, "configureTowerTty");
    let discoveries = 0;
    const transport = createTowerTransport(async () => ({
      port: fixture.port,
      registryId: ++discoveries === 1 ? "1:7" : "1:8",
    }), "linux");
    cleanups.push(() => transport.close());
    expect(await transport.sendLine("K")).toBe(false);
    expect(configure).not.toHaveBeenCalled();
    await transport.close();
    expect(mode()).toBe(originalMode);
    expect(fixture.lines).toEqual([]);
  });

  it("rolls back a confirmed kernel claim when the post-open owner check fails", async () => {
    const fixture = await makeTower();
    const owners = vi.spyOn(tty, "requireFreeLinuxTower");
    owners.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Other owner appeared"));
    const configure = vi.spyOn(tty, "configureTowerTty");
    const transport = makeTransport(fixture);
    expect(await transport.sendLine("K")).toBe(false);
    expect(configure).not.toHaveBeenCalled();
    await transport.close();
    const fd = await open(fixture.port, "r+");
    await fd.close();
    expect(fixture.lines).toEqual([]);
  });

  it("does not claim a tty whose device number disagrees with sysfs", async () => {
    const fixture = await makeTower();
    const claim = vi.spyOn(tty, "claimLinuxTowerTty");
    const transport = createTowerTransport(async () => ({
      port: fixture.port, registryId: "1:7", deviceNumber: "166:0",
    }), "linux");
    cleanups.push(() => transport.close());
    expect(await transport.sendLine("K")).toBe(false);
    expect(claim).not.toHaveBeenCalled();
  });

  it("quarantines a claimed tty until its timed-out setup helper is reaped", async () => {
    const fixture = await makeTower();
    const transport = makeTransport(fixture);
    let reap!: () => void;
    const reaped = new Promise<void>((resolve) => { reap = resolve; });
    cleanups.push(async () => { reap(); });
    const configure = vi.spyOn(tty, "configureTowerTty");
    configure.mockRejectedValueOnce(new tty.TtyHelperTimeout("configure", reaped));
    const release = vi.spyOn(tty, "releaseTowerTty");
    expect(await transport.sendLine("S 1 0 0")).toBe(false);
    expect(await transport.sendLine("C F")).toBe(false);
    await expect(open(fixture.port, "r+")).rejects.toMatchObject({ code: "EBUSY" });
    expect(configure).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    expect(fixture.lines).toEqual([]);
    reap();
    expect(await transport.sendLine("K")).toBe(true);
    await waitForLine(fixture, "K");
    expect(fixture.lines).toEqual(["K"]);
  });

  it("never clears someone else's claim if its own acquisition is unconfirmed", async () => {
    const fixture = await makeTower();
    const transport = makeTransport(fixture);
    let reap!: () => void;
    const reaped = new Promise<void>((resolve) => { reap = resolve; });
    cleanups.push(async () => { reap(); });
    const claim = vi.spyOn(tty, "claimLinuxTowerTty");
    claim.mockRejectedValueOnce(new tty.TtyHelperTimeout("claim", reaped));
    const release = vi.spyOn(tty, "releaseTowerTty");
    expect(await transport.sendLine("K")).toBe(false);
    reap();
    expect(await transport.sendLine("K")).toBe(false);
    expect(claim).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    expect(fixture.lines).toEqual([]);
  });

  it("releases the kernel's exclusive claim when the transport closes", async () => {
    const fixture = await makeTower();
    const transport = makeTransport(fixture);
    expect(await transport.sendLine("K")).toBe(true);
    await expect(open(fixture.port, "r+")).rejects.toMatchObject({ code: "EBUSY" });
    await transport.close();
    const fd = await open(fixture.port, "r+");
    await fd.close();
  });

  it("does not submit even a probe when a request was already aborted", async () => {
    const fixture = await makeTower();
    const transport = makeTransport(fixture);
    expect(await play(transport, AbortSignal.abort())).toBe("interrupted");
    expect(fixture.lines).toEqual([]);
    expect(transport.getStatus().connected).toBe(false);
  });

  it.each(["", " Q1", " D1"])("leaves stock chimes eligible without X1 (suffix %j)", async (caps) => {
    const fixture = await makeTower(caps);
    const transport = makeTransport(fixture);
    expect(await playBegin(transport, "D")).toBe("unavailable");
    expect(await transport.sendLine("C F")).toBe(true);
    expect(await transport.sendLine("C B")).toBe(true);
    await waitForLine(fixture, "C B");
    expect(fixture.lines).toEqual(["P", "C F", "C B"]);
  });

  it.each([
    ["B", false], ["B", true], ["Q", false], ["Q", true], ["D", false], ["D", true], ["M", false], ["M", true],
  ] as const)("does not Stop or fall back after a lost X %s reply (busy=%s)", async (op, busy) => {
    const fixture = await makeTower(BEGIN_CAPABILITIES[op]);
    fixture.drop = op;
    if (busy) fixture.state = "p";
    const transport = makeTransport(fixture);
    expect(await playBegin(transport, op)).toBe("interrupted");
    expect(fixture.lines).toEqual(["P", `X ${op}`]);
    expect(fixture.state).toBe(busy ? "p" : "l");
    expect(transport.getStatus().connected).toBe(false);
  });

  it.each([
    ["B", true], ["B", false], ["Q", true], ["Q", false], ["D", true], ["D", false], ["M", true], ["M", false],
  ] as const)("explicitly stops the same busy attachment after X %s fails (lost=%s)", async (op, lost) => {
    const fixture = await makeTower(BEGIN_CAPABILITIES[op]);
    const begin = `X ${op}`;
    fixture.state = "p";
    fixture.drop = lost ? op : null;
    const transport = makeTransport(fixture);
    expect(await playBegin(transport, op)).toBe("interrupted");
    expect(fixture.lines).toEqual(["P", begin]);
    expect(await transport.sendLine("S 0 0 0")).toBe(true);
    await waitForLine(fixture, "S 0 0 0");
    expect(fixture.state).toBe("p");
    expect(fixture.lines).toEqual(["P", begin, "S 0 0 0"]);

    await stop(transport);
    expect(fixture.state).toBe("i");
    await stop(transport);
    expect(await transport.sendLine("C B")).toBe(true);
    await waitForLine(fixture, "C B");
    expect(fixture.lines).toEqual(["P", begin, "S 0 0 0", "X S", "C B"]);
  });

  it.each(BEGIN_OPS)("keeps explicit Stop eligible when a status write drops a pending X %s link", async (op) => {
    const fixture = await makeTower(BEGIN_CAPABILITIES[op]);
    const begin = `X ${op}`;
    fixture.state = "p";
    fixture.drop = op;
    // An auxiliary PTY fd can pause slave output without unplugging the same tty.
    const control = await open(fixture.port, "r+");
    const flow = (mode: "TCOOFF" | "TCOON") => execFileSync("/usr/bin/python3", ["-I", "-S", "-c",
      "import sys, termios; termios.tcflow(3, getattr(termios, sys.argv[1]))", mode,
    ], { stdio: ["ignore", "ignore", "pipe", control.fd] });
    const transport = makeTransport(fixture);
    const result = playBegin(transport, op);
    try {
      await waitForLine(fixture, begin);
      flow("TCOOFF");
      expect(await transport.sendLine("S 0 0 0")).toBe(false);
      expect(transport.getStatus().lastError).toContain("EAGAIN");
    } finally {
      flow("TCOON");
      await control.close();
    }
    expect(await result).toBe("interrupted");
    expect(transport.getStatus().connected).toBe(false);
    expect(fixture.lines).toEqual(["P", begin]);
    expect(fixture.state).toBe("p");

    await stop(transport);
    expect(fixture.state).toBe("i");
    expect(fixture.lines).toEqual(["P", begin, "X S"]);
  });

  it("explicitly stops a retired attachment without waiting for a status reopen", async () => {
    const fixture = await makeTower();
    fixture.state = "p";
    fixture.drop = "B";
    const transport = makeTransport(fixture);
    expect(await play(transport)).toBe("interrupted");
    expect(transport.getStatus().connected).toBe(false);
    await stop(transport);
    expect(fixture.lines).toEqual(["P", "X B", "X S"]);
    expect(fixture.state).toBe("i");
  });

  it.each(BEGIN_OPS)("does not send a stale explicit Stop to a replacement after losing X %s", async (op) => {
    const old = await makeTower(BEGIN_CAPABILITIES[op]);
    const replacement = await makeTower();
    old.state = "p";
    old.drop = op;
    let discover = { port: old.port, registryId: "1:1" };
    const transport = createTowerTransport(async () => discover, "linux");
    cleanups.push(() => transport.close());
    expect(await playBegin(transport, op)).toBe("interrupted");
    discover = { port: replacement.port, registryId: "1:2" };
    await stop(transport);
    expect(transport.getStatus().connected).toBe(false);
    expect(await transport.sendLine("S 0 0 0")).toBe(true);
    await waitForLine(replacement, "S 0 0 0");
    expect(replacement.lines).toEqual(["S 0 0 0"]);
    expect(old.lines).toEqual(["P", `X ${op}`]);
  });

  it("invalidates an explicit Stop when the same tty path changes identity during reopen", async () => {
    const fixture = await makeTower();
    fixture.state = "p";
    fixture.drop = "B";
    const identities: string[] = [];
    const transport = createTowerTransport(async () => ({
      port: fixture.port, registryId: identities.shift() ?? "1:1",
    }), "linux");
    cleanups.push(() => transport.close());
    expect(await play(transport)).toBe("interrupted");
    const configure = vi.spyOn(tty, "configureTowerTty");
    identities.push("1:1", "1:2");
    await stop(transport);
    expect(configure).not.toHaveBeenCalled();
    expect(fixture.lines).toEqual(["P", "X B"]);

    // Seeing a familiar identity later does not revive the invalidated intent.
    expect(await transport.sendLine("S 0 0 0")).toBe(true);
    await stop(transport);
    expect(await transport.sendLine("K")).toBe(true);
    await waitForLine(fixture, "K");
    expect(fixture.lines).toEqual(["P", "X B", "S 0 0 0", "K"]);
  });

  it("does not block a status reopen or send a late Stop when recovery discovery hangs", async () => {
    const fixture = await makeTower();
    fixture.state = "p";
    fixture.drop = "B";
    const attachment = { port: fixture.port, registryId: "1:1" };
    let blockNext = false;
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const transport = createTowerTransport(async () => {
      if (blockNext) {
        blockNext = false;
        enter();
        await released;
      }
      return attachment;
    }, "linux");
    cleanups.push(() => transport.close());
    expect(await play(transport)).toBe("interrupted");
    blockNext = true;
    const stopping = stop(transport);
    try {
      await entered;
      const status = transport.sendLine("S 0 0 0");
      await waitForLine(fixture, "S 0 0 0");
      expect(await status).toBe(true);
      await stopping;
    } finally {
      release();
    }
    expect(await transport.sendLine("K")).toBe(true);
    await waitForLine(fixture, "K");
    expect(fixture.lines).toEqual(["P", "X B", "S 0 0 0", "K"]);
  }, 8000);

  it.each([false, true])("reopens after an expired scoped Stop only within the queued cue's deadline (expired=%s)", async (expired) => {
    const fixture = await makeTower();
    fixture.state = "p";
    fixture.drop = "B";
    const transport = makeTransport(fixture);
    expect(await play(transport)).toBe("interrupted");
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const configureTty = tty.configureTowerTty;
    const configure = vi.spyOn(tty, "configureTowerTty").mockImplementationOnce(async (...args) => {
      await configureTty(...args);
      enter();
      await released;
    });
    const now = performance.now.bind(performance);
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    const stopping = stop(transport);
    let cue: Promise<boolean>;
    try {
      await entered;
      elapsed += 5000; // Expire only the Stop; it still holds its tty while the helper returns.
      cue = transport.sendLine("C B");
      await Promise.resolve(); // Let the cue join the in-flight scoped open.
      await expect(open(fixture.port, "r+")).rejects.toMatchObject({ code: "EBUSY" });
      expect(configure).toHaveBeenCalledOnce();
      if (expired) elapsed += 5000;
    } finally {
      release();
    }
    await stopping;
    expect(await cue).toBe(!expired);
    expect(configure).toHaveBeenCalledTimes(expired ? 1 : 2);
    expect(await transport.sendLine("S 0 0 0")).toBe(true);
    await waitForLine(fixture, "S 0 0 0");
    expect(fixture.lines).toEqual(expired ? ["P", "X B", "S 0 0 0"] : ["P", "X B", "C B", "S 0 0 0"]);
  });

  it("does not replay Stop after a kernel write error during unplug", async () => {
    const old = await makeTower();
    const replacement = await makeTower();
    old.state = "p";
    let attachment = { port: old.port, registryId: "1:1" };
    let unplugOnDiscovery = false;
    const transport = createTowerTransport(async () => {
      if (unplugOnDiscovery) {
        unplugOnDiscovery = false;
        // Let pathname stat take its snapshot, then hang up the verified fd
        // before returning the now-stale discovery snapshot.
        await new Promise((resolve) => setTimeout(resolve, 20));
        await old.disconnect();
      }
      return attachment;
    }, "linux");
    cleanups.push(() => transport.close());
    expect(await play(transport)).toBe("interrupted");
    expect(transport.getStatus().connected).toBe(true);
    unplugOnDiscovery = true;
    await stop(transport);
    expect(transport.getStatus().lastError).toContain("Serial write failed");
    expect(transport.getStatus().connected).toBe(false);
    expect(old.lines).toEqual(["P", "X B"]);

    attachment = { port: replacement.port, registryId: "1:2" };
    await stop(transport);
    expect(transport.getStatus().connected).toBe(false);
    expect(await transport.sendLine("K")).toBe(true);
    await waitForLine(replacement, "K");
    expect(replacement.lines).toEqual(["K"]);
  });

  it("does not stop unrelated audio when no milestone was attempted", async () => {
    const fixture = await makeTower();
    fixture.state = "p";
    const transport = makeTransport(fixture);
    await stop(transport);
    expect(transport.getStatus().connected).toBe(false);
    expect(await transport.sendLine("K")).toBe(true);
    await stop(transport);
    expect(await transport.sendLine("S 0 0 0")).toBe(true);
    await waitForLine(fixture, "S 0 0 0");
    expect(fixture.lines).toEqual(["K", "S 0 0 0"]);
    expect(fixture.state).toBe("p");
  });

  it("can explicitly stop after owned playback's unconfirmed cleanup", async () => {
    const fixture = await makeTower();
    fixture.drop = "K";
    fixture.refuse = "S";
    const transport = makeTransport(fixture);
    expect(await play(transport)).toBe("interrupted");
    expect(fixture.state).toBe("p");
    expect(fixture.lines.slice(-2)).toEqual(["X K", "X S"]);
    expect(transport.getStatus().connected).toBe(false);

    fixture.refuse = null;
    await stop(transport);
    expect(fixture.state).toBe("i");
    expect(fixture.lines.slice(-3)).toEqual(["X K", "X S", "X S"]);
  });

  it("explicitly aborts an active milestone without making status wait for Stop", async () => {
    const fixture = await makeTower();
    fixture.drop = "K";
    const transport = makeTransport(fixture);
    const result = play(transport);
    await waitForLine(fixture, "X K");
    fixture.drop = "S";
    const stopping = stop(transport);
    await waitForLine(fixture, "X S");
    let stopped = false;
    void stopping.then(() => { stopped = true; });
    expect(await transport.sendLine("S 0 0 0")).toBe(true);
    await waitForLine(fixture, "S 0 0 0");
    expect(stopped).toBe(false);
    await stopping;
    expect(await result).toBe("interrupted");
    expect(fixture.lines.slice(-3)).toEqual(["X K", "X S", "S 0 0 0"]);
  });

  it("does not retry a lost Note reply after confirming ownership of the queue", async () => {
    const fixture = await makeTower();
    fixture.drop = "N";
    const transport = makeTransport(fixture);
    expect(await play(transport)).toBe("unavailable");
    expect(fixture.lines.filter((line) => line.startsWith("X N "))).toHaveLength(1);
    expect(fixture.lines).not.toContain("X G");
    expect(fixture.lines.at(-1)).toBe("X S");
  });

  it.each(["G", "K", "F"])("interrupts without fallback or retry after a lost %s acknowledgement", async (op) => {
    const fixture = await makeTower();
    fixture.drop = op;
    const transport = makeTransport(fixture);
    expect(await play(transport)).toBe("interrupted");
    expect(fixture.lines.filter((line) => line === "X G")).toHaveLength(1);
    if (op === "K" || op === "F") expect(fixture.lines.filter((line) => line === `X ${op}`)).toHaveLength(1);
    expect(fixture.lines.at(-1)).toBe("X S");
  });

  it("treats even a definite G refusal as ineligible for legacy fallback", async () => {
    const fixture = await makeTower();
    fixture.refuse = "G";
    expect(await play(makeTransport(fixture))).toBe("interrupted");
    expect(fixture.lines.at(-1)).toBe("X S");
  });

  it("keeps a legacy all-off status frame from chopping off an active tune", async () => {
    const fixture = await makeTower();
    const transport = makeTransport(fixture);
    const result = play(transport);
    await waitForLine(fixture, "X G");
    expect(await transport.sendLine("O\n")).toBe(true);
    await waitForLine(fixture, "S 0 0 0");
    expect(await result).toBe("played");
    expect(fixture.lines).not.toContain("O");
    expect(fixture.lines).not.toContain("X S");
  });

  it("preserves explicit off after a caller signals Stop", async () => {
    const fixture = await makeTower();
    const transport = makeTransport(fixture);
    const signal = new AbortController();
    const result = play(transport, signal.signal);
    await waitForLine(fixture, "X G");
    signal.abort();
    expect(await transport.sendLine("O\n")).toBe(true);
    expect(await result).toBe("interrupted");
    await waitForLine(fixture, "O");
    expect(fixture.lines.slice(-2)).toEqual(["X S", "O"]);
  });

  it("does not take over a score that explicitly refuses Begin as busy", async () => {
    const fixture = await makeTower();
    fixture.refuse = "B";
    expect(await play(makeTransport(fixture))).toBe("interrupted");
    expect(fixture.lines).toEqual(["P", "X B"]);
  });

  it("sends Stop on mute and releases exclusivity for the next tune", async () => {
    const fixture = await makeTower();
    const transport = makeTransport(fixture);
    const mute = new AbortController();
    fixture.drop = "K";
    const result = play(transport, mute.signal);
    await waitForLine(fixture, "X K");
    const beforeAbort = performance.now();
    mute.abort();
    expect(await result).toBe("interrupted");
    expect(performance.now() - beforeAbort).toBeLessThan(175);
    expect(fixture.lines.at(-1)).toBe("X S");
    fixture.drop = null;
    expect(await play(transport)).toBe("played");
  });

  it("does not let another milestone or a blocked chirp race a Stop", async () => {
    const fixture = await makeTower();
    const transport = makeTransport(fixture);
    const blocked = new AbortController();
    const result = play(transport, blocked.signal);
    await waitForLine(fixture, "X G");
    expect(await play(transport)).toBe("interrupted");
    blocked.abort();
    expect(await transport.sendLine("C B")).toBe(true);
    expect(await result).toBe("interrupted");
    await waitForLine(fixture, "C B");
    expect(fixture.lines.slice(-2)).toEqual(["X S", "C B"]);
  });

  it("stops before releasing the handle on close", async () => {
    const fixture = await makeTower();
    const transport = makeTransport(fixture);
    const result = play(transport);
    await waitForLine(fixture, "X G");
    await transport.close();
    expect(await result).toBe("interrupted");
    await waitForLine(fixture, "L");
    expect(fixture.lines.slice(-2)).toEqual(["X S", "L"]);
    expect(transport.getStatus().connected).toBe(false);
    expect(await transport.sendLine("C F")).toBe(false);
  });

  it("does not write to a new attachment for the stale playback", async () => {
    const fixture = await makeTower();
    const registry = { id: "1:14" };
    const transport = makeTransport(fixture, registry);
    fixture.drop = "K";
    const result = play(transport);
    await waitForLine(fixture, "X K");
    registry.id = "1:15";
    expect(await transport.checkConnection()).toBe(false);
    expect(await result).toBe("interrupted");
    expect(fixture.lines.at(-1)).toBe("X K");
  });
});
