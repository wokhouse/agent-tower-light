import importlib.util
import sys
import unittest
from pathlib import Path


PLUGIN = Path(__file__).resolve().parents[1] / "hermes" / "agent-status-light" / "__init__.py"
spec = importlib.util.spec_from_file_location("asl_hermes_plugin", PLUGIN)
assert spec is not None and spec.loader is not None
plugin = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = plugin
spec.loader.exec_module(plugin)


class HermesHooksTest(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.bridge = plugin.StatusBridge(clock=lambda: self.now)
        self.hooks = self.bridge.hooks()

    def emit(self, event, session_id="s", **fields):
        return self.hooks[event](session_id=session_id, platform="desktop", **fields)

    def phases(self):
        return [row["state"] for row in self.bridge.snapshot()]

    def test_open_run_pending_prompts_done_then_idle(self):
        self.emit("on_session_open")
        self.assertEqual(self.phases(), ["IDLE"])
        self.assertIsNone(self.emit("pre_llm_call", turn_id="t", user_message="private"))
        self.assertEqual(self.phases(), ["RUN"])
        for request in ("p1", "p2"):
            self.emit("on_human_input_request", request_id=request, prompt="private")
        self.assertEqual(self.phases(), ["ATTN"])
        self.emit("on_human_input_resolved", request_id="p1")
        self.assertEqual(self.phases(), ["ATTN"])
        self.emit("on_human_input_resolved", request_id="p2")
        self.assertEqual(self.phases(), ["RUN"])
        self.emit("on_session_end", turn_id="t", completed=True)
        self.assertEqual(self.phases(), ["DONE"])
        self.assertNotIn("private", str(self.bridge.snapshot()))
        self.now += 61
        self.assertEqual(self.phases(), ["IDLE"])
        self.emit("on_session_finalize")
        self.assertEqual(self.phases(), [])

    def test_snapshot_has_only_local_row_key_and_state(self):
        self.emit("pre_llm_call", turn_id="t")
        self.assertEqual(set(self.bridge.snapshot()[0]), {"id", "state"})

    def test_failed_and_interrupted_turns_are_distinct(self):
        self.emit("pre_llm_call", turn_id="t")
        self.emit("on_session_end", turn_id="t", failed=True)
        self.assertEqual(self.phases(), ["ERR"])
        self.emit("pre_llm_call", turn_id="u")
        self.emit("on_session_end", turn_id="t", completed=True)
        self.assertEqual(self.phases(), ["RUN"])
        self.emit("on_session_end", turn_id="u", interrupted=True, failed=True)
        self.assertEqual(self.phases(), ["IDLE"])

    def test_completion_with_an_active_viewer_goes_straight_to_idle(self):
        viewers = [{"idle_seconds": 12, "basis": "page", "can_alert": False}]
        self.bridge = plugin.StatusBridge(clock=lambda: self.now, session_viewers=lambda: viewers)
        self.hooks = self.bridge.hooks()
        self.emit("pre_llm_call", turn_id="t")
        self.emit("on_session_end", turn_id="t", completed=True)
        self.assertEqual(self.phases(), ["IDLE"])

    def test_stale_presence_or_attachment_alone_leaves_completion_visible(self):
        viewers = [
            {"idle_seconds": 60, "basis": "page", "can_alert": True},
            {"idle_seconds": 1, "basis": "input", "can_alert": None},
        ]
        self.bridge = plugin.StatusBridge(clock=lambda: self.now, session_viewers=lambda: viewers)
        self.hooks = self.bridge.hooks()
        self.emit("pre_llm_call", turn_id="t")
        self.emit("on_session_end", turn_id="t", completed=True)
        self.assertEqual(self.phases(), ["DONE"])

    def test_opening_a_finished_session_clears_only_that_completion(self):
        for sid in ("a", "b"):
            self.emit("pre_llm_call", session_id=sid, turn_id="t")
            self.emit("on_session_end", session_id=sid, turn_id="t", completed=True)
        self.assertEqual(self.phases(), ["DONE", "DONE"])
        self.emit("on_session_open", session_id="a", reason="resume")
        self.assertEqual(self.phases(), ["DONE", "IDLE"])

    def test_other_sessions_do_not_lose_their_state_on_close(self):
        self.emit("pre_llm_call", session_id="a", turn_id="t")
        self.emit("on_human_input_request", session_id="b", request_id="p")
        rows = self.bridge.snapshot()
        self.assertEqual([row["state"] for row in rows], ["ATTN", "RUN"])
        self.assertEqual(len({row["id"] for row in rows}), 2)
        self.emit("on_session_delete", session_id="b")
        self.assertEqual(self.phases(), ["RUN"])

    def test_at_most_eight_rows_and_active_rows_outlast_idle_rows(self):
        self.emit("pre_llm_call", session_id="active", turn_id="t")
        for index in range(12):
            self.emit("on_session_open", session_id=str(index))
        self.assertEqual(self.phases(), ["RUN"] + ["IDLE"] * 7)
        self.now += 901
        self.assertEqual(self.phases(), ["RUN"])

    def test_delegated_worker_counts_as_working_then_leaves_without_a_finished_row(self):
        self.hooks["pre_llm_call"](session_id="worker", platform="subagent", turn_id="u")
        self.assertEqual(self.phases(), ["RUN"])
        self.hooks["on_session_end"](session_id="worker", platform="subagent", turn_id="u", completed=True)
        self.assertEqual(self.phases(), [])

    def test_many_delegated_workers_are_capped_and_add_no_finished_rows(self):
        self.emit("pre_llm_call", session_id="parent", turn_id="t")
        for i in range(10):
            self.hooks["pre_llm_call"](session_id=f"worker-{i}", platform="subagent", turn_id="u")
        self.hooks["on_session_end"](session_id="worker-9", platform="subagent", turn_id="u", completed=True)
        phases = self.phases()
        self.assertEqual(len(phases), 8)
        self.assertNotIn("DONE", phases)

    def test_delegated_worker_human_input_still_takes_priority(self):
        self.hooks["pre_llm_call"](session_id="worker", platform="subagent", turn_id="u")
        self.hooks["on_human_input_request"](session_id="worker", request_id="p")
        self.assertEqual(self.phases(), ["ATTN"])
        self.hooks["on_human_input_resolved"](session_id="worker", request_id="p")
        self.assertEqual(self.phases(), ["RUN"])
        self.hooks["on_session_end"](session_id="worker", platform="subagent", turn_id="u", completed=True)
        self.assertEqual(self.phases(), [])
