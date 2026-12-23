const DEVICE = Object.freeze({ usbVendorId: 0xffff, usbProductId: 0x0126 });
const QUEUE = 16;
const MAX_MS = 4000;
const NOTE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const PING = /^OK P v4(?: [0-9A-F]{2}){4}(?: (.*))?$/;
const REPLY = /^OK X ([BNFGKS]) (\d{1,2}) ([ilpdue])$/;
const ERROR_REPLY = /^ERR X ([BNFGKS]) (format|full|state)$/;
const ENCODER = new TextEncoder();

function pitch(note) {
  const parts = /^([A-G])([#b♯♭]?)(\d)$/.exec(note);
  if (!parts) throw new Error(`Unknown note: ${note}`);
  const [, letter, accidental, octave] = parts;
  const step = accidental === '#' || accidental === '♯' ? 1 : accidental ? -1 : 0;
  const midi = (Number(octave) + 1) * 12 + NOTE[letter] + step;
  return Math.round(440 * 2 ** ((midi - 69) / 12));
}

function event(ms, voices) {
  if (!Number.isInteger(ms) || ms < 1 || ms > MAX_MS) throw new Error('Unsupported event duration');
  if (voices.length > 3 || new Set(voices).size !== voices.length ||
      voices.some((hz) => !Number.isInteger(hz) || hz < 200 || hz > 5000)) {
    throw new Error('Expected up to three distinct pitches from 200–5000 Hz');
  }
  return [ms, ...voices, ...Array(3 - voices.length).fill(0)];
}

export function hasTowerScore(track) {
  return Array.isArray(track?.score_ms_and_voices) || Array.isArray(track?.score_units_and_voices) ||
    (track?.reference === true && Array.isArray(track.notes_actual_hz_ms));
}

export function scoreTrack(track) {
  if (!hasTowerScore(track)) throw new Error('No Tower score for this preview');
  let rows;
  if (Array.isArray(track.score_ms_and_voices) || Array.isArray(track.score_units_and_voices)) {
    const score = track.score_ms_and_voices ?? track.score_units_and_voices;
    const scale = track.score_ms_and_voices ? 1 : track.seconds_per_unit * 1000;
    if (!Number.isFinite(scale) || scale <= 0) throw new Error('Invalid score tempo');
    let units = 0;
    rows = score.map(([duration, notes]) => {
      if (!Number.isFinite(duration) || duration <= 0 || typeof notes !== 'string') throw new Error('Invalid score event');
      const start = Math.round(units * scale);
      units += duration;
      const voices = notes.trim() ? notes.trim().split(/\s+/).map(pitch) : [];
      return event(Math.round(units * scale) - start, voices);
    });
  } else {
    const notes = track.notes_actual_hz_ms;
    // The legacy reference entries describe the square-wave notes and total
    // duration, but omit the equal inter-note gaps in the v4 firmware.
    const extra = track.duration_ms - notes.reduce((sum, [, ms]) => sum + ms, 0);
    const gap = notes.length > 1 ? extra / (notes.length - 1) : extra;
    if (!Number.isInteger(gap) || gap < 0 || (notes.length === 1 && gap)) throw new Error('Invalid reference timing');
    rows = notes.flatMap(([hz, ms], i) => [
      ...(i && gap ? [event(gap, [])] : []), event(ms, [Math.round(hz)]),
    ]);
  }
  if (!rows.length || rows.length > 2048 || rows.reduce((sum, row) => sum + row[0], 0) > 120000) {
    throw new Error('Expected a score no longer than 2 minutes or 2048 events');
  }
  return rows;
}

export function towerUnavailable({ secure = globalThis.isSecureContext, serial = globalThis.navigator?.serial } = {}) {
  if (!secure) return 'Web Serial needs HTTPS or localhost. Open the downloaded player locally.';
  if (!serial?.requestPort) return 'Web Serial is unavailable. Use desktop Chrome or Edge.';
  return '';
}

const PLAYBACK_TIMEOUT_MS = 175;
const PING_TIMEOUT_MS = 1500;
const IDLE_POLL_MS = 30;
const REFILL_SLICE = 2;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function deadline(task, ms, message) {
  let timer;
  try {
    return await Promise.race([task, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

/** Exclusive, purpose-built Web Serial client. No generic serial command entry point. */
export class TowerPlayer {
  #options;
  #session;
  #attempt;
  #generation = 0;
  #active;
  #closing;
  #releaseError;

  constructor({ serial = globalThis.navigator?.serial, secure = globalThis.isSecureContext, pollMs = IDLE_POLL_MS,
    timeoutMs = PLAYBACK_TIMEOUT_MS, releaseTimeoutMs = 250, onDisconnect = () => {} } = {}) {
    this.#options = { serial, secure, pollMs: Math.min(pollMs, IDLE_POLL_MS),
      timeoutMs: Math.min(timeoutMs, PLAYBACK_TIMEOUT_MS), releaseTimeoutMs, onDisconnect };
  }

  get connected() { return this.#session?.ready === true; }

  async connect() {
    const unavailable = towerUnavailable(this.#options);
    if (unavailable) throw new Error(unavailable);
    if (this.#releaseError) throw this.#releaseError;
    if (this.#attempt || this.#closing || this.#session || this.#active) throw new Error('Tower is already connecting or open');
    const attempt = { generation: ++this.#generation, cancelled: false, opening: false };
    this.#attempt = attempt;
    const check = () => { if (attempt.cancelled) throw new Error('Tower connection cancelled'); };
    let session;
    try {
      // requestPort must run directly in a user activation, before any await.
      const port = await this.#options.serial.requestPort({ filters: [{ ...DEVICE }] });
      check();
      const info = port.getInfo();
      if (info.usbVendorId !== DEVICE.usbVendorId || info.usbProductId !== DEVICE.usbProductId) {
        throw new Error('Select an Agent Tower Light USB port');
      }
      attempt.opening = true;
      await port.open({ baudRate: 115200 });
      attempt.opening = false;
      session = { port, generation: attempt.generation, ready: false };
      // Even a cancelled open must be released, without installing streams or sending P.
      check();
      this.#session = session;
      session.reader = port.readable.getReader();
      session.writer = port.writable.getWriter();
      void this.#read(session);
      const ping = await this.#request(session, 'P', PING_TIMEOUT_MS);
      check();
      if (session.failed || session.release) throw new Error('Tower disconnected during setup');
      if (!ping.split(' ').includes('X1')) throw new Error('Tower firmware does not support chord playback (X1)');
      session.ready = true;
    } catch (error) {
      if (session) await this.#release(session);
      check();
      throw error;
    } finally { this.#attempt = undefined; }
  }

  async #read(session) {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await session.reader.read();
        if (session.release) return;
        if (done) throw new Error('Tower serial connection closed');
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n')) !== -1) {
          if (end > 96) throw new Error('Invalid Tower response');
          const line = buffer.slice(0, end).replace(/\r$/, '');
          buffer = buffer.slice(end + 1);
          session.pending?.receive(line);
        }
        if (buffer.length > 96) throw new Error('Invalid Tower response');
      }
    } catch (error) {
      if (session.release) return;
      const notify = session.ready;
      session.failed = true;
      let unconfirmed;
      try { await this.#release(session, error); } catch (releaseError) { unconfirmed = releaseError; }
      if (notify && session.generation === this.#generation) this.#options.onDisconnect(error, unconfirmed);
    }
  }

  async #request(session, command, timeoutMs = this.#options.timeoutMs) {
    if (!session.writer || session.failed || session.release || session.pending) {
      throw new Error('Tower serial connection is not ready');
    }
    const isPing = command === 'P';
    const op = command[2];
    const response = new Promise((resolve, reject) => {
      session.pending = { reject, receive: (line) => {
        if (isPing) {
          const match = PING.exec(line);
          if (match) resolve({ value: match[1] ?? '' });
          return;
        }
        const match = REPLY.exec(line);
        if (match?.[1] === op && Number(match[2]) <= QUEUE) {
          resolve({ value: { queued: Number(match[2]), state: match[3] } });
          return;
        }
        const error = ERROR_REPLY.exec(line);
        if (error?.[1] === op) resolve({ refusal: error[2] });
      } };
    });
    let reply;
    try {
      const write = (async () => {
        if (isPing) {
          // Prime AppleUSBACM's OUT toggle on reopen, as the Paseo plugin does.
          await session.writer.write(ENCODER.encode('\n'));
          await delay(20);
          if (session.failed || session.release) throw new Error('Tower disconnected during setup');
        }
        await session.writer.write(ENCODER.encode(`${command}\n`));
      })();
      // A reply can arrive before Web Serial settles its write. Wait for both,
      // with one deadline for the whole exchange. Never retry an uncertain write.
      [, reply] = await deadline(Promise.all([write, response]), timeoutMs, 'Tower response timed out');
    } catch (error) {
      session.failed = true;
      throw error;
    } finally { session.pending = undefined; }
    if (reply.refusal) throw new Error(`Tower refused ${op}: ${reply.refusal}`);
    return reply.value;
  }

  async play(track) {
    const session = this.#session;
    if (!session?.ready) throw new Error('Connect the Tower first');
    if (this.#active) throw new Error('Stop the current tune first');
    const events = scoreTrack(track);
    const abort = new AbortController();
    const task = this.#play(session, events, abort.signal).finally(() => { this.#active = undefined; });
    this.#active = { session, abort, task };
    return task;
  }

  async #play(session, events, signal) {
    try {
      let next = 0;
      let sealed = false;
      const send = (command) => {
        signal.throwIfAborted();
        return this.#request(session, `X ${command}`);
      };
      const refill = async (queued, budget) => {
        let sent = 0;
        while (sent < budget && queued < QUEUE && next < events.length) {
          const result = await send(`N ${events[next].join(' ')}`);
          queued = result.queued;
          next++;
          sent++;
        }
        if (next === events.length && !sealed && sent < budget) {
          await send('F');
          sealed = true;
          sent++;
        }
        return sent;
      };
      await send('B');
      await refill(0, QUEUE + 1);
      await send('G');
      while (true) {
        const { queued, state } = await send('K');
        if (state === 'd' && sealed) return 'finished';
        if (state === 'u') throw new Error('Tower queue underrun; playback stopped');
        if (state === 'e') throw new Error('Tower playback lease expired');
        if (state !== 'p') throw new Error('Tower playback was interrupted');
        // Including the prior K reply and next K write, at most four 175 ms
        // exchanges fit between renewals. Don't sleep when there is refill work.
        if (!(await refill(queued, REFILL_SLICE))) await delay(this.#options.pollMs);
      }
    } catch (error) {
      if (!session.failed && !session.release) {
        try { await this.#request(session, 'X S'); } catch { await this.#release(session); }
      } else await this.#release(session);
      if (signal.aborted && !session.failed && session.ready) return 'stopped';
      throw error;
    }
  }

  async stop() {
    const active = this.#active;
    if (!active) return;
    active.abort.abort();
    await active.task;
  }

  async close() {
    const attempt = this.#attempt;
    if (attempt) attempt.cancelled = true;
    const session = this.#session;
    if (!session) {
      if (this.#releaseError) throw this.#releaseError;
      if (attempt?.opening) throw new Error('Tower release unconfirmed while the port is opening');
      return this.#closing;
    }
    try {
      if (this.#active?.session === session) await this.stop();
    } finally { await this.#release(session, new Error('Tower connection cancelled')); }
  }

  #release(session, error = new Error('Tower serial connection closed')) {
    if (session.release) return session.release;
    session.ready = false;
    if (this.#session === session) this.#session = undefined;
    const { port, reader, writer } = session;
    session.pending?.reject(error);
    const release = Promise.resolve().then(async () => {
      const ms = this.#options.releaseTimeoutMs;
      writer?.releaseLock();
      if (reader) {
        // A broken read stream can reject cancel even if the serial port closes.
        try { await deadline(reader.cancel(), ms, 'Tower reader cancel timed out'); } catch { /* still close */ }
        reader.releaseLock();
      }
      await deadline(port.close(), ms, 'Tower port close timed out');
    }).catch((cause) => {
      // A still-closing handle may refer to the same port on the next selection.
      // No reconnect from this page until the user recovers the device and reloads.
      this.#releaseError = new Error('Tower release unconfirmed. Unplug the Tower and reload this page.', { cause });
      throw this.#releaseError;
    }).finally(() => { if (this.#closing === release) this.#closing = undefined; });
    this.#closing = session.release = release;
    return release;
  }
}

export function mountTowerChimes(root, catalog) {
  const doc = root.ownerDocument;
  const make = (tag, text) => {
    const item = doc.createElement(tag);
    if (text) item.textContent = text;
    return item;
  };
  const controls = make('section');
  controls.setAttribute('aria-label', 'Tower controls');
  const connect = make('button', 'Connect Tower');
  connect.type = 'button';
  connect.dataset.connect = '';
  const stop = make('button', 'Stop');
  stop.type = 'button';
  const status = make('p');
  status.setAttribute('role', 'status');
  controls.append(connect, stop);
  root.append(controls, status);

  const unavailable = towerUnavailable();
  const buttons = [];
  let connecting = false, playing = false, stopping = false;
  const player = new TowerPlayer({ onDisconnect: (_error, unconfirmed) => {
    show(unconfirmed?.message ?? 'Tower disconnected.');
    update();
  } });
  const show = (text) => { status.textContent = text; };
  function update() {
    connect.textContent = player.connected ? 'Disconnect' : 'Connect Tower';
    connect.disabled = Boolean(unavailable || connecting);
    stop.disabled = !playing || stopping || connecting;
    for (const button of buttons) button.disabled = !player.connected || playing || connecting;
  }

  connect.addEventListener('click', async () => {
    connecting = true;
    update();
    try {
      if (player.connected) {
        await player.close();
        show('Tower disconnected.');
      } else {
        await player.connect();
        show('Tower connected.');
      }
    } catch (error) { show(error.message); }
    finally { connecting = false; update(); }
  });
  stop.addEventListener('click', async () => {
    stopping = true;
    update();
    try { await player.stop(); }
    catch (error) { show(error.message); }
    finally { stopping = false; update(); }
  });
  doc.defaultView?.addEventListener('pagehide', () => {
    const wasConnected = player.connected;
    void player.close().then(() => {
      if (wasConnected && !player.connected) show('Tower disconnected.');
    }, (error) => { show(error.message); }).finally(update);
  });

  for (const group of catalog) {
    const playable = group.tracks.filter(hasTowerScore);
    if (!playable.length) continue;
    const section = make('section');
    section.append(make('h2', group.name));
    for (const track of playable) {
      const button = make('button', track.title);
      button.type = 'button';
      button.addEventListener('click', async (event) => {
        if (!event.isTrusted) return;
        playing = true;
        update();
        show(`Playing ${track.title}…`);
        try { show(await player.play(track) === 'finished' ? 'Finished.' : 'Stopped.'); }
        catch (error) { show(error.message); }
        finally { playing = false; update(); }
      });
      buttons.push(button);
      section.append(button);
    }
    root.append(section);
  }
  show(unavailable || '');
  update();
  return player;
}
