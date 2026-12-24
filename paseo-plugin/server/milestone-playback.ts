import { setTimeout as sleep } from "node:timers/promises";
import { MILESTONE_NOTES, type MilestoneNote } from "./milestone-score";

export type MilestoneResult = "played" | "unavailable" | "interrupted";
export type MilestonePlaybackMode = "direct";

const QUEUE_CAPACITY = 16;
const EXCHANGE_MS = 175;
const PING_MS = 1500;
const LEASE_MS = 800;
const LEASE_GUARD_MS = 50;
// Allow for timer/USB latency without keeping an unexpectedly stuck device alive.
const END_GRACE_MS = 1500;
const MAX_REPLY_BYTES = 96;
const NEVER_ABORT = new AbortController().signal;

interface MilestoneChannel {
  // These are single nonblocking operations on the same open tty. A failed or
  // short write throws, and the request must never be sent again.
  readonly write: (line: string) => void;
  readonly read: () => string | null;
  readonly retire: (leaseUntil: number) => void;
}

const checkDeadline = (deadline: number, signal: AbortSignal): void => {
  signal.throwIfAborted();
  if (performance.now() >= deadline) throw new Error("Tower reply deadline exceeded");
};

export const playMilestoneScore = async (
  channel: MilestoneChannel,
  signal: AbortSignal,
  notes: readonly MilestoneNote[] = MILESTONE_NOTES,
  mode?: MilestonePlaybackMode,
): Promise<MilestoneResult> => {
  const durationMs = notes.reduce((sum, [ms]) => sum + ms, 0);
  let buffer = "";
  let probing = false;
  let beginSubmitted = false;
  let beginRefused = false;
  let ownsQueue = false;
  let startSubmitted = false;
  let lastLeaseAttempt = 0;

  const readLine = async (deadline: number, stop: AbortSignal): Promise<string> => {
    while (true) {
      checkDeadline(deadline, stop);
      const end = buffer.indexOf("\n");
      if ((end < 0 ? buffer.length : end) > MAX_REPLY_BYTES) {
        buffer = "";
        throw new Error("Oversized tower reply");
      }
      if (end >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        return line;
      }
      const chunk = channel.read();
      if (chunk !== null) buffer += chunk;
      else await sleep(Math.min(5, Math.max(1, deadline - performance.now())), undefined, { signal: stop });
    }
  };

  const exchange = async (command: string, limit = Infinity, stop = signal) => {
    const op = command[0];
    const isBegin = op === "B" || op === "Q" || op === "D" || op === "M";
    const sentAt = performance.now();
    const deadline = Math.min(limit, sentAt + EXCHANGE_MS);
    checkDeadline(deadline, stop);
    if (isBegin) beginSubmitted = true;
    // Set this before write: even a thrown write cannot make C F safe now.
    if (op === "G") startSubmitted = true;
    if (op === "G" || op === "K") lastLeaseAttempt = sentAt;
    channel.write(`X ${command}`);
    while (true) {
      const line = await readLine(deadline, stop);
      checkDeadline(deadline, stop);
      const ok = /^OK X ([BQDMNFGKS]) (\d{1,2}) ([ilpdue])$/.exec(line);
      if (ok?.[1] === op && Number(ok[2]) <= QUEUE_CAPACITY) {
        return { count: Number(ok[2]), state: ok[3], sentAt };
      }
      const refusal = /^ERR X ([BQDMNFGKS]) (format|full|state)$/.exec(line);
      if (refusal?.[1] === op) {
        // `state` can mean someone else owns the queue. Never replace their
        // tune with Stop or a legacy chirp after a rejected Begin.
        if (isBegin) beginRefused = true;
        throw new Error(`Tower refused X ${op}`);
      }
    }
  };

  try {
    const pingUntil = performance.now() + PING_MS;
    checkDeadline(pingUntil, signal);
    probing = true;
    channel.write("P");
    let v1 = false;
    let beginOp: "B" | "Q" | "D" | "M" = "B";
    while (true) {
      const ping = await readLine(pingUntil, signal);
      checkDeadline(pingUntil, signal);
      const capabilities = /^OK P v4(?: [0-9A-F]{2}){4}(?: ([A-Z0-9 ]+))?$/.exec(ping);
      if (!capabilities) continue;
      probing = false;
      const flags = (capabilities[1] ?? "").split(" ");
      if (!flags.includes("X1")) return "unavailable";
      v1 = flags.includes("V1");
      if (mode === "direct" && flags.includes("D1")) beginOp = "D";
      else if (mode !== "direct" && flags.includes("M1")) beginOp = "M";
      else if (flags.includes("Q1")) beginOp = "Q";
      break;
    }

    const begin = await exchange(beginOp);
    if (begin.state !== "l" || begin.count !== 0) throw new Error("Tower did not enter loading state");
    ownsQueue = true;
    const withGain = v1 && beginOp !== "M";
    let index = 0;
    let sealed = false;
    const refill = async (count: number, budget: number, phase: "l" | "p", limit: number) => {
      let sent = 0;
      while (sent < budget && count < QUEUE_CAPACITY && index < notes.length) {
        const row = notes[index];
        const note = await exchange(`N ${(withGain ? row : row.slice(0, 4)).join(" ")}`, limit);
        if (note.state !== phase || (phase === "l" && note.count !== count + 1)) {
          throw new Error("Unexpected tower queue state during refill");
        }
        count = note.count;
        index++;
        sent++;
      }
      if (index === notes.length && !sealed && sent < budget) {
        const seal = await exchange("F", limit);
        if (seal.state !== phase) throw new Error("Tower did not seal its queue");
        sealed = true;
        sent++;
      }
      return sent;
    };

    await refill(0, QUEUE_CAPACITY + 1, "l", Infinity);
    const start = await exchange("G");
    if (start.state !== "p") throw new Error("Tower did not enter playback state");
    const endBy = start.sentAt + durationMs + END_GRACE_MS;
    let leaseUntil = start.sentAt + LEASE_MS - LEASE_GUARD_MS;
    while (true) {
      const tick = await exchange("K", Math.min(endBy, leaseUntil));
      if (tick.state === "d" && sealed && tick.count === 0) return "played";
      if (tick.state !== "p") throw new Error(`Tower left playback (state ${tick.state})`);
      // Lease time starts before each write, not when we receive its reply.
      // Bound refill to two exchanges so another K fits even on a slow link.
      leaseUntil = tick.sentAt + LEASE_MS - LEASE_GUARD_MS;
      if (!await refill(tick.count, 2, "p", Math.min(endBy, leaseUntil))) {
        await sleep(30, undefined, { signal });
      }
    }
  } catch {
    if (ownsQueue) {
      try {
        const stop = await exchange("S", Infinity, NEVER_ABORT);
        if (stop.state !== "i" || stop.count !== 0) throw new Error("Tower did not confirm Stop");
      } catch {
        // A successful OS write only means bytes were queued. Allow another
        // exchange window for delivery before re-admitting milestone audio.
        channel.retire(startSubmitted ? lastLeaseAttempt + EXCHANGE_MS + LEASE_MS : 0);
      }
    } else if (probing || (beginSubmitted && !beginRefused)) {
      // No sequence IDs: retire an unconfirmed probe or Begin without Stop.
      // A lost Begin refusal could leave another client's tune playing.
      channel.retire(0);
    }
    return signal.aborted || startSubmitted || (beginSubmitted && !ownsQueue) ? "interrupted" : "unavailable";
  }
};
