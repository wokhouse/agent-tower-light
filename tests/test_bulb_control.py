import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

FIRMWARE = Path(__file__).resolve().parents[1] / "firmware" / "main"


class BulbControlTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cc = shlex.split(os.environ.get("CC", "cc"))
        if not shutil.which(cc[0]):
            raise unittest.SkipTest("A host C compiler is required (set CC)")
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        path = Path(temp.name)
        source = (FIRMWARE / "agent_status_light.c").read_text()

        def section(start, end):
            return source[source.index(start):source.index(end)]

        # Compile the firmware logic with stand-ins only at the Zigbee and timer boundary.
        lines = source.splitlines()
        constants = "\n".join(line for line in lines if line.startswith(("#define RGB_WHITE_MIREDS ", "#define FLASH_", "#define GREEN_")))
        (path / "bulb_under_test.h").write_text(
            constants + "\n"
            + section("static long parse_int", "/* ---------------- Session table")
            + section("/* The USB task publishes", "static void apply_deferred")
            + section("/* ---------------- Discovery", "/* ---------------- Serial command input")
            + section("/* ---------------- Zigbee signal handling", "/* ---------------- Device creation")
        )
        cls.binary = path / "bulb_host"
        subprocess.run(
            [*cc, "-std=c11", "-I", str(path), "-I", str(FIRMWARE),
             str(Path(__file__).with_name("bulb_host.c")), "-lm", "-o", str(cls.binary)],
            check=True,
        )

    def test_discovered_bulb_receives_commands_without_cached_ieee_address(self):
        output = subprocess.check_output([str(self.binary), "control"], text=True)
        self.assertEqual(output.splitlines(), [
            "level short=94f8 ep=3", "level=12 transition=3", "white short=94f8 ep=3",
            "level short=94f8 ep=3", "level=12 transition=2", "white short=94f8 ep=3",
            "level short=94f8 ep=3", "level=38 transition=2",
            "level short=94f8 ep=3", "level=64 transition=2",
            "level short=94f8 ep=3", "level=38 transition=2",
            "level short=94f8 ep=3", "level=64 transition=0", "xy alert short=94f8 ep=3",
            "x=19655 y=39300 transition=0",
            "level short=94f8 ep=3", "level=64 transition=3", "xy alert short=94f8 ep=3",
            "x=41943 y=21627 transition=3",
            "level short=94f8 ep=3", "level=12 transition=3", "white short=94f8 ep=3",
        ])

    def test_completion_flashes_green_three_times_with_off_gaps(self):
        output = subprocess.check_output([str(self.binary), "green-three"], text=True)
        green = ["level short=94f8 ep=3", "level=64 transition=0", "xy alert short=94f8 ep=3",
                 "x=19655 y=39300 transition=0"]
        self.assertEqual(output.splitlines(), [
            *green, "t=2000000", "off short=94f8 ep=3", "t=3000000", *green,
            "t=5000000", "off short=94f8 ep=3", "t=6000000", *green,
            "t=8000000", "off short=94f8 ep=3", "t=9000000",
            "level short=94f8 ep=3", "level=12 transition=3", "white short=94f8 ep=3",
        ])

    def test_red_repeats_until_the_last_attention_or_error_clears(self):
        output = subprocess.check_output([str(self.binary), "error-repeat"], text=True)
        red = ["level short=94f8 ep=3", "level=64 transition=0", "xy alert short=94f8 ep=3",
               "x=41943 y=21627 transition=0"]
        warm = ["level short=94f8 ep=3", "level=12 transition=3", "white short=94f8 ep=3"]
        self.assertEqual(output.splitlines(), [
            "red start", *red, "off gap", "off short=94f8 ep=3", "red repeat", *red,
            "still repeats", "off short=94f8 ep=3", "last alert cleared", *warm,
        ])

    def test_candlelight_uses_xy_below_the_bulbs_white_range(self):
        output = subprocess.check_output([str(self.binary), "candle"], text=True)
        self.assertEqual(output.splitlines(), [
            "level short=94f8 ep=3", "level=12 transition=3",
            "xy alert short=94f8 ep=3", "x=36026 y=26743 transition=3",
        ])

    def test_custom_rgb_color_resumes_after_alert(self):
        output = subprocess.check_output([str(self.binary), "custom-xy"], text=True)
        base = ["level short=94f8 ep=3", "level=2 transition=3", "xy alert short=94f8 ep=3",
                "x=20336 y=24939 transition=3"]
        self.assertEqual(output.splitlines(), [
            *base, "level short=94f8 ep=3", "level=13 transition=0", "xy alert short=94f8 ep=3",
            "x=19655 y=39300 transition=0", *base,
        ])

    def test_rgb_white_at_minimum_level_returns_after_alert(self):
        output = subprocess.check_output([str(self.binary), "rgb-white"], text=True)
        commands = ["level short=94f8 ep=3", "level=1 transition=3", "xy alert short=94f8 ep=3"]
        white = "x=20493 y=21561 transition=3"
        self.assertEqual(output.splitlines(), [
            *commands, white, "level short=94f8 ep=3", "level=1 transition=0", "xy alert short=94f8 ep=3",
            "x=19655 y=39300 transition=0", *commands, white,
        ])

    def test_lock_failure_does_not_send_or_release(self):
        output = subprocess.check_output([str(self.binary), "lock-failed"], text=True)
        self.assertEqual(output, "")

    def test_send_failure_rediscovers_target_at_new_address(self):
        output = subprocess.check_output([str(self.binary), "recover"], text=True)
        self.assertEqual(output.splitlines(), [
            "level short=94f8 ep=3", "level=12 transition=3", "timer-start", "white short=94f8 ep=3",
            "scan", "level short=6234 ep=3", "level=12 transition=3", "white short=6234 ep=3",
        ])

    def test_missing_power_reply_triggers_discovery(self):
        output = subprocess.check_output([str(self.binary), "recover-poll"], text=True)
        self.assertEqual(output.splitlines(), [
            "read-timeout-start", "read short=94f8 ep=3 cluster=0006", "timer-start",
            "timer-start", "scan", "level short=6234 ep=3", "level=12 transition=3", "white short=6234 ep=3",
        ])

    def test_reboot_resumes_discovery_without_reopening_network(self):
        output = subprocess.check_output([str(self.binary), "reboot"], text=True)
        self.assertEqual(output.splitlines(), ["timer-start", "scan"])
