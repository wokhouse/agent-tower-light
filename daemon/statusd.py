#!/usr/bin/env python3
"""statusd: host-side daemon for agent-tower-light.

Accepts local session updates over HTTP. Sends anonymous state counts and
bulb commands to the ESP32-C6 over USB serial.

Usage:
  python3 statusd.py --port /dev/ttyACM0            # flash port on the C6
  curl localhost:7788/NEW/dfs1                   # add a manual row
  curl localhost:7788/RUN/dfs1                   # set a row's state
  curl localhost:7788/DONE/dfs1                  # count it as done
  curl localhost:7788/ATTN/dfs1                  # needs you: bulb flashes the alert color
  curl localhost:7788/DROP/dfs1                  # remove a row
  curl localhost:7788/CLEAR                      # clear manual rows and restore live Hermes counts
  curl localhost:7788/RUN                        # bare form: acts on id "main"
  curl localhost:7788/IDLE
  curl localhost:7788/WHITE   # re-apply the white baseline
  curl localhost:7788/CT/370  # white baseline color temperature (mired; 370 = 2700K)
  curl localhost:7788/LVL/200 # white baseline brightness (0-254)
  curl localhost:7788/ALERT/0/254/1000  # alert color + hold: hue/sat 0-254, ms 100-60000
                                        # (hue: 0 red, 21 orange, 85 green, 170 blue, 210 purple)
  curl localhost:7788/PAIR    # open the Zigbee network for joining
  curl localhost:7788/SCAN    # re-run discovery/binding

Session keys stay on the host. The daemon sends anonymous count slots and
pending bulb settings after a reconnect. A daemon restart clears manual rows.
Active Hermes plugins send fresh snapshots.
"""

import argparse
import json
import logging
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any
from urllib.parse import unquote

if __package__:
    from .hermes_board import HermesBoard
else:
    from hermes_board import HermesBoard

MANUAL = {"NEW": "RUN", "RUN": "RUN", "DONE": "DONE", "ATTN": "ATTN", "ERR": "ERR", "DROP": None}
SETTINGS = {"CT": ((140, 600),), "LVL": ((0, 254),), "ALERT": ((0, 254), (0, 254), (100, 60000))}
ACTIONS = {"CLEAR", "IDLE", "WHITE", "PAIR", "SCAN", "HELP"}

log = logging.getLogger("statusd")

pending_settings: dict[str, str] = {}  # At most the latest unsent value per setting.
sound_enabled: bool | None = None  # No sound commands to older boards unless requested.
lock = threading.RLock()
ser: dict[str, Any] = {"port": None}
hermes_board = HermesBoard()


def close_port(port) -> None:
    """Close a failed connection. Hold lock."""
    if ser["port"] is port:
        ser["port"] = None
    try:
        port.close()
    except Exception:
        log.debug("serial close failed", exc_info=True)


def send(line: str) -> bool:
    with lock:
        s = ser["port"]
        if s is None:
            return False
        try:
            s.write((line + "\n").encode())
            return True
        except Exception as e:
            log.warning("serial write failed: %s", e)
            close_port(s)
            return False


def restore_board() -> bool:
    """Clear the board and rebuild it without replay of raw requests. Hold lock."""
    if not send("CLEAR"):
        return False
    if sound_enabled is not None and not send("SOUND ON" if sound_enabled else "SOUND OFF"):
        return False
    for command, line in list(pending_settings.items()):
        if not send(line):
            return False
        del pending_settings[command]
    return hermes_board.sync(send, reset=True)


def serial_loop(port: str) -> None:
    import serial  # lazy: allow --dry-run without pyserial

    while True:
        if ser["port"] is None:
            s = None
            try:
                s = serial.Serial(port, 115200, timeout=0, write_timeout=0.5, exclusive=True)
                time.sleep(2)  # let the firmware finish booting after DTR reset
                with lock:
                    ser["port"] = s
                    log.info("opened %s", port)
                    restore_board()
            except Exception as e:
                if s is not None:
                    with lock:
                        close_port(s)
                log.warning("cannot start serial connection on %s: %s (retry in 5 s)", port, e)
                time.sleep(5)
        else:
            with lock:
                s = ser["port"]
                if s is not None:
                    try:
                        s.read(min(s.in_waiting, 4096))
                        hermes_board.sync(send)
                    except Exception:
                        log.warning("serial poll failed; reopen the port", exc_info=True)
                        close_port(s)
            time.sleep(1)


class Handler(BaseHTTPRequestHandler):
    timeout = 2

    def _local_client(self):
        return self.client_address[0] == "127.0.0.1" and self.headers.get("Origin") is None

    def do_POST(self):
        if self.path.startswith(("/tone/", "/sound/")):
            self._sound_control()
            return
        if self.path != "/hermes":
            self.send_error(404)
            return
        if not self._local_client():
            self.send_error(403)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_error(415)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 2048:
                raise ValueError("invalid snapshot size")
            self.connection.settimeout(1)
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError("invalid snapshot")
            with lock:
                hermes_board.receive(data.get("source"), data.get("rows"), data.get("viewed_completion"))
                hermes_board.sync(send)
        except (ValueError, TimeoutError, RecursionError):
            self.send_error(400, "Invalid Hermes snapshot")
            return
        self.send_response(204)
        self.end_headers()

    def _sound_control(self):
        global sound_enabled
        if not self._local_client():
            self.send_error(403)
            return
        if self.path in ("/sound/on", "/sound/off"):
            with lock:
                sound_enabled = self.path == "/sound/on"
                ok = send("SOUND ON" if sound_enabled else "SOUND OFF")
        elif self.path == "/tone/stop":
            ok = send("TONE STOP")
        else:
            match = re.fullmatch(r"/tone/([0-9]{1,4})/([0-9]{1,4})", self.path)
            if not match:
                self.send_error(400, "Invalid sound command")
                return
            hz, ms = map(int, match.groups())
            if not (400 <= hz <= 5000 and 10 <= ms <= 1000):
                self.send_error(400, "Tone out of range")
                return
            with lock:
                if not sound_enabled:
                    self.send_error(409, "Sound is off")
                    return
                ok = send(f"TONE {hz} {ms}")
        self._command_result(ok)

    def do_GET(self):
        if self.path == "/sound":
            if not self._local_client():
                self.send_error(403)
                return
            with lock:
                body = json.dumps({"enabled": bool(sound_enabled), "serial_connected": ser["port"] is not None}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/hermes":
            if not self._local_client():
                self.send_error(403)
                return
            with lock:
                body = json.dumps({
                    "serial_connected": ser["port"] is not None,
                    "desired": hermes_board.desired(),
                    "sent": hermes_board.sent,
                }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        path = self.path.partition("?")[0]
        parts = [p for p in path.strip("/").split("/") if p]
        cmd = unquote(parts[0]).upper() if parts else ""
        if cmd in MANUAL:
            if (cmd == "NEW" and len(parts) < 2) or (cmd != "NEW" and len(parts) > 2):
                self.send_error(400, "Invalid manual command")
                return
            sid = unquote(parts[1]) if len(parts) >= 2 else "MAIN"
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,8}", sid):
                self.send_error(400, "Invalid manual ID")
                return
            sid = sid.upper()
            # Ignore the optional legacy NEW title. It never leaves the host.
            with lock:
                accepted = hermes_board.update_manual(sid, MANUAL[cmd])
                flash = sid if cmd in {"ATTN", "DONE", "ERR"} else None
                ok = accepted and ser["port"] is not None and hermes_board.sync(send, flash_manual=flash)
            if not accepted:
                self.send_error(409, "Manual row limit reached")
                return
            self._command_result(ok)
            return

        if cmd in SETTINGS:
            limits = SETTINGS[cmd]
            args = [unquote(part) for part in parts[1:]]
            if len(args) != len(limits) or any(not re.fullmatch(r"[0-9]{1,8}", arg) for arg in args):
                self.send_error(400, "Invalid bulb setting")
                return
            values = [int(arg) for arg in args]
            if not all(lo <= value <= hi for value, (lo, hi) in zip(values, limits)):
                self.send_error(400, "Bulb setting out of range")
                return
            line = " ".join([cmd, *(str(value) for value in values)])
        elif cmd in ACTIONS:
            if len(parts) != 1:
                self.send_error(400, "Invalid command arguments")
                return
            line = cmd
        else:
            self.send_error(404, "Unknown command")
            return

        with lock:
            if cmd in {"CLEAR", "IDLE"}:
                hermes_board.clear_manual()
                ok = send(line) and hermes_board.sync(send, reset=True)
            else:
                ok = send(line)
                if cmd in SETTINGS:
                    if ok:
                        pending_settings.pop(cmd, None)
                    else:
                        pending_settings[cmd] = line
        self._command_result(ok)

    def _command_result(self, ok):
        self.send_response(200 if ok else 503)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.end_headers()
        self.wfile.write(b"Command accepted\n" if ok else b"Command not sent to board\n")

    def log_request(self, code="-", size="-"):
        log.info("HTTP %s", code)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", default="/dev/ttyACM0")
    ap.add_argument("--http", default="127.0.0.1:7788")
    ap.add_argument("--dry-run", action="store_true", help="run HTTP without opening a serial port")
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    if not args.dry_run:
        t = threading.Thread(target=serial_loop, args=(args.port,), daemon=True)
        t.start()
    else:
        log.info("dry-run mode: no serial port")

    host, _, port = args.http.partition(":")
    httpd = HTTPServer((host, int(port)), Handler)
    log.info("HTTP on http://%s:%s  (GET /RUN /DONE /ATTN /IDLE /WHITE /CT/<n> /LVL/<n> "
             "/ALERT/<hue>/<sat>/<ms> /PAIR /SCAN)", host, port)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
