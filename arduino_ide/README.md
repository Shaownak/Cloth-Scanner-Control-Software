# Upload with Arduino IDE (optional)

You normally do not need this. The dashboard installs the software itself: see [Connect an ESP32](../docs/USB-SETUP.md). Use Arduino IDE only if that does not work with your board.

1. In Boards Manager, install **esp32 by Espressif Systems**. In Library Manager, install **ArduinoJson 7.4.2**.
2. Open **arduino_ide.ino**. The program itself is in **main.cpp** next to it, which Arduino IDE includes automatically.
3. Select **ESP32 Dev Module** and your port, then click **Upload**. Hold **BOOT** if it stays on Connecting.
4. Close Serial Monitor, then enter the Wi-Fi in the dashboard under **Configure ESP32** and select **Save**.

`table_config.h` is no longer used. If you still have one in this folder, delete it: it contains your Wi-Fi password and device key.

**main.cpp** is a copy of **esp-code/src/main.cpp**. Change that file, not this one, and run `npm run firmware`.
