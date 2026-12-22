#!/bin/sh
set -eu
cd "$(dirname "$0")"

command -v sdcc >/dev/null 2>&1 || { echo "sdcc not found (brew install sdcc)" >&2; exit 1; }
command -v packihx >/dev/null 2>&1 || { echo "packihx not found (brew install sdcc)" >&2; exit 1; }

mkdir -p build

CFLAGS="-mmcs51 --model-large --std-sdcc11 -DF_CPU=16000000UL -Iusb"

sdcc $CFLAGS -c tower.c -o build/tower.rel
sdcc $CFLAGS -c usb/usb_cdc.c -o build/usb_cdc.rel
sdcc $CFLAGS -c usb/usb_descr.c -o build/usb_descr.rel
sdcc $CFLAGS -c usb/usb_handler.c -o build/usb_handler.rel

sdcc -mmcs51 --model-large \
  --iram-size 256 --xram-loc 0x100 --xram-size 0x300 --code-size 0x3800 \
  build/tower.rel build/usb_cdc.rel build/usb_descr.rel build/usb_handler.rel \
  -o build/tower.ihx

packihx build/tower.ihx > build/tower.hex

python3 - <<'PY'
from pathlib import Path

BOOTLOADER_LIMIT = 0x3800
CLOCK_16MHZ_OPCODES = bytes([0x43, 0xB9, 0x05])
PRODUCT_UTF16 = "Agent Tower Light".encode("utf-16le")
PING_REPLY = b"OK P v3"

lines = [
    ln.strip()
    for ln in Path("build/tower.hex").read_text().splitlines()
    if ln.strip().startswith(":")
]

def parse_record(line: str) -> tuple[int, int, bytes]:
    count = int(line[1:3], 16)
    addr = int(line[3:7], 16)
    rtype = int(line[7:9], 16)
    body = bytes.fromhex(line[1 : 9 + 2 * count])
    checksum = int(line[9 + 2 * count : 11 + 2 * count], 16)
    assert ((sum(body) + checksum) & 0xFF) == 0, f"bad checksum: {line}"
    return rtype, addr, body[4:]

records = [parse_record(ln) for ln in lines]
data_records = [(addr, data) for rtype, addr, data in records if rtype == 0]
assert any(rtype == 1 for rtype, _, _ in records), "missing EOF record"
assert all(rtype in (0, 1) for rtype, _, _ in records), "unexpected record type"

end_addr = max(addr + len(data) for addr, data in data_records)
assert end_addr <= BOOTLOADER_LIMIT, f"overflows 0x3800: 0x{end_addr:x}"

mem = bytearray(b"\xff" * end_addr)
list(map(lambda rec: mem.__setitem__(slice(rec[0], rec[0] + len(rec[1])), rec[1]), data_records))

assert CLOCK_16MHZ_OPCODES in mem, "16 MHz CLOCK_CFG pattern not found"
assert PRODUCT_UTF16 in mem, "USB product string missing"
assert PING_REPLY in mem, "Ping reply string missing"

Path("build/tower.bin").write_bytes(mem)
print(f"Built build/tower.bin ({len(mem)} bytes, max {BOOTLOADER_LIMIT}, 16 MHz + USB strings verified)")
PY
