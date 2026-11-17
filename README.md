# agent-status-light

Zigbee status light for agent state. No cloud.

- ESP32-C6 (Waveshare ESP32-C6-LCD-1.47) = Zigbee coordinator + bulb controller, USB serial in.
- RGB bulb (innr) joins the coordinator's own network. The C6 sends ZCL On/Level/Color commands.
- `daemon/statusd.py` runs on the work machine. It serves `GET` commands on localhost and forwards one line to the C6.

## Look

- The bulb holds a white baseline (warm white at a set brightness) whenever any agent session is active.
- `ATTN` flashes the bulb in the alert color (default: red) for the hold time (default: 1 s), then returns to white. Both are tunable live with `ALERT`.
- Any session in error: the bulb holds the alert color solid until that row changes.
- No sessions: bulb off.
- The 1.47" LCD shows one line per agent session in a large 2x font, sorted
  by urgency: `x` error and `!` needs you at the top, `>` working in the
  middle, `+` finished (newest first) and `.` idle at the bottom.
- Rows are colour-coded by state: **white** = idle/finished, **blue** = running,
  **green** = needs attention, **red** = error.
- Live markers animate: the running row's marker spins (`| / - \`), the
  needs-you marker blinks (0.6 s on/off). A 300 ms firmware timer redraws
  only the 12x14 px marker cells, so the rest of the screen never repaints.
- Header row (top-left, small font): all-session tokens for the last 24 h and
  the current tokens/s, e.g. `24h 1.4M tok  41 t/s`. The daemon computes both
  from per-session `TOK` reports and refreshes every 30 s.
- A lightbulb icon sits in the screen's top-right corner: solid when the bulb is linked; crossed out and blinking while the network is pairing (until the bulb joins).

## Protocol (HTTP to the daemon, or one serial line per command at 115200)

| Command             | Effect                                                                                |
|---------------------|---------------------------------------------------------------------------------------|
| `NEW <id> <title>`  | Add or update a session row (title up to 32 chars; non-ASCII may not render)            |
| `RUN <id>`          | Mark running; bulb holds the white baseline                                             |
| `DONE <id>`         | Mark finished; row sinks below the working rows (newest first within done)              |
| `ATTN <id>`         | Mark needs-you (green row); bulb flashes the alert color (default red) for the hold time, returns to white |
| `ERR <id>`          | Mark error (red row); bulb holds the alert color solid while any error row is live     |
| `TOK <id> <cum>`    | Report a session's cumulative token count. The daemon tracks history, derives the 24 h all-session total and a sliding 2-minute tokens/s rate, and pushes `USAGE <tok24h> <rate_x10>` to the firmware |
| `DROP <id>`         | Remove a row                                                                            |
| `CLEAR` / `IDLE`    | Remove all rows; bulb off                                                              |
| `CT <mired>`        | White baseline color temperature (140-600; default 370 = 2700 K)                        |
| `LVL <0-254>`       | White baseline brightness (default 200, ~78%)                                           |
| `ALERT <hue> <sat> <ms>` | Alert color and hold time: hue/sat 0-254, hold 100-60000 ms. An accepted `ALERT` repaints the bulb at once (an error hold included). Hue cheat sheet: 0 red, 21 orange, 85 green, 170 blue, 210 purple |
| `WHITE`             | Re-apply the white baseline immediately                                                 |
| `PAIR`              | Open the Zigbee network for joining (180 s)                                             |
| `SCAN`              | Re-run bulb discovery + binding                                                         |

`CT`, `LVL`, and `ALERT` are stored in the ESP's NVS (namespace `asl`). Your settings
come back after a reboot or a reflash; erasing the flash (`idf.py erase-flash`) restores
the defaults. Values outside the documented ranges are rejected: the daemon answers a
usage error over HTTP, and a raw serial line gets a firmware warning and changes nothing.

A bare `RUN`/`DONE`/`ATTN` (no id) acts on the legacy session id `MAIN` (ids are
upper-cased). The firmware keeps up to 12 sessions. The daemon replays recent
commands after a serial reconnect, so a firmware reboot is undone automatically.

The firmware is a Zigbee coordinator: it forms a network, opens it for joining,
finds the first device with On/Off + Level + ColorControl clusters, binds those
clusters, and re-applies the current state when a bind lands. Discovery retries
every 5 s while no bulb is bound.

## Layout

- `firmware/` — ESP-IDF v5.5, target esp32c6, `espressif/esp-zigbee-lib` from the component registry. The LCD uses the built-in `esp_lcd` ST7789 driver with a 1 bpp framebuffer and the built-in 5x7 font (no LVGL). Repaints happen only on state changes; the blinking icon redraws only its own 17x15 region.
- `daemon/` — Python 3. `python3 daemon/statusd.py --port /dev/ttyACM0`, then `curl localhost:7788/NEW/dfs1/paper%20trading`. `--dry-run` logs without a device. Needs `pyserial` for real use.
- `tools/` — `render_states.py` draws pixel-accurate mockups of the screen (same font and layout as `display.c`) without hardware.

## Build and flash

```
cd ~/esp/esp-idf-v5.5 && . ./export.sh
cd ~/projects/agent-status-light/firmware
idf.py set-target esp32c6 && idf.py build
idf.py -p /dev/ttyACM0 flash monitor   # port may be /dev/ttyUSB0; watch idf.py list-ports
```

## Hardware notes

- Board: Waveshare ESP32-C6-LCD-1.47 (ESP32-C6, 802.15.4 radio on-chip). The console (and the serial protocol) uses the board's USB-serial path; if you see no console output, set `CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG=y` instead.
- Bulb (ordered 2026-11-17, Amazon): ngnsky Zigbee E12 candle RGB+CCT, 2000-6500 K, ASIN B0DFTPG362, $18.99. Unbranded and unverified against this firmware: it must expose On/Off + Level + ColorControl on the bound endpoint for `SCAN` to take it. If hue/sat alerts do not land, the bulb likely splits color into a second endpoint — it is returnable until 2027-01-31, so test on arrival. Fallback: innr A19 RGB (Zigbee 3.0), confirmed-compatible class. IKEA bulbs must be old TRÅDFRI (Zigbee), not the 2025+ Matter-over-Thread line.
- Pair (any bulb): power-cycle the bulb 5x until it blinks, then it joins the open network; firmware binds it automatically.
- Board (ordered 2026-11-17, Amazon): Waveshare ESP32-C6-LCD-1.47, ASIN B0DKHXD9MV, $19.19.
- LCD pins (this board, from the Waveshare schematic): SCLK=7 MOSI=6 CS=14 DC=15 RST=21 backlight=22. If it comes up mirrored or color-inverted, the knobs are the `esp_lcd_panel_swap_xy`/`mirror`/`invert_color` calls in `display_init()`.
