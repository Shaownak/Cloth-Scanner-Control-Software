"""USB setup helper tests with a simulated board on a virtual serial port (macOS/Linux).

Run: .tools/usb-venv/bin/python tests/esp_setup_test.py      Needs pyserial.
"""
import json
import os
import subprocess
import sys
import threading
import unittest
from pathlib import Path

HELPER = Path(__file__).resolve().parents[1] / 'scripts' / 'esp_setup.py'
HELLO = {'evt': 'hello', 'app': 'cloth-table', 'firmware': '2.0.0'}
SECRET = 'pässword-123'


class FakeBoard:
    """`answers` maps a command to the lines the board prints for it."""

    def __init__(self, answers):
        import pty
        import tty
        self.master, self.slave = pty.openpty()
        tty.setraw(self.slave)
        self.port, self.answers, self.received = os.ttyname(self.slave), answers, []
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        buffer = b''
        while True:
            try:
                buffer += os.read(self.master, 1000)
                *lines, buffer = buffer.split(b'\n')
                for line in lines:
                    message = json.loads(line)
                    self.received.append(message)
                    for answer in self.answers.get(message['cmd'], []):
                        text = answer if isinstance(answer, str) else '@' + json.dumps(answer)
                        os.write(self.master, text.encode() + b'\r\n')
            except OSError:
                return

    def run(self, action, **request):
        result = subprocess.run([sys.executable, str(HELPER), action], capture_output=True, timeout=30,
                                input=json.dumps({'port': self.port, **request}).encode())
        self.output = result.stdout.decode() + result.stderr.decode()
        return [json.loads(line) for line in result.stdout.splitlines()]


@unittest.skipIf(os.name == 'nt', 'virtual serial ports need macOS or Linux')
class EspSetupTest(unittest.TestCase):
    def test_check_reports_the_board_and_its_networks_and_ignores_other_output(self):
        networks = {'evt': 'networks', 'list': [{'ssid': 'Café', 'rssi': -50, 'locked': True}]}
        board = FakeBoard({'hello': ['ets boot noise', '@{damaged', HELLO], 'scan': ['Reconnecting', networks]})
        self.assertEqual(board.run('check'), [HELLO, networks])

    def test_save_passes_the_settings_on_and_never_prints_them(self):
        stage, result = {'evt': 'stage', 'stage': 'joining'}, {'evt': 'result', 'ok': False, 'error': 'wifi_password'}
        board = FakeBoard({'hello': [HELLO], 'setup': [stage, result]})
        self.assertEqual(board.run('save', ssid='Café', password=SECRET, token='secret-key'), [stage, result])
        self.assertEqual(board.received[-1], {'cmd': 'setup', 'ssid': 'Café', 'password': SECRET, 'token': 'secret-key'})
        self.assertNotIn('secret-key', board.output)
        self.assertNotIn('password-123', board.output.replace('ä', ''))

    def test_another_sketch_and_a_silent_board_are_told_apart(self):
        boards = [(FakeBoard({'hello': ['ERR use 0, 1, 2 or 3']}), 'other_software'), (FakeBoard({}), 'no_reply')]
        found = {}
        threads = [threading.Thread(target=lambda b=board, e=error: found.update({e: b.run('check')})) for board, error in boards]
        [thread.start() for thread in threads]
        [thread.join() for thread in threads]
        for _, error in boards:
            self.assertEqual(found[error], [{'evt': 'error', 'error': error}])

    def test_a_port_in_use_and_a_missing_port_are_explained(self):
        import serial
        board = FakeBoard({'hello': [HELLO]})
        with serial.Serial(board.port, exclusive=True):
            self.assertEqual(board.run('check'), [{'evt': 'error', 'error': 'port_busy'}])
        board.port = '/dev/cu.gone'
        self.assertEqual(board.run('check'), [{'evt': 'error', 'error': 'port_lost'}])


if __name__ == '__main__':
    unittest.main()
