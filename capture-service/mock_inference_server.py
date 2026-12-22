"""Stand-in for YOUR inference API, matching capture-service/inference_client.py.

Returns random classifications; no real model. Replace it by pointing the capture
service's INFERENCE_URL at your actual endpoint once that API exists.
"""
import json
import os
import random
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        size = int(self.headers.get('Content-Length') or 0)
        self.rfile.read(size)
        cloth = self.headers.get('X-Cloth-Id', '?')
        code = random.choices([1, 2, 3], weights=[2, 5, 2])[0]
        result = {'classification': code, 'confidence': round(random.uniform(0.82, 0.99), 3)}
        if code == 1:
            result['defects'] = [{'type': random.choice(['hole', 'stain', 'tear'])}]
        elif code == 3:
            result['defects'] = [{'type': 'loose_thread'}]
        body = json.dumps(result).encode('utf-8')
        print(f'{cloth}: {size} photo bytes received → classification {code}', flush=True)
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


if __name__ == '__main__':
    port = int(os.environ.get('MOCK_INFER_PORT', '8094'))
    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    print(f'MOCK INFERENCE API: http://127.0.0.1:{port}/infer — random classifications, '
          'no real model. Point INFERENCE_URL at your actual API for production.', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()
