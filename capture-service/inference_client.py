"""Client for the Cloth Scanner scan API: one photo in, one verdict out.

Two calls per photo, as the API guide specifies:
  1. Upload the JPEG to the Google Cloud Storage bucket (Google's API, bearer token).
  2. POST /scans/from-url on the Cloth Scanner API (HTTP Basic). The call stays open
     while the photo is inspected and replies 201 with verdict_code.

verdict_code: 0 = OK, 1 = repairable, 2 = non-repairable, 3 or anything else = error.
A failed call, a timeout, an empty reply or a missing code raises InferenceError:
it is never treated as OK, and the capture service submits nothing for that cloth.
"""
import base64
import http.client
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
MOCK_URL = 'http://127.0.0.1:8094'
GOOGLE_UPLOAD_URL = 'https://storage.googleapis.com'
# Scan API code → class: green, yellow, red. The controller and ESP32 use the same codes.
VERDICT_TO_STATUS = {0: 'good', 1: 'repairable', 2: 'defected'}
ALLOWED_NAME = re.compile(r'[A-Za-z0-9._-]+')
KEPT_FIELDS = ('verdict', 'shape_check', 'result', 'detection_count', 'panel_id', 'bundle_id',
               'sequence_no', 'inference_time_s')
SCAN_ERRORS = {
    400: 'The scan API rejected the photo address (wrong bucket). Check BUCKET.',
    401: 'The scan API rejected the username or password. Check API_USERNAME and API_PASSWORD.',
    422: 'The scan API rejected the request as incomplete or invalid.',
    502: 'The inspection failed on the scan server. Take a new photo.',
}


class InferenceError(Exception):
    pass


def combine(codes):
    """One cloth verdict from its photos' codes. The first matching rule wins:
    any 2 → 2, any error or missing code → 3, any 1 → 1, all 0 → 0."""
    if 2 in codes:
        return 2
    if not codes or any(isinstance(code, bool) or code not in (0, 1) for code in codes):
        return 3
    return 1 if 1 in codes else 0


def jpeg_size(data):
    """(width, height) from a JPEG's frame header, or None when it cannot be read."""
    at = 2
    while at + 9 <= len(data) and data[at] == 0xFF:
        marker = data[at + 1]
        if marker == 0xFF:  # padding byte
            at += 1
        elif marker == 0x01 or 0xD0 <= marker <= 0xD9:  # markers without a length
            at += 2
        elif 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            return int.from_bytes(data[at + 7:at + 9], 'big'), int.from_bytes(data[at + 5:at + 7], 'big')
        else:
            at += 2 + int.from_bytes(data[at + 2:at + 4], 'big')
    return None


class StaticToken:
    """Fixed upload token for the local mock server, which accepts any bearer token."""

    def __init__(self, token='mock-token'):
        self.token = token

    def get(self, refresh=False):
        return self.token


class ServiceAccountToken:
    """Short-lived Google upload tokens made from the service-account key file."""
    SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write'

    def __init__(self, key_file):
        try:
            from google.auth.transport.requests import Request
            from google.oauth2 import service_account
        except ImportError as error:
            raise InferenceError('The Google sign-in library is not installed. Run: '
                                 'pip install -r capture-service/requirements.txt') from error
        try:
            self.credentials = service_account.Credentials.from_service_account_file(
                str(key_file), scopes=[self.SCOPE])
        except (OSError, ValueError) as error:
            raise InferenceError(f'The Google key file {key_file} is not usable: {error}') from error
        self.request = Request()
        self.lock = threading.Lock()

    def get(self, refresh=False):
        with self.lock:
            if refresh or not self.credentials.valid:
                try:
                    self.credentials.refresh(self.request)
                except Exception as error:  # google-auth raises its own error types
                    raise InferenceError(f'Could not get a Google upload token: {error}') from error
            return self.credentials.token


def _http(request, timeout):
    """(status, body). Status 0 means no connection, a dropped connection or a timeout."""
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()
    except (urllib.error.URLError, http.client.HTTPException, OSError):
        return 0, b''


def _detail(body):
    text = body.decode('utf-8', errors='replace').strip()
    return f' Server said: {text[:200]}' if text else ''


class ScanClient:
    def __init__(self, api_url, username, password, bucket, token, upload_url=GOOGLE_UPLOAD_URL,
                 scan_timeout=300, upload_timeout=120, tries=5, retry_wait=5):
        self.api_url = api_url.rstrip('/')
        self.upload_url = upload_url.rstrip('/')
        self.bucket, self.token = bucket, token
        self.basic = base64.b64encode(f'{username}:{password}'.encode('utf-8')).decode('ascii')
        self.scan_timeout, self.upload_timeout = scan_timeout, upload_timeout
        self.tries, self.retry_wait = tries, retry_wait

    def scan(self, photo_path, uploaded=None):
        """Upload one photo and return its verdict. Raises InferenceError on any failure.

        `uploaded` is called once the photo is uploaded and its inspection starts."""
        photo = Path(photo_path)
        try:
            data = photo.read_bytes()
        except OSError as error:
            raise InferenceError(f'Cannot read the photo {photo.name}: {error}') from error
        if data[:2] != b'\xff\xd8':
            raise InferenceError(f'{photo.name} is not a JPEG. The scan API accepts JPEG photos only.')
        identity = self._identity(photo)
        self._upload(data, identity)
        if uploaded:
            uploaded()
        verdict = self._scan(data, identity)
        return {**verdict, 'capture_id': identity['capture_id'], 'image_url': identity['image_url'],
                'photo_file': photo.name}

    def _identity(self, photo):
        """The photo's capture_id and bucket path. Created once and saved beside the
        photo, so every retry of the same photo reuses them."""
        if not ALLOWED_NAME.fullmatch(photo.name):
            raise InferenceError(f'Photo name {photo.name!r} may contain only letters, numbers, . _ and -')
        sidecar = photo.with_name(photo.stem + '.capture.json')
        prefix = f'gs://{self.bucket}/'
        try:
            saved = json.loads(sidecar.read_text(encoding='utf-8'))
            if saved['image_url'] == prefix + saved['object'] and saved['capture_id'] and saved['filename'] == photo.name:
                return saved
        except (OSError, ValueError, KeyError, TypeError):
            pass
        capture_id = uuid.uuid4().hex
        name = f'{time.strftime("%Y-%m-%d")}/{capture_id}_{photo.name}'
        identity = {'capture_id': capture_id, 'object': name, 'image_url': prefix + name, 'filename': photo.name}
        sidecar.write_text(json.dumps(identity, indent=2) + '\n', encoding='utf-8')
        return identity

    def _upload(self, data, identity):
        quote = urllib.parse.quote
        url = (f'{self.upload_url}/upload/storage/v1/b/{quote(self.bucket, safe="")}/o'
               f'?uploadType=media&ifGenerationMatch=0&name={quote(identity["object"], safe="")}')
        refreshed, problem, attempts = False, 'no reply', 0
        while attempts < self.tries:
            request = urllib.request.Request(url, data=data, method='POST', headers={
                'Authorization': f'Bearer {self.token.get()}', 'Content-Type': 'image/jpeg'})
            status, body = _http(request, self.upload_timeout)
            if status == 412:
                return  # an earlier try already saved this photo at this path
            if status == 200:
                try:
                    saved = int(json.loads(body)['size'])
                except (ValueError, KeyError, TypeError):
                    saved = None
                if saved != len(data):
                    raise InferenceError(f'Google saved {saved} of {len(data)} photo bytes. Take a new photo.')
                return
            if status == 401 and not refreshed:
                refreshed = True
                self.token.get(refresh=True)  # the token expired: make a new one and retry at once
                continue
            if status == 401:
                raise InferenceError('Google rejected the upload token made from the key file.' + _detail(body))
            if status == 403:
                raise InferenceError('The Google key is not allowed to upload to this bucket. '
                                     'Ask the Cloth Scanner team.' + _detail(body))
            if status not in (0, 429) and status < 500:
                raise InferenceError(f'Photo upload failed with status {status}.' + _detail(body))
            problem = 'no connection' if status == 0 else f'status {status}'
            attempts += 1
            if attempts < self.tries:
                time.sleep(self.retry_wait)  # temporary problem: retry with the same path
        raise InferenceError(f'Photo upload failed after {self.tries} tries ({problem}).')

    def _scan(self, data, identity):
        fields = {'capture_id': identity['capture_id'], 'image_url': identity['image_url'],
                  'filename': identity['filename']}
        size = jpeg_size(data)
        if size:
            fields['image_width'], fields['image_height'] = size
        request = urllib.request.Request(
            self.api_url + '/scans/from-url', data=json.dumps(fields).encode('utf-8'), method='POST',
            headers={'Authorization': f'Basic {self.basic}', 'Content-Type': 'application/json'})
        problem = 'no reply'
        for attempt in range(self.tries):
            if attempt:
                time.sleep(self.retry_wait)
            status, body = _http(request, self.scan_timeout)
            if status == 201:
                return self._verdict(body)
            said = body.decode('utf-8', errors='replace').lower()
            if status == 0:
                problem = 'no connection or timeout'  # the scan may still be running: same capture_id
            elif status == 409 and 'already failed' in said:
                raise InferenceError('The scan API marked this photo as failed. Take a new photo.')
            elif status == 409:
                problem = 'the scan is still running'
                if 'missing or empty' in said:
                    problem = 'the photo is not in the bucket yet'
                    self._upload(data, identity)
            else:
                raise InferenceError(SCAN_ERRORS.get(status, f'The scan API replied with status {status}.')
                                     + _detail(body))
        raise InferenceError(f'No scan result after {self.tries} tries ({problem}).')

    @staticmethod
    def _verdict(body):
        try:
            reply = json.loads(body)
        except ValueError:
            reply = None
        if not isinstance(reply, dict):
            raise InferenceError('The scan API reply is not a JSON object.' + _detail(body))
        code = reply.get('verdict_code')
        if code is None:
            raise InferenceError('The scan reply has no verdict_code, so the photo counts as not checked. '
                                 '(The scan API update that adds it may not be live yet.)')
        if isinstance(code, bool) or not isinstance(code, int) or code not in VERDICT_TO_STATUS:
            raise InferenceError(f'The scan API could not check this photo (verdict_code {code!r}). '
                                 'Take a new photo.')
        result = {'verdict_code': code, 'status': VERDICT_TO_STATUS[code]}
        result.update({key: reply[key] for key in KEPT_FIELDS if key in reply})
        if isinstance(reply.get('defect_keys'), list):
            result['defect_keys'] = [str(key)[:80] for key in reply['defect_keys'][:50]]
        return result


def read_config(path):
    """Settings from a config.env file: KEY='value' lines, as in the scan API guide."""
    settings = {}
    try:
        lines = Path(path).read_text(encoding='utf-8').splitlines()
    except OSError:
        return settings
    for line in lines:
        key, found, value = line.strip().partition('=')
        if found and key and not key.startswith('#'):
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in '\'"':
                value = value[1:-1]
            settings[key.strip()] = value
    return settings


def client_from_env(env=None, config_path=None, **options):
    """Build the client from capture-service/config.env plus environment overrides.

    With no API_URL, or one on this computer, everything goes to the local mock server.
    A real API_URL also needs the login, the bucket and the Google key file.
    """
    env = os.environ if env is None else env
    settings = read_config(config_path or env.get('SCAN_CONFIG', HERE / 'config.env'))
    settings.update({key: env[key] for key in ('API_URL', 'API_USERNAME', 'API_PASSWORD', 'BUCKET',
                                              'GCS_KEY_FILE', 'GCS_UPLOAD_URL') if env.get(key)})
    api_url = settings.get('API_URL') or MOCK_URL
    if urllib.parse.urlsplit(api_url).hostname in ('127.0.0.1', 'localhost', '::1'):
        return ScanClient(api_url, settings.get('API_USERNAME') or 'mock', settings.get('API_PASSWORD') or 'mock',
                          settings.get('BUCKET') or 'mock-bucket', StaticToken(),
                          settings.get('GCS_UPLOAD_URL') or api_url, **options)
    missing = [key for key in ('API_USERNAME', 'API_PASSWORD', 'BUCKET') if not settings.get(key)]
    key_file = Path(settings.get('GCS_KEY_FILE') or HERE / 'secrets' / 'upload-key.json')
    if not key_file.is_file():
        missing.append(f'the Google key file at {key_file}')
    if missing:
        raise InferenceError(f'API_URL is {api_url}, a real scan server, but these are missing: '
                             + ', '.join(missing) + '. See capture-service/README.md.')
    return ScanClient(api_url, settings['API_USERNAME'], settings['API_PASSWORD'], settings['BUCKET'],
                      ServiceAccountToken(key_file), settings.get('GCS_UPLOAD_URL') or GOOGLE_UPLOAD_URL, **options)
