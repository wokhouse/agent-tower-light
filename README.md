# Agent Tower Light

A USB-C desk status tower for AI coding agents. The board uses a WCH CH552G microcontroller, three SKC6812RGBW LEDs, and a Murata PKLCS1212E4001-R1 piezo sounder (`pcb/`). Any agent, editor, or script can drive the board over its plain-text USB serial protocol. This repo ships a native Paseo plugin (`paseo-plugin/`) today, and contributions for other agents and platforms are welcome.

If you want to buy a PCB, email me at [hello@fungj.net](mailto:hello@fungj.net) (local pickup in San Francisco only, very ad hoc).

## How it works

The tower has three independent LED bands and a piezo sounder:

- **Blue (bottom)**: work is running.
- **Green (middle)**: work finished and needs review.
- **Red (top)**: an agent needs input or failed.
- **Piezo chimes**: plays a warm 4-note rising arpeggio (`C6 → E6 → G6 → C7`) on finished and an inquisitive 4-note motif (`E6 → G6 → F#6 → A6`) on blocked.

On every power-on, the tower runs a 0.6-second self-test across Blue, Green, Red, and all three pixels with a chime. It then enters **lamp mode** (soft white on all three dedicated white LEDs) until a host connects. If the host disconnects or goes silent for 8 seconds, the tower returns to lamp mode. That way it also doubles as a desk lamp on any USB power source.

## Build and flash firmware

Requires SDCC (`brew install sdcc`) and `libusb` (`brew install libusb`).

```sh
sh firmware/build.sh
```

The build writes `firmware/build/tower.bin` and verifies the 16 MHz clock configuration, USB descriptors, and the `0x3800` bootloader boundary.

To flash a blank board, hold `S1` while you plug in USB, release `S1`, and run:

```sh
DYLD_LIBRARY_PATH=/opt/homebrew/lib uvx chprog firmware/build/tower.bin
```

Once flashed, you can enter the WCH bootloader without holding `S1` by sending `BOOT\n` over the USB serial port.

## Serial protocol

The board enumerates as USB CDC ACM (`VID 0xFFFF`, `PID 0x0126`, product `Agent Tower Light`). Send newline-delimited ASCII commands at 115200 baud:

```text
P                  Reply with OK P v4 <enum> <mis> <fg> <host> [X1 [H5300] [V1] [Q1] [D1] [M1] [LED1]]
S <r> <g> <b> [1]  Set red, green, blue levels 0-128 on LED1; optional 1 reverses the end positions
O                  Turn off all pixels and stop audio
L [level]          Enter soft white lamp mode (level 1-63, default 24)
K                  Silent host keepalive (resets the 8 s lamp-mode timeout)
C F                Play the finished chime
C B                Play the blocked chime
T <hz> <ms>        Play a square wave (400-5000 Hz, 10-1000 ms)
BOOT               Detach USB and jump to the WCH ISP bootloader
```

For experimental `X1` chord playback, see the [USB player and protocol](tower-chimes-web/README.md).

## Integrations

### Paseo (`paseo-plugin/`)

Requires Paseo 0.21.5 or later on macOS.

```sh
cd paseo-plugin
npm install
paseo plugin install "$(pwd)"
```

The plugin mirrors live Paseo workspace states across local and remote gateway hosts (`running`/`waiting` → blue, `attention` → green until marked `done`, `needs_input`/`failed` → red). It adds a **Tower Light** status row to the Paseo sidebar footer and plays the finished and blocked chimes on transitions. The row's popover carries two hand controls: a **Piezo Sound** mute, and a **Desk Lamp** toggle that holds the soft-white lamp until you switch it off — the mirror stays paused while it is on, so you get no status lights (counts and chimes keep working). Configure lights, chimes, brightness, remote hosts, background workspaces, and hardware tests under **Settings → Agent Tower Light**.

Run checks for the plugin with:

```sh
cd paseo-plugin
npm run typecheck
npm test
```

### Other agents

Right now Paseo is the only built-in integration. Because the board accepts plain newline commands over USB serial, you can connect any other agent, CLI hook, or daemon. Pull requests for new integrations and Linux or Windows host transports are welcome.
