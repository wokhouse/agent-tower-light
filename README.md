# agent-status-light

Zigbee status light for agent state. No cloud.

- ESP32-C6 (Waveshare ESP32-C6-LCD-1.47) = Zigbee coordinator, USB serial in.
- RGB bulb (innr) on the coordinator's network. The C6 sends ZCL On/Level/Color commands.
- `daemon/statusd.py` runs on the work machine. It holds the serial port and turns
  agent state into one-line commands.

## Protocol (serial, 115200, one command per line)

| Command    | Bulb behavior          |
|------------|------------------------|
| `RUN`      | cyan, steady           |
| `DONE`     | green, steady          |
| `ATTN`     | amber, slow pulse      |
| `IDLE`     | off                    |
| `PING`     | firmware replies `OK <fw-version>` |

The firmware applies the last command at once. On power-up it blinks white,
then restores IDLE. The bulb state is re-sent after any Zigbee reconnect.

## Layout

- `firmware/` — ESP-IDF (v5.5, target esp32c6) + esp-zigbee-sdk coordinator. Pass 1: bulb only. Pass 2: LVGL status screen on the 1.47" LCD.
- `daemon/` — Python 3, pyserial. `statusd set RUN` posts state and exits; the daemon holds the port and forwards.

## Hardware notes

- Board: Waveshare ESP32-C6-LCD-1.47 (ESP32-C6FH8, 802.15.4 radio on-board).
- Bulb: innr A19 RGB (Zigbee 3.0). Pair by power-cycling the bulb 5x until it blinks, then open the network on the coordinator.
