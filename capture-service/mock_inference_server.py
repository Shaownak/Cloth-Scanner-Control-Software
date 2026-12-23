"""Local stand-in for the Cloth Scanner scan API and its Google upload step.

Implements the two calls of capture-service/inference_client.py with no real model:
  POST /upload/storage/v1/b/<bucket>/o   the Google Cloud Storage upload (any bearer token)
  POST /scans/from-url                   the scan (HTTP Basic, default login mock / mock)
  GET  /health

Verdicts are random unless MOCK_VERDICTS is set, e.g. MOCK_VERDICTS=0,2 answers
0, 2, 0, 2, … Set MOCK_OMIT_VERDICT_CODE=1 to imitate a server without verdict_code.
"""
import base64
import json
import os
import random
import socket
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERDICT_TEXT = {0: 'ok', 1: 'repairable', 2: 'non_repairable', 3: 'ok'}  # code 3 can still say "ok"
DEFECTS = ['hole', 'joint', 'missingYarn', 'penMark', 'slub', 'gsmCut', 'gsmCutExternal']


class MockScanApi:
    """State and behaviour of the mock; tests adjust its attributes to inject failures."""

    def __init__(self, bucket='mock-bucket', username='mock', password='mock', verdicts=None,
                 omit_verdict_code=False):
        self.bucket, self.username, self.password = bucket, username, password
        self.verdicts = list(verdicts or [])
        self.omit_verdict_code = omit_verdict_code
        self.upload_replies = []   # queued (status, body) answers given before normal behaviour
        self.scan_replies = []     # same for scans; ('drop', None) closes the connection silently
        self.objects, self.results, self.by_filename = {}, {}, {}
        self.uploads, self.scans = [], []   # request log
        self.count = 0
        self.lock = threading.Lock()

    def upload(self, bucket, query, token, data):
        name = query.get('name', [''])[0]
        with self.lock:
            self.uploads.append({'name': name, 'token': token, 'size': len(data)})
            if self.upload_replies:
                return self.upload_replies.pop(0)
            if not token:
                return 401, {'error': 'missing bearer token'}
            if bucket != self.bucket:
                return 403, {'error': 'this key cannot upload to that bucket'}
            if not name or not data:
                return 400, {'error': 'name and a photo body are required'}
            if name in self.objects and query.get('ifGenerationMatch') == ['0']:
                return 412, {'error': 'a photo is already saved at that path'}
            self.objects[name] = len(data)
            return 200, {'bucket': bucket, 'name': name, 'size': str(len(data)), 'contentType': 'image/jpeg'}

    def scan(self, authorization, body):
        with self.lock:
            self.scans.append(body if isinstance(body, dict) else {})
            if self.scan_replies:
                return self.scan_replies.pop(0)
            expected = base64.b64encode(f'{self.username}:{self.password}'.encode()).decode()
            if authorization != f'Basic {expected}':
                return 401, {'detail': 'Incorrect username or password'}
            if not isinstance(body, dict) or not body.get('capture_id') or not body.get('image_url'):
                return 422, {'detail': 'capture_id and image_url are required'}
            prefix = f'gs://{self.bucket}/'
            if not str(body['image_url']).startswith(prefix):
                return 400, {'detail': 'image_url is not in the configured bucket'}
            if not self.objects.get(body['image_url'][len(prefix):]):
                return 409, {'detail': 'The uploaded object is missing or empty'}
            capture_id, filename = body['capture_id'], body.get('filename') or ''
            if capture_id in self.results:
                return 201, self.results[capture_id]  # a retry returns the saved result
            if filename in self.by_filename:
                return 201, self.by_filename[filename]  # a reused filename counts as a repeat
            self.count += 1
            code = self.verdicts[(self.count - 1) % len(self.verdicts)] if self.verdicts \
                else random.choices([0, 1, 2], weights=[6, 1, 3])[0]
            defects = [] if code in (0, 3) else random.sample(DEFECTS, random.randint(1, 2))
            reply = {'verdict_code': code, 'verdict': VERDICT_TEXT.get(code, 'ok'), 'defect_keys': defects,
                     'shape_check': 'error' if code == 3 else 'pass', 'result': 'defective' if defects else 'good',
                     'detection_count': len(defects), 'status': 'completed', 'panel_id': 5000 + self.count,
                     'bundle_id': 81, 'sequence_no': self.count, 'original_image_url': body['image_url'],
                     'inference_time_s': 0.2}
            if self.omit_verdict_code:
                del reply['verdict_code']
            self.results[capture_id] = reply
            if filename:
                self.by_filename[filename] = reply
            return 201, reply


def make_handler(api, quiet=True, seconds=0):
    class Handler(BaseHTTPRequestHandler):
        def _send(self, status, data):
            body = json.dumps(data).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == '/health':
                return self._send(200, {'status': 'ok'})
            self._send(404, {'detail': 'Not Found'})

        def do_POST(self):
            data = self.rfile.read(int(self.headers.get('Content-Length') or 0))
            time.sleep(seconds)
            url = urllib.parse.urlsplit(self.path)
            parts = url.path.strip('/').split('/')
            if len(parts) == 6 and parts[:4] == ['upload', 'storage', 'v1', 'b'] and parts[5] == 'o':
                token = (self.headers.get('Authorization') or '').removeprefix('Bearer ').strip()
                status, reply = api.upload(urllib.parse.unquote(parts[4]), urllib.parse.parse_qs(url.query), token, data)
                if not quiet:
                    print(f'upload {status}: {len(data)} bytes', flush=True)
            elif url.path == '/scans/from-url':
                try:
                    body = json.loads(data or b'null')
                except ValueError:
                    body = None
                status, reply = api.scan(self.headers.get('Authorization'), body)
                if status == 'drop':
                    self.close_connection = True  # no reply at all, like a dropped connection
                    return self.connection.shutdown(socket.SHUT_RDWR)
                if not quiet:
                    code = reply.get('verdict_code', reply.get('detail')) if isinstance(reply, dict) else ''
                    print(f'scan {status}: {(body or {}).get("filename", "?")} → {code}', flush=True)
            else:
                status, reply = 404, {'detail': 'Not Found'}
            self._send(status, reply)

        def log_message(self, *_):
            pass

    return Handler


if __name__ == '__main__':
    port = int(os.environ.get('MOCK_INFER_PORT', '8094'))
    forced = [int(code) for code in os.environ.get('MOCK_VERDICTS', '').replace(' ', '').split(',') if code]
    api = MockScanApi(verdicts=forced, omit_verdict_code=os.environ.get('MOCK_OMIT_VERDICT_CODE') == '1')
    server = ThreadingHTTPServer(('127.0.0.1', port), make_handler(
        api, quiet=False, seconds=float(os.environ.get('MOCK_SECONDS', '0'))))
    print(f'MOCK SCAN API: http://127.0.0.1:{port} — upload + /scans/from-url, '
          f'{"verdicts " + str(forced) + " repeating" if forced else "random verdicts"}, no real model. '
          'Set API_URL in capture-service/config.env to use the real scan API.', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()
