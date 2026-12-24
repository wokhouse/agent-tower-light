import { constants as fsConstants, readSync, writeSync, type Stats } from "node:fs";
import { open, readFile, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { execCommand } from "@getpaseo/plugin/server";
import {
  CLOSE_WRITE_TIMEOUT_MS,
  IOREG_MAX_BUFFER_BYTES,
  IOREG_PATH,
  IOREG_TIMEOUT_MS,
  TOWER_USB_PRODUCT_ID,
  TOWER_USB_VENDOR_ID,
} from "../shared/constants";
import { playMilestoneScore, type MilestonePlaybackMode, type MilestoneResult } from "./milestone-playback";
import type { MilestoneNote } from "./milestone-score";
import { claimLinuxTowerTty, configureTowerTty, releaseTowerTty, requireFreeLinuxTower, TtyHelperTimeout } from "./tower-tty";

const USB_DEVICE_SPLIT_PATTERN = /(?=\+-o [^\n]+<class (?:AppleUSBACMData|IOUSBHostDevice))/;
const CALLOUT_DEVICE_PATTERN = /"IOCalloutDevice"\s*=\s*"([^"]+)"/;
const REGISTRY_ID_PATTERN = /<class (?:AppleUSBACMData|IOUSBHostDevice),\s*id\s+(0x[0-9a-fA-F]+)/;
const VENDOR_PATTERN = new RegExp(`"idVendor"\\s*=\\s*${TOWER_USB_VENDOR_ID}\\b`);
const PRODUCT_PATTERN = new RegExp(`"idProduct"\\s*=\\s*${TOWER_USB_PRODUCT_ID}\\b`);

export interface DiscoveredTowerDevice {
  readonly port: string;
  readonly registryId: string | null;
  /** Linux sysfs major:minor for the tty, separate from USB attachment identity. */
  readonly deviceNumber?: string;
}

export const parseTowerDeviceFromIoreg = (output: string): DiscoveredTowerDevice | null => {
  const matchingBlock = output
    .split(USB_DEVICE_SPLIT_PATTERN)
    .find((block) => VENDOR_PATTERN.test(block) && PRODUCT_PATTERN.test(block));
  if (!matchingBlock) {
    return null;
  }
  const portMatch = matchingBlock.match(CALLOUT_DEVICE_PATTERN);
  if (!portMatch?.[1]) {
    return null;
  }
  const idMatch = matchingBlock.match(REGISTRY_ID_PATTERN);
  return {
    port: portMatch[1],
    registryId: idMatch?.[1] ?? null,
  };
};

export const parseTowerPortFromIoreg = (output: string): string | null =>
  parseTowerDeviceFromIoreg(output)?.port ?? null;

const discoverLinuxTower = async (ttyRoot: string, devRoot: string): Promise<DiscoveredTowerDevice | null> => {
  const names = await readdir(ttyRoot).catch(() => [] as string[]);
  const ports = names.filter((name) => /^ttyACM\d+$/.test(name)).sort();
  const vendorId = TOWER_USB_VENDOR_ID.toString(16).padStart(4, "0");
  const productId = TOWER_USB_PRODUCT_ID.toString(16).padStart(4, "0");
  for (const name of ports) {
    try {
      // The tty's device link points to the interface. Its parent is the USB device.
      const tty = join(ttyRoot, name);
      const parent = dirname(await realpath(join(tty, "device")));
      const [vendor, product, bus, address, dev] = await Promise.all([
        ...["idVendor", "idProduct", "busnum", "devnum"].map((key) => readFile(join(parent, key), "utf8")),
        readFile(join(tty, "dev"), "utf8"),
      ]);
      if (vendor.trim() === vendorId && product.trim() === productId &&
        /^\d+:\d+$/.test(dev.trim()) && /^\d+$/.test(bus.trim()) && /^\d+$/.test(address.trim())) {
        return { port: join(devRoot, name), registryId: `${bus.trim()}:${address.trim()}`, deviceNumber: dev.trim() };
      }
    } catch {
      // A tty can disappear between enumeration and reading its attributes.
    }
  }
  return null;
};

export const discoverTowerDevice = async (
  platform = process.platform,
  ttyRoot = "/sys/class/tty",
  devRoot = "/dev",
): Promise<DiscoveredTowerDevice | null> => {
  if (platform === "linux") return discoverLinuxTower(ttyRoot, devRoot);
  if (platform !== "darwin") return null;
  const result = await execCommand(IOREG_PATH, ["-r", "-c", "AppleUSBACMData", "-l"], {
    timeout: IOREG_TIMEOUT_MS,
    maxBuffer: IOREG_MAX_BUFFER_BYTES,
  }).then(
    (res) => ({ ok: true as const, stdout: res.stdout }),
    () => ({ ok: false as const }),
  );
  if (!result.ok) {
    return null;
  }
  return parseTowerDeviceFromIoreg(result.stdout);
};

export const discoverTowerPort = async (): Promise<string | null> =>
  (await discoverTowerDevice())?.port ?? null;

export interface TowerTransport {
  readonly checkConnection: () => Promise<boolean>;
  readonly sendLine: (line: string) => Promise<boolean>;
  /** Only `unavailable` permits a legacy fallback. */
  readonly playMilestone?: (
    signal: AbortSignal, notes?: readonly MilestoneNote[], mode?: MilestonePlaybackMode,
  ) => Promise<MilestoneResult>;
  /** Explicit mute or newly blocked only, not routine status or shutdown. */
  readonly stopMilestone?: () => Promise<void>;
  readonly getStatus: () => {
    readonly connected: boolean;
    readonly port: string | null;
    readonly lastError: string | null;
  };
  readonly close: () => Promise<void>;
}

interface Attachment extends DiscoveredTowerDevice {
  readonly node: Stats;
}

interface SerialLink extends Attachment {
  readonly handle: FileHandle;
  readonly detached: AbortController;
}

interface Playback {
  readonly abort: AbortController;
  readonly signal: AbortSignal;
  readonly done: Promise<MilestoneResult>;
  readonly stopAttempted: () => boolean;
}

interface ScopedOpen {
  readonly expected: Attachment;
  readonly allowed: () => boolean;
  readonly left: () => number;
}

const SERIAL_SETUP_MS = 4500;
const EXPLICIT_STOP_REPLY_MS = 175;
const sameNode = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.rdev === b.rdev;
const sameDiscovery = (a: DiscoveredTowerDevice, b: DiscoveredTowerDevice) =>
  a.registryId !== null && a.registryId === b.registryId && a.port === b.port && a.deviceNumber === b.deviceNumber;
const sameAttachment = (a: Attachment, b: Attachment) => sameDiscovery(a, b) && sameNode(a.node, b.node);
const linuxDeviceNumber = (node: Stats): string => {
  const dev = BigInt(node.rdev);
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
  const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
  return `${major}:${minor}`;
};
const describeError = (error: unknown) => error instanceof Error ? error.message : String(error);

const withTimeout = <T>(
  promise: Promise<T>, timeoutMs: number, fallback: T, signal?: AbortSignal,
): Promise<T> => new Promise((resolve) => {
  if (signal?.aborted) { resolve(fallback); return; }
  const finish = (result: T) => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    resolve(result);
  };
  const abort = () => finish(fallback);
  const timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  void promise.then(finish, abort);
});

const writeOnce = (fd: number, line: string): void => {
  const payload = Buffer.from(`${line}\n`, "ascii");
  if (writeSync(fd, payload) !== payload.length) throw new Error("Short serial write; not retried");
};

export const createTowerTransport = (
  discover?: () => Promise<DiscoveredTowerDevice | null>,
  platform = process.platform,
): TowerTransport => {
  const findTower = discover ?? (() => discoverTowerDevice(platform));
  let link: SerialLink | null = null;
  let port: string | null = null;
  let lastError: string | null = null;
  let closed = false;
  let opening: { readonly scoped: boolean; readonly done: Promise<SerialLink | null> } | null = null;
  let closing: Promise<void> | null = null;
  let retiring = Promise.resolve(true);
  let legacyWrites = Promise.resolve(true);
  let playback: Playback | null = null;
  let stopping: Promise<void> | null = null;
  let uncertain: Attachment | null = null;
  let uncertainUntil = 0;

  const logErrorOnce = (message: string): void => {
    if (lastError !== message) console.error(`[agent-tower-light] ${message}`);
    lastError = message;
  };

  const retireHandle = (
    handle: FileHandle, exclusive: boolean, pending?: TtyHelperTimeout, allowReuse = true,
  ): void => {
    // Never reuse a tty while a helper can still operate on its inherited fd.
    // This promise may stay pending; callers only wait for it with a deadline.
    retiring = (async () => {
      if (pending) await pending.reaped;
      if (exclusive) {
        try {
          await releaseTowerTty(handle.fd);
        } catch (error) {
          if (error instanceof TtyHelperTimeout) {
            logErrorOnce(`Tower USB release not confirmed: ${error.message}`);
            await error.reaped;
            allowReuse = false;
          }
          // A detached tty may reject TIOCNXCL; closing still releases our fd.
        }
      }
      try {
        await handle.close();
        return allowReuse;
      } catch (error) {
        logErrorOnce(`Failed to close tower USB: ${describeError(error)}`);
        return false;
      }
    })();
  };

  const drop = (current: SerialLink, preserveUncertainty = false): void => {
    if (link !== current) return;
    if (!preserveUncertainty && uncertain && sameAttachment(uncertain, current)) uncertain = null;
    link = null;
    current.detached.abort();
    retireHandle(current.handle, platform === "linux");
  };

  const matchesAttachment = async (current: DiscoveredTowerDevice, node: Stats): Promise<boolean> => {
    const [path, live] = await Promise.all([stat(current.port).catch(() => null), findTower().catch(() => null)]);
    return path !== null && sameNode(path, node) && live?.port === current.port &&
      (current.registryId === null || current.registryId === live.registryId) &&
      (current.deviceNumber === undefined || (live.deviceNumber === current.deviceNumber &&
        linuxDeviceNumber(node) === current.deviceNumber));
  };

  const verifyScope = async ({ expected, allowed, left }: ScopedOpen): Promise<boolean> => {
    if (!allowed()) return false;
    const matches = await withTimeout<boolean | null>(matchesAttachment(expected, expected.node), left(), null);
    if (!allowed()) return false;
    if (matches === false) {
      if (link && sameAttachment(expected, link)) drop(link);
      else uncertain = null;
    }
    return matches === true;
  };

  const checkConnection = async (): Promise<boolean> => {
    const current = link;
    if (!current || closed) return false;
    const matches = await withTimeout(matchesAttachment(current, current.node), SERIAL_SETUP_MS, false);
    if (closed || link !== current) return false;
    if (!matches) {
      drop(current);
      port = null;
      logErrorOnce("Tower USB device disconnected");
    }
    return matches;
  };

  const openLink = async (scope?: ScopedOpen, canOpen?: () => boolean): Promise<SerialLink | null> => {
    const allowed = () => !closed && (scope?.allowed() ?? true) && (canOpen?.() ?? true);
    if (!await withTimeout(retiring, CLOSE_WRITE_TIMEOUT_MS, false) || !allowed()) return null;
    const found = scope?.expected ?? await findTower().catch(() => null);
    if (!allowed()) return null;
    if (uncertain && (!found || !sameDiscovery(uncertain, found))) uncertain = null;
    if (!found) {
      port = null;
      logErrorOnce("Tower USB device not detected");
      return null;
    }
    port = found.port;
    let handle: FileHandle | null = null;
    let exclusive = false;
    let claiming = false;
    let pending: TtyHelperTimeout | undefined;
    try {
      const expected = await stat(found.port);
      if (!allowed()) return null;
      if (uncertain && !sameNode(expected, uncertain.node)) uncertain = null;
      if (!allowed()) return null;
      if (!expected.isCharacterDevice()) throw new Error("Not a serial character device");
      if (platform === "linux") await requireFreeLinuxTower(found.port);
      if (!allowed()) return null;
      if (scope && !await verifyScope(scope)) return null;
      if (!allowed()) return null;
      handle = await open(found.port, fsConstants.O_RDWR | fsConstants.O_NOCTTY | fsConstants.O_NONBLOCK);
      if (!allowed()) return null;
      const node = await handle.stat();
      if (!node.isCharacterDevice() || !sameNode(node, expected)) {
        if (uncertain && sameDiscovery(uncertain, found)) uncertain = null;
        throw new Error("Serial node changed while opening");
      }
      // Re-read the USB identity after opening: the path may already have
      // changed before the initial stat. Never configure an unverified tty.
      if (!allowed()) return null;
      const verify = async () => allowed() && (scope ? verifyScope(scope) : matchesAttachment(found, node));
      if (!await verify() || !allowed()) return null;
      if (platform === "linux") {
        claiming = true;
        await claimLinuxTowerTty(handle.fd);
        exclusive = true; // Roll back even if the post-claim owner check fails.
        claiming = false;
        if (!allowed()) return null;
        await requireFreeLinuxTower(found.port);
        if (!await verify() || !allowed()) return null;
      }
      await configureTowerTty(handle.fd, platform);
      if (!await verify() || !allowed()) return null;
      // Prime the CDC OUT endpoint. The control byte discards a partial command
      // from a previous failed write instead of allowing newline to execute it.
      try {
        writeOnce(handle.fd, "\x01");
      } catch (error) {
        if (uncertain && sameAttachment(uncertain, { ...found, node })) uncertain = null;
        throw error;
      }
      await sleep(20);
      if (!allowed()) return null;
      link = { ...found, handle, node, detached: new AbortController() };
      handle = null; // Ownership transferred to link.
      lastError = null;
      console.log(`[agent-tower-light] Connected to ${found.port}`);
      return link;
    } catch (error) {
      if (error instanceof TtyHelperTimeout) pending = error;
      logErrorOnce(`Failed to open ${found.port}: ${describeError(error)}`);
      return null;
    } finally {
      // A timed-out claim may have reached TIOCEXCL but never confirmed it.
      // Don't clear a claim that isn't ours. Park the fd until the helper exits.
      if (handle) retireHandle(handle, exclusive, pending, !(claiming && pending));
    }
  };

  const startOpening = (scope?: ScopedOpen, canOpen?: () => boolean) => (opening ??= {
    scoped: scope !== undefined,
    done: openLink(scope, canOpen).finally(() => { opening = null; }),
  });

  const ensureConnected = async (left?: () => number): Promise<SerialLink | null> => {
    const allowed = () => !closed && (left === undefined || left() > 0);
    if (!allowed()) return null;
    if (link && await checkConnection()) return link;
    if (!allowed()) return null;
    // Another check may have replaced the link while this check was in flight.
    if (link) return link;
    const pending = startOpening();
    const target = await pending.done;
    if (target || !pending.scoped || !left || !allowed()) return target;
    // A scoped open can expire before this legacy request. Its setup is done;
    // the normal open still waits for its descriptor to be retired or quarantined.
    return link ?? (opening?.scoped ? null : startOpening(undefined, allowed).done);
  };

  const writeTo = (current: SerialLink, line: string, preserveUncertainty = false): void => {
    if (link !== current) throw new Error("Tower serial handle changed");
    try {
      writeOnce(current.handle.fd, line);
    } catch (error) {
      logErrorOnce(`Serial write failed: ${describeError(error)}`);
      drop(current, preserveUncertainty);
      throw error;
    }
  };

  const readFrom = (current: SerialLink, input: Buffer): string | null => {
    if (link !== current) throw new Error("Tower serial handle changed");
    try {
      const bytes = readSync(current.handle.fd, input, 0, input.length, null);
      if (!bytes) throw new Error("Tower serial EOF");
      return input.toString("latin1", 0, bytes);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EWOULDBLOCK") return null;
      throw error;
    }
  };

  const playMilestone = (
    externalSignal: AbortSignal, notes?: readonly MilestoneNote[], mode?: MilestonePlaybackMode,
  ): Promise<MilestoneResult> => {
    if (closed || externalSignal.aborted || playback || stopping || performance.now() < uncertainUntil) {
      return Promise.resolve("interrupted");
    }
    const abort = new AbortController();
    const signal = AbortSignal.any([externalSignal, abort.signal]);
    let attemptedStop = false;
    // Wait only for legacy lines already submitted before the milestone. Status
    // frames submitted later do not wait for X1 replies or the end of the tune.
    const prior = legacyWrites;
    const done = withTimeout(prior.then(() => signal.aborted ? null : ensureConnected()), SERIAL_SETUP_MS, null, signal)
      .then(async (current): Promise<MilestoneResult> => {
        if (signal.aborted || closed) return "interrupted";
        if (!current) return "unavailable";
        const input = Buffer.alloc(128);
        const { port, registryId, deviceNumber, node } = current;
        let lastWrite: string | undefined;
        const result = await playMilestoneScore({
          write: (line) => {
            if (line === "X S") attemptedStop = true;
            writeTo(current, line);
            lastWrite = line;
            // Capture before awaiting the reply: status I/O can drop this fd meanwhile.
            if (registryId !== null && /^X [BQDMS]$/.test(line)) {
              uncertain = { port, registryId, deviceNumber, node };
            }
          },
          read: () => readFrom(current, input),
          retire: (leaseUntil) => {
            uncertainUntil = Math.max(uncertainUntil, leaseUntil);
            drop(current, true);
          },
        }, AbortSignal.any([signal, current.detached.signal]), notes, mode);
        if (link === current && (result === "played" || lastWrite === "X S")) uncertain = null;
        return result;
      }).finally(() => { playback = null; });
    playback = { abort, signal, done, stopAttempted: () => attemptedStop };
    return done;
  };

  const stopMilestone = (): Promise<void> => {
    if (stopping) return stopping;
    const current = playback;
    if (closed || (!current && !uncertain)) return Promise.resolve();
    current?.abort.abort();
    const deadline = performance.now() + SERIAL_SETUP_MS;
    const left = () => Math.max(0, deadline - performance.now());
    stopping = (async () => {
      // An owned playback already sends one Stop through its normal cleanup.
      // Never resend it in this call. Aborting during Begin has no such cleanup.
      if (current && (!await withTimeout(current.done.then(() => true), CLOSE_WRITE_TIMEOUT_MS, false) ||
          current.stopAttempted())) return;
      const expected = uncertain;
      if (!expected || closed) return;
      const allowed = () => !closed && uncertain === expected && left() > 0;
      const scope = { expected, allowed, left };
      const initial = link;
      // Don't reserve the shared open while rediscovery might be stalled.
      if (!await verifyScope(scope)) return;
      const target = link ?? await withTimeout(startOpening(scope).done, left(), null);
      if (!target || !sameAttachment(expected, target)) return;
      if (target !== initial && !await verifyScope(scope)) return;
      if (!allowed() || link !== target) return;
      try {
        writeTo(target, "X S");
      } catch {
        return; // Genuine write failure: the link is gone; do not reopen or replay.
      }
      const ackBy = Math.min(deadline, performance.now() + EXPLICIT_STOP_REPLY_MS);
      const input = Buffer.alloc(128);
      let buffer = "";
      try {
        while (allowed() && link === target && performance.now() < ackBy) {
          const chunk = readFrom(target, input);
          if (chunk === null) {
            await sleep(5);
            continue;
          }
          buffer += chunk;
          let end: number;
          while ((end = buffer.indexOf("\n")) >= 0) {
            const reply = buffer.slice(0, end).replace(/\r$/, "");
            buffer = buffer.slice(end + 1);
            if (reply === "OK X S 0 i") { uncertain = null; return; }
            if (/^ERR X S (format|full|state)$/.test(reply)) throw new Error("Tower refused explicit Stop");
          }
          if (buffer.length > 96) break;
        }
      } catch { /* Unconfirmed: retire the reader without retrying. */ }
      if (link === target && !closed) drop(target, true);
    })().finally(() => { stopping = null; });
    return stopping;
  };

  const sendLine = (input: string): Promise<boolean> => {
    const line = input.replace(/\r?\n$/, "");
    if (closed || /[\r\n]/.test(line)) return Promise.resolve(false);
    const current = playback;
    // P and X replies belong to the milestone reader while it owns the session.
    if ((current || stopping) && /^(?:P$|X )/.test(line)) return Promise.resolve(false);
    // An all-off status frame must not stop a live tune. A caller that
    // intends to stop audio aborts the signal first; then O keeps its old meaning.
    const payload = current && !current.signal.aborted && line === "O" ? "S 0 0 0" : line;
    const statusOnly = /^(?:K|S \d+ \d+ \d+)$/.test(payload);
    const preempts = current !== null && !statusOnly;
    if (preempts) current.abort.abort();
    const deadline = performance.now() + SERIAL_SETUP_MS;
    const left = () => Math.max(0, deadline - performance.now());
    const write = async () => {
      if (preempts) await withTimeout(current.done, left(), "interrupted");
      if (closed || !left()) return false;
      const active = playback;
      const target = (active ? link : null) ?? await withTimeout(ensureConnected(left), left(), null);
      if (!target || closed || !left()) return false;
      try {
        writeTo(target, payload, statusOnly);
        lastError = null;
        return true;
      } catch {
        return false;
      }
    };
    legacyWrites = legacyWrites.then(write, write);
    return withTimeout(legacyWrites, left(), false);
  };

  const close = (): Promise<void> => {
    if (closing) return closing;
    closed = true;
    const current = playback;
    current?.abort.abort();
    closing = (async () => {
      if (current) await withTimeout(current.done, CLOSE_WRITE_TIMEOUT_MS, "interrupted");
      const target = link;
      if (target) {
        try { writeTo(target, "L"); } catch { /* Best effort on shutdown. */ }
        drop(target);
      }
      if (opening && !await withTimeout(opening.done.then(() => true), CLOSE_WRITE_TIMEOUT_MS, false)) {
        logErrorOnce("Tower USB setup still pending on close");
      }
      if (!await withTimeout(retiring, CLOSE_WRITE_TIMEOUT_MS * 2, false)) {
        logErrorOnce("Tower USB release not confirmed");
      }
    })();
    return closing;
  };

  const getStatus = () => ({ connected: link !== null, port, lastError });
  return { checkConnection, sendLine, playMilestone, stopMilestone, getStatus, close };
};
