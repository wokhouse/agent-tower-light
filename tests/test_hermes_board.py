import unittest

from daemon.hermes_board import HermesBoard


def row(number, state="RUN", title="Hermes"):
    return {"id": f"H{number:07X}", "state": state, "title": title}


class HermesBoardTest(unittest.TestCase):
    def setUp(self):
        self.lines = []
        self.now = 100.0
        self.board = HermesBoard(clock=lambda: self.now)

    def send(self, line):
        self.lines.append(line)
        return True

    def test_heartbeats_do_not_repeat_attention_command(self):
        attention = row(1, "ATTN")
        self.board.receive("a" * 32, [attention])
        self.board.sync(self.send)
        self.board.receive("a" * 32, [attention])
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["ROW T1 ATTN", "PULSE RED"])

    def test_source_expiry_drops_only_its_rows(self):
        self.board.receive("a" * 32, [row(1)])
        self.now += 8
        self.board.receive("b" * 32, [row(2, "IDLE")])
        self.board.sync(self.send)
        self.lines.clear()
        self.now += 13
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["DROP T1"])

    def test_reconnect_keeps_pending_desired_state(self):
        self.board.receive("a" * 32, [row(1, "DONE")])
        self.board.sync(lambda _: False)
        self.board.sync(self.send)
        self.board.sync(self.send, reset=True)
        self.assertEqual(self.lines, ["ROW T1 DONE", "PULSE GREEN", "ROW T1 DONE"])

    def test_idle_rows_do_not_use_slots_on_the_board(self):
        self.board.receive("a" * 32, [row(i, "IDLE") for i in range(8)])
        self.board.sync(self.send)
        self.assertEqual(self.lines, [])
        self.board.receive("b" * 32, [row(8, "ATTN")])
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["ROW T1 ATTN", "PULSE RED"])

    def test_new_attention_flashes_when_count_stays_the_same(self):
        self.board.receive("a" * 32, [row(1, "ATTN"), row(2)])
        self.board.sync(self.send)
        self.lines.clear()
        self.board.receive("a" * 32, [row(1), row(2, "ATTN")])
        self.board.sync(self.send)
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["PULSE RED"])

    def test_new_completion_pulses_when_done_count_stays_the_same(self):
        self.board.receive("a" * 32, [row(1), row(2, "DONE")])
        self.board.sync(self.send)
        self.lines.clear()
        self.board.receive("a" * 32, [row(1, "DONE"), row(2)])
        self.board.sync(self.send)
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["PULSE GREEN"])

    def test_manual_rows_keep_their_slots_at_full_hermes_capacity(self):
        for index in range(4):
            self.assertTrue(self.board.update_manual(str(index), "RUN"))
        self.assertFalse(self.board.update_manual("extra", "ATTN"))
        self.board.sync(self.send)
        self.assertEqual(len(self.lines), 4)
        self.lines.clear()
        self.board.receive("a" * 32, [row(i, "ERR") for i in range(8)])
        self.board.sync(self.send)
        self.assertEqual(self.board.sent, {"ERR": 8, "DONE": 0, "RUN": 4, "ATTN": 0})
        self.assertEqual(len(self.lines), 9)
        self.assertEqual(self.lines[-1], "PULSE RED")
        self.lines.clear()
        self.board.receive("a" * 32, [])
        self.board.sync(self.send)
        self.assertEqual(self.board.sent, {"ERR": 0, "DONE": 0, "RUN": 4, "ATTN": 0})
        self.assertEqual(len(self.lines), 8)

    def test_rejects_invalid_legacy_title_before_mutation(self):
        self.board.receive("a" * 32, [row(1)])
        with self.assertRaises(ValueError):
            self.board.receive("a" * 32, [row(1, title="Hello\nworld")])
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["ROW T1 RUN"])

    def test_older_plugin_worker_rows_count_as_working_but_never_as_finished(self):
        desktop = row(1, "RUN", "Desktop 0000001")
        self.board.receive("a" * 32, [desktop, row(2, "RUN", "Subagent 0000002"),
                                      row(3, "DONE", "Subagent 0000003")])
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["ROW T1 RUN", "ROW T2 RUN"])

    def test_older_plugin_worker_prompt_reaches_the_board(self):
        self.board.receive("a" * 32, [row(2, "ATTN", "Subagent 0000002")])
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["ROW T1 ATTN", "PULSE RED"])
