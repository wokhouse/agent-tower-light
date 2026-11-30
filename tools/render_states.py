#!/usr/bin/env python3
"""Render LCD tower previews with the firmware's geometry, colors, and font.

Usage: python3 tools/render_states.py [outdir]
"""
import re
import struct
import sys
import zlib
from pathlib import Path


FIRMWARE = Path(__file__).resolve().parents[1] / "firmware" / "main"
LAYOUT = (FIRMWARE / "display.c").read_text()
SCALE = 4


def dimension(name):
    match = re.search(rf"^#define TOWER_{name} (\d+)$", LAYOUT, re.MULTILINE)
    assert match, name
    return int(match[1])


def expand_rgb565(r, g, b):
    return ((r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2))


def color(name):
    match = re.search(rf"^#define TOWER_{name} RGB565\((\d+), (\d+), (\d+)\)$", LAYOUT, re.MULTILINE)
    assert match, name
    r, g, b = [int(value) for value in match.groups()]
    return expand_rgb565(r >> 3, g >> 2, b >> 3)


W, H = dimension("W"), dimension("H")
MARGIN, GAP = dimension("MARGIN"), dimension("GAP")
BAND_H, COUNT_SCALE = dimension("BAND_H"), dimension("COUNT_SCALE")
LENS_EDGE_PCT = dimension("LENS_EDGE_PCT")
BG = color("BG")
ACTIVE = tuple(color(name) for name in ("RED", "GREEN", "BLUE"))
DIM = (color("OFF"),) * len(ACTIVE)
corners = re.search(r"corner_inset\[\] = \{([^}]+)\}", LAYOUT)
assert corners
CORNER_INSET = tuple(int(n) for n in corners[1].split(","))


def lens_row(rgb):
    width = W - 2 * MARGIN
    span = 100 * width**2
    channels = (rgb[0] >> 3, rgb[1] >> 2, rgb[2] >> 3)
    row = []
    for x in range(width):
        level = span - (100 - LENS_EDGE_PCT) * (2 * x + 1 - width)**2
        row.append(expand_rgb565(*[(value * level + span // 2) // span for value in channels]))
    return row


def load_font():
    text = (FIRMWARE / "font5x7.h").read_text()
    font = [tuple(int(v, 0) for v in re.findall(r"0[xX][0-9a-fA-F]+|\d+", row))
            for row in re.findall(r"\{([^{}]*)\}", text)]
    assert len(font) == 95 and all(len(glyph) == 5 for glyph in font)
    return font


class Screen:
    def __init__(self):
        self.fb = [[BG] * W for _ in range(H)]
        self.font = load_font()
        self.counts = (0, 0, 0)

    def tower(self, states):
        states = list(states)
        self.counts = (states.count("attn") + states.count("err"), states.count("done"), states.count("run"))
        for band, count in enumerate(self.counts):
            self._draw_band(band, count)

    def _draw_band(self, band, count):
        start = MARGIN + band * (BAND_H + GAP)
        base = ACTIVE[band] if count else DIM[band]
        r, g, b = base
        fill = lens_row(base) if count else [base] * (W - 2 * MARGIN)
        ink = expand_rgb565(((r >> 3) + 2) // 5, ((g >> 2) + 2) // 5, ((b >> 3) + 2) // 5) if count else BG
        label = str(count)
        text_w = (len(label) * 6 - 1) * COUNT_SCALE
        text_x = (W - text_w) // 2
        text_start = (BAND_H - 7 * COUNT_SCALE) // 2
        for y in range(BAND_H):
            edge = min(y, BAND_H - 1 - y)
            corner = CORNER_INSET[edge] if edge < len(CORNER_INSET) else 0
            inset = MARGIN + corner
            row = self.fb[start + y]
            row[inset:W - inset] = fill[corner:len(fill) - corner]
            dy = y - text_start
            if not 0 <= dy < 7 * COUNT_SCALE:
                continue
            mask = 1 << (dy // COUNT_SCALE)
            for i, digit in enumerate(label):
                for column, bits in enumerate(self.font[ord(digit) - 32]):
                    if bits & mask:
                        x = text_x + (6 * i + column) * COUNT_SCALE
                        row[x:x + COUNT_SCALE] = [ink] * COUNT_SCALE

    def png(self):
        raw = bytearray()
        for row in self.fb:
            scanline = b"\x00" + b"".join(bytes(rgb) * SCALE for rgb in row)
            raw.extend(scanline * SCALE)

        def chunk(tag, body):
            return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body))

        return (b"\x89PNG\r\n\x1a\n"
                + chunk(b"IHDR", struct.pack(">IIBBBBB", W * SCALE, H * SCALE, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 9))
                + chunk(b"IEND", b""))


def main():
    outdir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(".")
    outdir.mkdir(parents=True, exist_ok=True)
    for name, states in (
        ("tower_active", ["attn", "err", "done", "run", "run", "run"]),
        ("tower_idle", []),
    ):
        screen = Screen()
        screen.tower(states)
        path = outdir / f"{name}.png"
        path.write_bytes(screen.png())
        print(path)


if __name__ == "__main__":
    main()
