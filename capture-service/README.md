# Camera capture service

Turns two button presses into one classified cloth: photograph the front, photograph
the back, have the Cloth Scanner scan API inspect each photo, and submit the combined
verdict to the controller — which queues it for the ESP32 and tower exactly like any
other vision result.

```text
Capture button (dashboard 📷 button → controller /api/capture proxy, or POST /capture)
  → camera driver (mock | gphoto2 | sony)
  → scan API, once per face (upload the photo to Google, then POST /scans/from-url)
  → combine front + back
  → durable outbox (ai_sender) → controller /api/inspections → ESP32 → tower
```

## One cloth, two photos

1. Press **📷 Capture front**. The photo is taken, uploaded and scanned.
2. Flip the cloth and press **📷 Capture back**.
3. The two verdicts are combined and one result goes to the tower.

If the front fails, nothing is kept: the next press starts a new cloth. If the back
fails, the front is kept and the next press retakes only the back. **✕ Cancel cloth**
drops a cloth that is waiting for its back; nothing is sent for it. A cloth still
waiting for its back is forgotten when the service restarts.

## Testing without a camera

**🖼 Upload front / back**, beside the Capture button, scans an image file instead of
taking a photo. Everything after the camera is the same: the image is uploaded to
Google, scanned, combined with the other face and sent to the tower. Camera photos and
uploaded images can be mixed, and the same image can be used for both faces.

JPEG files are sent unchanged, up to 40 MB. The browser converts other images it can
open, such as PNG, to JPEG first. No camera has to be connected: keep `CAMERA_DRIVER` at
`gphoto2` or `sony` (as `npm run dev` does), because `mock` is refused with the real
scan API. With the real scan API, uploaded test images count as real scans in the active
bundle. In `CL-….result.json`, each face's `source` is `camera` or `upload`.

## Run it

Start the controller first. Then, on the computer connected to the camera:

```text
python capture-service/mock_inference_server.py   # stand-in for the scan API and the Google upload
python capture-service/capture_service.py         # Windows: Start-Capture-Service.cmd
```

Shortcuts from the main folder: `npm run dev` starts the controller and this service
together, `npm run api` starts only this service, and `npm run dev:mock` runs everything
with the mock camera and mock scan API. Once `config.env` points at the real scan API,
this service refuses to start with the mock camera, because its placeholder pictures
would be filed as real scans: set `CAMERA_DRIVER` to `gphoto2` or `sony`.

With the defaults (mock camera + mock scan API) the complete flow runs with no
hardware, no login and no internet: open the live dashboard and press
**📷 Capture front**, then **📷 Capture back**.

## Settings (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `CAMERA_DRIVER` | `mock` | `mock`, `gphoto2` (macOS/Linux USB tether) or `sony` (Camera Remote SDK CLI) |
| `SERVER_URL` | `http://localhost:8090` | The cloth controller |
| `VISION_TOKEN` | read from `working-software/data/credentials.json` | Controller vision key |
| `CAPTURE_HOST` / `CAPTURE_PORT` | `127.0.0.1` / `8093` | Where this service listens |
| `CAPTURE_TOKEN` | unset | If set, `/capture` and `/status` require this bearer key (set it for the controller too) |
| `CAPTURES_DIR` | `capture-service/captures` | Photo + result archive |
| `CAPTURE_OUTBOX` | `capture-service/data/outbox.sqlite` | Durable delivery queue |
| `SONY_CAPTURE_CLI` | `sony-capture` | Path to the CLI built from the Sony Camera Remote SDK |

The scan API has its own settings file; see the next section.

## Connecting the real scan API

Without a `capture-service/config.env`, every photo goes to the local mock server.
To use the real API, on the camera computer only:

1. Install the Google sign-in library: `pip install -r capture-service/requirements.txt`.
2. Copy `config.example.env` to `config.env` and fill in the address, username,
   password and bucket. The AI team sends these privately.
3. Save the Google key file as `capture-service/secrets/upload-key.json`.
4. Restart the capture service. Its startup lines show the scan API and bucket in use.

| Setting | Example | Purpose |
| --- | --- | --- |
| `API_URL` | `http://SCAN_API_ADDRESS:8000` | Cloth Scanner scan API. Unset, or an address on this computer, means the mock |
| `API_USERNAME` / `API_PASSWORD` | sent privately | Login for `/scans/from-url` |
| `BUCKET` | `BUCKET_NAME` | Google Cloud Storage bucket the photos are uploaded to |
| `GCS_KEY_FILE` | `capture-service/secrets/upload-key.json` (default) | Google service-account key used only for uploads |

An environment variable of the same name overrides `config.env`. Both `config.env`
and `secrets/` are git-ignored: never commit the password or the key file, and never
put them on the ESP32.

Before the first real scan, make the right bundle active on the Cloth Scanner
dashboard: every photo is filed under the active bundle, so test scans count as real.
These two checks touch the API without scanning anything:

```bash
curl http://SCAN_API_ADDRESS:8000/health
```

```bash
curl -i -u USERNAME -H "Content-Type: application/json" -d "{}" http://SCAN_API_ADDRESS:8000/scans/from-url
```

The first prints `{"status":"ok"}`. The second asks for the password, so that it stays
out of your shell history, and replies `422` when the login works and
`401` when it is wrong.

## Camera drivers

- **mock**: saves a small placeholder JPEG. For development and pipeline tests.
- **gphoto2**: tethered Sony a7 IV over USB on macOS/Linux (`brew install gphoto2`).
  Set the camera's USB connection mode to **PC Remote**. Not yet exercised against a
  physical a7 IV; verify capture time and file naming with your body before relying on it.
- **sony**: the production driver for Windows and macOS. Build a small `sony-capture`
  CLI from the Sony Camera Remote SDK (free download, registration required) that
  connects, fires the shutter, saves the image into `--out` under `--name`, and prints
  the saved file's full path as its last stdout line. Point `SONY_CAPTURE_CLI` at it.

Camera settings that keep inference input consistent: JPEG (medium), manual exposure,
fixed focus, AC power, auto-sleep off.

## Scan API contract

`inference_client.py` makes two calls for each photo:

```text
1. POST https://storage.googleapis.com/upload/storage/v1/b/$BUCKET/o
        ?uploadType=media&ifGenerationMatch=0&name=<date>%2F<capture_id>_<filename>
   Authorization: Bearer <token made from the key file>
   Content-Type: image/jpeg
   <the photo, unmodified>

2. POST $API_URL/scans/from-url        (HTTP Basic login, waits up to 300 seconds)
   {"capture_id": "…", "image_url": "gs://$BUCKET/<date>/<capture_id>_<filename>",
    "filename": "CL-20261222-143005-001_front.jpg", "image_width": 6000, "image_height": 4000}
```

The scan replies `201` with `verdict_code`. The controller and ESP32 use the same codes:

| `verdict_code` | Meaning | Controller status | Light |
| --- | --- | --- | --- |
| 0 | OK | 0 (good) | Green |
| 1 | Repairable | 1 (repairable) | Yellow |
| 2 | Non-repairable | 2 (defected) | Red |
| 3, missing or anything else | Error | none | none |

Front and back combine by the first rule that matches: either face 2 → red; either
face 1 → yellow; both 0 → green. A face that ends in an error is never combined: it
has to be retaken, so **an unchecked cloth never becomes a green light** and nothing
is submitted for it. The dashboard shows the reason and the photo is kept with a
`.pending-inference.txt` marker.

Each photo gets a new `capture_id`, saved beside it in `<photo>.capture.json`, and a
filename that is never reused. Retries follow the API guide:

| Reply | What the client does |
| --- | --- |
| Upload `412` | The photo is already saved: go on to the scan |
| Upload `401` | Make a new Google token and retry once |
| Upload `429`, `5xx` or no connection | Wait 5 seconds and retry the same path |
| Scan timeout, no connection, or `409` "already processing" | Wait 5 seconds and retry with the same `capture_id` |
| Scan `409` "missing or empty" | Finish the upload, then retry with the same `capture_id` |
| Scan `409` "already failed", `502` | Fail: take a new photo |
| Scan `400`, `401`, `422`, or no `verdict_code` | Fail: fix the settings or the server |

Each step is tried up to five times. Only JPEG photos are sent.

`mock_inference_server.py` implements both calls with random verdicts. Set
`MOCK_VERDICTS=0,2` to force a repeating sequence of codes, or
`MOCK_OMIT_VERDICT_CODE=1` to imitate a server that does not send `verdict_code` yet.
It answers at once; `MOCK_SECONDS=4` makes each upload and scan take 4 seconds, to see the
scan window's animations.

## Live view

`GET /preview/stream` sends live frames over one open connection: a 4-byte big-endian
length, then the image bytes. A zero length means no camera frame is available, and the
dashboard shows its table illustration instead. The dashboard reads this through the
controller's `/api/capture/stream`. `GET /preview` returns a single current frame.
The `gphoto2` and `mock` drivers provide live view; `sony` does not yet. Live view
pauses while a photo is taken.

## Files it writes

- `captures/CL-…_front.jpg`, `CL-…_back.jpg` — every photo taken (`_back-2.jpg` for a retake)
- `captures/CL-…_front.capture.json` — that photo's `capture_id` and bucket path
- `captures/CL-….result.json` — the combined verdict, as submitted, with both faces' replies
- `captures/CL-…_front.pending-inference.txt` — the error, when a scan failed
- `data/outbox.sqlite` — results awaiting controller delivery (survives restarts)

## Triggering

The dashboard's **📷 Capture front / back** button posts to the controller's `/api/capture`,
which proxies to this service (controller env `CAPTURE_URL`, default
`http://127.0.0.1:8093`). Any other button can do the same:

```bash
curl -X POST http://127.0.0.1:8093/capture
```

To send an image file instead of using the camera, post the JPEG to `/upload`:

```bash
curl -X POST -H "Content-Type: image/jpeg" --data-binary @cloth.jpg http://127.0.0.1:8093/upload
```

With several tables, add `?table=TABLE_ID` to `/capture` or `/upload`. Both photos of a cloth
must name the same table; the result then lights that table only.

One photo is processed at a time; a second press during a cycle returns `409`.
`POST /cancel` drops the cloth waiting for its back. `GET /status` reports
`idle / capturing / inferring / awaiting_back / submitting / done / failed`, the face
in progress, the last result, and the count of results not yet delivered to the controller.
