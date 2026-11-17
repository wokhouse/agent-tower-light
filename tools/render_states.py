#!/usr/bin/env python3
"""Pixel-accurate mockups of the status board (pass 4 design).

Ports display.c (320x172 landscape, 1-bit framebuffer, one line per agent
session, lightbulb glyph top-right) to Python. Same glyph blit, same icon,
same row layout. Output: PNGs at 4x nearest-neighbour scale.

Usage: python3 tools/render_states.py [outdir]
"""
import re
import struct
import sys
import zlib
from pathlib import Path

DISP_W, DISP_H = 320, 172
SCALE = 4

FONTSRC = Path(__file__).resolve().parent.parent / "firmware" / "main" / "font5x7.h"

# Copied verbatim from display.c; keep in sync.
BULB_GLYPH = [
    "..#####..",
    ".#.....#.",
    "#.......#",
    "#.......#",
    "#.......#",
    ".#.....#.",
    "..#####..",
    "...#.#...",
    "...###...",
    "....#....",
]
BULB_W, BULB_H = 9, 10
ICON_X, ICON_Y = DISP_W - BULB_W - 6, 3

FG = (235, 235, 235)  # rgb565(235,235,235) quantizes fine for a mockup
BG = (0, 0, 0)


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


class Screen:
    def __init__(self):
        self.font = load_font()
        self.fb = [[False] * DISP_W for _ in range(DISP_H)]

    def fb_set(self, x, y, on):
        if 0 <= x < DISP_W and 0 <= y < DISP_H:
            self.fb[y][x] = on

    def blit_glyph(self, x, y, c, scale):
        if not (32 <= ord(c) <= 126):
            c = "?"
        glyph = self.font[ord(c) - 32]
        for col in range(5):
            for row in range(7):
                on = (glyph[col] >> row) & 1
                for sx in range(scale):
                    for sy in range(scale):
                        self.fb_set(x + col * scale + sx, y + row * scale + sy, bool(on))

    def draw_text(self, x, y, s, scale):
        cx = x
        for ch in s:
            for sy in range(7 * scale):
                for sx in range(6 * scale):
                    self.fb_set(cx + sx, y + sy, False)
            self.blit_glyph(cx, y, ch, scale)
            cx += 6 * scale
            if cx > DISP_W - 6 * scale:
                break

    def draw_bulb(self, linked):
        for r in range(BULB_H):
            for c in range(BULB_W):
                if BULB_GLYPH[r][c] == "#":
                    self.fb_set(ICON_X + c, ICON_Y + r, True)
        if not linked:
            for i in range(-2, BULB_W + 2):
                px, py = ICON_X + i, ICON_Y + BULB_H + 1 - i
                self.fb_set(px, py, True)
                self.fb_set(px + 1, py, True)

    def board(self, rows, linked, icon_visible=True):
        if icon_visible:
            self.draw_bulb(linked)
        y = 18
        for marker, title in rows:
            if y + 7 >= DISP_H:
                break
            self.draw_text(6, y, f"{marker} {title}", 1)
            y += 9

    def png(self):
        W, H = DISP_W * SCALE, DISP_H * SCALE
        raw = []
        for y in range(DISP_H):
            row = b"".join(bytes(FG if self.fb[y][x] else BG) * SCALE for x in range(DISP_W))
            raw.extend(b"\x00" + row for _ in range(SCALE))
        raw = b"".join(raw)

        def chunk(tag, data):
            c = struct.pack(">I", len(data)) + tag + data
            return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

        return (b"\x89PNG\r\n\x1a\n"
                + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 9))
                + chunk(b"IEND", b""))


# Demo content; ordering mirrors the firmware sort: finished first (newest
# first), then needs-you, then running in arrival order.
SESSIONS = [
    ("+", "weekly slate scan"),
    ("+", "verify claim 61.27"),
    ("!", "approve the entry"),
    (">", "write release notes"),
    (">", "dfs-paper-trading-w1"),
]


def main():
    outdir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(".")
    outdir.mkdir(parents=True, exist_ok=True)

    s = Screen()
    s.board(SESSIONS, linked=True)
    p = outdir / "board_linked.png"
    p.write_bytes(s.png())
    print(p)

    s = Screen()
    s.board(SESSIONS, linked=False)
    p = outdir / "board_unlinked.png"
    p.write_bytes(s.png())
    print(p)

    s = Screen()
    s.board(SESSIONS, linked=False, icon_visible=False)  # blink-off frame
    p = outdir / "board_unlinked_blink_off.png"
    p.write_bytes(s.png())
    print(p)

    s = Screen()
    s.board([], linked=True)
    p = outdir / "board_empty.png"
    p.write_bytes(s.png())
    print(p)


if __name__ == "__main__":
    main()
