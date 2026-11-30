# Set up Agent Tower Light on macOS

Use a board that already has the [tower firmware](../README.md#hardware-and-firmware). Connect it to the Mac that runs Hermes. Use a USB data cable.

## Find the USB serial number

Install Python 3.10 or later. Run these commands from the repository root:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r daemon/requirements.txt
.venv/bin/python -m serial.tools.list_ports -v
```

Find the board's `/dev/cu.usbmodem…` entry. If you cannot identify it, compare the list with the board disconnected. Copy the value after `SER=`. Do not include the `LOCATION=` field. If there is no `SER=` field, use the fixed port path.

## Check the connection

Replace `BOARD_USB_SERIAL` with the board's USB serial number. Start the daemon in a terminal:

```sh
.venv/bin/python daemon/statusd.py --usb-serial 'BOARD_USB_SERIAL'
```

The daemon finds the current port again after a disconnect. If you need a fixed path, use `--port /dev/cu.usbmodem…` instead. Use the actual path from the list.

From a second terminal, check the connection:

```sh
curl -fsS http://127.0.0.1:7788/hermes
```

Wait for `"serial_connected": true`. The `desired` counts show the current state. The `sent` counts show the last state sent over USB. They do not confirm that the board received it.

## Start at login

Press Control-C to stop the daemon in the first terminal. Copy the LaunchAgent template from the repository root:

```sh
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
plist="$HOME/Library/LaunchAgents/net.fungj.agent-status-light.plist"
cp daemon/net.fungj.agent-status-light.plist "$plist"
```

Edit the copy. Replace `/ABSOLUTE/PATH/TO/agent-tower-light` with the full path from `pwd -P`. Replace `/ABSOLUTE/HOME` with your full home directory path. Replace `BOARD_USB_SERIAL` with the value from the port list. Do not use `~` or `$HOME` in the file. If a value contains `&` or `<`, use `&amp;` or `&lt;` in the XML.

```sh
plutil -lint "$plist" && launchctl bootstrap "gui/$(id -u)" "$plist"
launchctl print "gui/$(id -u)/net.fungj.agent-status-light"
curl -fsS http://127.0.0.1:7788/hermes
```

The daemon log is at `~/Library/Logs/agent-status-light.log`. To stop the LaunchAgent, use `launchctl bootout "gui/$(id -u)" "$plist"`. After you stop it, remove the copy from `~/Library/LaunchAgents` if you do not want it at the next login.

## Enable the Hermes plugin

Run these commands from the repository root. For a new install, link the plugin into the Hermes profile that you use:

```sh
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/plugins"
ln -s "$PWD/hermes/agent-status-light" "${HERMES_HOME:-$HOME/.hermes}/plugins/agent-status-light"
hermes plugins enable agent-status-light
```

Open a Hermes session and start a turn. Check `/hermes` again. The counts can change as the turn progresses.

## Check a physical port change

Note the `opened` path in the daemon log. Disconnect the USB cable. Check that `/hermes` reports `"serial_connected": false`.

Connect the board to a different USB port or hub. Confirm that the log reports a different `opened` path. Check that `/hermes` reports `"serial_connected": true` and that `desired` and `sent` agree. Do not restart the daemon during this check.
