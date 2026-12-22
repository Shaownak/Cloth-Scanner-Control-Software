"""Adapter between the capture service and your inference API.

EDIT classify() WHEN THE REAL API CONTRACT IS KNOWN. Provisional contract:
  Request:  POST INFERENCE_URL with the raw image bytes,
            Content-Type: image/png or image/jpeg, X-Cloth-Id: <cloth id>.
  Response: 200 with JSON {"classification": 1|2|3, "confidence": 0..1, "defects": [...]}
            1 = defected/red, 2 = good/green, 3 = repairable/yellow.
Anything else — timeout, non-200, unusable classification — raises InferenceError,
and the capture service keeps the photo for re-classification instead of guessing.
"""
import json
import mimetypes
import urllib.error
import urllib.request


class InferenceError(Exception):
    pass


def classify(inference_url, photo_path, cloth_id, timeout=15):
    data = photo_path.read_bytes()
    content_type = mimetypes.guess_type(photo_path.name)[0] or 'application/octet-stream'
    request = urllib.request.Request(
        inference_url, data=data, method='POST',
        headers={'Content-Type': content_type, 'X-Cloth-Id': cloth_id})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = json.loads(response.read().decode('utf-8'))
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise InferenceError(f'Inference API failure: {error}') from error
    status = body.get('classification') if isinstance(body, dict) else None
    if status not in (1, 2, 3):
        raise InferenceError(f'Inference API returned no usable classification: {str(body)[:200]}')
    result = {'status': status}
    confidence = body.get('confidence')
    if isinstance(confidence, (int, float)) and not isinstance(confidence, bool) and 0 <= confidence <= 1:
        result['confidence'] = round(float(confidence), 4)
    if isinstance(body.get('defects'), list):
        result['defects'] = body['defects'][:100]
    return result
