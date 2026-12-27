"""Capture service tests: front + back cycle, scan API rules, failures, busy lock, HTTP auth.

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
from camera_drivers import CameraError, MockCamera, MockPreview
from capture_service import BusyError, CaptureService, check_camera, make_handler
from inference_client import (VERDICT_TO_STATUS, InferenceError, ScanClient, StaticToken, client_from_env,
                              combine, jpeg_size)
from mock_inference_server import MockScanApi, make_handler as make_mock_handler


class SlowCamera(MockCamera):
    def capture(self, out_dir, basename):
        time.sleep(0.5)
        return super().capture(out_dir, basename)


class BrokenCamera:
    name = 'broken'

    def capture(self, *_):
        raise CameraError('No camera detected.')


class CountingToken(StaticToken):
    refreshes = 0

    def get(self, refresh=False):
        self.refreshes += refresh
        return self.token


def serve(handler):
    server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f'http://127.0.0.1:{server.server_port}'


class CaptureServiceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.inspections = []
        self.senders = []
        owner = self

        class Controller(BaseHTTPRequestHandler):
            def do_POST(self):
                sent = self.rfile.read(int(self.headers.get('Content-Length') or 0))
                if self.path == '/api/inspections':
                    owner.inspections.append(json.loads(sent))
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

        self.server, self.base = serve(Controller)
        self.api = MockScanApi(verdicts=[0])
        self.mock, self.mock_url = serve(make_mock_handler(self.api))
        self.token = CountingToken()

    def tearDown(self):
        for sender in self.senders:
            sender.close()
        for server in (self.server, self.mock):
            server.shutdown()
            server.server_close()
        self.temp.cleanup()

    def client(self, **options):
        return ScanClient(self.mock_url, 'mock', 'mock', 'mock-bucket', self.token, self.mock_url,
                          **{'scan_timeout': 5, 'upload_timeout': 5, 'tries': 3, 'retry_wait': 0.01, **options})

    def service(self, camera=None, token=None, preview=None):
        outbox = Path(self.temp.name) / f'outbox-{len(self.senders)}.sqlite'
        sender = VisionSender(self.base, 'test-vision-key-0123456789', outbox).start()
        self.senders.append(sender)
        return CaptureService(camera or MockCamera(), self.client(), sender,
                              Path(self.temp.name) / 'captures', token, preview)

    def finish(self, service, timeout=5):
        deadline = time.monotonic() + timeout
        while service.busy() and time.monotonic() < deadline:
            time.sleep(0.02)
        return service.status()

    def press(self, service):
        cloth_id = service.trigger()
        return cloth_id, self.finish(service)

    def delivered(self, count=1, timeout=5):
        deadline = time.monotonic() + timeout
        while len(self.inspections) < count and time.monotonic() < deadline:
            time.sleep(0.05)
        return self.inspections

    def photo(self, name='CL-TEST-001_front.jpg'):
        path = Path(self.temp.name) / name
        path.write_bytes((ROOT / 'capture-service' / 'mock_photo.jpg').read_bytes())
        return path

    # --- the capture cycle -------------------------------------------------

    def test_front_then_back_submits_one_combined_result(self):
        self.api.verdicts = [0, 2]  # front OK, back non-repairable → the cloth is red
        service = self.service()
        cloth_id, status = self.press(service)
        self.assertEqual(status['state'], 'awaiting_back')
        self.assertEqual(self.inspections, [])  # nothing is submitted for half a cloth
        back_id, status = self.press(service)
        self.assertEqual(back_id, cloth_id)
        self.assertEqual(status['state'], 'done')
        self.assertEqual(status['last_result']['status'], 'defected')
        self.assertEqual(status['last_result']['status_label'], 'defected')
        for face in ('front', 'back'):
            self.assertTrue((service.captures / f'{cloth_id}_{face}.jpg').exists())
            self.assertTrue((service.captures / f'{cloth_id}_{face}.capture.json').exists())
        saved = json.loads((service.captures / f'{cloth_id}.result.json').read_text())
        self.assertEqual((saved['cloth_id'], saved['status'], saved['verdict_code']), (cloth_id, 'defected', 2))
        self.assertEqual(saved['faces']['front']['verdict_code'], 0)
        self.assertEqual(saved['faces']['back']['verdict_code'], 2)
        self.assertTrue(all(defect['face'] == 'back' for defect in saved['defects']) and saved['defects'])
        sent = self.delivered()
        self.assertEqual(len(sent), 1)
        self.assertEqual((sent[0]['cloth_id'], sent[0]['status']), (cloth_id, 'defected'))
        # Each photo was uploaded once, under date/capture_id_filename, then scanned by that address.
        self.assertEqual([scan['filename'] for scan in self.api.scans], [f'{cloth_id}_front.jpg', f'{cloth_id}_back.jpg'])
        for upload, scan in zip(self.api.uploads, self.api.scans):
            self.assertEqual(scan['image_url'], 'gs://mock-bucket/' + upload['name'])
            self.assertRegex(upload['name'], rf'^\d{{4}}-\d\d-\d\d/{scan["capture_id"]}_{scan["filename"]}$')
            self.assertEqual((scan['image_width'], scan['image_height']), (160, 120))
        self.assertEqual(self.press(service)[1]['state'], 'awaiting_back')  # the next press is a new front
        self.assertNotEqual(service.status()['cloth_id'], cloth_id)

    def test_failed_front_submits_nothing_and_the_next_press_starts_a_new_cloth(self):
        self.api.omit_verdict_code = True  # a server without verdict_code: never treated as OK
        service = self.service()
        cloth_id, status = self.press(service)
        self.assertEqual(status['state'], 'failed')
        self.assertIn('no verdict_code', status['message'])
        self.assertTrue((service.captures / f'{cloth_id}_front.jpg').exists())
        self.assertTrue((service.captures / f'{cloth_id}_front.pending-inference.txt').exists())
        self.api.omit_verdict_code = False
        next_id, status = self.press(service)
        self.assertNotEqual(next_id, cloth_id)
        self.assertEqual(status['face'], 'front')
        time.sleep(0.3)
        self.assertEqual(self.inspections, [])
        self.assertEqual(service.sender.pending(), 0)

    def test_failed_back_keeps_the_front_and_is_retaken_under_a_new_name(self):
        self.api.verdicts = [0, 1]
        service = self.service()
        cloth_id, _ = self.press(service)
        self.api.scan_replies = [(502, {'detail': 'inference failed'})]
        _, status = self.press(service)
        self.assertEqual(status['state'], 'awaiting_back')
        self.assertIn('Take a new photo', status['error'])
        self.assertEqual(self.inspections, [])
        _, status = self.press(service)
        self.assertEqual(status['state'], 'done')
        self.assertEqual(status['last_result']['status'], 'repairable')  # front 0 + back 1 → repairable/yellow
        self.assertEqual([scan['filename'] for scan in self.api.scans],
                         [f'{cloth_id}_front.jpg', f'{cloth_id}_back.jpg', f'{cloth_id}_back-2.jpg'])
        self.assertEqual(len({scan['capture_id'] for scan in self.api.scans}), 3)
        self.assertEqual(len(self.delivered()), 1)

    def test_cancel_drops_the_waiting_cloth(self):
        service = self.service()
        with self.assertRaises(BusyError):
            service.cancel()  # nothing to cancel yet
        cloth_id, _ = self.press(service)
        self.assertEqual(service.cancel(), cloth_id)
        self.assertEqual(service.status()['state'], 'idle')
        next_id, status = self.press(service)
        self.assertNotEqual(next_id, cloth_id)
        self.assertEqual((status['state'], status['face']), ('awaiting_back', 'front'))
        time.sleep(0.3)
        self.assertEqual(self.inspections, [])

    def test_both_photos_and_the_result_belong_to_one_table(self):
        service = self.service()
        image = (ROOT / 'capture-service' / 'mock_photo.jpg').read_bytes()
        with self.assertRaises(ValueError):
            service.trigger(image, 'bad table')
        service.trigger(image, 'esp-aabbccddeeff')
        self.assertEqual(self.finish(service)['table'], 'esp-aabbccddeeff')
        with self.assertRaisesRegex(BusyError, 'another table'):
            service.trigger(image, 'table-01')  # the back of this cloth must not come from another table
        service.trigger(image, 'esp-aabbccddeeff')
        self.assertEqual(self.finish(service)['state'], 'done')
        deadline = time.time() + 5
        while not self.inspections and time.time() < deadline:
            time.sleep(0.05)
        self.assertEqual(self.inspections[0]['table_id'], 'esp-aabbccddeeff')
        self.assertIs(self.inspections[0]['hold_light'], True)
        faces = service.status()['last_result']['faces']
        self.assertEqual(sorted(faces), ['back', 'front'])
        self.assertEqual(set(faces['front']) - {'defect_keys', 'detection_count', 'inference_time_s', 'photo_file',
                                                'shape_check', 'source', 'status', 'verdict_code'}, set())

    def test_one_capture_at_a_time_and_camera_failure(self):
        service = self.service(SlowCamera())
        service.trigger()
        with self.assertRaises(BusyError):
            service.trigger()
        with self.assertRaises(BusyError):
            service.cancel()
        self.finish(service)
        broken = self.service(BrokenCamera())
        broken.trigger()
        self.assertEqual(self.finish(broken)['state'], 'failed')

    def test_uploaded_images_replace_the_camera_for_either_face(self):
        self.api.verdicts = [1, 0]
        service = self.service(BrokenCamera())  # no camera attached
        image = (ROOT / 'capture-service' / 'mock_photo.jpg').read_bytes()
        for wrong in (b'', b'\x89PNG\r\n\x1a\n'):
            with self.assertRaises(ValueError):
                service.trigger(wrong)
        self.assertEqual(service.status()['state'], 'idle')  # a refused file starts nothing
        cloth_id = service.trigger(image)
        self.assertEqual(self.finish(service)['state'], 'awaiting_back')
        self.assertEqual(self.press(service)[1]['state'], 'awaiting_back')  # the camera fails; the front is kept
        self.assertEqual(service.trigger(image), cloth_id)
        status = self.finish(service)
        self.assertEqual((status['state'], status['last_result']['status']), ('done', 'repairable'))
        self.assertEqual((service.captures / f'{cloth_id}_front.jpg').read_bytes(), image)
        self.assertEqual([upload['size'] for upload in self.api.uploads], [len(image)] * 2)
        sent = self.delivered()
        self.assertEqual((len(sent), sent[0]['status']), (1, 'repairable'))
        self.assertEqual({face['source'] for face in sent[0]['faces'].values()}, {'upload'})

    # --- scan API rules ----------------------------------------------------

    def test_codes_map_to_lights_and_combine_by_the_first_matching_rule(self):
        self.assertEqual(VERDICT_TO_STATUS, {0: 'good', 1: 'repairable', 2: 'defected'})  # OK→green, repairable→yellow, non-repairable→red
        for codes, expected in (([0, 0], 0), ([0, 1], 1), ([1, 0], 1), ([0, 2], 2), ([2, 1], 2), ([2, 3], 2),
                                ([2, None], 2), ([0, 3], 3), ([1, 3], 3), ([0, None], 3), ([0, 7], 3),
                                ([0, True], 3), ([], 3)):
            self.assertEqual(combine(codes), expected, codes)

    def test_error_code_and_unusable_replies_are_never_ok(self):
        for reply in ((201, {'verdict_code': 3, 'verdict': 'ok'}), (201, {'verdict': 'ok', 'result': 'good'}),
                      (201, {'verdict_code': '0'}), (201, {'verdict_code': True}), (201, []),
                      (401, {'detail': 'bad login'}), (422, {'detail': 'missing'}), (400, {'detail': 'bucket'}),
                      (500, {'detail': 'boom'}), (409, {'detail': 'This capture already failed'})):
            self.api.scan_replies = [reply]
            with self.assertRaises(InferenceError, msg=reply):
                self.client().scan(self.photo(f'unusable-{len(self.api.scans)}.jpg'))
            self.assertEqual(self.api.scan_replies, [])  # one call each: none of these is retried

    def test_retries_reuse_the_same_capture_id(self):
        self.api.verdicts = [2]
        self.api.scan_replies = [('drop', None), (409, {'detail': 'capture is already processing'})]
        result = self.client().scan(self.photo())
        self.assertEqual((result['verdict_code'], result['status']), (2, 'defected'))
        self.assertEqual(len(self.api.scans), 3)
        self.assertEqual(len({scan['capture_id'] for scan in self.api.scans}), 1)
        self.assertEqual(len(self.api.uploads), 1)
        # Scanning the same photo file again reuses its saved capture_id and the saved result.
        again = self.client().scan(self.photo())
        self.assertEqual(again['capture_id'], result['capture_id'])
        self.assertEqual(again['panel_id'], result['panel_id'])
        self.assertEqual(self.api.count, 1)

    def test_gives_up_after_the_configured_tries(self):
        self.api.scan_replies = [('drop', None)] * 3
        with self.assertRaises(InferenceError) as failure:
            self.client().scan(self.photo())
        self.assertIn('after 3 tries', str(failure.exception))

    def test_upload_handles_expired_tokens_retries_and_missing_objects(self):
        self.api.upload_replies = [(401, {'error': 'expired'}), (503, {'error': 'busy'})]
        self.client().scan(self.photo())
        self.assertEqual(self.token.refreshes, 1)
        self.assertEqual(len(self.api.uploads), 3)
        self.assertEqual(len({upload['name'] for upload in self.api.uploads}), 1)  # always the same path
        # "missing or empty" from the scan means: finish the upload, then scan again.
        self.api.upload_replies = [(412, {'error': 'pretend it is already there'})]
        self.client().scan(self.photo('CL-TEST-002_front.jpg'))
        self.assertEqual([upload['name'].endswith('CL-TEST-002_front.jpg') for upload in self.api.uploads[3:]],
                         [True, True])
        for reply, text in (((403, {}), 'not allowed'), ((401, {}), 'rejected the upload token'),
                            ((200, {'size': '5'}), 'Google saved 5 of')):
            self.api.upload_replies = [reply] * 2
            with self.assertRaises(InferenceError) as failure:
                self.client().scan(self.photo(f'upload-{reply[0]}.jpg'))
            self.assertIn(text, str(failure.exception))
            self.api.upload_replies = []

    def test_only_jpeg_photos_with_safe_names_are_sent(self):
        png = Path(self.temp.name) / 'photo.png'
        png.write_bytes(b'\x89PNG\r\n\x1a\n')
        with self.assertRaises(InferenceError):
            self.client().scan(png)
        with self.assertRaises(InferenceError):
            self.client().scan(self.photo('bad name.jpg'))
        self.assertEqual(self.api.uploads, [])
        self.assertEqual(jpeg_size((ROOT / 'capture-service' / 'mock_photo.jpg').read_bytes()), (160, 120))
        self.assertIsNone(jpeg_size(b'\xff\xd8\xff'))

    def test_settings_default_to_the_mock_and_a_real_server_needs_everything(self):
        missing = Path(self.temp.name) / 'none.env'
        mock = client_from_env({}, missing)
        self.assertEqual((mock.api_url, mock.upload_url, mock.bucket), ('http://127.0.0.1:8094',) * 2 + ('mock-bucket',))
        self.assertIsInstance(mock.token, StaticToken)
        config = Path(self.temp.name) / 'config.env'
        config.write_text("# real server\nAPI_URL='http://203.0.113.5:8000'\nAPI_USERNAME=\"table\"\nBUCKET=photos\n")
        with self.assertRaises(InferenceError) as failure:
            client_from_env({'GCS_KEY_FILE': str(missing)}, config)
        self.assertIn('API_PASSWORD', str(failure.exception))
        self.assertIn('Google key file', str(failure.exception))
        self.assertNotIn('API_USERNAME', str(failure.exception))
        local = client_from_env({'API_URL': self.mock_url}, config, tries=2)  # environment overrides the file
        self.assertEqual((local.api_url, local.upload_url, local.bucket, local.tries), (self.mock_url, self.mock_url, 'photos', 2))

    def test_the_mock_camera_is_refused_with_the_real_scan_api(self):
        real = ScanClient('http://203.0.113.5:8000', 'table', 'secret', 'photos', token=object())
        with self.assertRaises(SystemExit) as refused:
            check_camera('mock', real)
        self.assertNotIn('secret', str(refused.exception))
        check_camera('gphoto2', real)
        check_camera('mock', self.client())

    # --- HTTP surface ------------------------------------------------------

    def test_preview_serves_a_frame_with_mock_camera_and_404_without_one(self):
        with_feed = self.service(preview=MockPreview())
        server, base = serve(make_handler(with_feed))
        try:
            with urllib.request.urlopen(base + '/preview', timeout=3) as response:
                self.assertEqual(response.status, 200)
                self.assertEqual(response.headers['Content-Type'], 'image/png')
                self.assertTrue(response.read().startswith(b'\x89PNG'))
            with urllib.request.urlopen(base + '/preview/stream', timeout=5) as stream:
                for _ in range(2):  # consecutive frames over one open connection
                    size = int.from_bytes(stream.read(4), 'big')
                    self.assertTrue(stream.read(size).startswith(b'\x89PNG'))
        finally:
            server.shutdown()
            server.server_close()
        without_feed = self.service()  # NoPreview default: dashboard keeps its illustration
        server, base = serve(make_handler(without_feed))
        try:
            with self.assertRaises(urllib.error.HTTPError) as missing:
                urllib.request.urlopen(base + '/preview', timeout=3)
            self.assertEqual(missing.exception.code, 404)
            with urllib.request.urlopen(base + '/preview/stream', timeout=5) as stream:
                self.assertEqual(stream.read(4), bytes(4))  # zero length = no camera
        finally:
            server.shutdown()
            server.server_close()

    def test_http_upload_checks_the_key_type_size_and_content(self):
        service = self.service(BrokenCamera(), token='capture-test-token-0123456789')
        http_server, base = serve(make_handler(service))
        image = (ROOT / 'capture-service' / 'mock_photo.jpg').read_bytes()

        def upload(data, **headers):
            headers = {'Authorization': 'Bearer capture-test-token-0123456789', 'Content-Type': 'image/jpeg',
                       **{key.replace('_', '-'): value for key, value in headers.items()}}
            request = urllib.request.Request(base + '/upload?table=table-01', data=data, method='POST', headers=headers)
            try:
                with urllib.request.urlopen(request, timeout=3) as response:
                    return response.status
            except urllib.error.HTTPError as error:
                return error.code

        try:
            self.assertEqual(upload(image, Authorization='Bearer wrong'), 401)
            self.assertEqual(upload(image, Content_Type='text/plain'), 415)
            self.assertEqual(upload(b'not a photo'), 400)
            self.assertEqual(upload(b'', Content_Length=str(41 * 1024 * 1024)), 413)
            self.assertEqual(service.status()['state'], 'idle')
            self.assertEqual(upload(image), 202)
            self.assertEqual(self.finish(service)['state'], 'awaiting_back')
            self.assertEqual(service.status()['table'], 'table-01')
            self.assertEqual(service.status()['step'], 'scanning')

            def photo(name, key='capture-test-token-0123456789'):
                request = urllib.request.Request(f'{base}/photo?name={name}', headers={'Authorization': f'Bearer {key}'})
                try:
                    with urllib.request.urlopen(request, timeout=3) as response:
                        return response.read()
                except urllib.error.HTTPError as error:
                    return error.code
            name = service.status()['photo']
            self.assertEqual(photo(name), image)
            self.assertEqual(photo(name, 'wrong'), 401)
            for other in ('..%2Fcapture_service.py', name.replace('front', 'back'), name + '.txt', ''):
                self.assertEqual(photo(other), 404)
        finally:
            http_server.shutdown()
            http_server.server_close()

    def test_http_trigger_and_cancel_require_the_capture_key_when_configured(self):
        service = self.service(token='capture-test-token-0123456789')
        http_server, base = serve(make_handler(service))

        def post(route, key=None):
            headers = {'Authorization': f'Bearer {key}'} if key else {}
            request = urllib.request.Request(base + route, data=b'{}', method='POST', headers=headers)
            with urllib.request.urlopen(request, timeout=3) as response:
                return response.status, json.loads(response.read())

        try:
            for route in ('/capture', '/cancel'):
                with self.assertRaises(urllib.error.HTTPError) as denied:
                    post(route)
                self.assertEqual(denied.exception.code, 401)
            key = 'capture-test-token-0123456789'
            with self.assertRaises(urllib.error.HTTPError) as nothing:
                post('/cancel', key)
            self.assertEqual(nothing.exception.code, 409)
            status, accepted = post('/capture', key)
            self.assertEqual((status, accepted['accepted'], accepted['face']), (202, True, 'front'))
            self.assertEqual(self.finish(service)['state'], 'awaiting_back')
            status, cancelled = post('/cancel', key)
            self.assertEqual((status, cancelled['cloth_id']), (200, accepted['cloth_id']))
        finally:
            http_server.shutdown()
            http_server.server_close()


if __name__ == '__main__':
    unittest.main()
