#!/usr/bin/env python3
"""statusd: host-side daemon for agent-status-light.

Exposes a tiny HTTP endpoint. Agent hooks (or you) GET a state name; the
daemon writes it as one line to the ESP32-C6 over USB serial. The firmware
is the source of truth for what a state means; this daemon just forwards.

Usage:
  python3 statusd.py --port /dev/ttyACM0            # flash port on the C6
  curl localhost:7788/RUN
  curl localhost:7788/DONE
  curl localhost:7788/ATTN
  curl localhost:7788/IDLE
  curl localhost:7788/WHITE   # re-apply the white baseline
  curl localhost:7788/CT/370  # white baseline color temperature (mired; 370 = 2700K)
  curl localhost:7788/LVL/200 # white baseline brightness (0-254)
  curl localhost:7788/PAIR    # open the Zigbee network for joining
  curl localhost:7788/SCAN    # re-run discovery/binding

States are re-sent after a serial reconnect, so replugging the cable or
restarting this daemon does not lose the current light state.
"""

import argparse
import logging
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

VALID = {"RUN", "DONE", "ATTN", "IDLE", "WHITE", "CT", "LVL", "PAIR", "SCAN", "HELP"}

log = logging.getLogger("statusd")

state: dict[str, str] = {"current": "IDLE"}  # last state the device should show
lock = threading.Lock()
ser: dict[str, Any] = {"port": None}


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
            try:
                s.close()
            except Exception:
                pass
            ser["port"] = None
            return False


def serial_loop(port: str) -> None:
    import serial  # lazy: allow --dry-run without pyserial

    while True:
        if ser["port"] is None:
            try:
                ser["port"] = serial.Serial(port, 115200, timeout=1)
                log.info("opened %s", port)
                time.sleep(2)  # let the firmware finish booting after DTR reset
                with lock:
                    cur = state["current"]
                if cur != "IDLE":
                    send(cur)  # restore the light after a reconnect
            except Exception as e:
                log.warning("cannot open %s: %s (retry in 5 s)", port, e)
                time.sleep(5)
        else:
            time.sleep(1)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        parts = [p for p in self.path.strip("/").upper().split("/") if p]
        cmd = parts[0] if parts else ""
        line = cmd
        if cmd in ("CT", "LVL"):
            if len(parts) != 2 or not parts[1].isdigit():
                self.send_response(404)
                self.end_headers()
                self.wfile.write(b"usage: /CT/<140-600 mired> or /LVL/<0-254>\n")
                return
            line = f"{cmd} {int(parts[1])}"
        if cmd not in VALID:
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b"commands: RUN DONE ATTN IDLE WHITE CT/<mired> LVL/<0-254> PAIR SCAN\n")
            return
        if cmd in VALID - {"PAIR", "SCAN", "CT", "LVL"}:
            state["current"] = cmd
        ok = send(line)
        if not ok and cmd in {"RUN", "DONE", "ATTN", "IDLE"}:
            send(line)  # one retry after serial_loop may have reopened
        self.send_response(200 if ok else 503)
        self.end_headers()
        self.wfile.write((f"{line} -> {'serial' if ok else 'no serial device'}\n").encode())

    def log_message(self, format, *args):
        log.info("%s %s", self.address_string(), format % args)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", default="/dev/ttyACM0")
    ap.add_argument("--http", default="127.0.0.1:7788")
    ap.add_argument("--dry-run", action="store_true", help="no serial; print commands only")
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    if not args.dry_run:
        t = threading.Thread(target=serial_loop, args=(args.port,), daemon=True)
        t.start()
    else:
        log.info("dry-run mode: commands are logged, not sent")

    host, _, port = args.http.partition(":")
    httpd = HTTPServer((host, int(port)), Handler)
    log.info("HTTP on http://%s:%s  (GET /RUN /DONE /ATTN /IDLE /WHITE /CT/<n> /LVL/<n> /PAIR /SCAN)", host, port)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
