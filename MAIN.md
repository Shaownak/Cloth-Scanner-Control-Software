# Cloth Scanner Control Software

This software checks a piece of cloth with AI and shows the result as a light at the table. An operator photographs the front and the back. The scan API inspects both photos, and the tower light turns **green** (good), **yellow** (repairable) or **red** (defected).

It is built by Advanced AI Lab for fabric inspection tables. One computer can run several tables.

- **What it can do:** [FEATURES.md](FEATURES.md)
- **How to use it at the table:** [WORKFLOW.md](WORKFLOW.md)
- **How to install it on Windows:** [docs/WINDOWS-SETUP.md](docs/WINDOWS-SETUP.md)

## How it works

```mermaid
flowchart LR
    O[Operator] --> D[Dashboard]
    D <--> C[Controller]
    C <--> S[Capture service]
    K[Sony a7 IV] -->|USB| S
    S -->|photo| G[Google Cloud Storage]
    S <-->|scan and verdict| A[Scan API]
    C <-->|Wi-Fi| E[ESP32] --> T[Tower light]
```

1. The operator selects **Capture front**, or uploads a photo instead.
2. The capture service takes the photo, uploads it to Google Cloud Storage and asks the scan API to inspect it.
3. The operator flips the cloth and does the same for the back.
4. The capture service combines both verdicts into one result. The worse side decides.
5. The controller stores the result, puts it in that table's queue and sends it to the table's ESP32.
6. The ESP32 switches on the light and confirms it. The dashboard shows a large result window with both photos and the defects found.
7. The light stays on until the operator closes the result.

A side that could not be checked must be photographed again. An unchecked cloth never gets a green light.

## The parts

| Part | What it does | Folder | Built with |
| --- | --- | --- | --- |
| Dashboard | The operator's screen, in a browser | `shared/` | HTML, CSS, JavaScript |
| Controller | Tables, queues, history, keys, and messages to the ESP32s | `working-software/` | Node.js 24+, SQLite, no npm packages |
| Capture service | Camera, photo upload, scan API, combining front and back | `capture-service/` | Python 3.10+ |
| Table firmware | Wi-Fi, lights and safety timing on the ESP32 | `esp-code/` | C++ (Arduino) |
| USB light | Runs the lights over a cable instead of Wi-Fi | `usb_light/`, `scripts/usb_esp.py` | C++, Python |
| Simulator | Shows results on a virtual tower, without hardware | `simulation/` | Node.js |
| AI sender | Lets another AI program send results | `integration-examples/` | Python |

The AI model is not part of this software. The scan API and the photo bucket are run by the AI team.

## Result codes

The scan API, controller and ESP32 all use the same numbers.

| Code | Meaning | Light | Default ESP32 pin |
| --- | --- | --- | --- |
| 0 | Good | Green | GPIO 26 |
| 1 | Repairable | Yellow | GPIO 27 |
| 2 | Defected | Red | GPIO 25 |
| 3 or anything else | Not checked, or an error | None | |

## Start it

You need Node.js 24 or newer and Python 3.10 or newer. In the project folder:

| Command | Use |
| --- | --- |
| `npm run dev:mock` | Try everything with a mock camera and random results. Nothing real is scanned |
| `npm run dev` | Normal use, with the real camera and scan API |
| `npm run simulate` | The simulator, at http://localhost:8091 |

Then open **http://localhost:8090**. For normal use, first set up:

1. The scan API login and Google key: [capture-service/README.md](capture-service/README.md#connecting-the-real-scan-api)
2. The ESP32: [docs/USB-SETUP.md](docs/USB-SETUP.md)
3. The relays and tower light: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#3-wire-the-signal-tower)

After every start, the line is paused until someone selects **Start line**.

## Network ports

| Port | Used by | Open to the network |
| --- | --- | --- |
| 8090 TCP | Dashboard and controller | Yes |
| 8090 UDP | Messages to and from the ESP32s | Yes |
| 8091 TCP | Simulator | Not needed |
| 8093 TCP | Capture service | No, this computer only by default |
| 8094 TCP | Mock scan API | No, this computer only |

## Where data is kept

| Data | Place |
| --- | --- |
| Results, tables and board keys | `working-software/data/controller.sqlite` |
| Operator, device and vision keys | `working-software/data/credentials.json` |
| Photos and scan replies | `capture-service/captures/`, and the Google bucket |
| Results not delivered yet | `capture-service/data/outbox.sqlite` |
| Scan API login and Google key | `capture-service/config.env` and `capture-service/secrets/` |
| Wi-Fi name and password | In the ESP32's own memory only |

Git ignores all of these files. Never commit or share them: this repository is public.

## Security

- The dashboard, the ESP32s and the AI sender each use their own key. A board's key works for its own table only.
- Messages between the controller and the ESP32s are signed, so a forged or repeated one is ignored.
- The dashboard uses plain HTTP. Keep it on a trusted local network and never open port 8090 to the Internet.

## Current limits

- **Windows:** the Capture button and live view work only on macOS and Linux. On Windows, upload the photos, or connect the camera to a Mac. The full Windows install has not been tried yet.
- **Firmware 2.1.0** has passed its tests on a computer with simulated bad Wi-Fi, but has not been tried on a real ESP32 yet. Version 2.0.0 has.
- **One camera** is shared by all tables, and it handles one cloth at a time.
- **Defect positions:** the scan API sends defect names only, so the photos show no boxes around defects.
- **Lamps:** the ESP32 confirms that it switched its output. It cannot tell if a lamp is broken or wired wrongly.
- **ESP32 type:** the firmware is for the classic ESP32 DevKit / WROOM-32 and 2.4 GHz Wi-Fi.

## All guides

| Guide | About |
| --- | --- |
| [README.md](README.md) | Quick start and folder map |
| [FEATURES.md](FEATURES.md) | Every feature |
| [WORKFLOW.md](WORKFLOW.md) | Daily use, problems, and working on the code |
| [docs/WINDOWS-SETUP.md](docs/WINDOWS-SETUP.md) | Installing on a Windows PC |
| [docs/USB-SETUP.md](docs/USB-SETUP.md) | Setting up an ESP32, and several tables |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Network, wiring and first run |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | JSON format, API routes and ESP32 messages |
| [docs/AI-INTEGRATION.md](docs/AI-INTEGRATION.md) | Sending results from another AI program |
| [docs/VERIFICATION.md](docs/VERIFICATION.md) | What was tested, and checks for real hardware |
| [capture-service/README.md](capture-service/README.md) | Camera, scan API and settings |
| [usb_light/README.md](usb_light/README.md) | Lights over a USB cable |
