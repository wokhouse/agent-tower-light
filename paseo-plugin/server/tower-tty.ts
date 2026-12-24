import { spawn } from "node:child_process";
import { execCommand } from "@getpaseo/plugin/server";
import { CLOSE_WRITE_TIMEOUT_MS, STTY_PATH, STTY_TIMEOUT_MS, TOWER_BAUD_RATE } from "../shared/constants";

export class TtyHelperTimeout extends Error {
  constructor(bin: string, readonly reaped: Promise<void>) {
    super(`${bin} timed out`);
  }
}

// Pass the open tty as fd 3, not stdin: libuv can clear O_NONBLOCK on
// inherited standard streams, which also changes the parent's open tty.
const onTty = (fd: number, bin: string, args: string[], timeout: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe", fd] });
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-512); });
    const reaped = new Promise<void>((done) => { child.once("close", () => done()); });
    const timer = setTimeout(() => {
      // An uninterruptible helper can keep the inherited tty alive after KILL.
      // Return now; the transport quarantines the fd until reaped resolves.
      reject(new TtyHelperTimeout(bin, reaped));
      try { child.kill("SIGKILL"); } catch { /* Reaping remains unconfirmed. */ }
      child.stderr?.destroy();
      child.unref();
    }, timeout);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `${bin} exited with ${code ?? signal}`));
    });
  });

const PYTHON = "/usr/bin/python3";
const FUSER = "/usr/bin/fuser";

// This check sees only processes the plugin user can inspect. TIOCEXCL also
// blocks future unprivileged opens, but is not a substitute for host USB ACLs.
export const requireFreeLinuxTower = async (port: string): Promise<void> => {
  // fuser treats `--` as a signal option on some Linux versions. Only
  // accept an absolute path, so the single argument cannot be an option.
  if (!port.startsWith("/")) throw new Error("Expected an absolute tower port path");
  let stdout: string;
  try {
    ({ stdout } = await execCommand(FUSER, [port], { timeout: 500, maxBuffer: 4096 }));
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    if (result.code === 1 && !result.stdout && !result.stderr) return;
    throw error;
  }
  if (!/^\s*\d+(?:\s+\d+)*\s*$/.test(stdout)) throw new Error(`Invalid owners result for ${port}`);
  if (stdout.trim().split(/\s+/).some((pid) => Number(pid) !== process.pid)) {
    throw new Error(`${port} is already in use by another process`);
  }
};

const LINUX_CLAIM = `
import fcntl, termios
fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
fcntl.ioctl(3, termios.TIOCEXCL)
`;

export const claimLinuxTowerTty = (fd: number): Promise<void> =>
  onTty(fd, PYTHON, ["-I", "-S", "-c", LINUX_CLAIM], STTY_TIMEOUT_MS);

const LINUX_CONFIG = `
import os, termios, tty
os.set_blocking(3, False)
tty.setraw(3, termios.TCSANOW)
attrs = termios.tcgetattr(3)
attrs[2] = (attrs[2] | termios.CLOCAL | termios.CREAD) & ~(termios.HUPCL | termios.CRTSCTS)
attrs[4:6] = [termios.B${TOWER_BAUD_RATE}] * 2
termios.tcsetattr(3, termios.TCSANOW, attrs)
termios.tcflush(3, termios.TCIFLUSH)
`;

export const configureTowerTty = (fd: number, platform: NodeJS.Platform): Promise<void> =>
  platform === "linux"
    ? onTty(fd, PYTHON, ["-I", "-S", "-c", LINUX_CONFIG], STTY_TIMEOUT_MS)
    : onTty(fd, "/bin/sh", ["-c", 'exec "$@" <&3', "stty", STTY_PATH, String(TOWER_BAUD_RATE), "raw", "-echo", "clocal", "-hupcl"], STTY_TIMEOUT_MS);

export const releaseTowerTty = (fd: number): Promise<void> =>
  onTty(fd, PYTHON, ["-I", "-S", "-c", "import fcntl, termios; fcntl.ioctl(3, termios.TIOCNXCL)"], CLOSE_WRITE_TIMEOUT_MS);
