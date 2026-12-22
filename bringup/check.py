"""Exercise the local tool and HTTP daemon through a PTY and the firmware register harness."""
import http.client
import importlib.util
import json
import os
import pty
from pathlib import Path
import selectors
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
from http.server import HTTPServer

import serial

here = Path(__file__).resolve().parent
fw = Path(os.environ.get('SOUND_FIRMWARE', here.parent / 'sound-firmware'))
desk = Path(os.environ.get('DESK_ROOT', Path.home() / 'projects/agent-tower-light'))
sys.path.insert(0, str(desk))
from daemon import statusd

spec = importlib.util.spec_from_file_location('sound_plugin', desk / 'hermes/agent-status-light/__init__.py')
plugin = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = plugin
spec.loader.exec_module(plugin)


def check():
    master, slave = pty.openpty()
    try:
        with HTTPServer(('127.0.0.1', 0), statusd.Handler) as server, serial.Serial(os.ttyname(slave), timeout=0) as port:
            statusd.ser['port'] = port
            assert statusd.restore_board()
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            tool = plugin.StatusBridge(port=server.server_port).tower_sound
            def call(**args):
                result = json.loads(tool(args))
                assert result == {'sent': True}, result
            def states(state):
                conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                try:
                    payload = {'source': 'a'*32, 'rows': [{'id': 'H1000001', 'state': state}]}
                    conn.request('POST', '/hermes', json.dumps(payload), {'Content-Type': 'application/json'})
                    with conn.getresponse() as r:
                        assert r.status == 204, r.status
                finally:
                    conn.close()
            try:
                call(action='enable')
                states('ATTN')
                states('ATTN')  # heartbeat: neither another pulse nor a note
                call(action='stop')
                states('DONE')
                call(action='tone', hz=4000, ms=80)
                call(action='mute')
                states('ERR')  # red light, muted sound
                assert statusd.restore_board()
            finally:
                server.shutdown()
                thread.join()
            expected = [('CLEAR', 0), ('SOUND ON', 0), ('ROW T1 ATTN', 0), ('PULSE RED', 16),
                        ('TONE STOP', 0), ('ROW T1 DONE', 0), ('PULSE GREEN', 31), ('TONE 4000 80', 16),
                        ('SOUND OFF', 0), ('ROW T1 ERR', 0), ('PULSE RED', 0), ('CLEAR', 0),
                        ('SOUND OFF', 0), ('ROW T1 ERR', 0)]
            target = ''.join(line+'\n' for line, _ in expected).encode()
            got = bytearray()
            with selectors.DefaultSelector() as sel:
                sel.register(master, selectors.EVENT_READ)
                while len(got)<len(target) and sel.select(2):
                    got.extend(os.read(master, 4096))
                assert not sel.select(.05), 'unexpected extra serial output'
            assert bytes(got)==target, (got,target)
    finally:
        statusd.ser['port']=None
        os.close(master)
        os.close(slave)
    tools = fw / '.tools/root/usr'
    with TemporaryDirectory() as tmp:
        binary = Path(tmp) / 'sound-trace'
        subprocess.run([str(tools/'bin/tcc'), '-B'+str(tools/'lib/x86_64-linux-gnu/tcc'), '-I'+str(fw), str(fw/'protocol.c'), str(here/'trace.c'), '-o', str(binary)], check=True)
        trace = subprocess.run([binary], input=got, stdout=subprocess.PIPE, check=True).stdout.splitlines()
    outputs = [tuple(map(int,line.split())) for line in trace]
    assert [r[0] for r in outputs] == [d for _,d in expected], outputs
    assert outputs[3][1]==63 and outputs[6][2]==63 and outputs[10][1]==63, outputs
    for (line,_), (divider,red,green) in zip(expected,outputs):
        print(f'{line:<18} PWM2={divider:<3} red={red:<2} green={green}')
    print('PASS: local tool/HTTP → pyserial/PTY → target parser/PWM register model. No hardware.')


if __name__=='__main__':
    check()
