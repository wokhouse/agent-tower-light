#!/usr/bin/env python3
"""statusd: host-side daemon for agent-tower-light.

Exposes a tiny HTTP endpoint. Agent hooks (or you) GET a state name; the
daemon writes it as one line to the ESP32-C6 over USB serial. The firmware
is the source of truth for what a state means; this daemon just forwards.

Usage:
  python3 statusd.py --port /dev/ttyACM0            # flash port on the C6
  curl localhost:7788/NEW/dfs1/paper%20trading   # add a session with a title
  curl localhost:7788/RUN/dfs1                   # set a session's state
  curl localhost:7788/DONE/dfs1                  # finished: floats to top
  curl localhost:7788/ATTN/dfs1                  # needs you: bulb flashes the alert color
  curl localhost:7788/DROP/dfs1                  # remove a session
  curl localhost:7788/CLEAR                      # clear manual rows and restore live Hermes rows
  curl localhost:7788/RUN                        # bare form: acts on id "main"
  curl localhost:7788/IDLE
  curl localhost:7788/WHITE   # re-apply the white baseline
  curl localhost:7788/CT/370  # white baseline color temperature (mired; 370 = 2700K)
  curl localhost:7788/LVL/200 # white baseline brightness (0-254)
  curl localhost:7788/ALERT/0/254/1000  # alert color + hold: hue/sat 0-254, ms 100-60000
                                        # (hue: 0 red, 21 orange, 85 green, 170 blue, 210 purple)
  curl localhost:7788/PAIR    # open the Zigbee network for joining
  curl localhost:7788/SCAN    # re-run discovery/binding
  curl localhost:7788/TOK/dfs1/12345  # report session dfs1's CUMULATIVE token count
                                     # daemon derives the 24 h total and tokens/s
                                     # and pushes a USAGE line to the firmware

Token reports are the caller's job: whatever drives a session (a bot hook, a
cron) GETs /TOK/<id>/<cumulative-tokens> with its own usage counter. The
daemon keeps a short history per session, computes the all-session 24 h
total and a sliding 2-minute tokens/s rate, and refreshes USAGE every 30 s.
A cumulative value that drops is treated as a session restart (new baseline).

The daemon sends recent commands and current Hermes rows after a serial
reconnect. A daemon restart clears its in-memory history. Active Hermes
plugins send fresh snapshots.
"""

import argparse
import json
import logging
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any
from urllib.parse import unquote

if __package__:
    from .hermes_board import HermesBoard
else:
    from hermes_board import HermesBoard

VALID = {"NEW", "RUN", "DONE", "ATTN", "ERR", "TOK", "DROP", "CLEAR", "IDLE",
         "WHITE", "CT", "LVL", "ALERT", "PAIR", "SCAN", "HELP"}

log = logging.getLogger("statusd")

replay: list[str] = []  # state-carrying lines, in order; re-sent after a reconnect
lock = threading.RLock()
ser: dict[str, Any] = {"port": None}
hermes_board = HermesBoard()

USAGE_WINDOW = 24 * 3600
RATE_WINDOW = 120
usage: dict[str, deque] = {}  # sid -> deque of (ts, cumulative_tokens)


def tok_report(sid: str, cum: int) -> None:
    now = time.time()
    dq = usage.setdefault(sid, deque(maxlen=400))
    dq.append((now, max(0, cum)))
    # keep one sample older than the 24 h window as the baseline
    while len(dq) > 2 and dq[1][0] < now - USAGE_WINDOW - 3600:
        dq.popleft()


def usage_totals(now: float) -> tuple[int, int]:
    """Per-session deltas, clamped at zero each, then summed. A restarted
    session contributes 0 instead of cancelling other sessions' totals."""
    t24 = rate10 = 0
    for dq in usage.values():
        if not dq:
            continue
        last = dq[-1][1]
        b24 = dq[0][1]
        brt = dq[0][1]
        for ts, cum in dq:
            if ts <= now - USAGE_WINDOW:
                b24 = cum
            else:
                break
        for ts, cum in dq:
            if ts <= now - RATE_WINDOW:
                brt = cum
            else:
                break
        t24 += max(0, last - b24)
        rate10 += max(0, (last - brt) * 10 // RATE_WINDOW)
    return t24, rate10


def push_usage() -> tuple[int, int, bool]:
    """Recompute and forward the USAGE line. Only the newest one is replayed."""
    t24, rate10 = usage_totals(time.time())
    line = f"USAGE {t24} {rate10}"
    with lock:
        replay[:] = [l for l in replay if not l.startswith("USAGE ")]
        replay.append(line)
        del replay[:-40]
    return t24, rate10, send(line)


def usage_pump() -> None:
    while True:
        time.sleep(30)
        if usage:
            push_usage()  # rate decays to zero when reports stop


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


def remember(line: str) -> None:
    """Track the command so a firmware reboot can be undone after reconnect."""
    if line.split(" ", 1)[0] in ("NEW", "RUN", "DONE", "ATTN", "ERR", "DROP", "CLEAR", "IDLE", "CT", "LVL"):
        with lock:
            replay.append(line)
            del replay[:-40]  # bounded history


def serial_loop(port: str) -> None:
    import serial  # lazy: allow --dry-run without pyserial

    while True:
        if ser["port"] is None:
            try:
                s = serial.Serial(port, 115200, timeout=0, write_timeout=0.5, exclusive=True)
                time.sleep(2)  # let the firmware finish booting after DTR reset
                with lock:
                    ser["port"] = s
                    log.info("opened %s", port)
                    if send("CLEAR") and all(send(line) for line in replay):
                        hermes_board.sync(send, reset=True)
            except Exception as e:
                log.warning("cannot open %s: %s (retry in 5 s)", port, e)
                time.sleep(5)
        else:
            with lock:
                s = ser["port"]
                if s is not None:
                    try:
                        s.read(min(s.in_waiting, 4096))
                    except OSError as e:
                        log.warning("serial device disconnected: %s", e)
                        s.close()
                        ser["port"] = None
                    else:
                        hermes_board.sync(send)
            time.sleep(1)


class Handler(BaseHTTPRequestHandler):
    timeout = 2

    def _local_hermes_client(self):
        return self.client_address[0] == "127.0.0.1" and self.headers.get("Origin") is None

    def do_POST(self):
        if self.path != "/hermes":
            self.send_error(404)
            return
        if not self._local_hermes_client():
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
                hermes_board.receive(data.get("source"), data.get("rows"))
                hermes_board.sync(send)
        except (ValueError, TimeoutError, RecursionError):
            self.send_error(400, "Invalid Hermes snapshot")
            return
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        if self.path == "/hermes":
            if not self._local_hermes_client():
                self.send_error(403)
                return
            with lock:
                body = json.dumps({
                    "serial_connected": ser["port"] is not None,
                    "desired": [row.as_dict() for row in hermes_board.desired().values()],
                    "sent": [row.as_dict() for row in hermes_board.sent.values()],
                }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        # keep session titles as typed; only command words are upper-case
        parts = [unquote(p) for p in self.path.strip("/").split("/") if p]
        cmd = parts[0].upper() if parts else ""
        if cmd not in VALID:
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b"commands: NEW/<id>/<title> RUN|DONE|ATTN|ERR|DROP/<id> "
                             b"TOK/<id>/<cum> CLEAR IDLE WHITE CT/<mired> LVL/<0-254> "
                             b"ALERT/<hue>/<sat>/<ms> PAIR SCAN\n")
            return
        line = cmd
        if cmd == "TOK":
            if len(parts) != 3 or not parts[2].isdigit():
                self.send_response(404)
                self.end_headers()
                self.wfile.write(b"usage: /TOK/<id>/<cumulative-token-count>\n")
                return
            tok_report(parts[1].upper(), int(parts[2]))
            t24, rate10, ok = push_usage()
            self.send_response(200 if ok else 503)
            self.end_headers()
            self.wfile.write(f"tracked; 24h={t24} tokens rate={rate10 / 10:.1f} t/s -> "
                             f"{'serial' if ok else 'no serial device (queued for reconnect)'}\n".encode())
            return
        if cmd in ("CT", "LVL"):
            if len(parts) != 2 or not parts[1].isdigit():
                self.send_response(404)
                self.end_headers()
                self.wfile.write(b"usage: /CT/<140-600 mired> or /LVL/<0-254>\n")
                return
            v = int(parts[1])  # normalize: isdigit() accepts non-ASCII digits; the firmware must see ASCII
            if (cmd == "CT" and not 140 <= v <= 600) or (cmd == "LVL" and not v <= 254):
                self.send_response(404)
                self.end_headers()
                self.wfile.write(b"usage: /CT/<140-600 mired> or /LVL/<0-254>\n")
                return
            line = f"{cmd} {v}"
        elif cmd == "ALERT":
            usage = (b"usage: /ALERT/<hue 0-254>/<sat 0-254>/<ms 100-60000>  "
                     b"(hue: 0 red, 21 orange, 85 green, 170 blue, 210 purple)\n")
            if len(parts) != 4 or not all(p.isdigit() for p in parts[1:]):
                self.send_response(404)
                self.end_headers()
                self.wfile.write(usage)
                return
            h, s, ms = (int(p) for p in parts[1:])  # normalize away any non-ASCII digits
            if not (h <= 254 and s <= 254 and 100 <= ms <= 60000):
                self.send_response(404)
                self.end_headers()
                self.wfile.write(usage)
                return
            line = f"ALERT {h} {s} {ms}"
        elif cmd == "NEW":
            if len(parts) < 3:
                self.send_response(404)
                self.end_headers()
                self.wfile.write(b"usage: /NEW/<id>/<title words>\n")
                return
            line = f"NEW {parts[1].upper()} " + " ".join(parts[2:])
        elif cmd in ("RUN", "DONE", "ATTN", "ERR", "DROP"):
            if len(parts) >= 2:
                line = f"{cmd} {parts[1].upper()}"
        with lock:
            remember(line)
            ok = send(line)
            if ok and cmd in {"CLEAR", "IDLE"}:
                hermes_board.sync(send, reset=True)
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
    threading.Thread(target=usage_pump, daemon=True).start()

    host, _, port = args.http.partition(":")
    httpd = HTTPServer((host, int(port)), Handler)
    log.info("HTTP on http://%s:%s  (GET /RUN /DONE /ATTN /IDLE /WHITE /CT/<n> /LVL/<n> "
             "/ALERT/<hue>/<sat>/<ms> /PAIR /SCAN)", host, port)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
