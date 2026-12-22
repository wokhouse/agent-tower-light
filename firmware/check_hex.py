"""Check the linked image, not the descriptor source."""
import sys
from pathlib import Path

mem = {}
eof = False
for line in Path(sys.argv[1]).read_text().splitlines():
    b = bytes.fromhex(line[1:])
    assert line.startswith(':') and len(b) == b[0]+5 and not sum(b)%256 and not eof
    addr = int.from_bytes(b[1:3], 'big')
    if b[3] == 1:
        assert b[0] == addr == 0
        eof = True
    else:
        assert b[3] == 0
        for i, v in enumerate(b[4:-1],addr):
            assert i not in mem and i < 0x3800
            mem[i] = v
assert eof and mem[0] == 0x02
image = bytes(mem.get(i,255) for i in range(max(mem)+1))
assert bytes.fromhex('12 01 00 02 ef 02 01 08 ff ff 26 01') in image
start = image.index(bytes.fromhex('09 02 4b 00 02 01 00 80 7d'))
d = image[start:start+75]
assert d[9:17] == bytes.fromhex('08 0b 00 02 02 02 01 04')
assert d[-14:] == bytes.fromhex('07 05 02 02 40 00 00 07 05 82 02 40 00 00')
# Verify actual pulse instructions and loop counts after assembly.
wave = (bytes.fromhex('7d 0c e0 a3 7e 08 33 d2 95') + bytes(3) + bytes.fromhex('92 95')
        + bytes(5) + bytes.fromhex('c2 95') + bytes(7) + bytes.fromhex('de e8 dd e2'))
assert image.count(wave) == 1
assert image.count(bytes.fromhex('53 b9 f8 43 b9 05'))==1
assert bytes.fromhex('43 b9 06') not in image
assert image[0x383:0x389]==bytes.fromhex('53 b9 f8 43 b9 05') and image[0x397:0x39a]==bytes.fromhex('12 0e 2b')
if len(sys.argv)>2:
    assert Path(sys.argv[2]).read_bytes()==image
    print('Binary matches every application byte at origin zero.')
for op in ('43 c6 08', '75 9b 80', '75 9d 08', '75 9d 02', '75 ca 00 75 cb 06'):
    assert bytes.fromhex(op) in image, op
for name in ['Prototype', 'USB-DATA-126', 'Tower']:
    assert bytes([2*len(name)+2, 3]) + name.encode('utf-16-le') in image
print(f'{len(mem)} programmed bytes. USB 2.0, CDC ACM, 250 mA, endpoint pair and boot boundary passed.')
