# Advanced AI Lab - Cloth Scanner · Version 1

Two separate systems for your first cloth scanner table: a browser simulator and an automatic AI-to-ESP32 controller with a monitoring dashboard. No vision model is included; your AI process sends one classification JSON per cloth continuously. Manual JSON upload belongs to the simulator.

| Vision status | Classification | Tower output | Default ESP32 GPIO |
| --- | --- | --- | --- |
| `0` | Good / OK | Green | 26 |
| `1` | Repairable | Yellow | 27 |
| `2` | Defected / non-repairable | Red | 25 |
| `3` or anything else | Error, or not fully checked | None: rejected, lights stay off | |

These are the scan API's `verdict_code` values; the controller and ESP32 use the same numbers.

**New here?** Read the [overview](MAIN.md) and the [list of features](FEATURES.md).

**New Windows PC?** Follow [Install on a Windows PC](docs/WINDOWS-SETUP.md).

## Start the simulator

Double-click **Start-Simulation.cmd**, then open **http://localhost:8091**. Upload a file from `sample-json/`, review it, and select **Load results**. Each result lights one virtual lamp for the chosen duration. A batch plays in order; all lamps turn off at the end. The simulator never contacts the ESP32 or the deployment controller. Reloading clears the simulation session.

For a command-line start, run `npm run simulate`. Node.js **24 or newer** is required and is already present on this computer. There are no npm dependencies to install.

See [WORKFLOW.md](WORKFLOW.md) for the complete path from button press to light, how to run a session, and how to work on the code.

## Terminal commands

Run these in this folder. **Ctrl+C** stops everything the command started.

| Command | Starts |
| --- | --- |
| `npm run dev` | Dashboard server and capture API together |
| `npm run server` | Dashboard server only (port 8090) |
| `npm run api` | Capture API only: camera and scan API (port 8093) |
| `npm run dev:mock` | Dashboard server, capture API and mock scan API, with a mock camera |

`dev` and `api` use the real camera (`gphoto2` on macOS/Linux, `sony` on Windows; set `CAMERA_DRIVER` to change it) and the scan API set in `capture-service/config.env`. `dev:mock` ignores `config.env`, so nothing reaches the real scan API; its results still go into this dashboard's history and to a connected tower.

## Start the deployment controller

1. Double-click **Start-Controller.cmd**. Keep its window running.
2. Open **http://localhost:8090** and sign in with the **operator key** printed in the window. Alternatively, run `npm run keys` to see all three keys.
3. Connect the ESP32 to this computer with a USB data cable and open **Configure ESP32**. On a fresh computer, first run `npm run setup:usb` once (Windows: **Setup-ESP32-Tools.cmd**) and restart the controller.
4. For a new board, select **Prepare board** once. Then choose your 2.4 GHz Wi-Fi, enter the password and select **Save**. The board tests the Wi-Fi, remembers it and connects by itself from then on. See [Connect an ESP32](docs/USB-SETUP.md).
5. Connect the three output pins to a suitable driver and the signal tower. The dashboard shows **ESP32 connected** when the device reports back.
6. Connect the AI process using `integration-examples/ai_sender.py`. It submits each prediction automatically through the API; the ESP32 continuously fetches the next result. Select **Start line** once to arm processing. New cloths then process without any user upload and without an open browser.

**More than one table?** Set up each ESP32 the same way and choose **New table**. Every table has its own name, queue and Start/Pause, and each browser remembers which table it is for. See [Several tables](docs/USB-SETUP.md#several-tables).

No 2.4 GHz Wi-Fi? The board can take its light codes over the USB cable instead: see [usb_light](usb_light/README.md).

The live dashboard shows an **AI result feed**, connection status, controls, and history. Its operator key cannot submit cloth results. The separate vision key belongs in the AI process. The controller service can run directly on the AI server, so the ESP32 fetches JSON from that server. See [continuous AI integration](docs/AI-INTEGRATION.md).

The controller starts **paused** every time it restarts. It preserves queued results and history. It interrupts an in-progress result rather than replaying it after a restart. The software reports GPIO state; it cannot detect a failed bulb, disconnected cable, or stuck relay without added feedback hardware.

## Camera capture (Sony a7 IV)

`capture-service/` turns two button presses into a classified result: it photographs the front and then the back of a cloth, sends each photo to the Cloth Scanner scan API, and submits the combined verdict to the controller, which drives the ESP32 and tower as usual. Run `python capture-service/capture_service.py` on the computer connected to the camera (**Start-Capture-Service.cmd** on Windows) and press the dashboard's **📷 Capture front** button, then **📷 Capture back**. With no camera or scan API login, the default mock camera plus `python capture-service/mock_inference_server.py` (**Start-Mock-Inference.cmd**) exercises the complete flow. See [capture-service/README.md](capture-service/README.md).

## JSON format

```json
{"schema_version":1,"cloth_id":"CL-001","status":2,"confidence":0.97}
```

Only `cloth_id` and `status` are required. `status` accepts `0`, `1`, `2`, their string equivalents, or `good`, `repairable`, `defected`. `ok` and `non-defected` are also accepted as good, and `non-repairable` as defected. Optional `confidence` is 0–1. Files may contain one result, an array of results, or `{"cloths":[...]}`. The maximum is 100 results and 256 KB per file. See [JSON and API details](docs/PROTOCOL.md).

## Folder map

```text
esp-code/                 ESP32 firmware source and the ready-made release files
arduino_ide/              Arduino IDE sketch and firmware copy (optional)
simulation/               Independent simulator server
working-software/src/     Live controller, authentication, queue, SQLite history
working-software/public/  Deployment dashboard mode
working-software/data/    Private keys and persistent database (created locally)
working-software/vision-inbox/  Vision files; processed/ and failed/ archives
shared/                   Dashboard design and JSON validation used by both systems
sample-json/              Single-result and batch examples
integration-examples/     Continuous AI sender, durable outbox, and integration demo
capture-service/          Capture button → camera → scan API → controller queue
scripts/                  Start commands, access keys, integration sender, mock device
tests/                    Protocol, controller, capture, sender and USB installer tests
relay_test/               Bench test sketch for the relays and tower light
WORKFLOW.md               Operating and development workflow
docs/                     Wiring, deployment, integration and verification guides
.tools/                   USB tools installed by npm run setup:usb (ignored by Git)
videos/                   Main software and simulator demonstration MP4s
```

The interfaces share their design and validation rules, while their state and outputs remain independent.

The dashboard installs the firmware itself. Arduino IDE is optional: see [its instructions](arduino_ide/README.md).

## Demonstration videos

- [Main software demonstration](videos/Advanced-AI-Lab-Cloth-Scanner-Main-Software.mp4): 60 seconds covering automatic AI delivery, reported outputs, controls, history and firmware setup. Uses a clearly labelled mock ESP32 and example predictions; no physical USB upload.
- [Simulator demonstration](videos/Advanced-AI-Lab-Cloth-Scanner-Simulation.mp4): 33 seconds covering JSON input, signal changes and completed results.

Both videos show actual software interfaces. See [video details](videos/README.md).

## Verify and deploy

`npm test` runs the controller and protocol checks, and `python3 tests/capture_service_test.py` the camera and scan API checks. `npm run mock-esp` runs an explicitly labelled software device for integration testing (with several tables, add `-- "Table name"`); stop it before connecting the real ESP32. The [verification guide](docs/VERIFICATION.md) includes hardware acceptance steps.

Docker deployment is included: `docker compose up -d --build`, then `docker compose exec cloth-controller node scripts/show-keys.js`. Data and vision input persist in the mounted folders. Keep port 8090 on a trusted local network: this version uses authenticated HTTP over LAN, without TLS. Do not expose it directly to the public Internet.

USB setup needs the desktop controller, opened at localhost on the computer the ESP32 is plugged into. The Docker image supports operation and monitoring, but not USB setup.

Firmware targets the classic **ESP32 DevKit / WROOM-32**. Other ESP32 variants need their own build and output pins.
