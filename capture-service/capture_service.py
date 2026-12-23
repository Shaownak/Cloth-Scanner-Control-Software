"""Camera capture service: capture button → camera → scan API → controller queue.

Run it on the computer physically connected to the camera. The dashboard's
Capture button reaches it through the controller's /api/capture proxy route.
Each cloth takes two presses: the front, then the back after the operator flips it.
Either photo can instead be an uploaded image, so the system can be tested without a camera.
See capture-service/README.md for configuration and the scan API contract.
"""
import json
import os
import re
import signal
import sys
import threading
import time
import uuid
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / 'integration-examples'))
from ai_sender import VisionSender
from camera_drivers import CameraError, NoPreview, make_driver, make_preview
from inference_client import VERDICT_TO_STATUS, InferenceError, StaticToken, client_from_env, combine

# What the dashboard shows about one scanned photo.
SHOWN_FIELDS = ('verdict_code', 'status', 'shape_check', 'detection_count', 'defect_keys', 'inference_time_s',
                'photo_file', 'source')
PHOTO_NAME = re.compile(r'CL-[0-9-]{1,40}_(front|back)(-[0-9]{1,3})?\.jpg')
MAX_PHOTO_BYTES = 40 * 1024 * 1024  # a full-size a7 IV JPEG is about 20 MB


class BusyError(Exception):
    pass


class CaptureService:
    """One photo at a time. A cloth is its front photo, then its back photo; the two
    verdicts are combined and submitted to the controller as one result."""

    def __init__(self, driver, scanner, sender, captures_dir, token=None, preview=None):
        self.driver = driver
        self.scanner = scanner
        self.sender = sender
        self.captures = Path(captures_dir)
        self.captures.mkdir(parents=True, exist_ok=True)
        self.token = token
        self.preview = preview or NoPreview()
        self.lock = threading.Lock()
        self.sequence = 0
        self.cloth = None  # the cloth whose front is scanned and whose back is still needed
        self.state = {'state': 'idle', 'message': 'Ready to capture the front.', 'cloth_id': None, 'face': None,
                      'table': None, 'step': None, 'photo': None, 'faces': {}, 'error': None, 'started_at': None, 'finished_at': None, 'last_result': None}

    def busy(self):
        return self.state['state'] in ('capturing', 'inferring', 'submitting')

    def status(self):
        with self.lock:
            return {**self.state, 'camera': self.driver.name, 'undelivered': self.sender.pending()}

    def _set(self, **updates):
        with self.lock:
            self.state.update(updates)

    def trigger(self, image=None, table=None):
        """Take the next photo: a new cloth's front, or the waiting cloth's back.

        `image` is an uploaded JPEG to use instead of the camera. `table` is the table whose
        light shows the result; both photos of a cloth belong to the same table."""
        if image is not None and not image.startswith(b'\xff\xd8\xff'):
            raise ValueError('The uploaded image must be a JPEG.')
        if table is not None and not re.fullmatch(r'[A-Za-z0-9_-]{1,40}', table):
            raise ValueError('The table ID is not valid.')
        with self.lock:
            if self.busy():
                raise BusyError('A capture is already in progress. Wait for it to finish.')
            if self.cloth is None:
                self.sequence += 1
                cloth = {'cloth_id': f'CL-{time.strftime("%Y%m%d-%H%M%S")}-{self.sequence:03d}', 'takes': 0, 'table': table}
                face = 'front'
            elif table != self.cloth['table']:
                raise BusyError('The camera is waiting for the back of a cloth from another table. '
                                'Finish or cancel that cloth first.')
            else:
                cloth, face = self.cloth, 'back'
            cloth['takes'] += 1
            # A retaken back gets a new filename: the scan API treats a reused name as a repeat.
            take = cloth['takes'] - 1 if face == 'back' else 1
            basename = f'{cloth["cloth_id"]}_{face}' + (f'-{take}' if take > 1 else '')
            self.state.update({'state': 'capturing' if image is None else 'inferring',
                               'message': f'{"Capturing" if image is None else "Uploading"} the {face}…', 'face': face,
                               'cloth_id': cloth['cloth_id'], 'table': cloth['table'],
                               'step': 'capturing' if image is None else 'uploading', 'photo': None,
                               'faces': {} if face == 'front' else self.state['faces'], 'error': None, 'started_at': time.time(),
                               'finished_at': None})
        threading.Thread(target=self._cycle, args=(cloth, face, basename, image), daemon=True).start()
        return cloth['cloth_id']

    def cancel(self):
        """Drop the cloth that is waiting for its back photo. Nothing is submitted for it."""
        with self.lock:
            if self.busy():
                raise BusyError('Wait for the current photo to finish.')
            if self.cloth is None:
                raise BusyError('No cloth is waiting for its back photo.')
            cloth_id, self.cloth = self.cloth['cloth_id'], None
            self.state.update({'state': 'idle', 'message': f'{cloth_id} cancelled. Ready to capture the front.',
                               'face': None, 'error': None, 'finished_at': time.time()})
        print(f'{cloth_id}: cancelled before its back photo; nothing submitted.', flush=True)
        return cloth_id

    def _photo(self, basename, image):
        if image is not None:
            photo = self.captures / f'{basename}.jpg'
            photo.write_bytes(image)
            return photo
        self.preview.pause()  # a still capture needs the camera; live view resumes after
        try:
            return self.driver.capture(self.captures, basename)
        finally:
            self.preview.resume()

    def _cycle(self, cloth, face, basename, image):
        cloth_id, photo = cloth['cloth_id'], None
        try:
            photo = self._photo(basename, image)
            self._set(state='inferring', step='uploading', photo=photo.name, message=f'Uploading the {face}…')
            verdict = {**self.scanner.scan(photo, lambda: self._set(step='scanning', message=f'Scanning the {face}…')),
                       'source': 'camera' if image is None else 'upload'}
            shown = {key: verdict[key] for key in SHOWN_FIELDS if key in verdict}
            if face == 'front':
                cloth['front'] = verdict
                with self.lock:
                    self.cloth = cloth
                    self.state.update({'state': 'awaiting_back', 'finished_at': time.time(), 'faces': {'front': shown},
                                       'message': 'Front scanned. Flip the cloth, then capture or upload the back.'})
                print(f'{cloth_id}: front scanned (code {verdict["verdict_code"]}); waiting for the back.', flush=True)
                return
            self._set(state='submitting', message='Saving the result for delivery…')
            faces = {'front': cloth['front'], 'back': verdict}
            code = combine([faces['front']['verdict_code'], verdict['verdict_code']])
            status = VERDICT_TO_STATUS[code]
            defects = [{'type': key, 'face': side} for side in faces for key in faces[side].get('defect_keys', [])]
            payload = {'schema_version': 1, 'cloth_id': cloth_id, 'status': status, 'verdict_code': code,
                       'captured_at': datetime.now().astimezone().isoformat(timespec='seconds'),
                       'photo_file': faces['front']['photo_file'], 'defects': defects[:100], 'faces': faces,
                       'hold_light': True}  # the light stays on until the operator closes the result
            if cloth['table']:
                payload['table_id'] = cloth['table']
            (self.captures / f'{cloth_id}.result.json').write_text(json.dumps(payload, indent=2) + '\n',
                                                                   encoding='utf-8')
            self.sender.submit(payload, submission_id=f'cap-{uuid.uuid4()}')
            with self.lock:
                self.cloth = None
                both = {**self.state['faces'], 'back': shown}
                self.state.update({'state': 'done', 'faces': both, 'message': f'{cloth_id} classified: {status}.', 'face': None,
                                   'finished_at': time.time(),
                                   'last_result': {'cloth_id': cloth_id, 'status': status, 'status_label': status,
                                                   'verdict_code': code, 'defects': defects[:100], 'faces': both,
                                                   'photo': faces['front']['photo_file']}})
            print(f'{cloth_id}: {status} · front code {faces["front"]["verdict_code"]}, '
                  f'back code {verdict["verdict_code"]}', flush=True)
        except CameraError as error:
            self._fail(cloth, face, str(error))
        except InferenceError as error:
            if photo:
                (self.captures / f'{photo.stem}.pending-inference.txt').write_text(str(error) + '\n', encoding='utf-8')
            self._fail(cloth, face, f'{error} The photo is kept; no result was submitted.')
        except BufferError as error:
            self._fail(cloth, face, f'Local outbox is full; result not stored: {error}')
        except Exception as error:  # a capture cycle must never kill the service
            self._fail(cloth, face, f'Capture cycle failed: {error}')

    def _fail(self, cloth, face, message):
        """A failed front ends the cloth. A failed back keeps the front, so only the back is retaken."""
        with self.lock:
            if face == 'front':
                self.cloth = None
                self.state.update({'state': 'failed', 'message': message, 'error': message,
                                   'finished_at': time.time()})
            else:
                message = f'Back photo failed: {message} Capture or upload the back again, or cancel this cloth.'
                self.state.update({'state': 'awaiting_back', 'message': message, 'error': message,
                                   'finished_at': time.time()})
        print(f'{cloth["cloth_id"]} {face} FAILED: {message}', file=sys.stderr, flush=True)


def make_handler(service):
    class Handler(BaseHTTPRequestHandler):
        disable_nagle_algorithm = True  # send each live frame immediately

        def _stream(self):
            """Live frames: 4-byte big-endian length, then image bytes. Length 0 = no camera."""
            self.send_response(200)
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            sequence = 0
            try:
                while True:
                    update = service.preview.next_frame(sequence, 1)
                    if update:
                        sequence, data = update
                        self.wfile.write(len(data).to_bytes(4, 'big') + data)
                    elif service.state['state'] != 'capturing' and not service.preview.frame():
                        self.wfile.write(bytes(4))
            except OSError:
                self.close_connection = True  # viewer left

        def _send(self, status, data):
            body = json.dumps(data).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _authorized(self):
            return not service.token or self.headers.get('Authorization') == f'Bearer {service.token}'

        def do_POST(self):
            length = int(self.headers.get('Content-Length') or 0)
            if length > MAX_PHOTO_BYTES:
                self.close_connection = True  # the body stays unread
                return self._send(413, {'error': 'The image must be 40 MB or smaller.'})
            body = self.rfile.read(length)
            url = urlsplit(self.path)
            if url.path not in ('/capture', '/upload', '/cancel'):
                return self._send(404, {'error': 'Unknown route.'})
            if not self._authorized():
                return self._send(401, {'error': 'An authorized capture key is required.'})
            try:
                if url.path == '/cancel':
                    return self._send(200, {'cancelled': True, 'cloth_id': service.cancel()})
                image = None
                if url.path == '/upload':
                    # Requiring this type also stops other websites from posting images here.
                    if self.headers.get('Content-Type') != 'image/jpeg':
                        return self._send(415, {'error': 'Content-Type must be image/jpeg.'})
                    image = body
                cloth_id = service.trigger(image, parse_qs(url.query).get('table', [None])[0])
            except BusyError as error:
                return self._send(409, {'error': str(error)})
            except ValueError as error:
                return self._send(400, {'error': str(error)})
            self._send(202, {'accepted': True, 'cloth_id': cloth_id, 'face': service.state['face'],
                             'state': 'capturing' if image is None else 'inferring'})

        def do_GET(self):
            if self.path == '/health':
                return self._send(200, {'ok': True})
            url = urlsplit(self.path)
            if url.path == '/photo':
                if not self._authorized():
                    return self._send(401, {'error': 'An authorized capture key is required.'})
                name = parse_qs(url.query).get('name', [''])[0]
                try:
                    # Only names this service gives its own photos, so no other file can be read.
                    data = (service.captures / name).read_bytes() if PHOTO_NAME.fullmatch(name) else None
                except OSError:
                    data = None
                if not data:
                    return self._send(404, {'error': 'This photo is not available.'})
                self.send_response(200)
                self.send_header('Content-Type', 'image/jpeg')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                return self.wfile.write(data)
            if self.path == '/preview':
                if not self._authorized():
                    return self._send(401, {'error': 'An authorized capture key is required.'})
                frame = service.preview.frame()
                if not frame:
                    return self._send(404, {'error': 'No live camera frame available.'})
                data, content_type = frame
                self.send_response(200)
                self.send_header('Content-Type', content_type)
                self.send_header('Content-Length', str(len(data)))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                return self.wfile.write(data)
            if self.path == '/preview/stream':
                if not self._authorized():
                    return self._send(401, {'error': 'An authorized capture key is required.'})
                return self._stream()
            if self.path != '/status':
                return self._send(404, {'error': 'Unknown route.'})
            if not self._authorized():
                return self._send(401, {'error': 'An authorized capture key is required.'})
            self._send(200, service.status())

        def log_message(self, *_):
            pass

    return Handler


def vision_token():
    token = os.environ.get('VISION_TOKEN')
    if token:
        return token
    try:
        saved = json.loads((ROOT / 'working-software' / 'data' / 'credentials.json').read_text(encoding='utf-8'))
        return saved['vision_token']
    except (OSError, KeyError, ValueError):
        raise SystemExit('Set VISION_TOKEN to the vision key from npm run keys '
                         '(no local credentials.json found to read it from).')


def check_camera(camera_name, scanner):
    """The mock camera's placeholder pictures must never be filed as real scans."""
    if camera_name == 'mock' and not isinstance(scanner.token, StaticToken):
        raise SystemExit(f'The mock camera cannot be used with the real scan API ({scanner.api_url}): its '
                         'placeholder pictures would be filed as real scans. Set CAMERA_DRIVER to gphoto2 or '
                         'sony, or run npm run dev:mock to test without a camera.')


def main():
    camera_name = os.environ.get('CAMERA_DRIVER', 'mock')
    try:
        scanner = client_from_env()
    except InferenceError as error:
        raise SystemExit(str(error))
    check_camera(camera_name, scanner)
    host = os.environ.get('CAPTURE_HOST', '127.0.0.1')
    port = int(os.environ.get('CAPTURE_PORT', '8093'))
    sender = VisionSender(os.environ.get('SERVER_URL', 'http://localhost:8090'), vision_token(),
                          os.environ.get('CAPTURE_OUTBOX', str(HERE / 'data' / 'outbox.sqlite')),
                          source='Camera capture service').start()
    driver = make_driver(camera_name)
    preview = make_preview(driver)
    service = CaptureService(driver, scanner, sender, os.environ.get('CAPTURES_DIR', str(HERE / 'captures')),
                             os.environ.get('CAPTURE_TOKEN'), preview)
    preview.resume()
    server = ThreadingHTTPServer((host, port), make_handler(service))
    print(f'Camera capture service: http://{host}:{port}\n'
          f'Camera driver: {service.driver.name}\n'
          f'Scan API: {scanner.api_url}\n'
          f'Photo upload: {scanner.upload_url} (bucket {scanner.bucket})\n'
          f'Controller: {sender.base}\n'
          'Trigger: the dashboard Capture or Upload button, or POST /capture. Front first, then back.', flush=True)
    # Treat a normal kill like Ctrl+C so the live view always releases the camera.
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        preview.pause()
        server.server_close()
        sender.close()


if __name__ == '__main__':
    main()
