# ESP32 tower firmware

One program for every table: `src/main.cpp`. It contains no Wi-Fi details or keys. The dashboard installs the compiled files in `release/` and then sends the settings over USB. See [Connect an ESP32](../docs/USB-SETUP.md).

After changing `src/main.cpp`, raise `FIRMWARE_VERSION` and rebuild:

```
npm run firmware
```

This needs `arduino-cli`, the **esp32 by Espressif Systems** board package and **ArduinoJson 7.4.2**. It updates `release/` and the copy in `arduino_ide/`. A test fails if they do not match the source. The current release was built with board package 3.3.11. The PlatformIO project (`platformio.ini`) is kept for development, but this version has not been built with it.

Outputs: 0 → green/GPIO26, 1 → yellow/GPIO27, 2 → red/GPIO25. Code 3 or anything else turns all lights off. A board without settings leaves its pins untouched. Use a compatible external driver and never connect the tower load directly to a GPIO.

The USB setup messages are described at the top of `src/main.cpp`. See [deployment and wiring](../docs/DEPLOYMENT.md) for fault behavior and the hardware checks.
