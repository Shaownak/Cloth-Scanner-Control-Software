# Tower light over USB (no Wi-Fi)

Use this when the ESP32 cannot join a 2.4 GHz Wi-Fi network. The board stays plugged into
the controller computer, which sends the light codes down the USB cable. No Arduino
libraries or Wi-Fi details are needed.

1. In Arduino IDE, open **usb_light.ino**. Select **ESP32 Dev Module** and the board's port,
   then click **Upload**.
2. Close Serial Monitor. Only one program can use the port at a time.
3. Start the controller (`npm run dev`). Then, in a second terminal in the main folder:

   ```bash
   python3 scripts/usb_esp.py
   ```

   On Windows, use `python scripts\usb_esp.py`. If `serial` is missing, run
   `pip install pyserial`. With several USB boards connected, add `--port` and the port name.
   With several tables, add `--table "Table 2"`.
4. Wait for **ESP32 connected** on the dashboard (firmware `USB-1.1.0`), then select **Start line**.

Wiring and codes match the Wi-Fi firmware: 0 = green/GPIO26, 1 = yellow/GPIO27,
2 = red/GPIO25, 3 = all off. For relays that switch on when the input is HIGH, change
`RELAY_ACTIVE_LOW` to `false` at the top of the sketch.

A light is reported to the dashboard only after the board confirms it. If the program or
the cable stops, the board turns its lights off within 3 seconds. The
line keeps running, and waiting results light up when the connection is back. Stop the program with Ctrl+C before uploading another sketch.

Use either this sketch or the Wi-Fi firmware in `arduino_ide/`, not both. Do not run
`npm run mock-esp` at the same time.
