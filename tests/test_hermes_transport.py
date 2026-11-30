import http.client
import threading
import unittest
from http.server import HTTPServer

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

    def test_hermes_hooks_reach_the_serial_command_boundary(self):
        hooks = self.bridge.hooks()
        events = [("on_session_open", {}, "IDLE"), ("pre_llm_call", {"turn_id": "t"}, "RUN"),
                  ("on_human_input_request", {"request_id": "p"}, "ATTN"),
                  ("on_human_input_resolved", {"request_id": "p"}, "RUN"),
                  ("on_session_end", {"turn_id": "t", "completed": True}, "DONE")]
        for event, fields, state in events:
            hooks[event](session_id="s", platform="desktop", **fields)
            rows = self.bridge.snapshot()
            self.assertTrue(self.bridge._publish(rows))
            self.assertEqual(self.serial.lines[-1], f"ROW {rows[0]['id']} {state} {rows[0]['title']}")
        sid = self.bridge.snapshot()[0]["id"]
        hooks["on_session_delete"](session_id="s")
        self.assertTrue(self.bridge._publish(self.bridge.snapshot()))
        self.assertEqual(self.serial.lines[-1], f"DROP {sid}")
        self.assertEqual(len(self.serial.lines), len(events) + 1)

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
