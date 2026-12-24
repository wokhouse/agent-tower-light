import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const generator = fileURLToPath(new URL('./build-offline.mjs', import.meta.url));
const fixture = [{ name: 'Chimes', tracks: [
  { title: 'An <accent> </script> & chords', score_ms_and_voices: [[50, 'C6 E6 G6']] },
  { title: 'Audio only', audio: 'old.wav' },
] }];

async function bundle(fn, catalog = fixture) {
  const dir = mkdtempSync(join(tmpdir(), 'tower-chimes-web-test.'));
  try {
    const input = join(dir, 'catalog.json');
    const output = join(dir, 'index.html');
    writeFileSync(input, JSON.stringify(catalog));
    const summary = execFileSync(process.execPath, [generator, input, output], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return await fn(readFileSync(output, 'utf8'), summary, output);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('bundles signed-off score structure without loading WAVs or remote assets', () =>
  bundle((html, summary) => {
    assert.match(summary, /1 playable, 1 preview-only/);
    const catalog = /<script type="application\/json" id="catalog">([^<]*)<\/script>/.exec(html)[1];
    assert.deepEqual(JSON.parse(catalog), fixture);
    assert(!/<(?:link|script|audio)[^>]*(?:src|href)=/.test(html));
    assert.match(html, /mountTowerChimes\(/);
  }));

test('rejects a malformed score instead of emitting a broken control', () =>
  assert.rejects(bundle(() => {}, [{ name: 'bad', tracks: [{ title: 'Wrong pitch', score_ms_and_voices: [[40, 'A0']] }] }]), /Wrong pitch/));

// CDP over stdio keeps this test dependency-free and opens no network listener.
async function chrome(path, run) {
  const child = spawn(process.env.CHROMIUM, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    '--remote-debugging-pipe', `--user-data-dir=${join(dirname(path), 'chrome')}`,
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const pending = new Map();
  const rejectPending = (error) => { for (const req of pending.values()) req.reject(error); };
  void exited.then(() => rejectPending(new Error('Chromium exited')), rejectPending);
  child.stdio[3].on('error', rejectPending);
  let seq = 0, buffer = '';
  child.stdio[4].setEncoding('utf8').on('data', (data) => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const reply = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const req = pending.get(reply.id);
      if (!req) continue;
      if (reply.error) req.reject(new Error(reply.error.message));
      else req.resolve(reply.result);
    }
  });
  async function cdp(method, params = {}, sessionId) {
    const id = ++seq;
    const req = Promise.withResolvers();
    const timer = setTimeout(() => req.reject(new Error(`CDP timed out: ${method}`)), 4000);
    pending.set(id, req);
    try {
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
      return await req.promise;
    } finally { clearTimeout(timer); pending.delete(id); }
  }
  try {
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp(method, params, sessionId);
    await send('Page.navigate', { url: pathToFileURL(path).href });
    const evaluate = async (expression) => {
      const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
      return reply.result.value;
    };
    const until = async (expression) => {
      for (let i = 0; i < 100; i++) {
        if (await evaluate(expression)) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail(`Chromium state not reached: ${expression}`);
    };
    const press = async (index) => {
      await evaluate(`document.querySelectorAll('button')[${index}].focus()`);
      const key = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 };
      await send('Input.dispatchKeyEvent', { ...key, type: 'rawKeyDown' });
      await send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    };
    await until("document.querySelectorAll('button').length === 3");
    await run({ evaluate, until, press });
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
}

const mockScript = `<script>
  window.wire = [];
  window.clickTrust = [];
  addEventListener('click', (event) => clickTrust.push(event.isTrusted), true);
  const mock = {
    async requestPort({ filters }) {
      if (filters[0].usbVendorId !== 65535 || filters[0].usbProductId !== 294) throw Error('wrong filter');
      return {
        getInfo: () => filters[0],
        async open({ baudRate }) {
          if (baudRate !== 115200) throw Error('wrong baud');
          if (window.holdOpen) await new Promise((resolve) => { window.finishOpen = resolve; });
          let output;
          this.readable = new ReadableStream({ start(c) { output = c; } });
          this.writable = new WritableStream({ write(bytes) {
            const line = new TextDecoder().decode(bytes).trim();
            if (!line) return;
            wire.push(line);
            const op = line[2];
            const response = {
              P: 'OK P v4 01 00 00 00 X1', B: 'OK X B 0 l', N: 'OK X N 1 l',
              F: 'OK X F 1 l', G: 'OK X G 1 p', K: 'OK X K 0 d', S: 'OK X S 0 i',
            }[line === 'P' ? line : op];
            output.enqueue(new TextEncoder().encode(response + '\\n'));
          } });
        },
        async close() {
          if (window.failClose) throw Error('fixture close refused');
          window.fixtureClosed = true;
        },
      };
    },
  };
  Object.defineProperty(navigator, 'serial', { value: mock });
</script>`;

const chromiumTest = { skip: !process.env.CHROMIUM };
const STATUS = "document.querySelector('[role=status]').textContent";

test('Chromium ignores synthetic tune clicks but a trusted keyboard action plays the chord', chromiumTest, () =>
  bundle(async (html, _, path) => {
    writeFileSync(path, html.replace('<main ', `${mockScript}<main `));
    await chrome(path, async ({ evaluate, until, press }) => {
      assert.equal(await evaluate('isSecureContext'), true);
      assert.equal(await evaluate("document.querySelectorAll('button')[2].textContent"), fixture[0].tracks[0].title);
      await press(0);
      await until(`${STATUS} === 'Tower connected.'`);
      await evaluate(`(async () => {
        const tune = document.querySelectorAll('button')[2];
        tune.click();
        tune.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 80));
      })()`);
      assert.deepEqual(await evaluate('wire'), ['P']);
      assert.deepEqual(await evaluate('clickTrust'), [true, false, false]);
      await press(2);
      await until(`${STATUS} === 'Finished.'`);
      assert.deepEqual(await evaluate('wire'), ['P', 'X B', 'X N 50 1047 1319 1568', 'X F', 'X G', 'X K']);
      assert.deepEqual(await evaluate('clickTrust'), [true, false, false, true]);
      await press(0);
      await until(`${STATUS} === 'Tower disconnected.'`);
    });
  }));

test('Chromium reports that Disconnect did not confirm serial release', chromiumTest, () =>
  bundle(async (html, _, path) => {
    writeFileSync(path, html.replace('<main ', `${mockScript}<main `));
    await chrome(path, async ({ evaluate, until, press }) => {
      await press(0);
      await until(`${STATUS} === 'Tower connected.'`);
      await evaluate('window.failClose = true');
      await press(0);
      await until(`(/release.*unconfirmed/i).test(${STATUS})`);
      assert.equal(await evaluate("document.querySelectorAll('button')[2].disabled"), true);
    });
  }));

test('the pagehide handler cancels an in-flight open and closes the late port', chromiumTest, () =>
  bundle(async (html, _, path) => {
    writeFileSync(path, html.replace('<main ', `${mockScript}<main `));
    await chrome(path, async ({ evaluate, until, press }) => {
      await evaluate('window.holdOpen = true');
      await press(0);
      await until("typeof finishOpen === 'function'");
      await evaluate("dispatchEvent(new PageTransitionEvent('pagehide'))");
      await until(`(/release.*unconfirmed/i).test(${STATUS})`);
      await evaluate('finishOpen()');
      await until(`window.fixtureClosed === true && (/cancel/i).test(${STATUS})`);
      assert.deepEqual(await evaluate('wire'), []);
      assert.equal(await evaluate("document.querySelectorAll('button')[2].disabled"), true);
    });
  }));
