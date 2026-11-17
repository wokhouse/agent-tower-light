#!/usr/bin/env python3
"""Pixel-accurate mockups of the status board (colour design).

Ports display.c (320x172 landscape, 1-bit bits + per-row colour band, 2x 5x7
font, lightbulb glyph top-right) to Python. Same glyph blit, same icon, same
row layout and colours. Output: PNGs at 4x nearest-neighbour scale.

Usage: python3 tools/render_states.py [outdir]
"""
import re
import struct
import sys
import zlib
from pathlib import Path

DISP_W, DISP_H = 320, 172
SCALE = 4  # PNG upscale, separate from the on-screen font scale

FONTSRC = Path(__file__).resolve().parent.parent / "firmware" / "main" / "font5x7.h"

# Copied from display.c; keep in sync.
COL_BG, COL_WHITE, COL_BLUE, COL_GREEN, COL_RED = range(5)
PALETTE = {
    COL_BG: (0, 0, 0),
    COL_WHITE: (235, 235, 235),
    COL_BLUE: (0, 140, 255),
    COL_GREEN: (0, 230, 110),
    COL_RED: (255, 60, 40),
}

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
ICON_SCALE = 2
ICON_X, ICON_Y = DISP_W - BULB_W * ICON_SCALE - 6, 1

TEXT_SCALE = 2
ROW_Y0, ROW_STEP = 28, 18

# state -> (marker, colour); mirrors session_rank order in the firmware
STATE = {
    "done": ("+", COL_WHITE),
    "err": ("x", COL_RED),
    "attn": ("!", COL_GREEN),
    "run": (">", COL_BLUE),
    "idle": (".", COL_WHITE),
}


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
        self.fb = [[COL_BG] * DISP_W for _ in range(DISP_H)]

    def fb_set(self, x, y, col):
        if 0 <= x < DISP_W and 0 <= y < DISP_H:
            self.fb[y][x] = col

    def blit_glyph(self, x, y, c, scale, col):
        if not (32 <= ord(c) <= 126):
            c = "?"
        glyph = self.font[ord(c) - 32]
        for col_i in range(5):
            for row in range(7):
                on = (glyph[col_i] >> row) & 1
                for sx in range(scale):
                    for sy in range(scale):
                        self.fb_set(x + col_i * scale + sx, y + row * scale + sy, col if on else COL_BG)

    def draw_text(self, x, y, s, scale, col):
        cx = x
        for ch in s:
            for sy in range(7 * scale):
                for sx in range(6 * scale):
                    self.fb_set(cx + sx, y + sy, COL_BG)
            self.blit_glyph(cx, y, ch, scale, col)
            cx += 6 * scale
            if cx > DISP_W - 6 * scale:
                break

    def draw_bulb(self, linked):
        for r in range(BULB_H):
            for c in range(BULB_W):
                if BULB_GLYPH[r][c] == "#":
                    for sy in range(ICON_SCALE):
                        for sx in range(ICON_SCALE):
                            self.fb_set(ICON_X + c * ICON_SCALE + sx, ICON_Y + r * ICON_SCALE + sy, COL_WHITE)
        if not linked:
            for i in range(-1, BULB_W + 2):
                px = ICON_X + i * ICON_SCALE
                py = ICON_Y + (BULB_H + 1 - i) * ICON_SCALE
                for sy in range(ICON_SCALE):
                    for sx in range(ICON_SCALE):
                        self.fb_set(px + sx, py + sy, COL_WHITE)

    def board(self, rows, linked, icon_visible=True, marker_override=None,
              usage="24h 1.4M tok 41 t/s"):
        if icon_visible:
            self.draw_bulb(linked)
        if usage:
            self.draw_text(6, 1, usage, 1, COL_WHITE)
        y = ROW_Y0
        for idx, (st, title) in enumerate(rows):
            if y + 7 * TEXT_SCALE > DISP_H:
                break
            marker, col = STATE[st]
            if marker_override and idx in marker_override:
                marker = marker_override[idx]
            self.draw_text(6, y, f"{marker} {title}", TEXT_SCALE, col)
            y += ROW_STEP

    def png(self):
        W, H = DISP_W * SCALE, DISP_H * SCALE
        raw = []
        for y in range(DISP_H):
            row = b"".join(bytes(PALETTE[c]) * SCALE for c in self.fb[y])
            raw.extend(b"\x00" + row for _ in range(SCALE))
        raw = b"".join(raw)

        def chunk(tag, data):
            c = struct.pack(">I", len(data)) + tag + data
            return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

        return (b"\x89PNG\r\n\x1a\n"
                + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw, 9))
                + chunk(b"IEND", b""))


# Demo content; order mirrors the firmware sort (err, attn, run, done, idle).
ROWS = [
    ("err", "dfs-model build failed"),
    ("attn", "approve the entry"),
    ("run", "weekly slate scan"),
    ("done", "verify claim 61.27"),
    ("idle", "main"),
]


def gif_bytes(frames, scale=2, delay_ms=300):
    """Animated GIF89a, hand-encoded (no PIL). Uncompressed LZW: clear code
    before every literal keeps the encoder this small."""
    W, H = DISP_W * scale, DISP_H * scale
    gct = b"".join(bytes(PALETTE[c]) for c in range(5)) + b"\x00" * 9  # pad to 8

    def pack_codes(codes):
        # LSB-first bit packing, 9 bits per code
        data = bytearray()
        acc, nbits = 0, 0
        for code in codes:
            for b in range(9):
                acc |= ((code >> b) & 1) << nbits
                nbits += 1
                if nbits == 8:
                    data.append(acc)
                    acc, nbits = 0, 0
        if nbits:
            data.append(acc)
        return bytes(data)

    def lzw(fb):
        raw = bytearray()
        for y in range(DISP_H):
            for _ in range(scale):
                for x in range(DISP_W):
                    for _ in range(scale):
                        raw.append(fb[y][x])
        codes = []
        i = 0
        while i < len(raw):
            codes.append(256)  # clear
            codes.extend(raw[i:i + 250])
            i += 250
        codes.append(257)  # end of data
        packed = pack_codes(codes)
        out = bytearray([8])  # LZW minimum code size
        for i in range(0, len(packed), 255):
            chunk = packed[i:i + 255]
            out.append(len(chunk))
            out.extend(chunk)
        out.append(0)
        return bytes(out)

    out = bytearray(b"GIF89a")
    out += struct.pack("<HH", W, H) + bytes([0x82, 0, 0]) + gct
    out += bytes([0x21, 0xFF, 0x0B]) + b"NETSCAPE2.0" + bytes([3, 1, 0, 0, 0])
    for fb in frames:
        out += bytes([0x21, 0xF9, 4, 0x04]) + struct.pack("<H", delay_ms // 10) + bytes([0, 0])
        out += bytes([0x2C]) + struct.pack("<HHHH", 0, 0, W, H) + bytes([0])
        out += lzw(fb)
    out += bytes([0x3B])
    return bytes(out)


def main():
    outdir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(".")
    outdir.mkdir(parents=True, exist_ok=True)

    s = Screen()
    s.board(ROWS, linked=True)
    p = outdir / "board_color_linked.png"
    p.write_bytes(s.png())
    print(p)

    s = Screen()
    s.board(ROWS, linked=False)  # pairing: icon shown (blink-on frame)
    p = outdir / "board_color_pairing.png"
    p.write_bytes(s.png())
    print(p)

    s = Screen()
    s.board(ROWS, linked=False, icon_visible=False)  # blink-off frame
    p = outdir / "board_color_pairing_off.png"
    p.write_bytes(s.png())
    print(p)

    # Animated loop: exactly the firmware's 300 ms marker timer.
    SPIN = "|/-\\"  # same four frames as SPIN_CH in display.c
    run_i = [i for i, (st, _) in enumerate(ROWS) if st == "run"]
    attn_i = [i for i, (st, _) in enumerate(ROWS) if st == "attn"]
    frames = []
    for f in range(4):
        s = Screen()
        ov = {i: SPIN[f & 3] for i in run_i}
        ov.update({i: ("!" if (f >> 1) & 1 else " ") for i in attn_i})
        s.board(ROWS, linked=True, marker_override=ov)
        frames.append(s.fb)
    p = outdir / "board_anim.gif"
    p.write_bytes(gif_bytes(frames))
    print(p)


if __name__ == "__main__":
    main()
