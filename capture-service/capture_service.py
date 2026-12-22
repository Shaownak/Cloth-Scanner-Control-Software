"""Camera capture service: capture button → camera → scan API → controller queue.

Run it on the computer physically connected to the camera. The dashboard's
Capture button reaches it through the controller's /api/capture proxy route.
Each cloth takes two presses: the front, then the back after the operator flips it.
See capture-service/README.md for configuration and the scan API contract.
"""
import json
import os
import signal
import sys
import threading
import time
import uuid
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / 'integration-examples'))
from ai_sender import VisionSender
from camera_drivers import CameraError, NoPreview, make_driver, make_preview
from inference_client import VERDICT_TO_STATUS, InferenceError, StaticToken, client_from_env, combine

STATUS_LABELS = {1: 'defected', 2: 'good', 3: 'repairable'}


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
                      'error': None, 'started_at': None, 'finished_at': None, 'last_result': None}

    def busy(self):
        return self.state['state'] in ('capturing', 'inferring', 'submitting')

    def status(self):
        with self.lock:
            return {**self.state, 'camera': self.driver.name, 'undelivered': self.sender.pending()}

    def _set(self, **updates):
        with self.lock:
            self.state.update(updates)

    def trigger(self):
        """Take the next photo: a new cloth's front, or the waiting cloth's back."""
        with self.lock:
            if self.busy():
                raise BusyError('A capture is already in progress. Wait for it to finish.')
            if self.cloth is None:
                self.sequence += 1
                cloth = {'cloth_id': f'CL-{time.strftime("%Y%m%d-%H%M%S")}-{self.sequence:03d}', 'takes': 0}
                face = 'front'
            else:
                cloth, face = self.cloth, 'back'
            cloth['takes'] += 1
            # A retaken back gets a new filename: the scan API treats a reused name as a repeat.
            take = cloth['takes'] - 1 if face == 'back' else 1
            basename = f'{cloth["cloth_id"]}_{face}' + (f'-{take}' if take > 1 else '')
            self.state.update({'state': 'capturing', 'message': f'Capturing the {face}…', 'face': face,
                               'cloth_id': cloth['cloth_id'], 'error': None, 'started_at': time.time(),
                               'finished_at': None})
        threading.Thread(target=self._cycle, args=(cloth, face, basename), daemon=True).start()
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

    def _cycle(self, cloth, face, basename):
        cloth_id, photo = cloth['cloth_id'], None
        try:
            self.preview.pause()  # a still capture needs the camera; live view resumes after
            try:
                photo = self.driver.capture(self.captures, basename)
            finally:
                self.preview.resume()
            self._set(state='inferring', message=f'Scanning the {face}…')
            verdict = self.scanner.scan(photo)
            if face == 'front':
                cloth['front'] = verdict
                with self.lock:
                    self.cloth = cloth
                    self.state.update({'state': 'awaiting_back', 'finished_at': time.time(),
                                       'message': 'Front scanned. Flip the cloth, then capture the back.'})
                print(f'{cloth_id}: front scanned (code {verdict["verdict_code"]}); waiting for the back.', flush=True)
                return
            self._set(state='submitting', message='Saving the result for delivery…')
            faces = {'front': cloth['front'], 'back': verdict}
            code = combine([faces['front']['verdict_code'], verdict['verdict_code']])
            status = VERDICT_TO_STATUS[code]
            defects = [{'type': key, 'face': side} for side in faces for key in faces[side].get('defect_keys', [])]
            payload = {'schema_version': 1, 'cloth_id': cloth_id, 'status': status, 'verdict_code': code,
                       'captured_at': datetime.now().astimezone().isoformat(timespec='seconds'),
                       'photo_file': faces['front']['photo_file'], 'defects': defects[:100], 'faces': faces}
            (self.captures / f'{cloth_id}.result.json').write_text(json.dumps(payload, indent=2) + '\n',
                                                                   encoding='utf-8')
            self.sender.submit(payload, submission_id=f'cap-{uuid.uuid4()}')
            label = STATUS_LABELS[status]
            with self.lock:
                self.cloth = None
                self.state.update({'state': 'done', 'message': f'{cloth_id} classified: {label}.', 'face': None,
                                   'finished_at': time.time(),
                                   'last_result': {'cloth_id': cloth_id, 'status': status, 'status_label': label,
                                                   'verdict_code': code, 'defects': defects[:100],
                                                   'photo': faces['front']['photo_file']}})
            print(f'{cloth_id}: {label} · front code {faces["front"]["verdict_code"]}, '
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
                message = f'Back photo failed: {message} Capture the back again, or cancel this cloth.'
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
            self.rfile.read(int(self.headers.get('Content-Length') or 0))
            if self.path not in ('/capture', '/cancel'):
                return self._send(404, {'error': 'Unknown route.'})
            if not self._authorized():
                return self._send(401, {'error': 'An authorized capture key is required.'})
            try:
                if self.path == '/cancel':
                    return self._send(200, {'cancelled': True, 'cloth_id': service.cancel()})
                cloth_id = service.trigger()
            except BusyError as error:
                return self._send(409, {'error': str(error)})
            self._send(202, {'accepted': True, 'cloth_id': cloth_id, 'face': service.state['face'],
                             'state': 'capturing'})

        def do_GET(self):
            if self.path == '/health':
                return self._send(200, {'ok': True})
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
          'Trigger: the dashboard Capture button, or POST /capture. Front first, then back.', flush=True)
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
