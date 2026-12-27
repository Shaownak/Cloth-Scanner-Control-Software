# Workflow

How a cloth moves through the system, how to run a session at the table, and how to work on the code.

## From button press to light

```mermaid
flowchart LR
    O[Operator] -->|Capture front, then back| D[Dashboard :8090]
    D --> C[Controller server + queue]
    C -->|/api/capture| S[Capture API :8093]
    S -->|USB| K[Camera]
    S -->|1. upload photo| G[Google Cloud Storage]
    S -->|2. scan| A[Scan API]
    A -->|verdict_code| S
    S -->|one combined result| C
    C -->|Wi-Fi| E[ESP32] --> T[Tower light]
```

| Part | Folder | Runs on |
| --- | --- | --- |
| Dashboard and controller server | `working-software/`, `shared/` | Table PC |
| Capture API: camera, scan client, front + back logic | `capture-service/` | The PC connected to the camera |
| Scan API and photo bucket | Run by the AI team | Their server and Google Cloud |
| Tower control | `esp-code/`, `arduino_ide/` | ESP32 |

## Scanning one cloth

With several tables, check the **Table** list at the top first: the result lights that table only.

1. Press **📷 Capture front**. The photo is taken, uploaded and scanned.
2. When the button changes to **📷 Capture back**, flip the cloth and press it.

   No camera? **🖼 Upload front / back** scans an image file instead, through the same steps.
3. The two verdicts are combined, and one result goes to the queue and the tower.
4. The result window shows the verdict, both photos and the defects found. **The light stays on until you close this window** or start the next cloth. If the page was reloaded meanwhile, use **Turn light off** under Line control.

A scan can take up to five minutes to reply. Wait for the button to change before pressing again.

| Scan `verdict_code` | Meaning | Controller status | Light |
| --- | --- | --- | --- |
| 0 | OK | 0 (good) | Green |
| 1 | Repairable | 1 (repairable) | Yellow |
| 2 | Non-repairable | 2 (defected) | Red |
| 3, missing or anything else | Not checked | none | none |

The first matching rule decides the cloth: either face 2 → red; either face 1 → yellow; both 0 → green. A face that could not be checked must be photographed again, so an unchecked cloth never gets a green light.

### When something goes wrong

| What happened | What to do |
| --- | --- |
| The front failed | Press **Capture front** again. It starts a new cloth |
| The back failed | Press **Capture back** again. The front is kept |
| The wrong cloth is on the table after the front | Press **✕ Cancel cloth**. Nothing is sent |
| The button says **In use by** another table | The shared camera waits for the back of that table's cloth. Finish or cancel it there |
| The capture service restarted between front and back | Start the cloth again from the front |
| "The capture service is not reachable" | Run `npm run api` on the camera PC |
| No live view, or the camera did not respond | Check that the camera is on, set to **PC Remote**, and connected by USB |
| The scan API rejected the login | Check `capture-service/config.env`, then restart the capture API |

## Running a session

1. Connect the camera and power the ESP32 and tower.
2. Ask the AI team to activate the right bundle on their dashboard. Every photo is filed under the active bundle, including tests.
3. Run `npm run dev` in this folder.
4. Open **http://localhost:8090** and sign in.
5. Wait for **ESP32 connected**, then select **Start line**. The line is paused after every restart.
6. Scan cloths. Press **Ctrl+C** in the terminal to stop everything.

First-time setup of the scan API login and Google key is in [capture-service/README.md](capture-service/README.md#connecting-the-real-scan-api). Wiring, firmware and network setup are in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Working on the code

| Command | Use it for |
| --- | --- |
| `npm run dev:mock` | The whole flow with a mock camera and mock scan API. Nothing real is scanned |
| `npm run dev` | Dashboard server and capture API, with the real camera and scan API |
| `npm run server` / `npm run api` | One of the two on its own |
| `npm run mock-esp` | A software stand-in for the ESP32. Stop it before connecting the real board. With several tables: `npm run mock-esp -- "Table 2"` |
| `python3 scripts/usb_esp.py` | Drives a real ESP32 over USB instead of Wi-Fi. See [usb_light](usb_light/README.md) |
| `npm run keys` | Show the operator, device and vision keys |

`dev:mock` results still go into the dashboard history, and to a connected tower.

1. Create a branch, and develop against `npm run dev:mock`.
2. Run all five test suites. They need no hardware, login or internet:

   ```text
   npm test
   python3 tests/capture_service_test.py
   python3 tests/ai_sender_test.py
   python3 tests/usb_esp_test.py
   python3 tests/esp_setup_test.py
   ```

   On Windows, use `python` instead of `python3`.
3. Update this file and the matching guide when behaviour changes.
4. Commit one feature at a time, push the branch, and open a pull request.

### Never commit

- `capture-service/config.env`: the scan API login
- `capture-service/secrets/`: the Google key
- `working-software/data/`: the controller keys and inspection history
- `arduino_ide/table_config.h`: no longer used, but an old copy still holds the Wi-Fi password and device key

Git ignores all of these. If one is ever committed or pasted into a chat, have it replaced; deleting it is not enough.
