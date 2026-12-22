# Camera capture service

Turns one button press into one classified cloth: trigger the camera, send the photo to
your inference API, and submit the returned classification to the controller — which
queues it for the ESP32 and tower exactly like any other vision result.

```text
Capture button (dashboard 📷 button → controller /api/capture proxy, or POST /capture)
  → camera driver (mock | gphoto2 | sony)
  → inference API (photo out, JSON verdict back)
  → durable outbox (ai_sender) → controller /api/inspections → ESP32 → tower
```

## Run it

Start the controller first. Then, on the computer connected to the camera:

```text
python capture-service/mock_inference_server.py   # stand-in for your inference API
python capture-service/capture_service.py         # Windows: Start-Capture-Service.cmd
```

With the defaults (mock camera + mock inference) the complete flow runs with no
hardware: open the live dashboard and press **📷 Capture cloth**.

## Settings (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `CAMERA_DRIVER` | `mock` | `mock`, `gphoto2` (macOS/Linux USB tether) or `sony` (Camera Remote SDK CLI) |
| `INFERENCE_URL` | `http://127.0.0.1:8094/infer` | Your inference API endpoint |
| `SERVER_URL` | `http://localhost:8090` | The cloth controller |
| `VISION_TOKEN` | read from `working-software/data/credentials.json` | Controller vision key |
| `CAPTURE_HOST` / `CAPTURE_PORT` | `127.0.0.1` / `8093` | Where this service listens |
| `CAPTURE_TOKEN` | unset | If set, `/capture` and `/status` require this bearer key (set it for the controller too) |
| `CAPTURES_DIR` | `capture-service/captures` | Photo + result archive |
| `CAPTURE_OUTBOX` | `capture-service/data/outbox.sqlite` | Durable delivery queue |
| `SONY_CAPTURE_CLI` | `sony-capture` | Path to the CLI built from the Sony Camera Remote SDK |

## Camera drivers

- **mock**: generates a placeholder image. For development and pipeline tests.
- **gphoto2**: tethered Sony a7 IV over USB on macOS/Linux (`brew install gphoto2`).
  Set the camera's USB connection mode to **PC Remote**. Not yet exercised against a
  physical a7 IV; verify capture time and file naming with your body before relying on it.
- **sony**: the production driver for Windows and macOS. Build a small `sony-capture`
  CLI from the Sony Camera Remote SDK (free download, registration required) that
  connects, fires the shutter, saves the image into `--out` under `--name`, and prints
  the saved file's full path as its last stdout line. Point `SONY_CAPTURE_CLI` at it.

Camera settings that keep inference input consistent: JPEG (medium), manual exposure,
fixed focus, AC power, auto-sleep off.

## Inference API contract (provisional)

`inference_client.py` is the single file to edit when the real API is specified.
Today it sends:

```text
POST $INFERENCE_URL
Content-Type: image/png | image/jpeg
X-Cloth-Id: CL-20261222-143005-001
<raw image bytes>
```

and expects `200` with:

```json
{"classification": 1, "confidence": 0.93, "defects": [{"type": "hole"}]}
```

`classification`: 1 = defected/red, 2 = good/green, 3 = repairable/yellow. A timeout,
a non-200 response or an unusable classification fails the cycle: the photo is kept
with a `.pending-inference.txt` marker and **nothing is submitted** — an unclassified
cloth never becomes a green light. `mock_inference_server.py` implements this contract
with random verdicts.

## Live view

`GET /preview/stream` sends live frames over one open connection: a 4-byte big-endian
length, then the image bytes. A zero length means no camera frame is available, and the
dashboard shows its table illustration instead. The dashboard reads this through the
controller's `/api/capture/stream`. `GET /preview` returns a single current frame.
The `gphoto2` and `mock` drivers provide live view; `sony` does not yet. Live view
pauses while a photo is taken.

## Files it writes

- `captures/CL-….png|.jpg` — every photo taken
- `captures/CL-….result.json` — the verdict, as submitted
- `captures/CL-….pending-inference.txt` — the error, when inference failed
- `data/outbox.sqlite` — results awaiting controller delivery (survives restarts)

## Triggering

The dashboard's **📷 Capture cloth** button posts to the controller's `/api/capture`,
which proxies to this service (controller env `CAPTURE_URL`, default
`http://127.0.0.1:8093`). Any other button can do the same:

```bash
curl -X POST http://127.0.0.1:8093/capture
```

One capture runs at a time; a second press during a cycle returns `409`. `GET /status`
reports `idle / capturing / inferring / submitting / done / failed`, the last result,
and the count of results not yet delivered to the controller.
