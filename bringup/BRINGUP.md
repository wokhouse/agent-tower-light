# Five-board pilot: electrical release gate

Bare PCB: GO on electrical intent for the identified inline-credit files. No electrical change to the copper is necessary for this pilot. This decision does not approve the fabrication process.

Five assemblies without an application: conditional GO. Specify genuine CH552G parts with the normal WCH flash loader intact and its default D+ boot option. No factory application programming is necessary.

Do not treat a fully erased chip as equivalent to a factory part. Obtain the assembly and process sign-offs separately before payment. Start with one board on the bench.

Stop the lot on its first unexplained failure.

Unattended operation, distribution, or USB compliance: NO-GO. The pilot image removes the known CPU clock conflict. It does not qualify a board, a USB identity, or an enclosure.

Hardware tests run: NONE. No board connection, flash, supplier contact, upload, or order took place.

## Prerequisites

Use the two application formats in this kit only for local bench work. They contain the same 5,859 bytes at 0x0000–0x16E2. Select one format, not both.

Use firmware/USB-DATA-126-SOUND.hex for a CH552-compatible Intel HEX loader. Use pilot-16MHz.bin for a raw application writer at origin zero. Do not use either historical 24 MHz image, the ESP firmware, or the software ZIP as a flash file.

From the extracted kit, verify the manifest and the image before any connection:

```sh
sha256sum -c SHA256SUMS
python3 -B firmware/check_hex.py firmware/USB-DATA-126-SOUND.hex pilot-16MHz.bin
```

Use a protected, current-monitored 5 V USB data source, a known data cable, and an insulating bench surface. Use a scope for startup current, rail dips, and data pulses. A USB meter alone cannot resolve them.

Use a differential probe or two matched channels for voltage across BZ1. Connect probe ground only to board ground. Keep the service that owns the serial port disconnected.

Connect only one prototype. The application has no unique board serial number.

## Supervised acceptance — not yet performed

1. With power absent, inspect J1 shell joints, solder bridges, pin 1, pixel corners, and Q1 orientation. Check the BZ1 side outlet against the open vent. Check VBUS to ground for a persistent short. Check each CC contact for its own nominal 5.1 kΩ return. Check that S1 adds the 1.5 kΩ D+ to V33 branch only on press. Allow for semiconductor paths in circuit. Stop for any short, damaged pad, reversed part, or ambiguous orientation.

2. Prepare the CH552 ISP tool before cold attach. Select application-only programming and verification. Preserve the loader from 0x3800 and all boot options. Disconnect power until VBUS and V33 discharge. Hold S1 while you attach J1 to the 5 V data host. Release S1 when the WCH loader appears. Check its chip identity before any write. If it times out, remove power before retry. A blank application need not enumerate as a serial tower. Stop if the loader or its options cannot be confirmed. Do not erase the chip to diagnose it.

3. Only during authorized bench work, program the local application and require the tool's verify pass. Cold-start with S1 released. Check for a full-speed CDC serial port, FFFF:0126, and a 250 mA configuration request. Repeat released-key start and held-key loader detection in both plug orientations. Loader detection after an application write proves a distinct recovery path. S1 is not reset. Never apply external power to TP1, TP2, DIN, or VPIX. Do not add a strap. No physical flash command was tested here.

4. Measure U1.15 relative to U1.14, TP2 relative to ground, and D3.3 relative to D3.1. Check for a dark, quiet board before the host opens the port. Measure attach inrush separately from steady current. Stop above 100 mA steady before configuration or 250 mA after the host grants configuration. Stop for unstable enumeration, droop outside part limits, unexpected heat, odor, glow, or sound. At nominal 5 V, expect V33 near 3.3 V (WCH table: 3.14–3.40 V). Use the specified 5 V supply for flash, not a low-voltage test corner.

5. Open the port at 115200 8N1 with DTR asserted. Send one ASCII line at a time with LF. Expect no replies. Use the following frames in order. Check blue at D1, green at D2, and red at D3. Check that the first red pulse makes no sound. The later manual note must end without another command.

```
CLEAR
ROW T1 RUN
ROW T2 DONE
ROW T3 ATTN
PULSE RED
SOUND ON
TONE 4000 80
SOUND OFF
CLEAR
```

6. After the current checks pass, apply `PIX 1 FFFFFFFF`, `PIX 2 FFFFFFFF`, and `PIX 3 FFFFFFFF` as separate lines. Measure the coincident pixel load, far-end supply, and temperature. Repeat with one short tone. Measure the P3.1 drive, edge current through R7, and differential voltage across BZ1. Reject sustained DC across BZ1 or excursions outside ±12.5 V. Check for a quiet loader and reset. Stop for heat rise without a stable temperature, USB resets, corrupt colors, or an unexpected continuous tone.

7. Check DIN at the receiver with its local ground. Require zero/one high times of 0.25–0.40/0.65–1.00 µs. Require respective low times of at least 0.80/0.20 µs. Check bit time ≥1.20 µs, data low <20 µs, and latch low >200 µs. Check the first bit after rail enable and the byte boundaries. Check for back-feed with Q1 off. Close the port during a tone. Confirm that the rail turns off and sound stops. Check bus reset, suspend, wake, and reconnect. Require total suspend current ≤2.5 mA in the applicable suspend window. Require no stale tone on wake or reconnect.

Record the board ID, cable, source, voltages, current traces, temperature, loader version, image hash, and result per unit. Repeat the acceptance checks on all five. Quarantine any failure.

Before wider use, qualify the 4.40 V preconfiguration reference corner and the configured voltage range. Check cable loss, enclosure temperature, USB signal quality, and ESD. Use an authorized USB identity before distribution.

See EVIDENCE.md for the sources and the limits of the calculations.
