# Electrical and firmware evidence

## Which board and which application?

`audit_inputs.py` compared the assembly files inside both outer ZIPs, their loose pilot copies, both copper layers, and both drill programs. Each electrical member matched byte for byte. `logs/inputs.log` gives SHA-256 for each.

The pilot inner Gerber ZIP starts `e5b9a054`. The frozen rounded outer ZIP starts `d24164b7`. The inline-credit outer ZIP starts `f338388b`.

No cosmetic inspection formed part of this gate.

`copper.py` used the numbered lands of the frozen rounded circuit and the actual inline-credit films. It removed holes from the copper and joined islands only at plated barrels. The graph matched 83 assigned lands on 17 nets plus 11 isolated lands: 94 lands, 28 groups, no open, short, or orphan.

The films covered all 89 routed paths. `logs/copper.log` lists every net, including the split switch feet. The minimum unrelated copper gaps were 0.168 mm front and 0.200 mm rear.

`../pre-send-cold-review/RESULT.md:19–43` concerns a different, 13.5 × 126 mm, 20-part light without sound. The selected board is 16 × 134.6 mm with 25 top parts. Do not reuse its 84-land graph, 142 mA subtotal, 0.175 mm locator gap, or old stencil counts as new measurements.

The actual front locator gaps here are 0.20989 and 0.20500 mm. These are nominal, not tolerance guarantees. The 5 V power, clock, identity, boot, and process cautions still matter.

See `../sound-16-rounded-review/REVIEW.md:60–76` for the shell, rail, placement, and vent holds. Confirm the actual LED reel process, shell solder fill, switch joints, and Murata no-wash handling. Factory acceptance is outside this gate.

The inline-credit archive has no firmware. The frozen rounded image implements `CHIRP` and `MUTE`. Its `PULSE` commands change only the lights.

Its source rebuild matched `869934889b40bedf6f22a07de530285a6ea8b2af103bebcbf380df2850c5d811`. Its host USB test passed. The separate full sound image implements `SOUND ON/OFF`, `TONE`, and alert priority.

Its source rebuild matched `a67903a4dbdefcaaae43447ea917ae4ed68c1817651862f46d58fab28a0074d0`. The sound software ZIP and the nine corresponding files from the actual host worktree matched. Host HEAD alone does not identify that worktree.

See `logs/inputs.log` for exact hashes.

## Low-voltage defect and local correction

Both original linked programs select clock code 6 before USB initialization. The rounded listing has `43 B9 06` at 0x01EC and the USB call at 0x01FD. The full sound listing has them at 0x0390 and 0x03A4.

The old review's 0x017E is not either sound image. J1 supplies U1.15 directly. WCH CH552DS1 §18.4 permits 24 MHz at ≥4.4 V, but only 16 MHz from 3.3 V to below 4.4 V.

See `../boot-key/evidence/WCH.txt:4139–4153`. USB 2.0 §7.2.1.4 requires configuration information at the 4.40 V reference point. Even small positive connector and return losses consume the entire margin.

This is a design conflict, not an observed crash.

The local copy of the full application selects code 5 at 0x0386 before its USB call at 0x0397. The USB peripheral retains its independent 48 MHz clock. WCH requires at least 6 MHz system clock for full-speed USB (`WCH.txt:1579–1604`).

The direct-supply circuit still has a 3.7–5.5 V operating range, not a 3.3 V release rating. The new clock does not change the ISP supply requirement.

All three timers use 16 MHz divided by four. Timer 0 counts 40,000 per 10 ms tick. Timer 1 counts 4,000 for rail startup and 1,200 for the frame latch.

Timer 2 counts a partial interval then 64,000 per 16 ms until expiry. The main loop must service that flag within each full interval. PWM2 uses a 62,500 Hz divider base with 50% duty.

The 96-bit GRBW loop now uses 3/5/7 NOPs. The prior instruction model gives 5/12 clocks high (0.3125/0.750 µs nominal). The linked-byte check pins the pulse loop and both branches.

These are instruction estimates, not oscilloscope results.

SDCC 4.2.0 for MCS-51 produced 5,859 application bytes and used 164 external RAM bytes above the USB buffers. Two builds produced the same HEX. The parser checked the HEX checksums, descriptors, address range, and output bytes against the raw BIN.

There are no option or boot-region records. `firmware/build.sh` pins the compiler packages. `firmware/usb/LICENSE` retains the upstream license.

The USB source origin is `../firmware/FW.md:105–109`. The full software input hash is in `logs/inputs.log`.

`logs/target.log` covers all integer note requests from 400–5000 Hz and 10–1000 ms, boundaries, reset, DTR, and suspend. `logs/host.log` records 36 passing host tests. `logs/pty.log` records 14 real serial frames from the plugin and private daemon through a pseudo-terminal.

The compiled target parser gave red divider 16, green 31, and zero after mute. Both pulse frames reached level 63. Reconnect restored state without a note.

The CDC descriptors still request 250 mA with FFFF:0126. These tests do not enumerate a USB device or measure an output pin.

## Power, copper, and protection

Both D+ contacts reach U1.12. Both D− contacts reach U1.13. U2 is the USBLC6-2SC6 shunt array with VBUS and ground references, not a fuse or a current limiter.

CC1 and CC2 each have their own 5.1 kΩ sink resistor. No USB PD contract supplies extra current. C1 and C3 put nominal 4.8 µF directly on VBUS.

C2 bypasses V33 separately. Three switched 100 nF capacitors and the pixel electronics add a second load step. Neither capacitance sums nor the USB descriptor prove acceptable inrush.

AO3401A Q1 has source on VBUS and drain on VPIX. R4 pulls its gate to source. P1.4 sinks the gate only for a configured, open, nonblack display.

There is no controlled slew, reverse-power protection from VPIX, or active discharge. R1 (470 Ω) is in series with DIN. R5 (680 Ω) pulls down the MCU side.

It is not a divider across the pixel input. D1–D3 are C5181320 SKC6812RGBW-BW with individual bypasses. Firmware limits each channel to 63/255, including manual pixel frames.

OPSCO B/1 §§9–13 gives typical currents, not maxima (`../review/OPSCO.txt:412–451`). Three pixels model at 30.89 mA average at the cap and 122.37 mA if PWM phases coincide. At 5.25 V, adding 11 mA MCU allowance, R4, R5 and both high-state sound resistor paths gives about 148.77 mA.

This intentionally sums different peaks. It omits tolerances in the active devices, USB load and inrush. Do not use it as a protective trip limit.

At 5.50 V and −1% resistance, the ideal R5 high load is 8.17 mA. WCH's 8 mA source and 12 mA sink figures specify output voltage at 5 V and 25 °C. They are not absolute maximum ratings.

Measure the logic levels under load.

The native sound instructions describe a simple series drive. The copper instead connects U1.7 (P3.1, alternate PWM2) through R7 (1.5 kΩ) and C7 (100 nF) to Murata PKLCS1212E4001-R1. R8 (10 kΩ) shunts BZ1.

R9 (1.5 kΩ) shunts the MCU pin. C7 blocks steady DC. R8 discharges the sounder.

R9 biases reset low but also loads a high output. At 5.50 V with −1% resistors, the full-step model gives 7.41 mA source and 3.70 mA sink. It does not bound mechanical shock or prove silence in the loader.

Murata JGB40-1584B §12 specifies series protection and no sustained DC. Its ±12.5 V peak limit and test sound level are not measured board performance. See `../sound-board/murata.pdf` and `../sound-review/REVIEW.md:55–69`.

The actual 0.48 mm VPIX routes total 122.109 mm. The 0.36 mm ground routes total 166.502 mm, including branches. `audit_inputs.py` also counts the narrower ground stubs.

Charging every listed supply and ground segment with 122.37 mA overstates their simultaneous trace loss. At room temperature, the model gives 46.0 mV and 5.63 mW with 35 µm copper. With 18 µm copper it gives 89.4 mV and 10.94 mW.

This is not an end-to-end bound. The model omits connector, cable, vias, temperature, and switching transients. AO3401A's 60 mΩ test value adds about 7.34 mV at this load (`../order-review/electrical/sheets/aos.pdf`, VGS = −4.5 V).

Measure far-end voltage and enclosure temperature before unattended operation.

## Recovery history

`../firmware/FW.md:91–101` originally called for a temporary 10 kΩ fixture. `../final-check/CHECK.md:71` used a temporary 1.5 kΩ resistor. The fitted S1 and R6 supersede both.

The films put R6.1 on D+, R6.2 on S1.1/3, and S1.2/4 on U1.16 (V33). The normally open key supplies a V33 pull-up only during cold entry. No external fixture or permanent D+ pull-up is necessary.

See `../boot-key/BOOT.md` and WCH MCU-DL V3.1 §§4–4.4, CH552 `P36-VCC`. That notation specifies a logic high, not 5 V on D+.

The WCH loader occupies flash, not immutable ROM. An absent loader, disabled boot start, or alternate active-low P1.5 option defeats this recovery procedure. P1.5 is the pixel output with a 680 Ω pull-down.

The application neither installs the loader nor proves an individual part's options. Require the factory-default part and preserve its options on local writes. Confirm recovery again after the application runs.

No test here established the condition of any physical chip.
