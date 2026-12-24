import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreTrack, TowerPlayer } from './chimes.mjs';

const track = { title: 'chord', score_ms_and_voices: [[35, 'C6 E6 G6'], [15, ''], [40, 'Bb5']] };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeSerial({ legacy = false, wrongID = false, stallOn, failWriteOn, dropFirst = false,
  terminal = 'd', onChoose, onOpen, onCancel, onClose, delayWrite, takeOnPoll = 1, leaseMs = Infinity } = {}) {
  const lines = [];
  let transfers = 0;
  let request, options, closed = false, emit, active = false, sealed = false, count = 0;
  const dispatcher = new EventTarget();
  let state = 'i', renewed, outstanding = 0, maxOutstanding = 0;
  const refreshes = [];
  const port = {
    getInfo: () => ({ usbVendorId: 0xffff, usbProductId: wrongID ? 0x1000 : 0x0126 }),
    async open(value) {
      options = value;
      await onOpen?.();
      this.readable = new ReadableStream({ start(controller) { emit = controller; }, cancel: onCancel });
      this.writable = new WritableStream({ async write(bytes) {
        const line = new TextDecoder().decode(bytes).trim();
        if (++transfers === 1 && dropFirst) return;
        if (!line) return;
        lines.push(line);
        const op = line[2];
        if (line.startsWith('X ') && op === failWriteOn) throw new Error('write failed');
        if (line.startsWith('X ') && op === stallOn) return;
        outstanding++;
        maxOutstanding = Math.max(maxOutstanding, outstanding);
        try { await delayWrite?.(line, active, refreshes.length); }
        finally { outstanding--; }
        if (active && Date.now() - renewed >= leaseMs) { active = false; state = 'e'; count = 0; }
        if (line.startsWith('X ')) {
          if (op === 'B') { state = 'l'; count = 0; active = false; sealed = false; }
          if (op === 'N') { assert(count < 16); count++; }
          if (op === 'F') sealed = true;
          if (op === 'G') { state = 'p'; active = true; renewed = Date.now(); }
          if (op === 'K' && active) {
            renewed = Date.now();
            refreshes.push(renewed);
            count = Math.max(0, count - (typeof takeOnPoll === 'function' ? takeOnPoll(refreshes.length) : takeOnPoll));
            if (!count && sealed) state = terminal;
          }
          if (op === 'S') { state = 'i'; count = 0; active = false; }
        }
        const reply = line === 'P' ? `OK P v4 01 00 00 00${legacy ? '' : ' X1'}` : `OK X ${op} ${count} ${state}`;
        const data = new TextEncoder().encode(`${reply}\r\n`);
        emit.enqueue(data.slice(0, 4));
        emit.enqueue(data.slice(4));
      } });
    },
    async close() { await onClose?.(); closed = true; },
  };
  const serial = Object.assign(dispatcher, { async requestPort(value) { request = value; await onChoose?.(); return port; } });
  return { serial, port, lines, refreshes, disconnect: () => emit.error(new Error('unplugged')),
    get maxOutstanding() { return maxOutstanding; },
    get request() { return request; }, get options() { return options; }, get closed() { return closed; } };
}

const waitFor = async (condition) => {
  for (let i = 0; i < 250 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert(condition());
};

const playerFor = (serial) => new TowerPlayer({ serial, secure: true, pollMs: 2, timeoutMs: 35 });

test('scores carry simultaneous component notes in one event', () => {
  assert.deepEqual(scoreTrack(track), [[35, 1047, 1319, 1568], [15, 0, 0, 0], [40, 932, 0, 0]]);
});

test('milestone tempo rounds absolute boundaries and keeps written rests', () => {
  assert.deepEqual(scoreTrack({ seconds_per_unit: 0.0375, score_units_and_voices: [[1, 'A4'], [1, ''], [1, 'B4']] }),
    [[38, 440, 0, 0], [37, 0, 0, 0], [38, 494, 0, 0]]);
});

test('reference tracks keep known inter-note gaps', () => {
  assert.deepEqual(scoreTrack({ reference: true, duration_ms: 100, notes_actual_hz_ms: [[800.5, 30], [1000, 60]] }),
    [[30, 801, 0, 0], [10, 0, 0, 0], [60, 1000, 0, 0]]);
});

test('rejects unsupported tracks and out-of-range voices', () => {
  for (const fixture of [{ audio: 'preview.wav' }, { score_ms_and_voices: [[5, 'A0']] },
    { score_ms_and_voices: [[5, 'NOTANOTE']] }, { score_ms_and_voices: [[5, 'A4 A4']] },
    { score_ms_and_voices: [[5, 'A4 B4 C5 D5']] }]) assert.throws(() => scoreTrack(fixture));
});

test('plays a score over the selected Tower with split serial replies', async () => {
  const mock = fakeSerial();
  const controller = playerFor(mock.serial);
  await controller.connect();
  assert.deepEqual(mock.request, { filters: [{ usbVendorId: 0xffff, usbProductId: 0x0126 }] });
  assert.deepEqual(mock.options, { baudRate: 115200 });
  assert.equal(await controller.play(track), 'finished');
  assert.deepEqual(mock.lines.slice(0, 7), ['P', 'X B', 'X N 35 1047 1319 1568', 'X N 15 0 0 0', 'X N 40 932 0 0', 'X F', 'X G']);
  await controller.close();
  assert(mock.closed);
});

test('refills a long score without overflowing the device queue', async () => {
  const mock = fakeSerial();
  const controller = playerFor(mock.serial);
  await controller.connect();
  assert.equal(await controller.play({ score_ms_and_voices: Array.from({ length: 70 }, () => [20, 'A4 B4']) }), 'finished');
  assert.equal(mock.lines.filter((line) => line.startsWith('X N ')).length, 70);
  assert(mock.lines.indexOf('X G') < mock.lines.indexOf('X F'));
  await controller.close();
});

test('abort clears device playback and does not enqueue subsequent events', async () => {
  const ack = Promise.withResolvers();
  const mock = fakeSerial({ delayWrite: (line) => line === 'X K' ? ack.promise : undefined });
  const controller = playerFor(mock.serial);
  await controller.connect();
  const playing = controller.play({ score_ms_and_voices: Array.from({ length: 70 }, () => [20, 'A4']) });
  await waitFor(() => mock.lines.includes('X K'));
  const stopping = controller.stop();
  ack.resolve();
  await stopping;
  assert.equal(await playing, 'stopped');
  assert.equal(mock.lines.at(-1), 'X S');
  assert(mock.lines.filter((line) => line.startsWith('X N ')).length < 70);
  await controller.close();
});

test('does not send tune commands to v4 firmware without X1', async () => {
  const mock = fakeSerial({ legacy: true });
  await assert.rejects(playerFor(mock.serial).connect(), /firmware/i);
  assert.deepEqual(mock.lines, ['P']);
  assert(mock.closed);
});

test('requires secure context and rejects wrong device before opening', async () => {
  const mock = fakeSerial({ wrongID: true });
  await assert.rejects(new TowerPlayer({ serial: mock.serial, secure: false }).connect(), /https|localhost/i);
  assert.equal(mock.request, undefined);
  await assert.rejects(playerFor(mock.serial).connect(), /tower/i);
  assert.equal(mock.options, undefined);
});

test('lost acknowledgment closes the connection without retrying a note', async () => {
  const mock = fakeSerial({ stallOn: 'N' });
  const controller = playerFor(mock.serial);
  await controller.connect();
  await assert.rejects(controller.play(track), /timed out/i);
  assert.equal(mock.lines.filter((line) => line.startsWith('X N ')).length, 1);
  assert(!mock.lines.includes('X G'));
  assert(mock.closed);
});

test('device underrun is not reported as completion', async () => {
  const mock = fakeSerial({ terminal: 'u' });
  const controller = playerFor(mock.serial);
  await controller.connect();
  await assert.rejects(controller.play(track), /underrun/i);
  assert.equal(mock.lines.at(-1), 'X S');
  await controller.close();
});

test('primes a CDC reopen whose first OUT packet is lost', async () => {
  const mock = fakeSerial({ dropFirst: true });
  const controller = playerFor(mock.serial);
  await controller.connect();
  assert.deepEqual(mock.lines, ['P']);
  await controller.close();
});

async function bounded(task) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('test waited too long')), 450);
    })]);
  } finally { clearTimeout(timer); }
}

function controlledTime(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
}

test('close bounds a stuck reader cancel and still attempts to close the port', async () => {
  const mock = fakeSerial({ onCancel: () => new Promise(() => {}) });
  const controller = new TowerPlayer({ serial: mock.serial, secure: true, releaseTimeoutMs: 25 });
  await controller.connect();
  await bounded(controller.close());
  assert(mock.closed);
  assert.equal(controller.connected, false);
});

test('close reports an unconfirmed port release on timeout', async () => {
  const mock = fakeSerial({ onClose: () => new Promise(() => {}) });
  const controller = new TowerPlayer({ serial: mock.serial, secure: true, releaseTimeoutMs: 25 });
  await controller.connect();
  await assert.rejects(bounded(controller.close()), /release.*unconfirmed/i);
  assert.equal(controller.connected, false);
  await assert.rejects(controller.connect(), /release.*unconfirmed/i);
});

test('a rejected port close is an unconfirmed release', async () => {
  const mock = fakeSerial({ onClose: () => { throw new Error('still busy'); } });
  const controller = playerFor(mock.serial);
  await controller.connect();
  await assert.rejects(controller.close(), /release.*unconfirmed/i);
});

test('close during port selection prevents opening the selected port', async () => {
  const picker = Promise.withResolvers();
  const mock = fakeSerial({ onChoose: () => picker.promise });
  const controller = playerFor(mock.serial);
  const connecting = controller.connect();
  const rejected = assert.rejects(connecting, /cancel/i);
  await controller.close();
  picker.resolve();
  await rejected;
  assert.equal(mock.options, undefined);
  assert.deepEqual(mock.lines, []);
});

test('an open that completes after close is released without sending a ping', async () => {
  const opening = Promise.withResolvers();
  const mock = fakeSerial({ onOpen: () => opening.promise });
  const controller = playerFor(mock.serial);
  const connecting = controller.connect();
  const rejected = assert.rejects(connecting, /cancel/i);
  await waitFor(() => mock.options);
  await assert.rejects(bounded(controller.close()), /release.*unconfirmed/i);
  opening.resolve();
  await rejected;
  assert(mock.closed);
  assert.deepEqual(mock.lines, []);
  assert(!controller.connected);
});

test('close during the initial ping prevents a late handshake from connecting', async () => {
  const ping = Promise.withResolvers();
  const mock = fakeSerial({ delayWrite: (line) => line === 'P' ? ping.promise : undefined });
  const controller = playerFor(mock.serial);
  const connecting = controller.connect();
  const rejected = assert.rejects(connecting, /cancel/i);
  await waitFor(() => mock.lines.includes('P'));
  await bounded(controller.close());
  ping.reject(new Error('stale write after close'));
  await rejected;
  assert(mock.closed);
  assert(!controller.connected);
});

test('a late write failure cannot invalidate a newly opened session', async () => {
  const write = Promise.withResolvers();
  const old = fakeSerial({ delayWrite: (line) => line.startsWith('X N') ? write.promise : undefined });
  const fresh = fakeSerial();
  const available = [old.port, fresh.port];
  const controller = playerFor({ requestPort: async () => available.shift() });
  await controller.connect();
  await assert.rejects(controller.play(track), /timed out/i);
  assert(old.closed);
  await controller.connect();
  write.reject(new Error('stale write failed'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await controller.play(track), 'finished');
  assert.equal(await controller.close(), undefined);
  assert(fresh.closed);
});

test('slow refills retain the lease with one write outstanding', async (t) => {
  const tick = controlledTime(t);
  const mock = fakeSerial({ takeOnPoll: (poll) => poll === 1 ? 6 : 1, leaseMs: 800, delayWrite: (line, active, refreshes) => {
    if (!active) return;
    // Alternate a late device receipt with the largest allowed refill delays.
    if (line === 'X K' && refreshes === 0) return;
    return sleep(174);
  } });
  const controller = new TowerPlayer({ serial: mock.serial, secure: true });
  const connecting = controller.connect();
  await tick(0);
  await tick(20);
  await connecting;
  const playing = controller.play({ score_ms_and_voices: Array.from({ length: 22 }, () => [800, 'A4']) });
  let outcome;
  void playing.then((value) => { outcome = value; }, (error) => { outcome = error; });
  await tick(0);
  for (let i = 0; i < 6000 && !outcome; i++) await tick(1);
  assert.equal(outcome, 'finished');
  assert.equal(mock.lines.filter((line) => line.startsWith('X N ')).length, 22);
  assert(mock.refreshes.length > 3);
  assert(Math.max(...mock.refreshes.slice(1).map((time, i) => time - mock.refreshes[i])) < 800);
  assert.equal(mock.maxOutstanding, 1);
  await controller.close();
});

test('playback times out at 175 ms without shortening the initial ping deadline', async (t) => {
  const tick = controlledTime(t);
  const mock = fakeSerial({ stallOn: 'N', delayWrite: (line) => line === 'P' ? sleep(700) : undefined });
  const controller = new TowerPlayer({ serial: mock.serial, secure: true });
  const connecting = controller.connect();
  await tick(0);
  await tick(20);
  await tick(700);
  await connecting;
  const playing = controller.play(track);
  let outcome;
  void playing.catch((error) => { outcome = error; });
  await tick(0);
  await tick(174);
  assert.equal(outcome, undefined);
  await tick(1);
  assert.match(outcome?.message ?? '', /timed out/i);
  assert.deepEqual(mock.lines, ['P', 'X B', 'X N 35 1047 1319 1568']);
  assert(mock.closed);
});

test('unplug invalidates the connection', async () => {
  const mock = fakeSerial();
  const controller = playerFor(mock.serial);
  await controller.connect();
  mock.disconnect();
  await waitFor(() => mock.closed);
  await assert.rejects(controller.play(track), /connect/i);
});
