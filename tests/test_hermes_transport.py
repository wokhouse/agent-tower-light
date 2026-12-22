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
        self.sound_setting = patch.object(statusd, "sound_enabled", None, create=True)
        self.sound_setting.start()
        self.addCleanup(self.sound_setting.stop)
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

    def sound_request(self, method, path, **kwargs):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        try:
            conn.request(method, path, **kwargs)
            with conn.getresponse() as response:
                return response.status, response.read()
        finally:
            conn.close()

    def test_sound_session_controls_and_one_shot(self):
        status, body = self.sound_request("GET", "/sound")
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(body)["enabled"])
        self.assertEqual(self.sound_request("POST", "/tone/4000/80")[0], 409)
        self.assertEqual(self.sound_request("POST", "/sound/on")[0], 200)
        self.assertEqual(self.sound_request("POST", "/tone/4000/80")[0], 200)
        self.assertEqual(self.sound_request("POST", "/tone/stop")[0], 200)
        self.assertEqual(self.sound_request("POST", "/sound/off")[0], 200)
        self.assertEqual(self.serial.lines, ["SOUND ON", "TONE 4000 80", "TONE STOP", "SOUND OFF"])

    def test_reconnect_restores_opt_in_but_never_replays_notes(self):
        self.assertEqual(self.sound_request("POST", "/sound/on")[0], 200)
        statusd.ser["port"] = None
        self.assertEqual(self.sound_request("POST", "/tone/3906/80")[0], 503)
        statusd.hermes_board.update_manual("HOST-KEY", "ERR")
        self.serial.lines.clear()
        statusd.ser["port"] = self.serial
        self.assertTrue(statusd.restore_board())
        self.assertEqual(self.serial.lines, ["CLEAR", "SOUND ON", "ROW T1 ERR"])
        statusd.ser["port"] = None
        self.assertEqual(self.sound_request("POST", "/sound/off")[0], 503)
        self.serial.lines.clear()
        statusd.ser["port"] = self.serial
        self.assertTrue(statusd.restore_board())
        self.assertEqual(self.serial.lines, ["CLEAR", "SOUND OFF", "ROW T1 ERR"])

    def test_registered_tower_sound_tool_uses_local_api(self):
        tools = {}
        ctx = SimpleNamespace(get_config=lambda *_: self.server.server_address[1],
                              register_tool=lambda **kw: tools.update({kw["name"]: kw}),
                              register_hook=lambda *_: None, on_unload=lambda *_: None)
        with patch.object(plugin.StatusBridge, "start"):
            plugin.register(ctx)
        self.assertIn("tower_sound", tools)
        call = lambda **args: json.loads(tools["tower_sound"]["handler"](args))
        self.assertFalse(call(action="status")["enabled"])
        self.assertIn("error", call(action="tone", hz=4000, ms=80))
        self.assertTrue(call(action="enable")["sent"])
        self.assertTrue(call(action="tone", hz=4000, ms=80)["sent"])
        self.assertIn("error", call(action="tone", hz="4000/80", ms=80))
        self.assertTrue(call(action="mute")["sent"])
        self.assertEqual(self.serial.lines, ["SOUND ON", "TONE 4000 80", "SOUND OFF"])

    def test_sound_rejects_browser_and_invalid_tones(self):
        self.assertEqual(self.sound_request("POST", "/sound/on", headers={"Origin": "https://example.org"})[0], 403)
        for route in ("/tone/399/80", "/tone/5001/80", "/tone/400/9", "/tone/400/1001", "/tone/400/20/more", "/tone/400/20%0aCLEAR"):
            with self.subTest(route=route):
                self.assertEqual(self.sound_request("POST", route)[0], 400)
        self.assertEqual(self.serial.lines, [])

    def test_hermes_hooks_send_only_anonymous_state_counts(self):
        hooks = self.bridge.hooks()
        events = [("on_session_open", {}, []), ("pre_llm_call", {"turn_id": "t"}, ["ROW T1 RUN"]),
                  ("on_human_input_request", {"request_id": "p"}, ["ROW T1 ATTN", "PULSE RED"]),
                  ("on_human_input_resolved", {"request_id": "p"}, ["ROW T1 RUN"]),
                  ("on_session_end", {"turn_id": "t", "completed": True}, ["ROW T1 DONE", "PULSE GREEN"]),
                  ("on_session_delete", {}, ["DROP T1"])]
        for event, fields, expected in events:
            with self.subTest(event=event):
                hooks[event](session_id="s", platform="desktop", **fields)
                rows = self.bridge.snapshot()
                self.assertTrue(self.bridge._publish(rows))
                self.assertEqual(self.serial.lines, expected)
                self.serial.lines.clear()

    def test_viewed_completion_pulses_green_without_a_done_row(self):
        self.bridge.session_viewers = lambda: [{"can_alert": True, "idle_seconds": 0}]
        self.bridge.track("pre_llm_call", session_id="s", turn_id="t")
        self.assertTrue(self.bridge._publish(self.bridge.snapshot()))
        self.bridge.track("on_session_end", session_id="s", turn_id="t", completed=True)
        self.assertTrue(self.bridge._publish(self.bridge.snapshot()))
        self.assertTrue(self.bridge._publish(self.bridge.snapshot()))
        self.assertEqual(self.serial.lines, ["ROW T1 RUN", "DROP T1", "PULSE GREEN"])

    def test_manual_routes_keep_ids_and_legacy_titles_off_usb(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        self.addCleanup(conn.close)
        for route in ("/NEW/work1/Example%20title", "/DONE/work1", "/DONE/work2", "/DROP/work1"):
            conn.request("GET", route)
            with conn.getresponse() as response:
                self.assertEqual(response.status, 200)
                response.read()
        self.assertEqual(self.serial.lines, ["ROW T1 RUN", "ROW T1 DONE", "PULSE GREEN", "ROW T2 DONE", "PULSE GREEN", "DROP T2"])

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
        self.assertEqual(self.serial.lines, ["ROW T1 RUN", "ROW T2 DONE", "PULSE GREEN", "CLEAR", "ROW T1 RUN"])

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

    def test_manual_attention_can_repeat_without_a_new_slot(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=3)
        self.addCleanup(conn.close)
        for _ in range(2):
            conn.request("GET", "/ATTN/work1")
            with conn.getresponse() as response:
                self.assertEqual(response.status, 200)
                response.read()
        self.assertEqual(self.serial.lines, ["ROW T1 ATTN", "PULSE RED", "PULSE RED"])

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
