# agent-tower-light

Zigbee status light for agent state. No cloud.

- ESP32-C6 (Waveshare ESP32-C6-LCD-1.47) = Zigbee coordinator + bulb controller, USB serial in.
- RGB bulb (innr) joins the coordinator's own network. The C6 sends ZCL On/Level/Color commands.
- `daemon/statusd.py` runs on the work machine. It serves `GET` commands on localhost and forwards one line to the C6.

The project and repository name is `agent-tower-light`. These identifiers keep
their current names for compatibility with existing installs: the systemd unit
`agent-status-light.service`, the Hermes plugin and plugin key `agent-status-light`,
and the firmware build target `agent_status_light`.

## Look

- The bulb holds a white baseline (warm white at a set brightness) whenever any agent session is active.
- `ATTN` flashes the bulb in the alert color (default: red) for the hold time (default: 1 s). Then the bulb applies the live state. It returns to white when a non-idle row exists and no error row exists. It holds the alert color while an error row exists. It turns off when no non-idle row exists. `ALERT` changes the color and the hold time live.
- Any session in error: the bulb holds the alert color solid until that row changes.
- No sessions or only idle sessions: bulb off.
- The LCD shows three bands in portrait orientation with the USB cable at the bottom. Each band shows the number of sessions in that state.
  - **Red, top:** needs attention or error.
  - **Green, middle:** done.
  - **Blue, bottom:** active.
- Lit bands have a brighter center and darker sides. At zero, the band turns charcoal and shows a black `0`. Idle sessions do not count. The space between bands is black.
- The LCD backlight runs at 20% when the count is zero for both red and green. It rises to 50% when either count is nonzero. Zeros use solid black for contrast. Other digits use black at 80% opacity over their band color.

## Protocol

Send HTTP commands to the daemon or send one line per command over USB serial.

| Command             | Effect                                                                                |
|---------------------|---------------------------------------------------------------------------------------|
| `NEW <id> <title>`  | Add or update a session row (title up to 32 chars; non-ASCII may not render)            |
| `RUN <id>`          | Mark running; bulb holds the white baseline                                             |
| `DONE <id>`         | Mark done. Count it in the green band.                                                |
| `ATTN <id>`         | Count it in the red band. The bulb flashes the alert color, then applies the live state. |
| `ERR <id>`          | Count it in the red band. The bulb holds the alert color while any error remains.      |
| `TOK <id> <cum>`    | Report a session's cumulative token count to the daemon. The tower does not show token totals. |
| `DROP <id>`         | Remove a row                                                                            |
| `CLEAR` / `IDLE`    | Remove all rows; live Hermes rows reassert at once                                     |
| `CT <mired>`        | White baseline color temperature (140-600; default 370 = 2700 K)                        |
| `LVL <0-254>`       | White baseline brightness (default 200, ~78%)                                           |
| `ALERT <hue> <sat> <ms>` | Alert color and hold time: hue/sat 0-254, hold 100-60000 ms. An accepted `ALERT` repaints the bulb at once (an error hold included). Hue cheat sheet: 0 red, 21 orange, 85 green, 170 blue, 210 purple |
| `WHITE`             | Re-apply the white baseline immediately                                                 |
| `PAIR`              | Open the Zigbee network for joining (180 s)                                             |
| `SCAN`              | Re-run bulb discovery + binding                                                         |

`CLEAR` and `IDLE` remove all rows from the firmware. When you use these commands
over HTTP, the daemon sends the live Hermes rows again at once. The bulb stays off
only when no non-idle row remains.

`CT`, `LVL`, and `ALERT` are stored in the ESP's NVS (namespace `asl`). Your settings
come back after a reboot or a reflash; erasing the flash (`idf.py erase-flash`) restores
the defaults. Values outside the documented ranges are rejected: the daemon answers a
usage error over HTTP, and a raw serial line gets a firmware warning and changes nothing.

A bare `RUN`/`DONE`/`ATTN` (no id) acts on the legacy session id `MAIN` (ids are
upper-cased). The firmware keeps up to 12 sessions. The daemon replays recent
commands after a serial reconnect, so a firmware reboot is undone automatically.

The HTTP server listens on `127.0.0.1:7788`. It has no authentication. Any local
process can send commands, so treat it as trusted local access and do not bind it
to a public interface. `POST /hermes` and `GET /hermes` accept only loopback
clients that send no `Origin` header.

### Serial-only commands

`ROW <id> <state> <title>` sets a row and its state in one command. `ROWS`
reports the session table and the tower counts. The daemon does not accept these
two commands over HTTP. Send them on the serial port.

`statusd` opens the port with exclusive access. Stop the service before you use
the port directly, then start it again:

```sh
systemctl --user stop agent-status-light.service
idf.py -p /dev/ttyACM0 monitor   # type ROWS, then exit the monitor
systemctl --user start agent-status-light.service
```

The daemon sends the current rows again after it reconnects.

The firmware is a Zigbee coordinator: it forms a network, opens it for joining,
finds the first device with On/Off + Level + ColorControl clusters, binds those
clusters, and re-applies the current state when a bind lands. Discovery retries
every 5 s while no bulb is bound.

## Layout

- `firmware/` — ESP-IDF v5.5 for ESP32-C6. The LCD uses the ST7789 driver and the 5x7 font. The firmware redraws the full band when its color changes. For other count changes, it redraws only the digits and their background.
- `daemon/` — Python 3. `python3 daemon/statusd.py --port /dev/ttyACM0`, then `curl localhost:7788/NEW/dfs1/paper%20trading`. `--dry-run` logs without a device. Needs `pyserial` for real use.
- `tools/` — `render_states.py` draws PNG previews of the tower with the firmware's dimensions, colors, and font.

## Hermes setup

Flash the current firmware before you install the bridge. The Hermes plugin sends session states to `statusd` on localhost. `statusd` sends the states to the board over USB. The plugin does not send chat text, prompts, answers, or tool arguments.

- **Idle**: the session has no active turn. A canceled turn also returns to idle.
- **Active**: Hermes has an active turn.
- **Needs attention**: Hermes waits for a reply to a question, approval, or password prompt. Failed turns also count here.
- **Done**: the turn completed without a recent viewer report. It becomes idle when you reopen the session or after 60 seconds. If Hermes reports an active viewer at completion, the session goes straight to idle.

The bridge sends up to eight Hermes sessions to the board. Delegated workers do not count as separate working or finished sessions. The board still shows their prompts and errors as alerts. Sessions that need attention take priority over active and idle sessions. A closed session leaves the board. An inactive row with no turn and no prompt leaves after 15 minutes. Lease cleanup is independent of that timer. If the Hermes process stops, its snapshots expire after 20 seconds with no update, and the daemon applies the change at its next serial check (1 s).

Run these commands from `~/projects/agent-tower-light` on the host that runs Hermes and has the board attached:

```sh
uv venv .venv
uv pip install --python .venv/bin/python -r daemon/requirements.txt
mkdir -p ~/.config/systemd/user
ln -s "$PWD/daemon/agent-status-light.service" ~/.config/systemd/user/agent-status-light.service
systemctl --user daemon-reload
systemctl --user enable --now agent-status-light.service
ln -s "$PWD/hermes/agent-status-light" "${HERMES_HOME:-$HOME/.hermes}/plugins/agent-status-light"
hermes plugins enable agent-status-light
```

The unit uses `/dev/ttyACM0`. Change the unit's `--port` value if the board uses a different device path. The service user needs read and write access to that port. A temporary Linux grant is `sudo setfacl -m "u:$(id -un):rw" /dev/ttyACM0`. This grant expires when you unplug the board.

The plugin applies to the Hermes profile where you enable it. It tracks sessions from their next open or turn. Run `curl -fsS http://127.0.0.1:7788/hermes` to inspect the desired rows and the rows sent over USB.

Run `python3 -m unittest discover -s tests -v` for the host tests. Install a host C compiler or set `CC` to include the LCD transfer tests.

## Build and flash

```
cd ~/esp/esp-idf-v5.5 && . ./export.sh
cd ~/projects/agent-tower-light/firmware
idf.py set-target esp32c6 && idf.py build
idf.py -p /dev/ttyACM0 flash monitor   # confirm the port with idf.py list-ports
```

## Hardware notes

- Board: Waveshare ESP32-C6-LCD-1.47 (ESP32-C6, 802.15.4 radio on-chip). The board has no USB-UART bridge. The default console is the native USB Serial/JTAG port, and it is the primary console (`CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG=y` and `CONFIG_ESP_CONSOLE_SECONDARY_NONE=y` in `sdkconfig.defaults`). Use that port for the console and the serial protocol.
- Bulb (ordered 2026-11-17, Amazon): ngnsky Zigbee E12 candle RGB+CCT, 2000-6500 K, ASIN B0DFTPG362, $18.99. Unbranded and unverified against this firmware: it must expose On/Off + Level + ColorControl on the bound endpoint for `SCAN` to take it. If hue/sat alerts do not land, the bulb likely splits color into a second endpoint — it is returnable until 2027-01-31, so test on arrival. Fallback: innr A19 RGB (Zigbee 3.0), confirmed-compatible class. IKEA bulbs must be old TRÅDFRI (Zigbee), not the 2025+ Matter-over-Thread line.
- Pair (any bulb): power-cycle the bulb 5x until it blinks, then it joins the open network; firmware binds it automatically.
- Board (ordered 2026-11-17, Amazon): Waveshare ESP32-C6-LCD-1.47, ASIN B0DKHXD9MV, $19.19.
- LCD pins (this board, from the Waveshare schematic): SCLK=7 MOSI=6 CS=14 DC=15 RST=21 backlight=22. If it comes up mirrored or color-inverted, change `esp_lcd_panel_mirror()` or `esp_lcd_panel_invert_color()` in `display_init()`. The panel uses `esp_lcd_panel_set_gap()` (34 columns) to set the visible window.
