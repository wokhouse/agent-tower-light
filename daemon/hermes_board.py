"""Select the visible Hermes rows from live plugin snapshots."""

import re
import time
from dataclasses import dataclass


PRIORITY = {"ERR": 0, "ATTN": 1, "RUN": 2, "DONE": 3, "IDLE": 4}
DISPLAY_ROWS = 8
SOURCE_LIMIT = 64
LEASE_SECONDS = 20


@dataclass(frozen=True)
class Row:
    id: str
    state: str
    title: str

    @classmethod
    def parse(cls, data):
        if not isinstance(data, dict):
            raise ValueError("invalid row")
        sid, state, title = (data.get(key) for key in ("id", "state", "title"))
        if not isinstance(sid, str) or not isinstance(state, str) or not isinstance(title, str):
            raise ValueError("invalid row fields")
        if not re.fullmatch(r"H[0-9A-F]{7}", sid) or state not in PRIORITY:
            raise ValueError("invalid row identity or state")
        if not re.fullmatch(r"[ -~]{1,32}", title) or not title.strip():
            raise ValueError("invalid display title")
        return cls(sid, state, title)

    def as_dict(self):
        return {"id": self.id, "state": self.state, "title": self.title}


class HermesBoard:
    """Call from one thread at a time. Remember only rows written to serial."""

    def __init__(self, *, clock=time.monotonic):
        self.clock = clock
        self.sources = {}
        self.sent: dict[str, Row] = {}

    def receive(self, source, data):
        if not isinstance(source, str) or not re.fullmatch(r"[0-9a-f]{32}", source):
            raise ValueError("invalid source")
        if not isinstance(data, list) or len(data) > DISPLAY_ROWS:
            raise ValueError("invalid row count")
        rows = [Row.parse(item) for item in data]
        if len({row.id for row in rows}) != len(rows):
            raise ValueError("duplicate row")
        # Older plugins identify a worker by this generated title and suffix.
        # A worker may count as working, but its finished row never counts as finished.
        rows = [row for row in rows if row.state in {"RUN", "ATTN", "ERR"} or row.title != f"Subagent {row.id[1:]}"]
        self._expire()
        if not rows:
            self.sources.pop(source, None)
            return
        if source not in self.sources and len(self.sources) >= SOURCE_LIMIT:
            raise ValueError("too many sources")
        self.sources[source] = (self.clock() + LEASE_SECONDS, rows)

    def _expire(self):
        now = self.clock()
        for source, (expires, _) in list(self.sources.items()):
            if expires <= now:
                del self.sources[source]

    def desired(self):
        self._expire()
        # Prefer the most urgent copy when two Hermes processes report one session.
        snapshots = sorted(self.sources.values(), key=lambda entry: -entry[0])
        rows = sorted((row for _, rows in snapshots for row in rows), key=lambda row: PRIORITY[row.state])
        unique = {}
        for row in rows:
            unique.setdefault(row.id, row)
        return {row.id: row for row in list(unique.values())[:DISPLAY_ROWS]}

    def sync(self, send, *, reset=False):
        if reset:
            self.sent.clear()
        desired = self.desired()
        for sid in self.sent.keys() - desired.keys():
            if not send(f"DROP {sid}"):
                return
            del self.sent[sid]
        # Firmware puts the last DONE update first. Send oldest first.
        for sid, row in reversed(list(desired.items())):
            if row == self.sent.get(sid):
                continue
            if not send(f"ROW {sid} {row.state} {row.title}"):
                return
            self.sent[sid] = row
