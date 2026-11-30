import http.client
import json
import threading
import unittest
from http.server import HTTPServer
from types import SimpleNamespace
from unittest.mock import patch

from daemon import statusd
from daemon.hermes_board import HermesBoard
from test_hermes_plugin import plugin


class SerialRecorder:
    def __init__(self):
        self.lines = []

    def write(self, data):
        self.lines.append(data.decode().rstrip("\n"))
        return len(data)


class HermesTransportTest(unittest.TestCase):
    def setUp(self):
        self.serial = SerialRecorder()
        statusd.ser["port"] = self.serial
        statusd.pending_settings.clear()
        statusd.hermes_board = HermesBoard()
        self.server = HTTPServer(("127.0.0.1", 0), statusd.Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.bridge = plugin.StatusBridge(port=self.server.server_address[1])
        self.addCleanup(self.close_server)

    def close_server(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()
        statusd.ser["port"] = None

    def test_hermes_hooks_send_only_anonymous_state_counts(self):
        hooks = self.bridge.hooks()
        events = [("on_session_open", {}, []), ("pre_llm_call", {"turn_id": "t"}, ["ROW T1 RUN"]),
                  ("on_human_input_request", {"request_id": "p"}, ["ROW T1 ATTN"]),
                  ("on_human_input_resolved", {"request_id": "p"}, ["ROW T1 RUN"]),
                  ("on_session_end", {"turn_id": "t", "completed": True}, ["ROW T1 DONE"]),
                  ("on_session_delete", {}, ["DROP T1"])]
        for event, fields, expected in events:
            with self.subTest(event=event):
                hooks[event](session_id="s", platform="desktop", **fields)
                rows = self.bridge.snapshot()
                self.assertTrue(self.bridge._publish(rows))
                self.assertEqual(self.serial.lines, expected)
                self.serial.lines.clear()

    def test_manual_routes_keep_ids_and_legacy_titles_off_usb(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        self.addCleanup(conn.close)
        for route in ("/NEW/work1/Example%20title", "/DONE/work1", "/DONE/work2", "/DROP/work1"):
            conn.request("GET", route)
            with conn.getresponse() as response:
                self.assertEqual(response.status, 200)
                response.read()
        self.assertEqual(self.serial.lines, ["ROW T1 RUN", "ROW T1 DONE", "ROW T2 DONE", "DROP T2"])

    def test_reconnect_rebuilds_counts_without_replay_of_titles_or_ids(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        self.addCleanup(conn.close)
        statusd.ser["port"] = None
        for route in ("/NEW/work1/Example%20title", "/CT/370", "/CT/380"):
            conn.request("GET", route)
            with conn.getresponse() as response:
                self.assertEqual(response.status, 503)
                response.read()
        self.bridge.track("pre_llm_call", session_id="s", turn_id="t")
        self.bridge.track("on_session_end", session_id="s", turn_id="t", failed=True)
        self.assertTrue(self.bridge._publish(self.bridge.snapshot()))
        with statusd.lock:
            statusd.ser["port"] = self.serial
            self.assertTrue(statusd.restore_board())
        self.assertEqual(self.serial.lines, ["CLEAR", "CT 380", "ROW T1 ERR", "ROW T2 RUN"])
        conn.request("GET", "/hermes")
        with conn.getresponse() as response:
            self.assertEqual(response.status, 200)
            counts = {"ERR": 1, "DONE": 0, "RUN": 1, "ATTN": 0}
            self.assertEqual(json.load(response), {"serial_connected": True, "desired": counts, "sent": counts})
        self.serial.lines.clear()
        with statusd.lock:
            self.assertTrue(statusd.restore_board())
        self.assertEqual(self.serial.lines, ["CLEAR", "ROW T1 ERR", "ROW T2 RUN"])

    def test_clear_removes_manual_counts_and_preserves_hermes_counts(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        self.addCleanup(conn.close)
        self.bridge.track("pre_llm_call", session_id="s", turn_id="t")
        self.assertTrue(self.bridge._publish(self.bridge.snapshot()))
        for route in ("/DONE/work1", "/CLEAR"):
            conn.request("GET", route)
            with conn.getresponse() as response:
                self.assertEqual(response.status, 200)
                response.read()
        self.assertEqual(self.serial.lines, ["ROW T1 RUN", "ROW T2 DONE", "CLEAR", "ROW T1 RUN"])

    def test_serial_poll_reconnects_after_sync_error(self):
        class EndOfCheck(Exception):
            pass

        def no_input(size):
            return b""

        first_closed = []
        first = SimpleNamespace(in_waiting=0, read=no_input, close=lambda: first_closed.append(True))
        second = SimpleNamespace(in_waiting=0, read=no_input, write=self.serial.write)
        statusd.ser["port"] = first
        sleeps = []

        def step(seconds):
            sleeps.append(seconds)
            if (statusd.ser["port"] is second and seconds == 1) or len(sleeps) > 4:
                raise EndOfCheck

        with patch.dict("sys.modules", {"serial": SimpleNamespace(Serial=lambda *args, **kw: second)}), \
             patch.object(statusd, "time", SimpleNamespace(sleep=step)), \
             patch.object(statusd.hermes_board, "sync", side_effect=[RuntimeError("fixture"), True, True]), \
             self.assertLogs("statusd", level="WARNING"), self.assertRaises(EndOfCheck):
            statusd.serial_loop("fixture-only")
        self.assertEqual(first_closed, [True])
        self.assertIs(statusd.ser["port"], second)
        self.assertEqual(self.serial.lines, ["CLEAR"])

    def test_usb_serial_reconnects_at_a_new_path(self):
        class EndOfCheck(Exception):
            pass

        def disconnected(size):
            raise OSError("board unplugged")

        def port(path, number):
            return SimpleNamespace(device=path, serial_number=number)

        old_path = "/dev/cu.usbmodem1101"
        new_path = "/dev/cu.usbmodem2101"
        first_output = SerialRecorder()
        closed = []
        first = SimpleNamespace(in_waiting=0, read=disconnected, write=first_output.write,
                                close=lambda: closed.append(old_path))
        second = SimpleNamespace(in_waiting=0, read=lambda size: b"", write=self.serial.write)
        other = port(old_path, "OTHER")
        enumerations = iter([
            [port(old_path, "BOARD")],
            [other],
            [other, port(new_path, "BOARD"), port("/dev/cu.usbmodem3101", "BOARD")],
            [other, port(new_path, "BOARD")],
        ])
        opened = []

        def open_serial(path, *args, **kwargs):
            opened.append(path)
            return {old_path: first, new_path: second}[path]

        def step(seconds):
            sleeps.append(seconds)
            if seconds == 5:
                statusd.hermes_board.update_manual("WORK", "RUN")
            if statusd.ser["port"] is second or len(sleeps) > 6:
                raise EndOfCheck

        sleeps = []
        statusd.ser["port"] = None
        modules = {
            "serial": SimpleNamespace(Serial=open_serial),
            "serial.tools": SimpleNamespace(list_ports=SimpleNamespace(comports=lambda: next(enumerations))),
        }
        with patch.dict("sys.modules", modules), \
             patch.object(statusd, "time", SimpleNamespace(sleep=step)), \
             self.assertLogs("statusd", level="WARNING"), self.assertRaises(EndOfCheck):
            statusd.serial_loop("unused-fixed-path", usb_serial="BOARD")
        self.assertEqual(opened, [old_path, new_path])
        self.assertEqual(closed, [old_path])
        self.assertEqual(sleeps, [2, 1, 5, 5, 2, 1])
        self.assertEqual(first_output.lines, ["CLEAR"])
        self.assertEqual(self.serial.lines, ["CLEAR", "ROW T1 RUN"])

    def test_manual_attention_can_repeat_without_a_new_slot(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        self.addCleanup(conn.close)
        for _ in range(2):
            conn.request("GET", "/ATTN/work1")
            with conn.getresponse() as response:
                self.assertEqual(response.status, 200)
                response.read()
        self.assertEqual(self.serial.lines, ["ROW T1 ATTN", "ATTN T1"])

    def test_invalid_bulb_settings_do_not_write_to_usb(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        self.addCleanup(conn.close)
        for route in ("/CT/999", "/LVL/300", "/ALERT/0/0/50", "/CT/abc", "/CT/370/extra"):
            with self.subTest(route=route):
                conn.request("GET", route)
                with conn.getresponse() as response:
                    self.assertEqual(response.status, 400)
                    response.read()
        self.assertEqual(self.serial.lines, [])

    def test_removed_token_route_does_not_write_to_usb(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        self.addCleanup(conn.close)
        conn.request("GET", "/TOK/example/12345")
        with conn.getresponse() as response:
            self.assertEqual(response.status, 404)
        self.assertEqual(self.serial.lines, [])

    def test_refuses_an_empty_origin_header(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        self.addCleanup(conn.close)
        conn.request("GET", "/hermes", headers={"Origin": ""})
        with conn.getresponse() as response:
            self.assertEqual(response.status, 403)

    def test_refuses_browser_and_invalid_json_requests(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1])
        self.addCleanup(conn.close)
        conn.request("POST", "/hermes", "{}", {"Origin": "https://example.org", "Content-Type": "application/json"})
        with conn.getresponse() as response:
            self.assertEqual(response.status, 403)
            response.read()
        conn.request("POST", "/hermes", "{", {"Content-Type": "application/json"})
        with conn.getresponse() as response:
            self.assertEqual(response.status, 400)
            response.read()
        self.assertEqual(self.serial.lines, [])
