# Tower Chimes: X1 USB playback

This is a **bench candidate**, not a hardware-verified release. Firmware synthesizes up to three pitches at once into PWM2 on the existing piezo. It does not send WAV samples over USB or use the computer's speakers. Standard `X B` uses sine solos and square chord leads below 3,907 Hz. On `Q1` firmware, `X Q` also uses square solos below 3,907 Hz. Higher leads remain sine to prevent a strong harmonic from folding below the note; accompanying voices remain quieter triangle waves. Each event has short fades. The mix stays within 112 of 256 duty counts of the midpoint even when all three voices align. This is a digital limit, not a measured sound level.

## Open the player

1. After an authorized bench check and firmware update, plug the tower into the **computer running the browser**. See the main [firmware instructions](../README.md#build-and-flash-firmware) for the CH552G. Release the serial port from Paseo or any other serial client first; mute alone doesn't release it. The board's existing power-on self-test chime is unchanged.
2. Open the `tower-chimes.html` download from the listening page in desktop Chrome or Edge, or build and open it locally using the command below. If local files are restricted, run `python3 -m http.server 8800 --bind 127.0.0.1 --directory /path/to/that/folder` against the folder containing the HTML on that same computer, and open `http://localhost:8800/tower-chimes.html`. No browser flags or USB service are needed. Mobile browsers, Safari and Firefox are not targets for this version.
3. Click **Connect Tower**, select the `Agent Tower Light` serial port, and choose a tune. **Stop** discards the active event and its queue. **Disconnect** stops playback and closes the port. If release is unconfirmed, unplug the tower and reload the page before trying again. Leave the page active during playback; if the browser stops servicing USB, the tower's playback lease ends.

The current plain-HTTP tailnet site can still play previews or offer the HTML as a download, but cannot access Web Serial itself. For direct site integration on valid HTTPS or localhost, serve `chimes.mjs` as JavaScript and call `mountTowerChimes(root, catalog)`, or wire existing controls to `new TowerPlayer()` (`connect()` and `play(track)` from a trusted click, `stop()`, `close()`). The built-in tune buttons ignore synthetic clicks. Use `hasTowerScore(track)` to distinguish preview-only tracks. There is no serial relay and the device does not need to be connected to the site host.

From the checkout on macOS, build and open the player with Node and no project dependencies:

```sh
out=$(mktemp -d)
node tower-chimes-web/build-offline.mjs tower-chimes-web/catalog.json "$out/tower-chimes.html" && open -a 'Google Chrome' "$out/tower-chimes.html"
```

The bundled catalog contains the success and blocked chirps and five milestone tunes. You can also supply a different catalog as the first argument. The generator refuses an existing output file. It embeds the catalog and player, with no audio files, network requests, or external assets. It understands `score_ms_and_voices`, `score_units_and_voices` with `seconds_per_unit`, and `notes_actual_hz_ms` for v4 reference tracks. Empty voice strings are rests, and each new event starts its own attack. V4 reference pitches and gaps are retained, but the physical waveform is the soft mix, not the stock square wave. Catalog entries without scores are preview only; the device doesn't convert audio recordings. The score ends where the written events end, not at the end of any WAV tail.

## X1 over USB CDC

`0xFFFF:0x0126`, 115200 baud, ASCII, newline-delimited. The `P` reply retains `OK P v4 <enum> <mis> <fg> <host>` and appends ` X1 H5300 V1 Q1 D1 M1`; older X1 firmware may omit suffix flags. Only explicit `P` and `X` requests receive replies. The browser uses `X B` and the shared 5,000 Hz limit. The Paseo plugin uses `X D` for short chirps on `D1` and `X M` for milestone tracks on `M1`. Without the corresponding flag it uses `X Q` when available or `X B`.

| Command | Effect |
| --- | --- |
| `X B` | Clear stale loading state and begin a new score. Refused during playback. Does not start audio. |
| `X Q` | Same as `X B`, but selects square-wave solo leads below 3,907 Hz for this score. Requires `Q1`. |
| `X D` | Same queue and lease as `X B`, but uses the stock hardware square wave per note. Accepts a single pitch from 400–5000 Hz or a rest, with zero harmony/accent and no gain field. Requires `D1`. |
| `X M` | Same queue and lease as `X B`. Rests turn off the output, solo notes use the `X D` hardware square wave, and chords use the mixer. For two voices, the mixer gives more drive to the harmony than `X Q` does. Send four-field note rows without gain. Requires `M1`. |
| `X N <ms> <lead> <harmony> <accent> [gain]` | Append one event. Duration 1–4000 ms; pitches are distinct integer Hz in 200–5000 (200–5300 if `H5300` is present), with trailing zeroes for unused voices. Three zeroes is a rest. Up to 16 waiting events plus one active event. Only solos on `V1` support optional integer gain 1–128; 128 or omitted is full drive. |
| `X F` | Seal the score: no further appends. Can be sent before or during playback. |
| `X G` | Start the queued score. Requires at least one event. |
| `X K` | Return status and renew the active playback lease (12,500 samples, 800 ms at the design sample rate). Only an exact `X K` renews it. |
| `X S` | Stop Timer2 and PWM and discard the active event and queue. Safe to repeat. |

Each request gets `OK X <op> <waiting_count> <state>` or `ERR X <op> <format\|full\|state>`. States: `i` idle, `l` loading, `p` playing, `d` done, `u` underrun, `e` expired. The count excludes the active event. Keep one request outstanding. The browser gives the initial ping 1,500 ms and playback requests 175 ms for both write and reply. After `G`, it renews the lease between batches of at most two refill commands. It does not retry a lost reply. An empty unsealed queue stops instead of restarting on a late refill. USB reset, deconfiguration, suspend/wake, and legacy audio or stop commands cancel X1 playback. The browser does not rely on DTR to stop sound.

## Checks

```sh
sh firmware/build.sh
cc -std=c11 -O2 -Wall -Wextra -Werror firmware/tests/chime_test.c -lm -o "$TMPDIR/tower-chime-test"
"$TMPDIR/tower-chime-test"
node --test tower-chimes-web/*.test.mjs
```

Set `CHROMIUM` to a Chromium headless shell executable to run the generated-page tests with mocked `navigator.serial` and trusted keyboard input over CDP. No test needs a device, opens a listener, or plays physical audio. Before release, check real macOS CDC/Web Serial open/reopen, PWM duty latching and 15.625 kHz sample cadence, current and microphone level on the board, simultaneous pitches on the same time window, and stop/unplug/suspend while the queue is full. Check LED timing too: the WS2812-compatible write briefly masks the sample interrupt and can interrupt the sample cadence. Then check long scores with USB traffic and verify stock Paseo cues and lamp behavior again.
