"""Talks to an ESP32 over USB for the dashboard's "Connect an ESP32" page.

The controller runs this; it is not meant to be started by hand. The action is the only
argument. Its input, which can include the Wi-Fi password, arrives as JSON on stdin so that it
never shows up in a process list. Every line printed is one JSON object.

    ports                 {"ports": [{"port": ..., "description": ...}]}
    check  {"port"}       the board's hello, then the Wi-Fi networks it can see
    save   {"port", ...}  stage messages, then the board's result
Problems with the USB side are {"evt": "error", "error": "port_busy|port_lost|no_reply|other_software"}.
"""
import json
import os
import sys
import time

import serial
from serial.tools import list_ports

USB_CHIPS = {0x10C4, 0x1A86, 0x0403, 0x303A}  # CP210x, CH340, FTDI, Espressif
LOST = (serial.SerialException, OSError)
try:
    import termios
    LOST += (termios.error,)  # what macOS and Linux raise when the cable is pulled
except ImportError:
    pass  # Windows


def say(message):
    print(json.dumps(message), flush=True)


class SetupError(Exception):
    pass


class Board:
    def __init__(self, port):
        self.serial = serial.Serial(baudrate=115200, timeout=0.1, write_timeout=2)
        # Keeps some boards from restarting when the port opens. Others, and macOS, restart anyway.
        self.serial.dtr = self.serial.rts = False
        if os.name != 'nt':
            self.serial.exclusive = True
        self.serial.port = port
        self.heard, self.buffer = False, b''
        try:
            self.serial.open()
        except LOST as error:
            raise SetupError('port_busy' if os.path.exists(port) or os.name == 'nt' else 'port_lost') from error

    def send(self, message):
        try:
            self.serial.write(json.dumps(message, ensure_ascii=False).encode('utf-8') + b'\n')
        except LOST as error:
            raise SetupError('port_lost') from error

    def messages(self, seconds):
        """Yield the board's protocol messages; its other output is ignored."""
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            try:
                data = self.serial.read(self.serial.in_waiting or 1)
            except LOST as error:
                raise SetupError('port_lost') from error
            self.heard = self.heard or bool(data)
            self.buffer += data
            *lines, self.buffer = self.buffer.split(b'\n')
            for line in lines:
                if line.startswith(b'@'):
                    try:
                        yield json.loads(line[1:].decode('utf-8', errors='replace'))
                    except ValueError:
                        pass  # damaged line

    def hello(self, seconds=8):
        """Opening the port can restart the board, so keep asking until it is up."""
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.send({'cmd': 'hello'})
            for message in self.messages(1):
                if message.get('evt') == 'hello' and message.get('app') == 'cloth-table':
                    return message
        raise SetupError('other_software' if self.heard else 'no_reply')

    def ask(self, command, answer, seconds):
        self.send(command)
        for message in self.messages(seconds):
            say(message)
            if message.get('evt') == answer:
                return
        raise SetupError('no_reply')


def main():
    action = sys.argv[1]
    if action == 'ports':
        say({'ports': [{'port': port.device, 'description': port.description or 'USB device'}
                       for port in list_ports.comports() if port.vid in USB_CHIPS]})
        return
    request = json.loads(sys.stdin.buffer.read())
    board = None
    try:
        board = Board(request.pop('port'))
        hello = board.hello()
        if action == 'check':
            say(hello)
            board.ask({'cmd': 'scan'}, 'networks', 20)
        elif action == 'save':
            board.ask({'cmd': 'setup', **request}, 'result', 70)
    except SetupError as error:
        say({'evt': 'error', 'error': str(error)})
    finally:
        if board:
            board.serial.close()


if __name__ == '__main__':
    main()
