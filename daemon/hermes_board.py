"""Reduce host session states to anonymous counts for the tower."""

import re
import time
from dataclasses import dataclass


PRIORITY = {"ERR": 0, "ATTN": 1, "RUN": 2, "DONE": 3, "IDLE": 4}
STATES = ("ERR", "DONE", "RUN", "ATTN")  # Send new attention slots last so they flash.
DISPLAY_ROWS = 8
BOARD_ROWS = 12  # ASL_MAX_SESSIONS in the firmware.
MANUAL_ROWS = BOARD_ROWS - DISPLAY_ROWS
SOURCE_LIMIT = 64
LEASE_SECONDS = 20


@dataclass(frozen=True)
class Row:
    id: str
    state: str

    @classmethod
    def parse(cls, data):
        if not isinstance(data, dict):
            raise ValueError("invalid row")
        sid, state = (data.get(key) for key in ("id", "state"))
        if not isinstance(sid, str) or not isinstance(state, str):
            raise ValueError("invalid row fields")
        if not re.fullmatch(r"H[0-9A-F]{7}", sid) or state not in PRIORITY:
            raise ValueError("invalid row identity or state")
        if "title" in data:
            title = data["title"]
            if not isinstance(title, str) or not re.fullmatch(r"[ -~]{1,32}", title) or not title.strip():
                raise ValueError("invalid legacy title")
        return cls(sid, state)


class HermesBoard:
    """Call from one thread at a time. Keep identities on the host."""

    def __init__(self, *, clock=time.monotonic):
        self.clock = clock
        self.sources = {}
        self._manual = {}
        self._slots: dict[int, str] = {}
        self._sent_attention = set()

    def update_manual(self, sid, state):
        if state is None:
            self._manual.pop(sid, None)
        elif sid not in self._manual and len(self._manual) >= MANUAL_ROWS:
            return False
        else:
            self._manual[sid] = state
        return True

    def clear_manual(self):
        self._manual.clear()

    def receive(self, source, data):
        if not isinstance(source, str) or not re.fullmatch(r"[0-9a-f]{32}", source):
            raise ValueError("invalid source")
        if not isinstance(data, list) or len(data) > DISPLAY_ROWS:
            raise ValueError("invalid row count")
        rows = [Row.parse(item) for item in data]
        if len({row.id for row in rows}) != len(rows):
            raise ValueError("duplicate row")
        # Use an older plugin's worker label only at HTTP intake. Count the
        # worker while active, but discard its finished or idle row.
        rows = [row for row, item in zip(rows, data)
                if row.state in {"RUN", "ATTN", "ERR"} or item.get("title") != f"Subagent {row.id[1:]}"]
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

    def _display(self):
        self._expire()
        # Prefer the most urgent copy when two Hermes processes report one session.
        snapshots = sorted(self.sources.values(), key=lambda entry: -entry[0])
        rows = sorted((row for _, rows in snapshots for row in rows if row.state != "IDLE"),
                      key=lambda row: PRIORITY[row.state])
        unique = {}
        for row in rows:
            unique.setdefault(row.id, row.state)
        selected = [(("hermes", sid), state) for sid, state in list(unique.items())[:DISPLAY_ROWS]]
        selected.extend((("manual", sid), state) for sid, state in self._manual.items())
        counts: dict[str, int] = dict.fromkeys(STATES, 0)
        attention = set()
        for key, state in selected:
            counts[state] += 1
            if state == "ATTN":
                attention.add(key)
        return counts, attention

    def desired(self):
        return self._display()[0]

    @property
    def sent(self):
        counts: dict[str, int] = dict.fromkeys(STATES, 0)
        for state in self._slots.values():
            counts[state] += 1
        return counts

    def sync(self, send, *, reset=False, flash_manual=None):
        if reset:
            self._slots.clear()
            self._sent_attention.clear()
        desired, attention = self._display()
        flash = bool(attention - self._sent_attention) or ("manual", flash_manual) in attention

        # Keep slots that match the new counts. Reuse surplus slots before
        # allocating new ones so one state transition does not turn the bulb off.
        needed = desired.copy()
        surplus = []
        for slot, state in sorted(self._slots.items()):
            if needed[state]:
                needed[state] -= 1
            else:
                surplus.append(slot)
        free = surplus + [slot for slot in range(1, BOARD_ROWS + 1) if slot not in self._slots]
        changes = [state for state in STATES for _ in range(needed[state])]
        for slot in surplus[len(changes):]:
            if not send(f"DROP T{slot}"):
                return False
            del self._slots[slot]
        for slot, state in zip(free, changes):
            if not send(f"ROW T{slot} {state}"):
                return False
            self._slots[slot] = state
        # A new ATTN slot already flashes. If the count did not grow, the
        # firmware can flash again without changing an existing slot's state.
        if flash and not needed["ATTN"]:
            slot = min((slot for slot, state in self._slots.items() if state == "ATTN"), default=None)
            if slot is not None and not send(f"ATTN T{slot}"):
                return False
        self._sent_attention = attention
        return True
