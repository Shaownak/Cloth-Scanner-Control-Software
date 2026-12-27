"""USB tower light tests with a simulated board on a virtual serial port (macOS/Linux).

Run: python tests/usb_esp_test.py      Needs pyserial.
"""
import os
import sqlite3
import sys
import tempfile
import threading
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import usb_esp


class FakeBoard:
    """Answers like usb_light.ino. `answer` can be replaced to misbehave."""

    def __init__(self):
        import pty
        import tty
        self.master, slave = pty.openpty()
        tty.setraw(slave)
        self.port, self.slave = os.ttyname(slave), slave
        self.received = []
        self.answer = lambda code: f'OK {code} USB-TEST 1234\r\n'
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        buffer = b''
        while True:
            try:
                data = os.read(self.master, 100)
            except OSError:
                return
            if not data:
                return
            buffer += data
            *lines, buffer = buffer.split(b'\n')
            for line in lines:
                self.received.append(line.decode())
                os.write(self.master, self.answer(line.decode()).encode())

    def close(self):
        os.close(self.slave)
        os.close(self.master)


class FakeController:
    def __init__(self, code=3, status='off', stale=False):
        self.next = {'command_id': '7', 'cloth_id': 'CL-1', 'status': status, 'status_code': code}
        self.stale, self.reports = stale, []

    def command(self):
        return self.next

    def report(self, command, version, uptime):
        if self.stale:
            raise urllib.error.HTTPError('', 409, 'Stale', {}, None)
        self.reports.append((command['status'], version, uptime))


@unittest.skipIf(os.name == 'nt', 'virtual serial ports need macOS or Linux')
class UsbEspTest(unittest.TestCase):
    def setUp(self):
        self.fake = FakeBoard()
        self.board = usb_esp.Board(self.fake.port)

    def tearDown(self):
        self.board.serial.close()
        self.fake.close()

    def test_each_status_sends_its_code_and_reports_what_the_board_confirmed(self):
        self.assertEqual(self.fake.received, ['3'])  # lights off on connecting
        for code, status in usb_esp.STATUS.items():
            controller = FakeController(code, status)
            usb_esp.step(controller, self.board)
            self.assertEqual(self.fake.received[-1], str(code))
            self.assertEqual(controller.reports, [(status, 'USB-TEST', 1234)])

    def test_nothing_is_reported_unless_the_board_confirms_the_same_code(self):
        for answer in ('', 'ERR use 0, 1, 2 or 3\r\n', 'OK 2 USB-TEST 1\r\n', 'noise OK 0\r\n'):
            self.fake.answer = lambda code, answer=answer: answer
            controller = FakeController(0, 'good')
            with self.assertRaises(usb_esp.BoardError):
                usb_esp.step(controller, self.board)
            self.assertEqual(controller.reports, [])

    def test_a_result_that_just_ended_turns_the_lights_off(self):
        usb_esp.step(FakeController(2, 'defected', stale=True), self.board)
        self.assertEqual(self.fake.received[-2:], ['2', '3'])

    def test_a_board_with_another_sketch_is_explained(self):
        other = FakeBoard()
        other.answer = lambda code: 'GREEN\r\n'
        try:
            with self.assertRaises(usb_esp.BoardError) as failure:
                usb_esp.Board(other.port, start_timeout=0.5)
            self.assertIn('usb_light.ino', str(failure.exception))
        finally:
            other.close()

    def test_a_pulled_cable_is_a_lost_connection_not_a_crash(self):
        import termios

        def gone():
            raise termios.error(6, 'Device not configured')
        self.board.serial.reset_input_buffer = gone
        with self.assertRaises(usb_esp.BoardError) as failure:
            usb_esp.step(FakeController(0, 'good'), self.board)
        self.assertIn('connection was lost', str(failure.exception))
        self.board.close()  # stopping the program then must not crash either

    def test_the_table_and_its_own_key_are_found_by_name(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, {'DATA_DIR': folder}):
            for name in ('DEVICE_ID', 'DEVICE_TOKEN'):
                os.environ.pop(name, None)
            (Path(folder) / 'credentials.json').write_text('{"device_token": "shared"}', encoding='utf-8')
            database = sqlite3.connect(Path(folder) / 'controller.sqlite')
            database.execute('CREATE TABLE tables (id TEXT, name TEXT, token TEXT, removed_at INTEGER)')
            database.execute("INSERT INTO tables VALUES ('table-01', 'Table 1', NULL, NULL)")
            database.commit()
            self.assertEqual(usb_esp.table_and_key(None), ('table-01', 'shared'))
            database.execute("INSERT INTO tables VALUES ('esp-1', 'Table 2', 'own', NULL)")
            database.commit()
            database.close()
            self.assertEqual(usb_esp.table_and_key('table 2'), ('esp-1', 'own'))
            for wanted in (None, 'Table 9'):
                with self.assertRaisesRegex(SystemExit, 'Choose the table'):
                    usb_esp.table_and_key(wanted)

    def test_commands_whose_number_and_name_disagree_are_refused(self):
        controller = usb_esp.Controller('http://unused', 'key', 'table-01')
        for reply in ({'status_code': 2, 'status': 'good'}, {'status_code': 7, 'status': 'off'}, {}):
            controller._call = lambda route, data=None, reply=reply: reply
            with self.assertRaises(ValueError):
                controller.command()


if __name__ == '__main__':
    unittest.main()
