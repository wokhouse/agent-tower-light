import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from tools.render_states import FIRMWARE, H, W, Screen


class DisplayRenderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cc = shlex.split(os.environ.get("CC", "cc"))
        if not shutil.which(cc[0]):
            raise unittest.SkipTest("A host C compiler is required (set CC)")
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        include = Path(temp.name)
        # display_host.c supplies the few ESP-IDF declarations used by display.c.
        for header in (
            "freertos/FreeRTOS.h", "freertos/semphr.h", "driver/ledc.h", "driver/spi_master.h",
            "esp_attr.h", "esp_log.h", "esp_lcd_panel_io.h", "esp_lcd_panel_ops.h", "esp_lcd_panel_st7789.h",
        ):
            path = include / header
            path.parent.mkdir(exist_ok=True)
            path.touch()
        cls.binary = include / "display_host"
        subprocess.run(
            [*cc, "-std=c11", "-O2", "-I", str(include), "-I", str(FIRMWARE),
             str(Path(__file__).with_name("display_host.c")), "-o", str(cls.binary)],
            check=True,
        )

    def render(self, *frames):
        data = subprocess.check_output([str(self.binary), *(str(n) for frame in frames for n in frame)])
        for counts in frames:
            metrics, _, data = data.partition(b"\n")
            pixel_bytes, writes, backlight = map(int, metrics.split())
            pixels, data = data[:W * H * 2], data[W * H * 2:]
            preview = Screen()
            preview.tower([state for state, count in zip(("attn", "done", "run"), counts) for _ in range(count)])
            expected = bytearray()
            for row in preview.fb:
                for r, g, b in row:
                    expected.extend(((r >> 3) << 11 | (g >> 2) << 5 | b >> 3).to_bytes(2, "big"))
            self.assertTrue(pixels == expected, f"pixels differ for {counts}")
            self.assertEqual(backlight, 50 if any(counts[:2]) else 20)
            yield pixel_bytes, writes
        self.assertEqual(data, b"")

    def test_lit_single_digit_change_sends_one_small_window(self):
        _, update, unchanged = self.render((2, 1, 4), (3, 1, 4), (3, 1, 4))
        self.assertEqual(update, (46 * 63 * 2, 1))
        self.assertEqual(unchanged, (0, 0))

    def test_digit_window_clears_the_old_count_when_its_width_changes(self):
        _, wider, narrower = self.render((0, 0, 9), (0, 0, 10), (0, 0, 8))
        self.assertEqual(wider, (100 * 63 * 2, 2))
        self.assertEqual(narrower, wider)

    def test_lens_color_change_repaints_the_band_in_three_writes(self):
        first, lit, unlit = self.render((0, 0, 0), (0, 1, 0), (0, 0, 0))
        full_band = 156 * 96 * 2
        self.assertEqual(first, (3 * full_band, 9))
        self.assertEqual(lit, (full_band, 3))
        self.assertEqual(unlit, (full_band, 3))
