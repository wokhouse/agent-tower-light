"""Report local Hermes session state to statusd without reading chat content."""

import hashlib
import http.client
import json
import logging
import re
import threading
import time
import uuid
from dataclasses import dataclass, field


PRIORITY = {"ERR": 0, "ATTN": 1, "RUN": 2, "DONE": 3, "IDLE": 4}
DISPLAY_ROWS = 8
DONE_SECONDS = 60
INACTIVE_SECONDS = 900
HEARTBEAT_SECONDS = 4
VIEWER_IDLE_LIMIT = 60  # Same freshness window as Hermes Desktop presence.
LOG = logging.getLogger(__name__)


@dataclass
class Session:
    id: str
    title: str
    updated: float
    turns: set[str] = field(default_factory=set)
    prompts: set[str] = field(default_factory=set)
    resting: str = "IDLE"
    delegated: bool = False

    def state(self, now):
        if self.prompts:
            return "ATTN"
        if self.turns:
            return "RUN"
        if self.resting == "DONE" and now - self.updated >= DONE_SECONDS:
            return "IDLE"
        return self.resting


class StatusBridge:
    def __init__(self, port=7788, *, clock=time.monotonic, session_viewers=None):
        self.port = port
        self.clock = clock
        self.session_viewers = session_viewers
        self.source = uuid.uuid4().hex
        self.sessions: dict[str, Session] = {}
        self.lock = threading.Lock()
        self.changed = threading.Event()
        self.stopped = threading.Event()
        self.worker = None

    def _session(self, session_id, platform):
        if session_id not in self.sessions:
            sid = "H" + hashlib.sha256(session_id.encode()).hexdigest()[:7].upper()
            surface = re.sub(r"[^a-zA-Z0-9 -]", "", str(platform or ""))[:16].strip()
            self.sessions[session_id] = Session(sid, f"{surface.title() or 'Hermes'} {sid[1:]}", self.clock())
        session = self.sessions[session_id]
        if str(platform or "").casefold() == "subagent":
            session.delegated = True
        return session

    def _has_active_viewer(self):
        if self.session_viewers is None:
            return False
        try:
            # can_alert is null without a presence report for this session.
            # Attachment or recent input alone does not imply that the reply is in view.
            return any(
                isinstance(viewer.get("can_alert"), bool)
                and (idle := viewer.get("idle_seconds")) is not None
                and 0 <= idle < VIEWER_IDLE_LIMIT
                for viewer in self.session_viewers()
            )
        except Exception:
            LOG.debug("Status light could not read session presence", exc_info=True)
            return False

    def track(self, event, *, session_id=None, platform=None, turn_id=None,
              request_id=None, completed=False, failed=False, interrupted=False, **_):
        if not isinstance(session_id, str) or not session_id:
            return
        # The lookup needs this hook's Hermes context and can call the gateway.
        # Do not hold the snapshot lock across it.
        seen = (event == "on_session_end" and completed and not failed and not interrupted
                and self._has_active_viewer())
        with self.lock:
            if event in {"on_session_finalize", "on_session_reset", "on_session_delete"}:
                if self.sessions.pop(session_id, None) is not None:
                    self.changed.set()
                return
            session = self.sessions.get(session_id)
            if event == "on_session_end":
                if session is None or not turn_id or turn_id not in session.turns:
                    return
                session.turns.remove(turn_id)
                if not session.turns:
                    session.prompts.clear()
                    if interrupted:
                        session.resting = "IDLE"
                    elif failed:
                        session.resting = "ERR"
                    else:
                        session.resting = "DONE" if completed and not seen else "IDLE"
            elif event == "on_human_input_resolved":
                if session is None or request_id not in session.prompts:
                    return
                session.prompts.remove(request_id)
            elif event == "on_human_input_request" and request_id:
                session = self._session(session_id, platform)
                session.prompts.add(request_id)
            elif event == "pre_llm_call" and turn_id:
                session = self._session(session_id, platform)
                session.turns.add(turn_id)
                session.resting = "IDLE"
            elif event == "on_session_open":
                session = self._session(session_id, platform)
                if session.resting == "DONE":
                    session.resting = "IDLE"
            else:
                return
            session.updated = self.clock()
            self.changed.set()

    def hooks(self):
        from functools import partial

        return {name: partial(self.track, name) for name in (
            "on_session_open", "pre_llm_call", "on_session_end", "on_human_input_request",
            "on_human_input_resolved", "on_session_finalize", "on_session_reset", "on_session_delete",
        )}

    def snapshot(self):
        now = self.clock()
        with self.lock:
            for sid, session in list(self.sessions.items()):
                if not (session.turns or session.prompts) and now - session.updated >= INACTIVE_SECONDS:
                    del self.sessions[sid]
            rows = [(session, session.state(now)) for session in self.sessions.values()]
            # A running delegated worker counts as active work. When it ends,
            # drop it: it never lands in the finished band. Keep its alerts.
            visible = ((session, state) for session, state in rows
                       if not session.delegated or state in {"RUN", "ATTN", "ERR"})
            selected = sorted(visible, key=lambda item: (PRIORITY[item[1]], -item[0].updated))[:DISPLAY_ROWS]
            return [{"id": s.id, "state": state, "title": s.title} for s, state in selected]

    def _publish(self, rows):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=0.5)
        try:
            conn.request("POST", "/hermes", json.dumps({"source": self.source, "rows": rows}),
                         {"Content-Type": "application/json"})
            with conn.getresponse() as response:
                return response.status == 204
        except (OSError, http.client.HTTPException):
            return False
        finally:
            conn.close()

    def _run(self):
        advertised = False
        while not self.stopped.is_set():
            self.changed.wait(HEARTBEAT_SECONDS)
            self.changed.clear()
            if self.stopped.is_set():
                break
            rows = self.snapshot()
            if rows or advertised:
                if self._publish(rows):
                    advertised = bool(rows)

    def start(self):
        self.worker = threading.Thread(target=self._run, name="agent-status-light", daemon=True)
        self.worker.start()

    def stop(self):
        self.stopped.set()
        self.changed.set()


def register(ctx):
    bridge = StatusBridge(port=int(ctx.get_config("port", 7788)),
                          session_viewers=getattr(ctx, "session_viewers", None))
    for event, callback in bridge.hooks().items():
        ctx.register_hook(event, callback)
    ctx.on_unload(bridge.stop)
    bridge.start()
