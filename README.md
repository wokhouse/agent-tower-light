# Agent Tower Light

The status tower, in its ordered form: a 16.0 × 134.6 mm USB desk board with a
CH552G, three SKC6812RGBW status pixels, and a Murata PKLCS1212E4001-R1
piezo. Five boards were ordered from JLCPCB against the files in `pcb/`.
Earlier prototypes (the ESP32-C6 LCD desk tower, the host daemon, and the
Zigbee bulb path) are retired; they remain in this repository's git history.

## Layout

| Path | What it is |
| --- | --- |
| `pcb/` | The ordered design. `native/` is the tscircuit source, `factory/` holds the order inputs (Gerber ZIP, corrected BOM and CPL). `ORDER-NOTES.md` is the JLC order worksheet with the verified part codes. |
| `firmware/` | The CH552G firmware: 16 MHz release source, SDCC build, native tests, and the packed image. |
| `bringup/` | The five-board pilot release kit: the electrical gate decision, bench procedure, check scripts, and the alternate raw binary. |

Each sealed set verifies itself: `sha256sum -c SHA256SUMS` passes inside both
`pcb/` and `bringup/`.

## Build

From `firmware/`: `sh build.sh`. It pins SDCC 4.2.0 (fetches the .debs into
`.tools/` and verifies them), runs the host tests, and writes
`build/USB-DATA-126-SOUND.hex`. The committed image at
`firmware/USB-DATA-126-SOUND.hex` is byte-identical to a fresh build
(`fabe3259c477…5ef314dd9d`, 5859 programmed bytes).

## Flash

Use the WCH ISP loader; do not erase the chip. Hold S1 while attaching USB,
release it when the loader appears, and program only the application area.

```sh
pipx install wchisp
wchisp list
wchisp flash firmware/USB-DATA-126-SOUND.hex
wchisp go app
```

For a raw application writer at origin zero, use `bringup/pilot-16MHz.bin`;
it holds the same application bytes as the HEX. Do not use any historical
24 MHz image. `bringup/BRINGUP.md` is the full supervised bench procedure and
release gate.

## Serial interface

Open the USB CDC port with DTR held. One ASCII command per line, no replies:

```
ROW <slot> <IDLE|RUN|DONE|ATTN|ERR>   set a status slot
DROP <slot>                          remove a slot
CLEAR / IDLE                         clear the tower
PULSE RED / PULSE GREEN              one attention or completion pulse
SOUND ON / SOUND OFF                 allow or stop audio
TONE <hz> <ms>                       400–5000 Hz, 10–1000 ms
TONE STOP                            stop the note, keep permission
```

Red pulses 3900 Hz for 80 ms, green 2000 Hz for 140 ms; red outranks green.
Suspend, reset, and loss of DTR cancel the note and unread bytes.

## Limits

The USB identity `FFFF:0126` is a test allocation, not production. The pilot gate (`bringup/BRINGUP.md`) is GO for bench work only: unattended operation,
distribution, and USB compliance are NO-GO until measured, and no hardware
tests have been run yet. BRINGUP.md requires a protected, current-monitored
5 V USB data source on the bench.
