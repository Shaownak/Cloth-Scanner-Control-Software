# Connect an ESP32

For a classic ESP32 DevKit / WROOM-32. You do this once per board. Afterwards the board only needs power, from any USB charger, and connects by itself.

Once per computer, install the USB tools (Python 3.10+ and Internet access needed), then restart the controller:

```
npm run setup:usb
```

On Windows you can double-click **Setup-ESP32-Tools.cmd** instead.

## Steps

1. Start the controller and open **http://localhost:8090** on the same computer. Pause the line this board belongs to.
2. Plug the ESP32 into that computer with a USB **data** cable and select **Configure ESP32**. The board is found and checked by itself. Checking restarts the board.
3. If it is a new board, select **Prepare board** once. This installs the table software and takes about half a minute. It replaces the program that was on the board.
4. Choose the table and give it a name. Then choose the Wi-Fi, enter its password and select **Save**. If your network is not listed, it may hide its name: choose **Other network** and type it. The ESP32 only uses 2.4 GHz.
5. Wait for **Connected**, then unplug the board, power it at the table and select **Start line**.

Output pins, relay polarity and the computer's address are under **More settings**. Defaults: red 25, green 26, yellow 27, active LOW.

The board tests new details before keeping them. If they fail, it goes back to its previous Wi-Fi.

## Several tables

Repeat the steps for each ESP32 and choose **New table** under **This ESP32 is for**. All tables use this one controller computer and one camera.

- With more than one table, every browser asks once which table it is for and remembers it. Change it with the **Table** list at the top. Captures, uploads, Start and Pause then apply to that table only.
- **Device & setup → Tables** lists all tables. **Blink** flashes a tower's yellow light for 6 seconds, to show which one it is. **Rename** and **Remove** are there too. A removed table keeps its history in the export.
- The camera handles one cloth at a time. While it waits for the back of a cloth, the other tables show **In use by** and the table's name.
- To replace a broken board, set up the new one and choose the existing table.
- If a line is running, a plugged-in board is not checked by itself, because checking restarts it. Select **Check this ESP32**.

## Messages

| Message | What to do |
| --- | --- |
| Can't find the Wi-Fi | Check the name and that the network has 2.4 GHz. Move the board closer to the router. |
| Did not accept this password | Enter it again. A very weak signal can look the same to the ESP32. |
| Joined the Wi-Fi, but can't reach this computer | Put both on the same network, not a guest one. Allow the program through the computer's firewall (TCP and UDP port 8090). |
| Another program is using the board | Close Arduino Serial Monitor, or stop `usb_esp.py`. |
| The board does not answer | Unplug it and plug it in again. For a new board, select **Prepare board**. |
| The software could not be installed | Hold the board's **BOOT** button, select **Prepare board** and let go when the percentage rises. |
| No board is found | Try another cable; many only charge. Windows may need the driver for the board's USB chip (CP210x, CH340 or FTDI). |
| USB tools are not installed yet | Run `npm run setup:usb`, then restart the controller. |

## How it works

- Every board gets the same ready-made software from `esp-code/release/`. It contains no Wi-Fi details or keys.
- **Save** sends the Wi-Fi details, the computer's address, the table's ID and the board's own key over USB. A new key replaces the old one only after the board has connected with it. The board keeps them in its own memory, so they survive a power cut and a software update. The computer does not store the Wi-Fi password. Someone who has the board and the right tools could read it.
- If the computer's address changes, the board searches the local network for it. It accepts only an answer signed with its own device key. This does not work on networks that keep devices apart, such as many guest networks, or if the port number changes.
- During a Wi-Fi dropout the light of an open result stays on. If you close the result meanwhile, the light goes off when the board is back. The line keeps running: results that arrive during the dropout wait and light up, in order, when the board is back. They can then be late, so check the cloth ID on the dashboard.
- The setup works only in a browser on the computer the board is plugged into. The Docker image does not include it.
