import re
import unittest

from tools.render_states import LAYOUT, Screen


class TowerPreviewTest(unittest.TestCase):
    def test_panel_uses_the_waveshare_147_vcom_setting(self):
        value = re.search(r"0xBB,\s*\(uint8_t\[\]\)\{(0x[0-9A-Fa-f]+)\},\s*1\)", LAYOUT)
        assert value is not None
        self.assertEqual(int(value[1], 16), 0x1A)

    def test_panel_uses_the_waveshare_147_gamma_tables(self):
        # From the ESP32-C6-LCD-1.47 ESP-IDF demo's Vernon_ST7789T.c.
        for cmd, expected in (
            ("E0", "D0 0D 14 0D 0D 09 38 44 4E 3A 17 18 2F 30"),
            ("E1", "D0 09 0F 08 07 14 37 44 4D 38 15 16 2C 2E"),
        ):
            with self.subTest(register=cmd):
                table = re.search(rf"0x{cmd},\s*\(uint8_t\[\]\)\{{([^}}]+)\}},\s*14\)", LAYOUT)
                assert table is not None
                self.assertEqual(bytes(int(value, 16) for value in table[1].split(",")), bytes.fromhex(expected))

    def test_panel_is_upright_with_usb_port_at_bottom(self):
        lcm = re.search(r"0xC0,\s*\(uint8_t\[\]\)\{(0x[0-9A-Fa-f]+)\}", LAYOUT)
        mirror = re.search(r"esp_lcd_panel_mirror\(s_panel,\s*(true|false),\s*(true|false)\)", LAYOUT)
        assert lcm is not None and mirror is not None
        lcmctrl = int(lcm[1], 16)
        # ST7789V3 LCMCTRL XMX and XMY XOR the two MADCTL directions.
        columns_reversed = (mirror[1] == "true") ^ bool(lcmctrl & 0x08)
        rows_reversed = (mirror[2] == "true") ^ bool(lcmctrl & 0x40)
        self.assertTrue(columns_reversed)
        self.assertFalse(rows_reversed)

    def test_three_bands_in_red_green_blue_order(self):
        screen = Screen()
        screen.tower(["attn", "err", "done", "run", "run", "run", "idle"])
        self.assertEqual(screen.counts, (2, 1, 3))
        self.assertEqual((len(screen.fb[0]), len(screen.fb)), (172, 320))
        for channel, y in enumerate((56, 160, 264)):
            color = screen.fb[y][20]
            self.assertEqual(color.index(max(color)), channel)
        self.assertEqual(screen.fb[107][20], screen.fb[0][20])
        self.assertEqual(screen.fb[211][20], screen.fb[0][20])

    def test_active_bands_match_option_f_at_the_center(self):
        screen = Screen()
        screen.tower(["attn", "done", "run"])
        self.assertEqual(screen.fb[0][0], (0, 0, 0))
        for y, color in zip((16, 120, 224), ((214, 56, 33), (41, 150, 90), (57, 138, 198))):
            self.assertEqual(screen.fb[y][86], color)

    def test_lit_lenses_have_darker_sides(self):
        screen = Screen()
        screen.tower(["attn", "done", "run"])
        for y in (16, 120, 224):
            row = screen.fb[y][8:164]
            self.assertEqual(row, row[::-1])
            self.assertLess(sum(row[0]), sum(row[39]))
            self.assertLess(sum(row[39]), sum(row[77]))

    def test_zero_uses_a_charcoal_lens_with_a_black_digit(self):
        empty = Screen()
        empty.tower(["idle"])
        self.assertEqual(empty.counts, (0, 0, 0))
        for y in (56, 160, 264):
            self.assertEqual(empty.fb[y][8:63], [(66, 69, 74)] * 55)
            self.assertEqual(empty.fb[y][65], (0, 0, 0))

    def test_dark_digits_have_contrast_on_active_and_dim_bands(self):
        def luminance(rgb):
            def linear(channel):
                value = channel / 255
                return value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4

            return sum(weight * linear(channel) for weight, channel in zip((0.2126, 0.7152, 0.0722), rgb))

        for states, floor in (([], 1.8), (["attn", "done", "run"], 2.7)):
            screen = Screen()
            screen.tower(states)
            for y in (56, 160, 264):
                fills = screen.fb[y - 40][63:108]
                glyph = [(base, ink) for base, ink in zip(fills, screen.fb[y][63:108]) if base != ink]
                self.assertTrue(glyph)
                for base, ink in glyph:
                    self.assertTrue(all(digit <= band for digit, band in zip(ink, base)))
                    self.assertGreaterEqual((luminance(base) + 0.05) / (luminance(ink) + 0.05), floor)

    def test_two_digit_count_is_centered_and_visible(self):
        screen = Screen()
        screen.tower(["run"] * 12)
        self.assertEqual(screen.counts, (0, 0, 12))
        fill = screen.fb[224]
        ink = [(x, y) for y in range(216, 312) for x in range(20, 152)
               if screen.fb[y][x] != fill[x]]
        self.assertLess(min(x for x, _ in ink), 86)
        self.assertGreater(max(x for x, _ in ink), 86)
        self.assertLessEqual(max(x for x, _ in ink) - min(x for x, _ in ink), 99)
