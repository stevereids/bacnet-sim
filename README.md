# BACnet/IP Simulator

A BACnet/IP device simulator for HVAC / BMS engineers. One process presents any number of simulated devices behind a **virtual BACnet router** on a single UDP port, and acts as a **BBMD** with a foreign device table, so remote tools can register and see the devices. The standalone program can also run a **BACnet/SC hub**, so BACnet Secure Connect nodes (e.g. Desigo CC) can connect over `wss://` and see the same devices.

## Download

| | |
|---|---|
| **Windows program** | **[bacnet-sim.exe](https://github.com/stevereids/bacnet-sim/releases/latest/download/bacnet-sim.exe)** - latest release, one file, no install (64-bit Windows 10/11/Server) |
| **User Guide (PDF)** | **[BACnet-Sim-User-Guide.pdf](https://github.com/stevereids/bacnet-sim/raw/main/docs/BACnet-Sim-User-Guide.pdf)** - 41 pages: setup, reverse proxy, web page, API, alarms, trend logs, schedules and exception schedules, Windows service, EDE import, troubleshooting ([view on GitHub](docs/BACnet-Sim-User-Guide.pdf)) |
| **Object Settings Reference (PDF)** | **[BACnet-Sim-Object-Settings-Reference.pdf](https://github.com/stevereids/bacnet-sim/raw/main/docs/BACnet-Sim-Object-Settings-Reference.pdf)** - 23 pages: every JSON setting of every configurable object type, the simulation modes and bacnet-sim.json ([Markdown version](docs/object-settings-reference.md)) |
| **Node-RED flow** | [bacnet-sim-flow.json](https://raw.githubusercontent.com/stevereids/bacnet-sim/main/node-red/bacnet-sim-flow.json) (right-click, Save link as) |
| **All versions** | [Releases page](https://github.com/stevereids/bacnet-sim/releases) |

Windows may show a SmartScreen warning because the exe is unsigned: click *More info* then *Run anyway*.

Runs two ways, from the same source (`src/`):

| | How | Docs |
|---|---|---|
| **Standalone Windows program** | [download `bacnet-sim.exe`](https://github.com/stevereids/bacnet-sim/releases/latest/download/bacnet-sim.exe), or build it with `build.bat` | [docs/standalone.md](docs/standalone.md) |
| **Node-RED flow** | import `node-red/bacnet-sim-flow.json` | [docs/node-red.md](docs/node-red.md) |
| **New object types, import page, restart** | | [docs/objects-and-import.md](docs/objects-and-import.md) |
| **BACnet/SC hub, certificates, Desigo CC** | standalone program only | [docs/bacnet-sc.md](docs/bacnet-sc.md) |

## Features

- Who-Is / I-Am, Who-Has, ReadProperty, ReadPropertyMultiple, ReadRange, WriteProperty, SubscribeCOV, LifeSafetyOperation, intrinsic alarming with Notification Classes, confirmed and unconfirmed event notifications.
- Objects: Device, AI, AO, AV, BI, BO, BV, MSI, MSO, MSV, Notification Class, Trend Log, Schedule (weekly and **exception schedules**: special events by date, date range, week-and-day or Calendar reference, with priorities), **Calendar, Event Enrollment, Loop (PID), Life Safety Point, Life Safety Zone, Accumulator, Access Door, Access Point**, the **value objects** (CharacterString, Integer, Positive Integer, Large Analog, BitString, OctetString, Date, Time, DateTime and the pattern values), **Structured View**, **Network Port** (on every device), **Trend Log Multiple** and **Event Log**, and the HVAC plant control objects **Staging, Timer, Averaging, Pulse Converter, Load Control, Command, Program, Group, Global Group**, which can command other simulated points to build control sequences; Property_List on every object. Database_Revision follows object changes and can be set by hand.
- Web UI (`/bacnet-sim`) and JSON admin API; **simulation settings page** (`/bacnet-sim/sim`) to inspect every point's live value and change its simulation (sine, ramp, random, toggle, follow, static), write values, set out-of-service/fault/alarm flags and apply one setting to many points at once; **EDE import page** (`/bacnet-sim/import`) to clear, add or update devices from EDE files, with a restart option.
- **BACnet/SC hub or node** (standalone program): TLS 1.3 WebSocket hub with mutual certificate authentication, forwarding between SC nodes, simulated devices reachable from SC; or **node mode** (`scNode` / `--sc-node`) to join an external hub (e.g. a PXC7; Desigo CC is always a node, so with Desigo CC the simulator is the hub) with failover and automatic reconnect; built-in lab CA, certificate and CSR-signing tools (`--sc-make-certs`, `--sc-sign-csr`); hub status and connection diagnostics on the web page; a BACnet/SC node test client (`--sc-test`). See [docs/bacnet-sc.md](docs/bacnet-sc.md).
- **Siemens SiB-X import** (FS20 / Cerberus PRO fire panels): the FXS2002 `.xml` export is accepted on the EDE import page and by `ede-to-state.js` - one device per panel (vendor 7, panel model), notification classes with the site's BACnet clients (e.g. Desigo CC) as recipients, life safety zones and points with **CHANGE_OF_LIFE_SAFETY alarm reporting**, multi-state block commands and the Structured View trees.
- **Excel round trip** (standalone program): **Download Excel** / **Upload Excel** on the web page, or `--export-xlsx` / `--import-xlsx [--dry-run]` offline, for bulk editing of devices and objects. One sheet per object type with an EXAMPLE row of each type to copy, help on every column, and a full check with errors by sheet, row and column before anything changes. See the User Guide, "Editing the configuration in Excel".
- Runs on Windows (single exe) and on **Linux** (plain Node.js, optionally as a systemd service); see [docs/linux.md](docs/linux.md).
- Works behind a reverse proxy (nginx, IIS, Apache, Caddy) under any path; see [docs/standalone.md](docs/standalone.md#behind-a-reverse-proxy).
- `tools/ede-to-state.js`: the same converter as a command line script, producing a state file offline.

## Quick start

```
node src/main.js            # needs Node.js 20.12+; web UI on http://127.0.0.1:8080/bacnet-sim
npm test                    # all test suites
node build.js               # Windows: builds dist/bacnet-sim.exe (internet needed once for postject)
node node-red/build-flow.js # regenerate the Node-RED flow after changing src/
node tools/make-cli.js      # regenerate tools/ede-to-state.js after changing src/ede-core.js
```

## Making a release

Bump `version` in `package.json` and push to `main`. When the tests pass, CI builds the exe on Windows and publishes GitHub Release `v<version>` with `bacnet-sim.exe` and the PDF guide attached, so the download links above always point to the newest one. Pushes that do not change the version leave the existing release alone. (Publishing a release by hand on GitHub, or pushing a `v*` tag, also works: CI attaches the files to it.)

## Layout

```
src/            bacnet-codec.js  engine.js  ede-core.js  ui.html  import.html  main.js  bacnet-sc.js (BACnet/SC hub, standalone only)
                xlsx.js + sheet-core.js (Excel export/import, standalone only)
node-red/       build-flow.js (builds the flow from src/), bacnet-sim-flow.json (generated), tests
tools/          ede-to-state CLI (generated from src/ede-core.js), tests, sample EDE files
test/           standalone (UDP/HTTP end to end), BACnet/SC hub (TLS/WebSocket end to end) and object-type tests
build.js        bundles src/ and builds the Windows exe
```

`node-red/bacnet-sim-flow.json` and `tools/ede-to-state.js` are generated files that are committed so they can be downloaded directly; CI fails if they are out of date.

## Status

Tested here with the project's own BACnet client code (byte-level) and over real UDP/HTTP sockets.  Tested with Siemens DesigoCC, Steve Reid's BACnet browser and YABE.  Runs on AWS servers and the foreign device connection allows connection between AWS servers on AWS VPCs.  EDE sources from Steve Reid's BACnet browser.
