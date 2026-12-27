# Install on a Windows PC

Follow this guide yourself, or let Claude Code do it: open Claude Code on the Windows PC and paste the prompt below.

This guide was written from the code and tested in parts on a Mac. It has not been run on a Windows PC yet.

<details>
<summary><strong>Prompt for Claude Code</strong></summary>

```text
Install the Cloth Scanner Control Software on this Windows PC.

1. If the project is not here yet, clone it:
   git clone -b camera-capture-service -c core.autocrlf=false https://github.com/Shaownak/Cloth-Scanner-Control-Software.git
2. Read docs/WINDOWS-SETUP.md in it and follow it from step 1. Check what is already installed first,
   and show me the result of each check.
3. Finish the mock test in step 4 before you use the real scan API or the ESP32.

Rules:
- Ask me before you install a program, change a firewall, network or power setting, or install
  software on the ESP32.
- Never print, repeat or commit passwords or keys. I will fill in capture-service\config.env and the
  Google key file myself, and type the Wi-Fi password into the dashboard myself.
- Never commit or push anything.
- Do not start a real scan unless I say so: every scan is filed in the active bundle.
- If a step fails, show me the exact error and explain it before you try something else.

At the end, tell me what works, what does not, and what you could not test.
```

</details>

## What works on Windows

| Part | On Windows |
| --- | --- |
| Dashboard, tables, history | Yes |
| **Upload front / back**, scan API, results | Yes |
| ESP32 setup over USB, lights over Wi-Fi | Yes |
| **Capture button and live view** (Sony a7 IV) | **Not yet.** They use `gphoto2`, which this project supports only on macOS and Linux. See [Camera](#camera) |

## What you need

| Item | Needed for |
| --- | --- |
| Windows 11, 64-bit, and an administrator account | Installing programs and the firewall rule |
| Internet access | Installing, and the real scan API |
| Git | Downloading the project |
| Node.js 24 or newer (LTS) | Dashboard and controller. There are no npm packages to install |
| Python 3.10 or newer (3.13 suggested) | Scan service and ESP32 setup |
| Private network with 2.4 GHz Wi-Fi | ESP32. The PC may use 5 GHz or a cable, on the same network |
| USB **data** cable | Setting up the ESP32 |
| `config.env` and `upload-key.json` | Real scan API only. Get them privately; they are not on GitHub |

## 1. Install the programs

Open **Command Prompt** and run these one at a time:

```bat
winget install -e --id Git.Git
```

```bat
winget install -e --id OpenJS.NodeJS.LTS
```

```bat
winget install -e --id Python.Python.3.13
```

No `winget`? Download them from [git-scm.com](https://git-scm.com/download/win), [nodejs.org](https://nodejs.org/en/download) and [python.org](https://www.python.org/downloads/windows/). In the Python installer, tick **Add python.exe to PATH**.

**Close Command Prompt and open a new one**, then check all three:

```bat
git --version
node --version
python --version
```

Node must show `v24` or higher and Python `3.10` or higher. If `python` opens the Microsoft Store, see [Problems](#problems).

Use Command Prompt for every command in this guide unless it says PowerShell.

## 2. Download the project

```bat
cd /d "%USERPROFILE%"
git clone -b camera-capture-service -c core.autocrlf=false https://github.com/Shaownak/Cloth-Scanner-Control-Software.git
cd Cloth-Scanner-Control-Software
```

- `-b camera-capture-service` is needed until the pull request is merged. The `main` branch does not have the scan and table features yet.
- `-c core.autocrlf=false` keeps the files exactly as published. Without it, one of the tests in step 3 fails.

Check the version:

```bat
findstr version esp-code\release\release.json
```

It should show `2.1.0` or higher. `2.0.0` means the newest fixes (late and blinking lights) have not been pushed to GitHub yet.

## 3. Install the Python parts and run the tests

```bat
python -m pip install -r capture-service\requirements.txt
npm run setup:usb
```

The first line is for the real scan API, the second for setting up an ESP32. Then:

```bat
npm test
python tests\capture_service_test.py
python tests\ai_sender_test.py
```

Every test should pass. The tests for the USB tools need macOS or Linux and are skipped on Windows.

## 4. Try it without hardware

```bat
npm run dev:mock
```

1. If Windows asks about the firewall, tick **Private networks** and choose **Allow**.
2. Open **http://localhost:8090** and choose **Skip** in the sign-in window.
3. Select **Capture front**, then **Capture back**. A large result window should open.

This uses a mock camera and random results. Nothing reaches the real scan API. No light comes on without an ESP32. Press **Ctrl+C** to stop; answer `Y` if Windows asks.

These test results stay in the dashboard's history. To start clean, stop the program and delete everything in `working-software\data` except `.gitkeep`. Do this only **before** you set up an ESP32: the folder also holds the boards' keys.

## 5. Connect the real scan API

```bat
copy capture-service\config.example.env capture-service\config.env
notepad capture-service\config.env
```

1. Fill in `API_URL`, `API_USERNAME`, `API_PASSWORD` and `BUCKET`, then save.
2. Save the Google key file as `capture-service\secrets\upload-key.json`.

You can also copy both files from the computer that already works. Use a USB stick, not email, chat or GitHub. Git ignores both files.

Check the address and login without scanning anything. Replace the capital words; the second command asks for the password:

```bat
curl http://SCAN_API_ADDRESS:8000/health
curl -i -u USERNAME -H "Content-Type: application/json" -d "{}" http://SCAN_API_ADDRESS:8000/scans/from-url
```

The first shows `{"status":"ok"}`. The second shows `422` if the login works and `401` if it does not.

## 6. Prepare Windows for the ESP32

The board reaches this PC over the local network, so Windows has to let it in. Open **PowerShell as administrator** and run:

```powershell
New-NetFirewallRule -DisplayName "Cloth Scanner TCP 8090" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8090 -Profile Private
```

```powershell
New-NetFirewallRule -DisplayName "Cloth Scanner UDP 8090" -Direction Inbound -Action Allow -Protocol UDP -LocalPort 8090 -Profile Private
```

Both are needed. The board gets its results over UDP.

- **Network type:** in **Settings → Network & internet**, open your connection and choose **Private network**. The rules do not apply on a public one.
- **Sleep:** in **Settings → System → Power**, set sleep to **Never** while plugged in. A sleeping PC controls no lights.
- **Address:** if you can, reserve this PC's IP address in the router. The board can find the PC again after a change, but a fixed address is more reliable.

## 7. Start it

```bat
cd /d "%USERPROFILE%\Cloth-Scanner-Control-Software"
npm run dev
```

Keep the window open and use **http://localhost:8090**. **Ctrl+C** stops everything. `Start-Controller.cmd` starts the dashboard only, without the scan service.

To use the dashboard from another device, open `http://PC_ADDRESS:8090` there and enter the operator key. `npm run keys` shows it. Keep it private.

## 8. Connect the ESP32

A board works with one computer at a time, because each computer creates its own keys. Choose one way:

**A. Set the board up again (simplest).** The history on this PC starts empty.

1. Stop the program on the old computer.
2. Plug the ESP32 into the PC and select **Configure ESP32**.
3. Select **Prepare board** if the dashboard asks for it. It takes about half a minute.
4. Under **More settings**, check that the computer address is this PC's address on your Wi-Fi or router (`ipconfig` shows it). Hyper-V, WSL, Docker or a VPN can add others, often starting with `172.`
5. Choose the Wi-Fi, enter its password and select **Save**. If your network is not listed, choose **Other network** and type its name.
6. When it says **Connected**, unplug the board, power it at the table and select **Start line**.

**B. Move everything from the old computer.** This keeps the history, table names and board keys, so the boards need no new setup.

1. Stop the program on **both** computers. Do not use it on the old one again, or both will control the same boards.
2. On the PC, empty `working-software\data`, then copy in everything from the old computer's `working-software/data` folder. It holds all keys, so use a USB stick.
3. Start the program on the PC. The boards search the network and should find it by themselves within a minute.
4. Select **Start line**.

More details: [Connect an ESP32](USB-SETUP.md).

## Camera

The **Capture** button gives an error on Windows, because no Windows camera program exists for this project yet. There are three ways to work:

1. **Upload photos.** Take the photo, copy it to the PC and use **Upload front** and **Upload back**. Everything after that is the same, including the light. Sony's free [Imaging Edge Desktop](https://support.d-imaging.sony.co.jp/app/imagingedge/en/) can take photos over USB and save them on the PC.
2. **Keep the camera on the Mac.** The Mac takes and scans the photos; the PC runs the dashboard and lights. **Capture** and live view then work from the PC. See below.
3. **Build a Windows camera program** with Sony's free [Camera Remote SDK](https://support.d-imaging.sony.co.jp/app/sdk/en/), which lists the a7 IV (ILCE-7M4) as supported. You have to accept Sony's license. This is development work: [camera drivers](../capture-service/README.md#camera-drivers) describes what the program must do. Live view would need more work.

### Camera on the Mac, dashboard on the PC

Make up a long random key for `SHARED_KEY` and use the same one on both. On the PC, instead of `npm run dev`:

```bat
set "CAPTURE_URL=http://MAC_ADDRESS:8093"
set "CAPTURE_TOKEN=SHARED_KEY"
npm run server
```

On the Mac, in the project folder. `VISION_KEY` is the vision key that `npm run keys` shows **on the PC**:

```bash
CAPTURE_HOST=0.0.0.0 CAPTURE_TOKEN='SHARED_KEY' VISION_TOKEN='VISION_KEY' SERVER_URL=http://PC_ADDRESS:8090 npm run api
```

The scan API files from step 5 are then needed on the Mac, not on the PC.

## Problems

| Problem | What to do |
| --- | --- |
| `git`, `node` or `python` is not recognized | Open a new Command Prompt. If it still fails, install the program again and allow it to change PATH. |
| `python` opens the Microsoft Store | Search Start for **Manage app execution aliases** and turn off **python.exe** and **python3.exe**. |
| `npm.ps1 cannot be loaded` | You are in PowerShell. Use Command Prompt. |
| Port 8090 or 8093 is already in use | Another copy is running. Close its window first. |
| "the ready-made firmware matches the source" fails | Git changed the line endings. Download the project again with the command in step 2. |
| `API_URL is …, but these are missing` | Finish step 5. Check that Notepad did not save the file as `config.env.txt`. |
| Capture API stops with an error about the key file | Check that `upload-key.json` is complete and in `capture-service\secrets`. |
| No ESP32 is found | Try another cable; many only charge. In **Device Manager**, a board with a warning sign needs its USB driver: [CP210x](https://www.silabs.com/developer-tools/usb-to-uart-bridge-vcp-drivers) or [CH340](https://www.wch-ic.com/downloads/CH341SER_EXE.html), depending on the board's USB chip. |
| Another program is using the board | Close Arduino IDE's Serial Monitor. |
| The board joins the Wi-Fi but can't reach this computer | Check step 6 and the computer address in step 8. If you once chose **Cancel** in the firewall window, open **Windows Defender Firewall → Allow an app** and allow **Node.js** on private networks. |
| The light comes on late | The board's Wi-Fi is weak. Move it closer to the router, or use the [USB cable version](../usb_light/README.md). |

## Update later

Stop the program first:

```bat
git pull
npm test
```

Your settings, keys, history and photos stay. If the dashboard then says that a board needs an update, pause its line, plug the board in and select **Prepare board**. It keeps its Wi-Fi.

## Ready to use

- [ ] All tests in step 3 pass
- [ ] The mock test in step 4 shows a result
- [ ] A real photo of the front and back gives a result
- [ ] The dashboard shows **ESP32 connected** with firmware 2.1.0 or higher
- [ ] **Blink** flashes the yellow lamp
- [ ] Green, yellow and red each light the right lamp, and go off when you close the result
