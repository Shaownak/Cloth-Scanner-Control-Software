"""Capture service tests: full cycle, inference failure, busy lock, HTTP auth.

Run: python tests/capture_service_test.py
"""
import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'capture-service'))
sys.path.insert(0, str(ROOT / 'integration-examples'))
from ai_sender import VisionSender
from camera_drivers import CameraError, MockCamera
from capture_service import BusyError, CaptureService, make_handler


class SlowCamera(MockCamera):
    def capture(self, out_dir, basename):
        time.sleep(0.5)
        return super().capture(out_dir, basename)


class BrokenCamera:
    name = 'broken'

    def capture(self, *_):
        raise CameraError('No camera detected.')


class CaptureServiceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.inspections = []
        self.infer_status = 200
        self.senders = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get('Content-Length') or 0))
                if self.path == '/infer':
                    if owner.infer_status == 200:
                        status, data = 200, {'classification': 1, 'confidence': 0.93, 'defects': [{'type': 'hole'}]}
                    else:
                        status, data = owner.infer_status, {'error': 'inference failure'}
                elif self.path == '/api/inspections':
                    owner.inspections.append(True)
                    status, data = 201, {'ids': [len(owner.inspections)], 'duplicate': False}
                else:
                    status, data = 200, {'accepted': True}
                body = json.dumps(data).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f'http://127.0.0.1:{self.server.server_port}'

    def tearDown(self):
        for sender in self.senders:
            sender.close()
        self.server.shutdown()
        self.server.server_close()
        self.temp.cleanup()

    def service(self, camera=None, token=None):
        outbox = Path(self.temp.name) / f'outbox-{len(self.senders)}.sqlite'
        sender = VisionSender(self.base, 'test-vision-key-0123456789', outbox).start()
        self.senders.append(sender)
        return CaptureService(camera or MockCamera(), self.base + '/infer', sender,
                              Path(self.temp.name) / 'captures', token)

    def finish(self, service, timeout=5):
        deadline = time.monotonic() + timeout
        while service.busy() and time.monotonic() < deadline:
            time.sleep(0.02)
        return service.status()

    def test_button_press_runs_capture_inference_and_submission(self):
        service = self.service()
        cloth_id = service.trigger()
        status = self.finish(service)
        self.assertEqual(status['state'], 'done')
        self.assertEqual(status['last_result']['status'], 1)
        self.assertEqual(status['last_result']['status_label'], 'defected')
        self.assertTrue((service.captures / f'{cloth_id}.png').exists())
        sidecar = json.loads((service.captures / f'{cloth_id}.result.json').read_text())
        self.assertEqual(sidecar['cloth_id'], cloth_id)
        self.assertEqual(sidecar['status'], 1)
        deadline = time.monotonic() + 5
        while not self.inspections and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(len(self.inspections), 1)

    def test_inference_failure_keeps_photo_and_submits_nothing(self):
        self.infer_status = 500
        service = self.service()
        cloth_id = service.trigger()
        status = self.finish(service)
        self.assertEqual(status['state'], 'failed')
        self.assertTrue((service.captures / f'{cloth_id}.png').exists())
        self.assertTrue((service.captures / f'{cloth_id}.pending-inference.txt').exists())
        time.sleep(0.3)
        self.assertEqual(self.inspections, [])
        self.assertEqual(service.sender.pending(), 0)

    def test_one_capture_at_a_time_and_camera_failure(self):
        service = self.service(SlowCamera())
        service.trigger()
        with self.assertRaises(BusyError):
            service.trigger()
        self.finish(service)
        broken = self.service(BrokenCamera())
        broken.trigger()
        self.assertEqual(self.finish(broken)['state'], 'failed')

    def test_http_trigger_requires_the_capture_key_when_configured(self):
        service = self.service(token='capture-test-token-0123456789')
        http_server = ThreadingHTTPServer(('127.0.0.1', 0), make_handler(service))
        threading.Thread(target=http_server.serve_forever, daemon=True).start()
        base = f'http://127.0.0.1:{http_server.server_port}'
        try:
            with self.assertRaises(urllib.error.HTTPError) as denied:
                urllib.request.urlopen(urllib.request.Request(base + '/capture', data=b'{}', method='POST'),
                                       timeout=3)
            self.assertEqual(denied.exception.code, 401)
            request = urllib.request.Request(base + '/capture', data=b'{}', method='POST',
                                             headers={'Authorization': 'Bearer capture-test-token-0123456789'})
            with urllib.request.urlopen(request, timeout=3) as response:
                self.assertEqual(response.status, 202)
                self.assertTrue(json.loads(response.read())['accepted'])
            self.finish(service)
        finally:
            http_server.shutdown()
            http_server.server_close()


if __name__ == '__main__':
    unittest.main()
