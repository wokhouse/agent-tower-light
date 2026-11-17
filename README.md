# agent-status-light

Zigbee status light for agent state. No cloud.

- ESP32-C6 (Waveshare ESP32-C6-LCD-1.47) = Zigbee coordinator + RGB bulb controller, USB serial in.
- RGB bulb (innr) joins the coordinator's own network. The C6 sends ZCL On/Level/Color commands.
- `daemon/statusd.py` runs on the work machine. It serves `GET /RUN` on localhost and forwards one line to the C6.

## Protocol (HTTP to the daemon, or one serial line per command at 115200)

| Command        | Bulb behavior                                                                        |
|----------------|--------------------------------------------------------------------------------------|
| `CT <mired>`   | Set the white baseline color temperature (140-600; default 370 = 2700 K)              |
| `LVL <0-254>`  | Set the white baseline brightness (default 200, ~78%)                                 |
| `WHITE`        | Re-apply the white baseline immediately                                               |
| `RUN` / `DONE` | Bulb holds the white baseline; screen shows RUNNING / DONE                            |
| `ATTN`         | Bulb flashes red for 1 second, returns to white; screen shows NEEDS YOU in red        |
| `IDLE`         | Off                                                                                  |
| `PAIR`         | open the Zigbee network for joining (180 s)                                           |
| `SCAN`         | re-run bulb discovery + binding                                                       |

The firmware is a Zigbee coordinator: it forms a network, opens it for joining,
finds the first device with On/Off + Level + ColorControl clusters, binds those
clusters, and re-sends the current state when a bind lands. Discovery retries
every 5 s while no bulb is bound. The daemon re-sends the last state after a
serial reconnect.

## Layout

- `firmware/` — ESP-IDF v5.5, target esp32c6, `espressif/esp-zigbee-lib` from the component registry. Pass 1: bulb only. Pass 2: status screen on the 1.47" LCD (ST7789 via the built-in `esp_lcd` driver, 1 bpp framebuffer + built-in 5x7 font — no LVGL, redraws only on state changes). Both build clean.
- `daemon/` — Python 3. `python3 daemon/statusd.py --port /dev/ttyACM0`, then `curl localhost:7788/RUN`. `--dry-run` logs without a device. Needs `pyserial` for real use.

## Build and flash

```
cd ~/esp/esp-idf-v5.5 && . ./export.sh
cd ~/projects/agent-status-light/firmware
idf.py set-target esp32c6 && idf.py build
idf.py -p /dev/ttyACM0 flash monitor   # port may be /dev/ttyUSB0; watch idf.py list-ports
```

## Hardware notes

- Board: Waveshare ESP32-C6-LCD-1.47 (ESP32-C6, 802.15.4 radio on-chip). The console (and the serial protocol) uses the board's USB-serial path; if you see no console output, set `CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG=y` instead.
- Bulb: innr A19 RGB (Zigbee 3.0). Pair: power-cycle the bulb 5x until it blinks, then it joins the open network; firmware binds it automatically. IKEA bulbs must be old TRÅDFRI (Zigbee), not the 2025+ Matter-over-Thread line.
- LCD pins (this board, from the Waveshare schematic): SCLK=7 MOSI=6 CS=14 DC=15 RST=21 backlight=22. The screen shows the state name, and a footer with bulb-link and join-window status. If it comes up mirrored or color-inverted Thursday, the knobs are the `esp_lcd_panel_swap_xy`/`mirror`/`invert_color` calls in `display_init()`.
