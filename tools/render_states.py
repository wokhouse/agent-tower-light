#!/usr/bin/env python3
"""Pixel-accurate mockups of the status screen for each state.

Ports display.c (320x172 landscape, 1-bit framebuffer, rgb565 palette) to
Python. Same glyph blit, same centering math, same footer. Output: one PNG
per state at 4x nearest-neighbour scale, plus an optional contact sheet.

Usage: python3 tools/render_states.py [outdir]
"""
import re
import struct
import sys
import zlib
from pathlib import Path

DISP_W, DISP_H = 320, 172
SCALE = 4  # upscale for readable PNGs

FONTSRC = Path(__file__).resolve().parent.parent / "firmware" / "main" / "font5x7.h"


def load_font():
    text = FONTSRC.read_text()
    rows = re.findall(r"\{([^{}]*)\}", text)
    font = []
    for row in rows:
        vals = [int(v, 0) for v in re.findall(r"0[xX][0-9a-fA-F]+|\d+", row)]
        if len(vals) == 5:
            font.append(vals)
    assert len(font) == 95, f"expected 95 glyphs, got {len(font)}"
    return font


def rgb565(r, g, b):
    return ((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3)


def to8(c16):
    r = (c16 >> 11) & 0x1F
    g = (c16 >> 5) & 0x3F
    b = c16 & 0x1F
    return (r * 255 // 31, g * 255 // 63, b * 255 // 31)


PALETTES = {
    "RUN":   (rgb565(0, 255, 255), rgb565(0, 20, 26),  "RUNNING"),
    "DONE":  (rgb565(0, 255, 120), rgb565(0, 18, 0),   "DONE"),
    "ATTN":  (rgb565(255, 60, 40), rgb565(30, 0, 0),   "NEEDS YOU"),
    "IDLE":  (rgb565(120, 120, 120), rgb565(0, 0, 0),  "IDLE"),
}


def render(state, bulb_linked=True, join_open=False):
    font = load_font()
    fg16, bg16, title = PALETTES[state]
    fg, bg = to8(fg16), to8(bg16)
    fb = [[False] * DISP_W for _ in range(DISP_H)]

    def fb_set(x, y, on):
        if 0 <= x < DISP_W and 0 <= y < DISP_H:
            fb[y][x] = on

    def blit_glyph(x, y, c, scale):
        if not (32 <= ord(c) <= 126):
            c = "?"
        glyph = font[ord(c) - 32]
        for col in range(5):
            for row in range(7):
                on = (glyph[col] >> row) & 1
                for sx in range(scale):
                    for sy in range(scale):
                        fb_set(x + col * scale + sx, y + row * scale + sy, bool(on))

    def draw_text(x, y, s, scale):
        cx = x
        for ch in s:
            for sy in range(7 * scale):
                for sx in range(6 * scale):
                    fb_set(cx + sx, y + sy, False)
            blit_glyph(cx, y, ch, scale)
            cx += 6 * scale
            if cx > DISP_W - 6 * scale:
                break

    def draw_centered(y, s, scale):
        w = len(s) * 6 * scale - scale
        draw_text((DISP_W - w) // 2, y, s, scale)

    draw_centered(10, title, 3)
    footer = f"bulb {'linked' if bulb_linked else 'none'}   join {'open' if join_open else 'closed'}"
    draw_text(8, DISP_H - 18, footer, 1)

    W, H = DISP_W * SCALE, DISP_H * SCALE
    rows = []
    for y in range(DISP_H):
        row = b"".join(bytes(fg if fb[y][x] else bg) * SCALE for x in range(DISP_W))
        rows.extend(b"\x00" + row for _ in range(SCALE))
    raw = b"".join(rows)

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 9))
    png += chunk(b"IEND", b"")
    return png


def main():
    outdir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(".")
    outdir.mkdir(parents=True, exist_ok=True)
    for state in ("IDLE", "RUN", "DONE", "ATTN"):
        p = outdir / f"screen_{state}.png"
        p.write_bytes(render(state))
        print(p)


if __name__ == "__main__":
    main()
