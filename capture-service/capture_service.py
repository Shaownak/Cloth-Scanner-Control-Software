"""Camera capture service: capture button → camera → inference API → controller queue.

Run it on the computer physically connected to the camera. The dashboard's
Capture button reaches it through the controller's /api/capture proxy route.
See capture-service/README.md for configuration and the inference contract.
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
from inference_client import InferenceError, classify

STATUS_LABELS = {1: 'defected', 2: 'good', 3: 'repairable'}


class BusyError(Exception):
    pass


class CaptureService:
    """One capture cycle at a time: camera → inference → durable submission."""

    def __init__(self, driver, inference_url, sender, captures_dir, token=None, preview=None):
        self.driver = driver
        self.inference_url = inference_url
        self.sender = sender
        self.captures = Path(captures_dir)
        self.captures.mkdir(parents=True, exist_ok=True)
        self.token = token
        self.preview = preview or NoPreview()
        self.lock = threading.Lock()
        self.sequence = 0
        self.state = {'state': 'idle', 'message': 'Ready to capture.', 'cloth_id': None,
                      'started_at': None, 'finished_at': None, 'last_result': None}

    def busy(self):
        return self.state['state'] in ('capturing', 'inferring', 'submitting')

    def status(self):
        with self.lock:
            return {**self.state, 'camera': self.driver.name, 'undelivered': self.sender.pending()}

    def _set(self, **updates):
        with self.lock:
            self.state.update(updates)

    def trigger(self):
        with self.lock:
            if self.busy():
                raise BusyError('A capture is already in progress. Wait for it to finish.')
            self.sequence += 1
            cloth_id = f'CL-{time.strftime("%Y%m%d-%H%M%S")}-{self.sequence:03d}'
            self.state.update({'state': 'capturing', 'message': 'Capturing photo…', 'cloth_id': cloth_id,
                               'started_at': time.time(), 'finished_at': None})
        threading.Thread(target=self._cycle, args=(cloth_id,), daemon=True).start()
        return cloth_id

    def _cycle(self, cloth_id):
        photo = None
        try:
            self.preview.pause()  # a still capture needs the camera; live view resumes after
            try:
                photo = self.driver.capture(self.captures, cloth_id)
            finally:
                self.preview.resume()
            self._set(state='inferring', message='Waiting for the inference API…')
            verdict = classify(self.inference_url, photo, cloth_id)
            self._set(state='submitting', message='Saving the result for delivery…')
            payload = {'schema_version': 1, 'cloth_id': cloth_id, **verdict,
                       'captured_at': datetime.now().astimezone().isoformat(timespec='seconds'),
                       'photo_file': photo.name}
            (self.captures / f'{cloth_id}.result.json').write_text(json.dumps(payload, indent=2) + '\n',
                                                                   encoding='utf-8')
            self.sender.submit(payload, submission_id=f'cap-{uuid.uuid4()}')
            label = STATUS_LABELS[verdict['status']]
            self._set(state='done', message=f'{cloth_id} classified: {label}.', finished_at=time.time(),
                      last_result={'cloth_id': cloth_id, 'status': verdict['status'], 'status_label': label,
                                   'confidence': verdict.get('confidence'), 'photo': photo.name})
            print(f'{cloth_id}: {label} · photo {photo.name}', flush=True)
        except CameraError as error:
            self._fail(cloth_id, str(error))
        except InferenceError as error:
            if photo:
                (self.captures / f'{cloth_id}.pending-inference.txt').write_text(str(error) + '\n', encoding='utf-8')
            self._fail(cloth_id, f'{error} The photo is kept for re-classification; no result was submitted.')
        except BufferError as error:
            self._fail(cloth_id, f'Local outbox is full; result not stored: {error}')
        except Exception as error:  # a capture cycle must never kill the service
            self._fail(cloth_id, f'Capture cycle failed: {error}')

    def _fail(self, cloth_id, message):
        self._set(state='failed', message=message, finished_at=time.time())
        print(f'{cloth_id} FAILED: {message}', file=sys.stderr, flush=True)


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
            if self.path != '/capture':
                return self._send(404, {'error': 'Unknown route.'})
            if not self._authorized():
                return self._send(401, {'error': 'An authorized capture key is required.'})
            try:
                cloth_id = service.trigger()
            except BusyError as error:
                return self._send(409, {'error': str(error)})
            self._send(202, {'accepted': True, 'cloth_id': cloth_id, 'state': 'capturing'})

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


def main():
    host = os.environ.get('CAPTURE_HOST', '127.0.0.1')
    port = int(os.environ.get('CAPTURE_PORT', '8093'))
    sender = VisionSender(os.environ.get('SERVER_URL', 'http://localhost:8090'), vision_token(),
                          os.environ.get('CAPTURE_OUTBOX', str(HERE / 'data' / 'outbox.sqlite')),
                          source='Camera capture service').start()
    driver = make_driver(os.environ.get('CAMERA_DRIVER', 'mock'))
    preview = make_preview(driver)
    service = CaptureService(driver,
                             os.environ.get('INFERENCE_URL', 'http://127.0.0.1:8094/infer'),
                             sender, os.environ.get('CAPTURES_DIR', str(HERE / 'captures')),
                             os.environ.get('CAPTURE_TOKEN'), preview)
    preview.resume()
    server = ThreadingHTTPServer((host, port), make_handler(service))
    print(f'Camera capture service: http://{host}:{port}\n'
          f'Camera driver: {service.driver.name}\n'
          f'Inference API: {service.inference_url}\n'
          f'Controller: {sender.base}\n'
          'Trigger: the dashboard Capture button, or POST /capture.', flush=True)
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
