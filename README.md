# Heater: a Web Bluetooth app for the Sunster TB10PRO

A single-page app for Chrome on Android that talks to the heater over Bluetooth.
It keeps the link alive, shows the real fault code with a plain-English meaning,
and estimates fuel left.

## What it does

- **Steadier link.** Reconnects on its own after a drop (1, 2, 4, 8, 15, 30 s back-off),
  restarts a link that's "connected" but silent for 12 s, queues writes so Chrome
  never sees two at once, and reconnects when you come back to the page.
  Optional "keep screen on".
- **On/off, level 1-10, or target temperature.** Level and temperature changes are
  only sent while the heater is running, because on this protocol a level or
  temperature command also means "turn on".
- **Fault codes.** Code number, the manual's E-code and name, and what to check.
- **Live readings.** Room temperature (the heater's sensor, or the A2422 remote if paired),
  case temperature, supply voltage, CO ppm if reported, current gear, firmware.
- **Fuel estimate** with low-fuel warning, refill logging and learning (below).
- **Temperatures.** The heater sends room and case temperature in Celsius whatever its display
  is set to (the Sunster app's 60.8 °F is exactly 16 °C). The app converts, following the heater's
  display unit unless you pick °C or °F in Settings. The target is sent in the unit the heater keeps it in.
- **Home-screen shortcuts.** Long-press the icon: "Log a refill" and "Turn heater off".
  Chrome on Android has no home-screen widgets for web apps; that would take a native Android app.
- **Diagnostics.** Detected protocol, raw decrypted frames and a log with a Copy button.

## Safety

The app is **read-only until you turn on "Allow control" in Settings**. Even then it
sends nothing on connect, reconnect or page load, and every value it sends comes
from the heater's own latest reading (plus your taps). Power on resumes what the
heater itself last ran. Nothing saved on the phone is ever sent to the heater.

The app sends only: status request, PIN handshake, power on, power off, set level,
set target temperature. It never writes the heater's settings, and it has no
command that could override the heater's own shutdowns or the CO remote; those
live in the heater's controller. After a CO shutdown (E-11) the app's On button
stays disabled; restart from the heater once you've found the cause.

## Setup on the phone

1. Force-close the Sunster app. Only one phone app can hold the heater's Bluetooth at a time.
2. Find the heater's Bluetooth address (MAC). Install **nRF Connect** (Nordic), scan,
   and copy the address shown under the heater's name, like `DC:32:62:35:28:D3`.
   The heater encrypts its data with this address and Chrome won't tell a web page what it is.
3. Open the app in Chrome, tap **Connect**, pick the heater.
4. If it says it needs the address, paste it in **Settings**, keep PIN 1234 unless you
   changed it, tap **Save**. It should say "Connected" within a few seconds.
5. Chrome's menu, **Add to Home screen** / **Install app**, to get an icon. It then opens offline.

## Where it lives

Hosted free on GitHub Pages from this repository: https://noahullman26.github.io/Sunster-app/
Web Bluetooth only works on an https page, and Claude's artifact pages block Bluetooth.
Nothing private is in these files. Your MAC, PIN and fuel history stay in the phone's browser storage.

## The fuel estimate, plainly

The heater has **no fuel level sensor**, and its Bluetooth status carries **no level
and no pump rate**. The status does carry a *tank size* setting and a *pump size*
setting (bytes 36 and 37); those are configuration, not a reading, and likely what
the wired display's setup menu shows. The app shows them under Diagnostics if your
heater reports them.

So the app counts fuel from what it does report:

- **Burn rate** = a litres-per-hour table by level (default spread evenly over
  0.16-0.45 L/h, the manual's range for the TB10pro; editable), times a **learned factor**.
  In thermostat mode it uses the gear the heater is actually running at that moment.
  Fan-only burns nothing.
- **Learning.** Each time you fill, tap **I filled it** and enter the litres you poured.
  The app compares that with its estimate and moves its factor halfway toward the truth.
  A handful of fills and it should be close.
- **Forecast ("about N h left").** In level mode, current rate. In thermostat mode the
  heater picks its own gear, so with outside temperature turned on the app uses what
  it averaged before when the target was a similar number of degrees above outside
  (needs an hour of history in that band). Outside temperature comes from Open-Meteo
  using the phone's location rounded to about 10 km, only if you turn it on.
- **The big limit.** The app only sees the heater while it's open and connected. When
  you come back after a gap (phone asleep overnight), it fills the gap with the average
  of the burn before and after and marks that part "assumed". Your daily refill entry
  corrects the error each day.

## What's verified and what isn't

Verified (against code and captures, not your heater):
- Protocol: Sunster V2.1 "CBFF/FEAA" on service FFE0 / characteristic FFE1, with a
  PIN handshake and double-XOR encryption keyed by the heater's MAC. Taken from the
  open-source Home Assistant integration by Spettacolo83, which reverse-engineered the
  Sunster app. The encryption and command bytes here reproduce that project's real
  Bluetooth captures byte for byte (see `tests/`), and decode a captured status frame.
- Fault table: the Sunster app's "XMZ" table matches the TB10pro manual's E-01 to E-11 exactly
  (E-08 = out of fuel shutdown, E-11 = CO over limit).

Not verified until it talks to your heater:
- That your unit uses V2.1 rather than the older plain CBFF or the AirHeaterBLE AA55 family
  (the app detects all three and shows which under Diagnostics).
- The meaning of run-state and step numbers beyond on/off, and whether your controller
  reports CO, tank size and pump size over Bluetooth.
- The per-level burn rates; they're a starting point that refill learning corrects.

If something doesn't work, open Diagnostics, tap **Copy log**, and send it over.

## Files

`index.html` page, `app.js` Bluetooth link and UI, `protocol.js` frames and fault tables,
`fuel.js` estimate, `sw.js` offline cache, `manifest.webmanifest` + icons for install.
Tests: `node --test tests/protocol.test.mjs` and `node tests/simulated-heater.mjs`
(drives the whole app against a simulated heater).

Sources: github.com/Spettacolo83/homeassistant-diesel-heater (MIT),
PyPI diesel-heater-ble, Sunster TB10pro manual (manuals.plus).
