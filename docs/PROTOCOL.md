# Vision JSON and API

## Input contract

```json
{
  "schema_version": 1,
  "cloth_id": "CL-001",
  "status": 2,
  "confidence": 0.97,
  "captured_at": "2026-10-04T08:00:00+06:00",
  "defects": [{"type": "hole", "position_mm": {"x": 140, "y": 320}}]
}
```

- `cloth_id`: required nonempty string, up to 80 characters, no control characters.
- `status`: required. `0` = good/green, `1` = repairable/yellow, `2` = defected/red, the same numbers as the scan API's `verdict_code`. `3` or anything else is rejected. Text and numeric-string equivalents are accepted. `ok`, `non-defected`, `defective` and `non-repairable` aliases also work.
- `table_id`: which table's light to use. Optional with one table, **required with several**: a result that names no table, or an unknown one, is refused with 409 instead of lighting the wrong table. A batch may give one `table_id` beside `cloths` for all its results. To see a table's ID, rest the mouse on it under **Device & setup → Tables**.
- `hold_light`: optional. With `true`, the light stays on until the operator closes the result, instead of for the signal duration. Later results wait. The capture service sends this; use it only if someone will close each result on the dashboard.
- `verdict_code`: optional; if supplied it must match `status`, otherwise the result is rejected. This stops a sender that still uses the previous numbering (1 = defected, 2 = good, 3 = repairable).
- `schema_version`: optional; if supplied it must be numeric `1`.
- `confidence`: optional numeric 0–1. It is displayed/stored, not used to override classification.
- `captured_at`: optional parseable date/time; use ISO 8601 with timezone.
- `defects`: optional array, up to 100 entries. Contents are preserved as metadata; the controller does not infer a category or validate defect coordinates.

Additional fields are retained. The capture service uses this to store `verdict_code` (the scan API's code), `photo_file`, and `faces` with the full front and back replies; each of its `defects` entries names the `face` it was found on. Unknown classifications are rejected, never treated as good. A low-confidence `status:0` still means green; thresholding is your vision system's responsibility. The scanner-table illustration is illustrative and does not place defects using uploaded coordinates.

Accepted batch forms are `[result1,result2]` and `{"schema_version":1,"cloths":[result1,result2]}`. At most 100 results and 256 KB per request/file. Validation is atomic: a bad row rejects the whole batch before queueing anything.

## Automatic delivery (primary path)

The AI process calls the continuous sender after each prediction. No user uploads JSON to the live dashboard. The controller service may run on the AI server itself. The ESP32 fetches commands from that service continuously. See [AI integration](AI-INTEGRATION.md) for a durable sender and model callback example.

## Watched folder (optional local integration)

Save JSON files in `working-software/vision-inbox/`. The controller checks once per second, in filename order. Produce a `.tmp` file and atomically rename it to `.json` **only after writing is complete**. An incomplete `.json` file is considered invalid and moved to `failed/` with an `.error.txt` explanation. Successful files move to `processed/`. A full queue leaves valid files in the inbox for later.

Identical file bytes are deduplicated with SHA-256, including after a restart. Each new physical inspection should use a distinct cloth ID or timestamp. To intentionally submit an identical result again, use the API with a new submission key. Limit write access to this folder to your trusted vision process.

## Authenticated AI API

`POST http://CONTROLLER_LAN_IP:8090/api/inspections`

Headers:

```text
Content-Type: application/json
Authorization: Bearer YOUR_VISION_KEY
Idempotency-Key: UNIQUE_SUBMISSION_ID
```

The body is one result or a batch. Success returns `201` and `{"ids":[1],"duplicate":false}`. A retry with the same idempotency key and payload returns the same IDs with `200` and `duplicate:true`. Reusing that key for different normalized results returns `409`. When no key is supplied, each request creates a new submission, even for the same cloth ID. Use a stable key for a retry and a new key for a new physical inspection.

Invalid JSON/schema returns 400, unauthorized tokens 401, unrecognized device IDs 403, oversize requests 413, non-JSON content types 415, and full queue 429. Retry 429 later using the same submission key. Batch errors report which row failed. All error bodies use `{"error":"explanation"}`.

Example sender:

```powershell
$env:VISION_TOKEN = 'your-vision-key'
$env:SERVER_URL = 'http://192.168.1.10:8090'
node scripts/send-result.js sample-json/01-defected.json inspection-20261004-001
```

Use `integration-examples/ai_sender.py` for automatic per-cloth delivery with a persistent retry outbox. `send-result.py` and `scripts/send-result.js` remain developer utilities for single requests. Only the vision key can submit results; the operator key cannot.

`POST /api/vision/heartbeat` with the vision bearer key and `{"source":"Camera AI"}` reports AI process liveness. The continuous sender sends this every five seconds. The feed monitor marks a heartbeat overdue after fifteen seconds; an AI heartbeat does not acknowledge a cloth or energize a lamp. A producer may omit heartbeats, in which case the dashboard reports received traffic without claiming a live connection. ESP32 output timeout behavior is independent of this heartbeat.

## Operator routes

All require the operator bearer key. With several tables, add `?table=TABLE_ID` to `/api/overview`, `/api/capture` and `/api/capture/upload`, and `"table_id"` to the `/api/control` body. Without it, `/api/overview` lists the tables to choose from and the others return 409.

| Method | Route | Behavior |
| --- | --- | --- |
| GET | `/api/overview` | Queue, history (latest 100), counts, reports, recent activity |
| POST | `/api/control` | `{"action":"resume"}`, `pause`, `clear`, or `settings` |
| POST | `/api/control` | `{"action":"settings","display_ms":3000}` |
| POST | `/api/control` | `{"action":"blink"}`: blinks the table's yellow light for 6 seconds. Refused while a result is lighting it |
| POST | `/api/control` | `{"action":"release","cloth_id":"…"}`: turns off a light kept on by `hold_light`. Without `cloth_id`, the one that is on now |
| POST | `/api/tables/rename` | `{"table_id":"…","name":"…"}` |
| POST | `/api/tables/remove` | `{"table_id":"…"}`: the line must be paused. Its board's key stops working, waiting results are cancelled, history is kept |
| GET | `/api/export` | Full inspection history of all tables, including source and progress |
| POST | `/api/capture` | Photograph the next face: a new cloth's front, or the waiting cloth's back |
| POST | `/api/capture/upload` | Use a JPEG as the next face instead of the camera |
| POST | `/api/capture/cancel` | Drop the cloth that is waiting for its back photo |
| GET | `/api/capture/photo?name=…` | A captured photo, by the `photo_file` name in its result |
| GET | `/api/capture/status` | Capture state, current face, last result and undelivered count |
| GET | `/api/capture/stream` | Live camera frames, each a 4-byte big-endian length and then the image |

The capture routes forward to the capture service (`CAPTURE_URL`, default `http://127.0.0.1:8093`) and return 502 when it is not running, or 409 when a photo is already being processed or the camera is waiting for the back of another table's cloth.

Resume also works while the ESP32 is out of contact. Clear requires a paused line. Status counts represent all valid received results, including queued/cancelled rows; progress shows which were processed.

## ESP32 messages

Boards with firmware 2.1 or newer exchange small signed UDP messages with the controller, on the same port number as the dashboard. Each side repeats its message until the other has answered, so a lost packet delays a light by a fraction of a second. A message is 64 hexadecimal digits followed by a JSON object. The digits are HMAC-SHA256, with the board's key, of `board|` or `controller|` (the sender) and the JSON text.

From the board, every 250 ms, or every 120 ms while no answer arrives:

```json
{"d":"table-01","b":"0123456789abcdef","n":42,"c":"fedcba9876543210","id":"1","o":"defected","u":30000,"r":-55,"f":"2.1.0"}
```

`d` device ID, `b` random ID of this run of the board, `n` message number, `c` the controller's run ID, `id` and `o` the command and light it is showing, `u` uptime in ms, `r` Wi-Fi signal, `f` firmware. `"t":1` marks a connection test during setup.

From the controller, as an answer, and every 100 ms while the board has not confirmed the current command:

```json
{"b":"0123456789abcdef","a":42,"n":7,"c":"fedcba9876543210","id":"1","s":2,"l":600000,"w":1}
```

`a` is the board's message being answered, `id` the command, `s` its `status_code`, `l` how long the light may stay on without another message, and `w` asks for a confirmation right away. A held light (`hold_light`) gets ten minutes, any other light the rest of its display time plus one second.

A board message whose `c` is not the controller's current run ID is answered without a command, so that the board learns the ID; it changes nothing else. Both sides ignore messages that are older than, or the same as, one already accepted. After three seconds without an answer the board also broadcasts its message once a second, and moves to the address that answers with a valid signature.

## ESP32 routes (firmware 2.0 and older)

These still work for boards that have not been updated. Require the bearer key of that table's board. A board's key works for its own `device_id` only.

`GET /api/device/command?device_id=table-01`:

```json
{"command_id":"1","cloth_id":"CL-001","status":"defected","status_code":2,"lease_ms":4500}
```

An idle/paused command uses `status:"off"`, `status_code:3`, a unique control ID, and `cloth_id:null`. The same active command may be returned repeatedly to renew its lease; it represents one inspection, not repeated new inspections.

`POST /api/device/report`:

```json
{"device_id":"table-01","command_id":"1","output":"defected","uptime_ms":30000,"rssi":-55,"firmware":"2.0.0"}
```

Output must match the active command. Stale/mismatched non-off reports return 409; firmware immediately releases the outputs. First matching report starts the inspection display duration. The line keeps running when reports stop. A result the board has not confirmed stays the current one until it does; a result it has confirmed counts as shown once its display time has passed. An `off` report against the active command does not end the inspection. A report confirms commanded GPIO state only, not physical lamp operation.
