# Features

What the Cloth Scanner Control Software can do. For how the parts fit together, see [MAIN.md](MAIN.md).

## Scanning a cloth

- **Front and back:** two button presses give one combined result. The worse side decides.
- **Camera capture:** takes full-size photos with a Sony a7 IV over USB (macOS and Linux).
- **Live view:** shows the camera picture on the dashboard while the camera is connected.
- **Image upload:** uses a photo file instead of the camera, up to 40 MB. Camera photos and uploads can be mixed.
- **Safe retries:** if the back fails, the front is kept and only the back is repeated. Lost connections to Google or the scan API are retried without scanning the same photo twice.
- **Cancel cloth:** drops a cloth after its front, without sending a result.
- **No false green:** a side that was not checked never counts as good.

## Scan window

- **Progress:** separate animations for taking, uploading and scanning the photo, with a seconds counter.
- **Flip reminder:** shows the front's result and the buttons for the back.
- **Large result:** Good, Repairable or Defected in the colour of the light.
- **Details:** both photos, the defects found on each side, the shape check and the scan time.
- **Light status:** says if the light is on, waiting, or held up by a paused line or a lost connection.
- **Failures:** shows the reason, with buttons to try again.

## Tower light

- **Three colours:** green, yellow and red, one at a time.
- **Stays on until you close the result**, or start the next cloth from the result window.
- **Turn light off:** a button on the page, for when the browser was reloaded while a light was on.
- **Timed lights:** results from other programs light for 1 to 30 seconds, as set on the dashboard.
- **Confirmed:** the dashboard shows what the ESP32 reports, not only what was sent.

## Weak Wi-Fi

These need firmware 2.1.0 on the ESP32.

- **Fast lights:** results are sent straight to the board and repeated until it confirms.
- **No blinking:** the light of an open result stays on through a dropout. It goes off after ten minutes without contact.
- **Nothing is lost:** the line keeps running, and results wait in order until the board is back.
- **Finds the computer again** if the computer's network address changes.

## ESP32 setup from the dashboard

- **No Arduino IDE needed:** plug the board in and select **Prepare board**. The software is included.
- **Wi-Fi setup:** choose the network, enter the password and select **Save**. Hidden networks can be typed in.
- **Tested before saving:** a wrong name or password shows a clear message, and the board keeps its old Wi-Fi.
- **Automatic connection:** afterwards the board only needs power.
- **Settings:** output pins, relay polarity and the computer's address can be changed.
- **Updates keep the Wi-Fi:** the dashboard says when a board needs new software.

## Several tables

- **Separate tables:** each has its own name, ESP32, queue, light time and Start/Pause.
- **Table selector:** each browser remembers which table it is for.
- **Right light only:** a result that names no table is refused when there are several.
- **Blink:** flashes a tower's yellow light for 6 seconds, to show which table it belongs to.
- **Rename, remove and replace:** a removed table keeps its history, and a broken board can be replaced.
- **Shared camera:** other tables see who is using it.

## Line control and history

- **Start and Pause:** the line starts paused after every restart, so old results do not light up by surprise.
- **Queue:** results are shown in order, up to 1,000 waiting per table. A paused queue can be cleared.
- **Counters:** totals for good, repairable and defected cloths.
- **History:** the latest 100 results on screen, with a filter and the full data of each.
- **Export:** the complete history as a JSON file.
- **Activity log:** connections, results and operator actions, with times.
- **Kept safely:** results survive a restart, and undelivered ones are sent later.

## Access

- **Operator key** for the dashboard. On the controller computer itself, **Skip** signs in without typing it.
- **Separate keys** for the dashboard, each ESP32 and the AI program.
- **Signed messages** between the controller and the boards (firmware 2.1.0).

## Other ways to use it

- **Results from another AI program:** over HTTP, with the included Python sender, or as files in a watched folder.
- **USB light:** drives the tower over a cable, for places without 2.4 GHz Wi-Fi.
- **Camera on another computer:** the camera and the dashboard can run on different computers.
- **Docker:** runs the dashboard and controller, without USB setup.

## Testing without hardware

- **Mock mode:** `npm run dev:mock` runs everything with a mock camera and random results.
- **Simulated ESP32:** `npm run mock-esp`, which can also imitate weak Wi-Fi.
- **Simulator:** loads JSON results, one or up to 100, and plays them on a virtual tower.
- **Automatic tests:** five test suites that need no hardware, login or Internet.

## Where it works

| | macOS | Windows |
| --- | --- | --- |
| Dashboard, tables, history | Yes | Expected, not tried yet |
| Image upload and scan API | Yes | Expected, not tried yet |
| ESP32 setup over USB | Yes | Expected, not tried yet |
| Camera capture and live view | Yes | Not yet: needs a program built with Sony's SDK |

Firmware 2.1.0 has been tested on a computer with simulated bad Wi-Fi, but not on a real ESP32 yet.

## Not included

- The AI model itself
- Boxes around defects: the scan API does not send their positions
- Control of cloth movement or machines
- A check that a lamp really lit up
