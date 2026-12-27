# Verification and hardware acceptance

## Software verification

`npm test` exercises the real controller with temporary SQLite databases and an actual local HTTP server. It checks:

- Requested numeric classification mapping, aliases, malformed and oversize JSON rejection.
- Atomic batch validation before queueing.
- Paused startup, FIFO delivery, matching acknowledgements, stale report rejection.
- Operator pause, and a line that keeps running through a lost connection: unconfirmed results wait for the board.
- Database persistence and interruption after restart without replaying the active inspection.
- Idempotent submissions and watched-folder archive/error behavior.
- Separate operator, device, and vision permissions; private files cannot be served through the dashboard.
- ESP32 setup: input checks, installing without touching the saved Wi-Fi, each failure message, secrets kept out of arguments and responses, and signed answers to boards searching for the controller, using a simulated board.
- USB HTTP authorization, automatic device key inclusion, pause requirements, and refusal to start the line during installation.
- Several tables: separate queues, lights and keys, refusal of results without a table, rename, remove, replacing and moving boards, Blink, and keeping the history of an older installation.
- Direct messages: a held light through a dropout, quick lights with about 60% of packets lost each way, a restarted controller, and refusal of forged, repeated and recorded messages.

Firmware 2.0.0 was installed and set up on a real ESP32 from a Mac on 23 December 2026. Checked there: wrong Wi-Fi name, wrong password, unreachable controller, an outdated controller address, a 1.8-second and an 8-second dropout during a light, a controller that moved, and a restart. The board's own output reports were used, so the lamps themselves were not checked. The same board was then used as one of two tables beside a simulated board: each capture lit only its own table. Setup on Windows and two real boards at once have not been tried. The browser simulator was checked with real file upload and the numeric status mapping. A mock device can check the complete dashboard → controller → device report flow without a board:

```powershell
npm start
# In another terminal:
npm run mock-esp                  # with several tables: npm run mock-esp -- "Table 2"
```

Sign in and start the line, then run `integration-examples/continuous_flow_example.py` with SERVER_URL and VISION_TOKEN configured. The AI example sends cloth results automatically; there is no live upload control. The mock reports `MOCK-1.0.0`, making the test source visible. **Stop it before using the physical board**: a mock and a real ESP32 must not share one device ID at the same time.

An automated HTTP test also supplies three per-cloth predictions, verifies red/green/yellow commands and acknowledgements in order, and confirms the line keeps waiting for future cloths. No browser or file upload participates. Run `python tests/ai_sender_test.py` for four additional sender tests: persistent retries after restart, full queue/auth/server failure retention, invalid-result preservation for review, and submission ID conflicts.

`python3 tests/capture_service_test.py` runs 18 tests of the capture service against a mock scan API:

- Front and back become one result; a failed back is retaken without repeating the front; a cancelled cloth sends nothing.
- Every scan code and the rule for combining two faces. Errors and missing codes never become a good result.
- Upload and scan retries reuse the same capture ID; expired upload tokens are renewed.
- Only JPEG photos are sent, and the mock camera is refused with the real scan API.
- Live view, one capture at a time, one table per cloth, and the capture key.

Against the real services, the scan API login and the Google key's upload permission were checked without scanning anything. **A complete scan with the real camera and scan API has not been verified yet.**

These checks do not validate physical wiring, relay polarity, power-on behavior, or lamp operation. Docker configuration is included but was not run on this computer.

## Hardware acceptance sequence

1. Confirm the actual ESP32 model, tower supply voltage, driver voltage compatibility, and active-low/high selection. Set the board up with [Connect an ESP32](USB-SETUP.md).
2. With tower power disconnected, check all three GPIO/driver channels are inactive at startup, during reset, and before the operator starts the line. External inactive-state pulls must keep them off while ESP32 pins float.
3. Energize the tower supply and have the AI process submit status 2: after Start line, only red must light.
4. Have the AI process submit the next cloth with status 0: only green must light.
5. Have the AI process submit the next cloth with status 1: only yellow must light.
6. Run the continuous AI demo: green → red → yellow → green, in order, then all lights off. Check the inspection IDs and progress in history. Close the browser and verify subsequent AI results still drive the ESP32.
7. Select Pause during a result: all lights should go off within about a second. Pending results stay queued; the active result becomes interrupted.
8. Disconnect the ESP32's Wi-Fi while an open result keeps its light on: the light must stay on. Close the result: the light must go off once contact is back. Repeat with a result sent without `hold_light`: its light must go off by itself. A dashboard disconnect means output is unconfirmed until reported again.
9. Restart the controller: it must start paused, preserve history/pending results, and avoid replaying an interrupted result.
10. Submit an error or unknown status such as 3 or 9: it must be rejected without adding a good result or energizing a new output.

11. Scan a cloth known to be good on both faces: only green must light.
12. Scan a cloth with an obvious defect on the back only: only red must light, and history must show one result for the cloth.
13. Disconnect the network and capture a front: the dashboard must show the failure, and no light may come on.

Ask the AI team to activate a test bundle before steps 11–13, because these are real scans.

Record these results for the actual table before production use. No lamp sensor or relay-contact feedback is present, so a stuck contact/broken lamp will require inspection or added hardware feedback.
