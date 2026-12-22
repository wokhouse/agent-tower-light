# Agent Tower Light

A USB desk display for Hermes sessions, modeled on an industrial tower light.
It shows which sessions need you, which finished, and which are still active.
The status link stays local: the Hermes plugin sends session states to
`daemon/statusd.py`, which sends anonymous counts and alerts over USB serial.

## Read the tower

| Band | What it counts |
| --- | --- |
| Red, top | Sessions that need a reply to a question, approval, or password prompt, plus failed turns. |
| Green, middle | Recent completions. |
| Blue, bottom | Sessions with an active turn. |

Mount the board with the USB cable at the bottom. A band with a count of zero
turns charcoal and shows `0`. Idle sessions do not count. The backlight stays at
20% unless the red or green count is nonzero. It rises to 50% when either band lights up.

To demo red, ask Hermes to open a clarification form. The top count increases
while the question is open. After you answer, that prompt no longer counts as red.

## Hardware and firmware

Use a Waveshare ESP32-C6-LCD-1.47 board and a USB data cable. The board has a
172 × 320 LCD. The firmware uses the ST7789 driver and the ESP-IDF v5.5 toolchain.
It redraws the full band when its color changes. If the color stays the same,
it redraws only the digits and their background when the count changes.

Build and flash from `~/projects/agent-tower-light/firmware`. If the service
already runs, stop it before you flash. Check the board's port under
`/dev/serial/by-id/` and replace `/dev/ttyACM0` if needed.

```sh
cd ~/esp/esp-idf-v5.5 && . ./export.sh
cd ~/projects/agent-tower-light/firmware
idf.py set-target esp32c6 && idf.py build
idf.py -p /dev/ttyACM0 flash
```

After the flash, start the service again if you stopped it.

## Hermes setup

### Upgrade an existing install

The USB privacy update needs no firmware flash. Update the checkout first.
Restart the daemon before you reload the plugin or restart Hermes. The new
daemon accepts both snapshot formats. The old daemon rejects snapshots from
the new plugin.

```sh
systemctl --user restart agent-status-light.service
```

### First install

Run these commands from `~/projects/agent-tower-light` on the host that runs
Hermes and has the board attached.

```sh
uv venv .venv
uv pip install --python .venv/bin/python -r daemon/requirements.txt
mkdir -p ~/.config/systemd/user "${HERMES_HOME:-$HOME/.hermes}/plugins"
ln -s "$PWD/daemon/agent-status-light.service" ~/.config/systemd/user/agent-status-light.service
systemctl --user daemon-reload
systemctl --user enable --now agent-status-light.service
ln -s "$PWD/hermes/agent-status-light" "${HERMES_HOME:-$HOME/.hermes}/plugins/agent-status-light"
hermes plugins enable agent-status-light
```

The service user needs read and write access to the port. A temporary Linux grant
is `sudo setfacl -m "u:$(id -un):rw" /dev/ttyACM0`. The grant expires when you
unplug the board. For automatic reconnects, use the board's stable device path
under `/dev/serial/by-id/` in the unit and a Linux device rule that restores access.

The plugin tracks sessions from their next open or turn in the profile where you
enable it. It sends session keys and states to the daemon on localhost. It does
not send chat text, prompts, answers, or tool arguments.

The tower counts up to eight Hermes sessions and gives alerts priority. A
delegated subagent adds to the blue count while it runs. When it finishes, it
leaves the blue count and never adds to the green one. It can still trigger red
alerts. A completion stays green for about 60 seconds unless you reopen the
session first.
If Hermes reports an active viewer when the turn ends, the session goes straight to idle.

The project retains the `agent-status-light` plugin ID,
`agent-status-light.service` unit name, and `agent_status_light` firmware target
for compatibility.

## Protocol

Send one line per command over USB serial, or use the daemon's HTTP routes.
For example, send `NEW demo` over serial or run
`curl -fsS http://127.0.0.1:7788/NEW/demo`.

The daemon keeps session keys and manual IDs on the host. USB shows when counts
change and when a new alert occurs. The daemon sends no titles, idle rows, or
token totals. It no longer accepts `/TOK`.

| Command | Effect on the tower |
| --- | --- |
| `NEW <id>` | Add or update a manual row as active. The daemon discards optional legacy titles. |
| `RUN <id>` | Mark the session active (blue). |
| `DONE <id>` | Mark the session done (green). |
| `ATTN <id>` | Mark the session as needs attention (red). |
| `ERR <id>` | Mark the session as failed (red). |
| `DROP <id>` | Remove the session. |
| `CLEAR` or `IDLE` | Clear the tower. Over HTTP, the daemon restores live Hermes counts. |

A bare `RUN`, `DONE`, or `ATTN` uses the manual ID `MAIN`. Manual IDs accept up
to eight ASCII letters, digits, hyphens, or underscores. The daemon reserves
eight board slots for Hermes and four for manual rows. It returns HTTP `409`
when you add a fifth manual row. After a serial reconnect, it restores the
current counts and pending bulb settings, not past session commands.

The HTTP server defaults to `127.0.0.1:7788` and has no authentication. Do not
bind it to a public interface. Run `curl -fsS http://127.0.0.1:7788/hermes` to
compare the desired counts with the last counts sent over USB. The board does
not acknowledge the counts.

### Serial-only commands

`ROW <id> <state>` sets a slot and its state. The state must be `IDLE`, `RUN`,
`DONE`, `ATTN`, or `ERR`. The direct serial console still accepts an optional
legacy title. `ROWS` reports the slots, tower counts, and backlight level. The
daemon uses slot names `T1` to `T12`. A slot name does not identify a session.

`statusd` opens the port with exclusive access. Run these commands from
`firmware/` with the ESP-IDF environment active:

```sh
systemctl --user stop agent-status-light.service
idf.py -p /dev/ttyACM0 monitor   # type ROWS, then exit the monitor
systemctl --user start agent-status-light.service
```

## Preview and tests

Run these commands from the repository root. No board is necessary.

```sh
python3 tools/render_states.py previews
python3 -m unittest discover -s tests -v
```

The LCD transfer tests require a host C compiler. Set `CC` if the compiler
command is not `cc`.

The renderer writes `tower_active.png` and `tower_idle.png` in `previews/`. It
uses the firmware's dimensions, colors, and font.

## Sound on the wired CH552G tower

The sound-board revision adds a Murata `PKLCS1212E4001-R1` piezo. The LCD desk board and earlier PCB revisions do not have this part. Use the CH552G sound firmware for this board. No computer speaker or audio driver is necessary.

Sound starts off. Ask Hermes to enable tower sound, play a test tone, or mute the tower. The `tower_sound` tool also supports `status` and `stop`. With sound on, a new red alert or green completion produces a distinct chirp. A steady status count makes no sound. The lights still work on mute.

The local HTTP interface also exposes these controls:

```sh
curl -fsS -X POST http://127.0.0.1:7788/sound/on
curl -fsS -X POST http://127.0.0.1:7788/tone/4000/80
curl -fsS -X POST http://127.0.0.1:7788/tone/stop
curl -fsS -X POST http://127.0.0.1:7788/sound/off
curl -fsS http://127.0.0.1:7788/sound
```

The example requests 4000 Hz for 80 ms. The supported range is 400–5000 Hz for 10–1000 ms. Only one note can play at a time. The serial equivalents are `SOUND ON`, `TONE 4000 80`, `TONE STOP`, and `SOUND OFF`.

The daemon keeps the selected mode until it restarts. On USB reconnect, it restores the mode but does not replay notes. A tone request while muted returns HTTP `409`. Without a serial connection, a write returns `503`. The daemon retains only the requested mode. `GET /sound` reports host intent and serial connection, not measured sound or device support.

## Optional Zigbee bulb

Pair one Zigbee color bulb directly with the tower. Run
`curl -fsS http://127.0.0.1:7788/PAIR` to open the network for 3 minutes.
Put the bulb in pairing mode during that interval. Use the reset instructions
for your bulb model. Do not add other bulbs to the tower's network. The tower
uses the first compatible reply. It finds the bulb again after a restart.

| Session state or event | Bulb |
| --- | --- |
| No active work | Dim warm white |
| Active work | Warm white. Brightness rises and falls over 4 seconds. |
| Completion | 2 seconds green, then 1 second off. Repeats three times. |
| Attention or error | 2 seconds red, then 1 second off. Repeats until the last alert clears. |

Red alerts take priority over green alerts. The bulb returns to its base color
when the last red alert clears. A completion can pulse green without an LCD
count change. Reload the Hermes plugin to enable this for a chat you already have open.

- `/WHITE` applies the current base color.
- The USB serial command `RGBWHITE` saves pure RGB white as the base color.
- The USB serial command `XY <x> <y>` saves a custom RGB base color.
  Use Zigbee color coordinates. Use `/CT/<mired>` to select a white temperature again.
- `/CT/<mired>` sets the white temperature. The default is 2700 K.
  Below 2000 K, the bulb uses RGB to approximate candlelight.
- `/LVL/<level>` sets the highest brightness during the white pulse.
- `/ALERT/<hue>/<sat>/<ms>` sets the red alert color and the duration of a standalone `PULSE RED`.
  Active attention and error alerts use the fixed 2-second on and 1-second off cycle.
- `/SCAN` finds the bulb again without opening the network.

To read power, brightness, and color, stop `agent-status-light.service` as
shown under **Serial-only commands**. Send `BULB` in the serial monitor. Exit
the monitor when the replies appear. Start the service again. An HTTP success
confirms a USB write, not a reply from the bulb.
