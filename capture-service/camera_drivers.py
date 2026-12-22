"""Camera drivers for the capture service. Each capture() returns the saved photo path.

mock     Generates a placeholder image; no hardware needed.
gphoto2  Tethered Sony a7 IV over USB on macOS/Linux (install gphoto2 first).
sony     Sony Camera Remote SDK CLI wrapper for Windows/macOS; build sony-capture
         from the SDK so it prints the saved file path on its last stdout line.
"""
import os
import random
import shutil
import struct
import subprocess
import time
import zlib
from pathlib import Path


class CameraError(Exception):
    pass


class MockCamera:
    """Writes a generated PNG so the whole pipeline runs with no hardware."""
    name = 'mock'

    def capture(self, out_dir, basename):
        time.sleep(0.2)  # a hint of shutter-and-transfer time
        path = Path(out_dir) / f'{basename}.png'
        path.write_bytes(_placeholder_png())
        return path


class Gphoto2Camera:
    """Tethered capture through gphoto2 (macOS/Linux). Camera USB mode: PC Remote."""
    name = 'gphoto2'

    def capture(self, out_dir, basename):
        if not shutil.which('gphoto2'):
            raise CameraError('gphoto2 is not installed. On macOS: brew install gphoto2.')
        target = Path(out_dir) / f'{basename}.jpg'
        result = subprocess.run(
            ['gphoto2', '--capture-image-and-download', '--filename', str(target), '--force-overwrite'],
            capture_output=True, text=True, timeout=45)
        if result.returncode != 0 or not target.exists():
            raise CameraError('gphoto2 capture failed: ' + (result.stderr or result.stdout).strip()[-400:])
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
