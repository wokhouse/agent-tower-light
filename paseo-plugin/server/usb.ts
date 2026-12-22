import { constants as fsConstants } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { execCommand } from "@getpaseo/plugin/server";
import {
  CLOSE_WRITE_TIMEOUT_MS,
  IOREG_MAX_BUFFER_BYTES,
  IOREG_PATH,
  IOREG_TIMEOUT_MS,
  STTY_PATH,
  STTY_TIMEOUT_MS,
  TOWER_BAUD_RATE,
  TOWER_USB_PRODUCT_ID,
  TOWER_USB_VENDOR_ID,
} from "../shared/constants";

const USB_DEVICE_SPLIT_PATTERN = /(?=\+-o [^\n]+<class (?:AppleUSBACMData|IOUSBHostDevice))/;
const CALLOUT_DEVICE_PATTERN = /"IOCalloutDevice"\s*=\s*"([^"]+)"/;
const VENDOR_PATTERN = new RegExp(`"idVendor"\\s*=\\s*${TOWER_USB_VENDOR_ID}\\b`);
const PRODUCT_PATTERN = new RegExp(`"idProduct"\\s*=\\s*${TOWER_USB_PRODUCT_ID}\\b`);

export const parseTowerPortFromIoreg = (output: string): string | null => {
  const matchingBlock = output
    .split(USB_DEVICE_SPLIT_PATTERN)
    .find((block) => VENDOR_PATTERN.test(block) && PRODUCT_PATTERN.test(block));
  if (!matchingBlock) {
    return null;
  }
  const match = matchingBlock.match(CALLOUT_DEVICE_PATTERN);
  return match?.[1] ?? null;
};

export const discoverTowerPort = async (): Promise<string | null> => {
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
  return parseTowerPortFromIoreg(result.stdout);
};

export interface TowerTransport {
  readonly checkConnection: () => Promise<boolean>;
  readonly sendLine: (line: string) => Promise<boolean>;
  readonly getStatus: () => {
    readonly connected: boolean;
    readonly port: string | null;
    readonly lastError: string | null;
  };
  readonly close: () => Promise<void>;
}

interface TransportState {
  handle: FileHandle | null;
  port: string | null;
  openedIno: number | null;
  openedRdev: number | null;
  lastError: string | null;
  closed: boolean;
  writeChain: Promise<boolean>;
}

const withTimeout = <T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), timeoutMs);
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });

export const createTowerTransport = (): TowerTransport => {
  const state: TransportState = {
    handle: null,
    port: null,
    openedIno: null,
    openedRdev: null,
    lastError: null,
    closed: false,
    writeChain: Promise.resolve(true),
  };

  const logErrorOnce = (message: string): void => {
    if (state.lastError !== message) {
      console.error(`[agent-tower-light] ${message}`);
    }
    state.lastError = message;
  };

  const dropHandle = async (): Promise<void> => {
    const current = state.handle;
    state.handle = null;
    state.openedIno = null;
    state.openedRdev = null;
    if (current) {
      await current.close().catch(() => undefined);
    }
  };

  const checkConnection = async (): Promise<boolean> => {
    if (state.handle === null || state.port === null) {
      return false;
    }
    const pathStat = await stat(state.port).then(
      (info) => ({ ok: true as const, info }),
      () => ({ ok: false as const }),
    );
    const sameDevice =
      pathStat.ok &&
      (state.openedIno === null || pathStat.info.ino === state.openedIno) &&
      (state.openedRdev === null || pathStat.info.rdev === state.openedRdev);
    if (!sameDevice) {
      console.log(`[agent-tower-light] Device ${state.port} detached; dropping stale handle`);
      await dropHandle();
      state.port = null;
      state.lastError = "Tower USB device disconnected";
      return false;
    }
    return true;
  };

  const ensureConnected = async (): Promise<boolean> => {
    if (state.closed) {
      return false;
    }
    if (state.handle !== null) {
      const stillAlive = await checkConnection();
      if (stillAlive) {
        return true;
      }
    }

    const t0 = Date.now();
    const discoveredPort = await discoverTowerPort();
    if (discoveredPort === null) {
      state.port = null;
      logErrorOnce("Tower USB device not detected");
      return false;
    }
    const tDiscover = Date.now() - t0;

    const opened = await open(
      discoveredPort,
      fsConstants.O_RDWR | fsConstants.O_NOCTTY | fsConstants.O_NONBLOCK,
    ).then(
      (handle) => ({ ok: true as const, handle }),
      (error: unknown) => ({
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    const tOpen = Date.now() - t0 - tDiscover;

    if (!opened.ok) {
      state.port = discoveredPort;
      logErrorOnce(`Failed to open ${discoveredPort}: ${opened.message}`);
      return false;
    }

    if (state.closed) {
      await opened.handle.close().catch(() => undefined);
      return false;
    }

    /* Configure termios while the fd is already open so BSD does not reset it on close. */
    await execCommand(
      STTY_PATH,
      ["-f", discoveredPort, String(TOWER_BAUD_RATE), "raw", "-echo", "clocal", "-hupcl"],
      { timeout: STTY_TIMEOUT_MS },
    ).catch(() => undefined);
    const tStty = Date.now() - t0 - tDiscover - tOpen;

    const fdStat = await opened.handle.stat().catch(() => null);
    state.handle = opened.handle;
    state.port = discoveredPort;
    state.openedIno = fdStat?.ino ?? null;
    state.openedRdev = fdStat?.rdev ?? null;
    state.lastError = null;
    /* Prime USB CDC EP2 OUT toggle on macOS AppleUSBACM reopen with a no-op newline. */
    await opened.handle.write(Buffer.from("\n", "ascii")).catch(() => undefined);
    console.log(
      `[agent-tower-light] Connected to ${discoveredPort} (discover=${tDiscover}ms stty=${tStty}ms open=${tOpen}ms)`,
    );
    return true;
  };

  const writeRaw = async (line: string): Promise<boolean> => {
    if (state.closed) {
      return false;
    }
    const ready = await ensureConnected();
    if (!ready || state.handle === null) {
      return false;
    }

    const payload = Buffer.from(line.endsWith("\n") ? line : `${line}\n`, "ascii");
    const written = await state.handle.write(payload).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      }),
    );

    if (!written.ok) {
      logErrorOnce(`Serial write failed: ${written.message}`);
      await dropHandle();
      return false;
    }

    state.lastError = null;
    return true;
  };

  const sendLine = (line: string): Promise<boolean> => {
    const next = state.writeChain.then(
      () => writeRaw(line),
      () => writeRaw(line),
    );
    state.writeChain = next;
    return next;
  };

  const close = async (): Promise<void> => {
    state.closed = true;
    const current = state.handle;
    if (current !== null) {
      await withTimeout(
        current.write(Buffer.from("O\n", "ascii")).then(() => true),
        CLOSE_WRITE_TIMEOUT_MS,
        false,
      );
    }
    await dropHandle();
  };

  const getStatus = () => ({
    connected: state.handle !== null,
    port: state.port,
    lastError: state.lastError,
  });

  return {
    checkConnection,
    sendLine,
    getStatus,
    close,
  };
};
