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
        self.assertEqual(self.lines, ["ROW H0000001 ATTN Hermes"])

    def test_source_expiry_drops_only_its_rows(self):
        self.board.receive("a" * 32, [row(1)])
        self.now += 8
        self.board.receive("b" * 32, [row(2, "IDLE")])
        self.board.sync(self.send)
        self.lines.clear()
        self.now += 13
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["DROP H0000001"])

    def test_reconnect_keeps_pending_desired_state(self):
        self.board.receive("a" * 32, [row(1, "DONE")])
        self.board.sync(lambda _: False)
        self.board.sync(self.send)
        self.board.sync(self.send, reset=True)
        self.assertEqual(self.lines, ["ROW H0000001 DONE Hermes"] * 2)

    def test_attention_takes_an_idle_slot_when_display_is_full(self):
        self.board.receive("a" * 32, [row(i, "IDLE") for i in range(8)])
        self.board.sync(self.send)
        self.lines.clear()
        self.board.receive("b" * 32, [row(8, "ATTN")])
        self.board.sync(self.send)
        self.assertEqual(len(self.lines), 2)
        self.assertTrue(self.lines[0].startswith("DROP "))
        self.assertEqual(self.lines[1], "ROW H0000008 ATTN Hermes")

    def test_rejects_command_injection_before_mutation(self):
        self.board.receive("a" * 32, [row(1)])
        with self.assertRaises(ValueError):
            self.board.receive("a" * 32, [row(1, title="Hello\nCLEAR")])
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["ROW H0000001 RUN Hermes"])

    def test_older_plugin_worker_rows_count_as_working_but_never_as_finished(self):
        desktop = row(1, "RUN", "Desktop 0000001")
        self.board.receive("a" * 32, [desktop, row(2, "RUN", "Subagent 0000002"),
                                      row(3, "DONE", "Subagent 0000003")])
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["ROW H0000002 RUN Subagent 0000002",
                                      "ROW H0000001 RUN Desktop 0000001"])

    def test_older_plugin_worker_prompt_reaches_the_board(self):
        self.board.receive("a" * 32, [row(2, "ATTN", "Subagent 0000002")])
        self.board.sync(self.send)
        self.assertEqual(self.lines, ["ROW H0000002 ATTN Subagent 0000002"])
