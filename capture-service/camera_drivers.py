"""Camera drivers for the capture service. Each capture() returns the saved photo path.

mock     Saves a placeholder JPEG; no hardware needed.
gphoto2  Tethered Sony a7 IV over USB on macOS/Linux (install gphoto2 first).
sony     Sony Camera Remote SDK CLI wrapper for Windows/macOS; build sony-capture
         from the SDK so it prints the saved file path on its last stdout line.
"""
import os
import random
import select
import shutil
import signal
import struct
import subprocess
import threading
import time
import zlib
from pathlib import Path


class CameraError(Exception):
    pass


def stop_gphoto2(process):
    """Stop gphoto2 with SIGINT so it closes the camera session.

    A force-killed gphoto2 leaves the a7 IV unresponsive until its USB port is reset.
    """
    if process.poll() is None:
        process.send_signal(signal.SIGINT)
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def reset_gphoto2():
    """Recover a camera that stopped responding, without unplugging it."""
    try:
        subprocess.run(['gphoto2', '--reset'], capture_output=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        pass
    time.sleep(2)  # the camera reconnects to USB


class MockCamera:
    """Saves a small placeholder JPEG so the whole pipeline runs with no hardware."""
    name = 'mock'

    def capture(self, out_dir, basename):
        time.sleep(0.2)  # a hint of shutter-and-transfer time
        path = Path(out_dir) / f'{basename}.jpg'
        path.write_bytes((Path(__file__).resolve().parent / 'mock_photo.jpg').read_bytes())
        return path


class Gphoto2Camera:
    """Tethered capture through gphoto2 (macOS/Linux). Camera USB mode: PC Remote."""
    name = 'gphoto2'

    def capture(self, out_dir, basename):
        if not shutil.which('gphoto2'):
            raise CameraError('gphoto2 is not installed. On macOS: brew install gphoto2.')
        target = Path(out_dir) / f'{basename}.jpg'
        process = subprocess.Popen(
            ['gphoto2', '--capture-image-and-download', '--filename', str(target), '--force-overwrite'],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            output, _ = process.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            stop_gphoto2(process)
            process.stdout.close()
            reset_gphoto2()
            raise CameraError('The camera did not respond, so its USB connection was reset. '
                              'Press Capture again.') from None
        if process.returncode != 0 or not target.exists():
            raise CameraError('gphoto2 capture failed: ' + output.strip()[-400:])
        return target


class SonySdkCamera:
    """Shells out to a small sony-capture CLI built from the Sony Camera Remote SDK.

    Expected behavior of that CLI: connect to the camera, fire the shutter, download
    the image into --out, and print the saved file's full path on its last stdout line.
    """
    name = 'sony'

    def __init__(self, cli=None):
        self.cli = cli or os.environ.get('SONY_CAPTURE_CLI', 'sony-capture')

    def capture(self, out_dir, basename):
        executable = shutil.which(self.cli) or (self.cli if Path(self.cli).exists() else None)
        if not executable:
            raise CameraError('sony-capture CLI not found. Build it from the Sony Camera Remote SDK '
                              'and set SONY_CAPTURE_CLI to its path.')
        result = subprocess.run([str(executable), '--out', str(out_dir), '--name', basename],
                                capture_output=True, text=True, timeout=90)
        lines = [line.strip() for line in result.stdout.splitlines() if line.strip()]
        saved = Path(lines[-1]) if lines else None
        if result.returncode != 0 or not saved or not saved.exists():
            raise CameraError('Sony capture failed: ' + (result.stderr or result.stdout).strip()[-400:])
        return saved


def make_driver(name):
    drivers = {'mock': MockCamera, 'gphoto2': Gphoto2Camera, 'sony': SonySdkCamera}
    if name not in drivers:
        raise SystemExit(f'Unknown CAMERA_DRIVER {name!r}. Use one of: {", ".join(drivers)}.')
    return drivers[name]()


class NoPreview:
    """No live view: the dashboard keeps its table illustration."""

    def frame(self):
        return None

    def next_frame(self, after, timeout):
        time.sleep(timeout)
        return None

    def pause(self):
        pass

    def resume(self):
        pass


class MockPreview:
    """A placeholder frame refreshed once a second, so the feed UI is testable without hardware."""

    def __init__(self):
        self._frame = None
        self._at = 0.0

    def frame(self):
        if time.time() - self._at > 1:
            self._frame, self._at = _placeholder_png(), time.time()
        return self._frame, 'image/png'

    def next_frame(self, after, timeout):
        if after:
            time.sleep(min(timeout, 1))
        return after + 1, self.frame()[0]

    def pause(self):
        pass

    def resume(self):
        pass


class LiveViewStream:
    """Continuous camera live view via `gphoto2 --capture-movie --stdout` (MJPEG).

    The newest JPEG frame is kept in memory. pause() releases the camera so a
    still capture can claim the USB device; resume() restarts the stream.
    """

    def __init__(self, stale_after=5):
        self.lock = threading.Lock()
        self.arrived = threading.Condition(self.lock)
        self.sequence = 0
        self.process = None
        self.thread = None
        self.want = False
        self._frame = None
        self._at = 0.0
        self.stale_after = stale_after

    def frame(self):
        with self.lock:
            if self._frame and time.time() - self._at <= self.stale_after:
                return self._frame, 'image/jpeg'
        return None

    def next_frame(self, after, timeout):
        """Wait for a frame newer than `after`. Slow viewers skip to the newest one."""
        with self.arrived:
            if self.arrived.wait_for(lambda: self.sequence > after, timeout):
                return self.sequence, self._frame
        return None

    def resume(self):
        with self.lock:
            if self.want:
                return
            self.want = True
            if self._frame:
                self._at = time.time()  # hold the last frame while the stream restarts
        self.thread = threading.Thread(target=self._run, name='camera-liveview', daemon=True)
        self.thread.start()

    def pause(self):
        with self.lock:
            self.want = False
            process, self.process = self.process, None
        if process:
            stop_gphoto2(process)
        if self.thread:
            self.thread.join(timeout=5)
            self.thread = None
        time.sleep(0.5)  # let the camera release its USB claim before a still capture

    def _run(self):
        while True:
            with self.lock:
                if not self.want:
                    return
            try:
                process = subprocess.Popen(['gphoto2', '--capture-movie', '--stdout'],
                                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
            except OSError:
                time.sleep(2)
                continue
            with self.lock:
                if not self.want:
                    stop_gphoto2(process)
                    return
                self.process = process
            buffer = bytearray()
            stuck = False
            while True:
                if not select.select([process.stdout], [], [], 6)[0]:
                    stuck = True
                    stop_gphoto2(process)
                    break
                chunk = process.stdout.read(65536)  # unbuffered: returns whatever has arrived
                if not chunk:
                    break
                buffer += chunk
                while True:
                    start = buffer.find(b'\xff\xd8\xff')
                    if start < 0:
                        del buffer[:-2]
                        break
                    end = buffer.find(b'\xff\xd9', start + 3)
                    if end < 0:
                        if start > 0:
                            del buffer[:start]
                        break
                    frame = bytes(buffer[start:end + 2])
                    del buffer[:end + 2]
                    with self.arrived:
                        self._frame, self._at = frame, time.time()
                        self.sequence += 1
                        self.arrived.notify_all()
            process.wait()
            process.stdout.close()
            with self.lock:
                if not self.want:
                    return
                self.process = None
            if stuck:
                reset_gphoto2()
            time.sleep(1)  # the stream ended on its own (camera busy/unplugged); retry


def make_preview(driver):
    if driver.name == 'mock':
        return MockPreview()
    if driver.name == 'gphoto2':
        return LiveViewStream()
    return NoPreview()


def _placeholder_png(width=320, height=240):
    """A valid PNG with random rectangles, from the standard library alone."""
    rng = random.Random()
    shade = rng.randint(185, 220)
    boxes = [(rng.randint(0, width - 60), rng.randint(0, height - 60), rng.randint(14, 60), rng.randint(14, 60),
              (rng.randint(30, 225), rng.randint(30, 225), rng.randint(30, 225))) for _ in range(4)]
    raw = bytearray()
    for y in range(height):
        raw.append(0)  # PNG row filter: none
        for x in range(width):
            pixel = (shade, shade, shade)
            for bx, by, bw, bh, color in boxes:
                if bx <= x < bx + bw and by <= y < by + bh:
                    pixel = color
            raw += bytes(pixel)

    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)

    header = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', zlib.compress(bytes(raw), 6)) + chunk(b'IEND', b'')
