"""Tower light over a USB cable, for an ESP32 without Wi-Fi.

Upload usb_light/usb_light.ino to the board and close Serial Monitor. Then, with the
controller running, start this on the computer the board is plugged into:

    python3 scripts/usb_esp.py                         finds the board by itself
    python3 scripts/usb_esp.py --port /dev/cu.usbserial-10
    python3 scripts/usb_esp.py --table "Table 2"       needed when there are several tables

It takes the place of the ESP32's Wi-Fi connection: it asks the controller which light
to show, passes the code down the cable, and reports what the board confirmed. The board
turns its lights off by itself if this program stops. Needs pyserial (pip install pyserial).
"""
import argparse
import json
import os
import signal
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

try:
    import serial
    from serial.tools import list_ports
except ImportError:
    raise SystemExit('The USB serial library is missing. Run: pip install pyserial')

LOST = (serial.SerialException, OSError)
try:
    import termios
    LOST += (termios.error,)  # what macOS and Linux raise when the cable is pulled; not an OSError
except ImportError:
    pass  # Windows

ROOT = Path(__file__).resolve().parents[1]
STATUS = {0: 'good', 1: 'repairable', 2: 'defected', 3: 'off'}  # same codes as the Wi-Fi firmware
OFF = 3
USB_CHIPS = {0x10C4, 0x1A86, 0x0403, 0x303A}  # CP210x, CH340, FTDI, Espressif


class BoardError(Exception):
    pass


class Board:
    """The ESP32 on its serial port. show() returns only after the board confirmed the code."""

    def __init__(self, port, start_timeout=6):
        self.port = port
        options = {} if os.name == 'nt' else {'exclusive': True}
        try:
            self.serial = serial.Serial(port, 115200, timeout=0.1, write_timeout=1, **options)
        except LOST as error:
            raise BoardError(f'Cannot open {port}. Close Arduino Serial Monitor and any other '
                             f'copy of this program, and check the cable. '
                             f'({error})') from error
        # Opening the port can restart the board, so give it time to answer.
        deadline = time.monotonic() + start_timeout
        while True:
            try:
                self.show(OFF)
                return
            except BoardError as error:
                if time.monotonic() > deadline:
                    self.serial.close()
                    raise BoardError(f'{port} is open but does not answer. Upload usb_light/usb_light.ino '
                                     'to the board first.') from error

    def show(self, code, timeout=1):
        """Switch the lights and return (version, uptime_ms) from the board's confirmation."""
        try:
            self.serial.reset_input_buffer()
            self.serial.write(f'{code}\n'.encode('ascii'))
            deadline, received = time.monotonic() + timeout, b''
            while time.monotonic() < deadline:
                received += self.serial.read(self.serial.in_waiting or 1)
                *lines, received = received.split(b'\n')
                for line in lines:
                    parts = line.decode('ascii', errors='replace').split()
                    if len(parts) == 4 and parts[:2] == ['OK', str(code)] and parts[3].isdigit():
                        return parts[2], int(parts[3])
        except LOST as error:
            raise BoardError(f'The USB connection was lost. ({error})') from error
        raise BoardError('The board did not confirm the light.')

    def close(self):
        try:
            self.show(OFF, timeout=0.5)
        except BoardError:
            pass  # the board turns its lights off by itself
        self.serial.close()


class Controller:
    def __init__(self, base, token, device_id):
        self.base, self.token, self.device_id = base.rstrip('/'), token, device_id

    def _call(self, route, data=None):
        request = urllib.request.Request(
            self.base + route, data=None if data is None else json.dumps(data).encode('utf-8'),
            headers={'Authorization': f'Bearer {self.token}', 'Content-Type': 'application/json'})
        with urllib.request.urlopen(request, timeout=2) as response:
            return json.loads(response.read())

    def command(self):
        command = self._call('/api/device/command?device_id=' + urllib.parse.quote(self.device_id))
        # As in the Wi-Fi firmware, the number and the name must agree.
        if command.get('status') not in STATUS.values() or STATUS.get(command.get('status_code')) != command['status']:
            raise ValueError(f'The controller sent an unknown light command: {command}')
        return command

    def report(self, command, version, uptime):
        self._call('/api/device/report', {'device_id': self.device_id, 'command_id': command['command_id'],
                                          'output': command['status'], 'uptime_ms': uptime, 'firmware': version})


def step(controller, board):
    """One poll: fetch the command, switch the light, report what the board confirmed."""
    command = controller.command()
    version, uptime = board.show(command['status_code'])
    try:
        controller.report(command, version, uptime)
    except urllib.error.HTTPError as error:
        if error.code != 409:
            raise
        board.show(OFF)  # that result just ended: lights off until the next poll
    return command


def find_port():
    ports = [port.device for port in list_ports.comports() if port.vid in USB_CHIPS]
    if len(ports) == 1:
        return ports[0]
    if not ports:
        raise BoardError('No ESP32 found on USB. Check the cable, or name the port with --port.')
    raise BoardError(f'Several USB boards found. Choose one with --port: {", ".join(ports)}')


def table_and_key(wanted):
    """The table's ID and board key, from the controller's data on this computer."""
    wanted = wanted or os.environ.get('DEVICE_ID')
    if os.environ.get('DEVICE_TOKEN'):
        return wanted or 'table-01', os.environ['DEVICE_TOKEN']
    data = Path(os.environ.get('DATA_DIR', ROOT / 'working-software' / 'data'))
    try:
        shared = json.loads((data / 'credentials.json').read_text(encoding='utf-8'))['device_token']
        database = sqlite3.connect((data / 'controller.sqlite').resolve().as_uri() + '?mode=ro', uri=True)
        try:
            tables = database.execute('SELECT id, name, token FROM tables WHERE removed_at IS NULL').fetchall()
        finally:
            database.close()
    except (OSError, KeyError, ValueError, sqlite3.Error):
        raise SystemExit('Start the controller once first (npm run dev), or set DEVICE_ID and DEVICE_TOKEN.')
    matches = [table for table in tables if not wanted or wanted.lower() in (table[0].lower(), table[1].lower())]
    if len(matches) != 1:
        raise SystemExit('Choose the table with --table: ' + ', '.join(f'"{name}"' for _, name, _ in tables))
    return matches[0][0], matches[0][2] or shared


def main():
    parser = argparse.ArgumentParser(description='Tower light over a USB cable, without Wi-Fi.')
    parser.add_argument('--port', help='serial port, e.g. /dev/cu.usbserial-10 or COM5')
    parser.add_argument('--table', help='name of the table this light belongs to')
    options = parser.parse_args()
    wanted, (table, key) = options.port, table_and_key(options.table)
    controller = Controller(os.environ.get('SERVER_URL', 'http://localhost:8090'), key, table)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    board, said, shown = None, None, None

    def say(message):
        nonlocal said
        if message != said:  # a lasting problem is printed once
            print(message, flush=True)
            said = message

    try:
        while True:
            try:
                if board is None:
                    board = Board(wanted or find_port())
                    say(f'ESP32 connected on {board.port}. Keep this running; Ctrl+C stops it.')
                command = step(controller, board)
                if said and said.startswith('Controller'):
                    say('Controller connected again.')
                if command['command_id'] != shown:
                    shown = command['command_id']
                    print(f'{time.strftime("%H:%M:%S")}  {command["cloth_id"] or "idle"}  {command["status"]}',
                          flush=True)
                time.sleep(0.3)
            except BoardError as error:
                say(str(error))
                if board:
                    board.serial.close()
                    board = None
                time.sleep(2)
            except (OSError, ValueError) as error:  # the lights go off by themselves meanwhile
                say(f'Controller problem at {controller.base}: {error}')
                time.sleep(1)
    except KeyboardInterrupt:
        pass
    finally:
        if board:
            board.close()
        print('Stopped. Lights off.' if board else 'Stopped.', flush=True)


if __name__ == '__main__':
    main()
