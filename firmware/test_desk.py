"""Exercise the real serial producer without writing to its checkout."""
import subprocess
import sys
sys.path.insert(0, sys.argv[1])
from daemon import statusd

stream = bytearray()
frame = bytearray(12)
audio = []
class Sink:
    def write(self, data):
        stream.extend(data)
        snapshots = subprocess.run(['./test_sink'], input=stream, capture_output=True, check=True).stdout
        assert len(snapshots) == 13 * stream.count(10)
        frame[:] = snapshots[-13:-1]
        audio[:] = snapshots[12::13]
        return len(data)

statusd.ser['port'] = Sink()
statusd.sound_enabled = True
board = statusd.hermes_board
board.update_manual('WORK', 'RUN')
board.update_manual('ERR', 'ERR')
statusd.pending_settings['CT'] = 'CT 380'
assert statusd.restore_board() and frame[2] == frame[9] == 16
assert not any(audio)
assert stream.count(b'SOUND ON\n') == 1
assert statusd.send('TONE 440 100') and audio[-1] == 142
stream.append(0)  # USB suspend/resume. The host sees the same open port.
assert statusd.send('TONE 400 10') and audio[-1] == 156
assert stream.count(b'SOUND ON\n') == 1
board.update_manual('WORK', 'DONE')
assert board.sync(statusd.send) and frame[4] == 63 and not frame[2]
assert audio[-1] == 31
board.update_manual('ERR', None)
board.update_manual('WORK', 'RUN')
assert board.sync(statusd.send) and not frame[9]
board.update_manual('ERR', 'ATTN')
board.update_manual('WORK', 'DONE')
assert board.sync(statusd.send) and frame[4] == frame[9] == 63
assert stream.endswith(b'PULSE RED\nPULSE GREEN\n') and audio[-2:] == [16, 16]
stream.clear()
assert statusd.restore_board() and frame[4] == 16
assert not any(audio)
print('Desk: silent restore, one SOUND ON across resume, fresh manual tone, simultaneous DONE/ATTN with both LEDs and red audio passed.')
