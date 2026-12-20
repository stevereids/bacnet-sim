# BACnet/IP Simulator - standalone Windows program

The same simulator as the Node-RED flow (virtual BACnet router + BBMD/foreign devices, Who-Is/I-Am, ReadProperty(Multiple), WriteProperty,
COV, simulation engine, intrinsic alarming with Notification Classes, web UI and admin API) packaged as **one `bacnet-sim.exe`** - no Node-RED, no install on the target PC.

**Download:** the ready-built program is attached to every release - **[download bacnet-sim.exe (latest release)](https://github.com/stevereids/bacnet-sim/releases/latest/download/bacnet-sim.exe)**. Save it anywhere and go straight to *2. Run it*; you only need section 1 if you want to build it yourself.

---------------------------------------------------------------------------------------------------
## 1. Build the .exe yourself (optional - once, on any Windows PC with internet access)

1. Install **Node.js 22 LTS** from <https://nodejs.org> (accept the defaults). Version 20.12 or newer works, 22 is recommended.
2. Unzip this folder anywhere, e.g. `C:\bacnet-sim-standalone`.
3. **Double-click `build.bat`** (or open a command prompt in the folder and run `build.bat`).
   It takes about a minute and does five steps: bundles the sources, creates the Single-Executable blob, copies the Node runtime, injects the program (`npx postject`, downloaded automatically the first time), and runs a self-test.
4. When it prints `SUCCESS` your program is **`dist\bacnet-sim.exe`** (about 80-90 MB, because it contains the Node runtime). Copy it - or the whole `dist` folder - to any 64-bit Windows 10/11 or Server PC. Nothing else is needed there.

If the build fails:

| Message | Fix |
|---|---|
| `Node.js was not found` | Install Node.js, then open a **new** window and rerun. |
| `Node.js ... is too old` | Install Node.js 22 LTS. |
| `postject failed` / `ENOTFOUND` / `ETIMEDOUT` | The PC needs internet access to npm once. Behind a proxy: `npm config set proxy http://host:port` and `npm config set https-proxy http://host:port`. Or install it once with `npm install -g postject` and run `build.bat` again. |
| `cannot create ...bacnet-sim.exe` | The old exe is still running - close it. |
| Antivirus quarantines the exe | The file is unsigned and contains a copy of node.exe, which some scanners dislike. Add an exclusion for the folder, or code-sign the exe with your company certificate. |

Fallback packager (if you cannot use Node's built-in method): `node build.js --bundle-only` then
`npx @yao-pkg/pkg dist\bacnet-sim.js --targets node22-win-x64 --output dist\bacnet-sim.exe` (not tested by me).
You can also skip building and run the program directly with Node: `node dist\bacnet-sim.js` or `node src\main.js`.

---------------------------------------------------------------------------------------------------
## 2. Run it

Double-click `bacnet-sim.exe` (or run it from a command prompt). A console window shows:

```
BACnet/IP virtual router + BBMD simulator 1.0.0 ready
  BACnet/IP    UDP 0.0.0.0:47808   (broadcasts via 255.255.255.255)
  Virtual net  1000 with 3 devices: 1001 (MAC 1), 1002 (MAC 2), 1003 (MAC 3)
  Web UI       http://127.0.0.1:8080/bacnet-sim
```

* Open the **web UI** at the URL shown: devices, alarm configuration, notification classes, trend logs, schedules, other objects and the BACnet/SC hub in panels you can collapse or hide, with the protocol log in a drawer at the bottom (press L). Object values, simulation modes and overrides are on the **Simulation settings** page.
* Stop with **Ctrl+C** - the state is saved on exit (and automatically every ~30 s after a change). Closing the window also stops it; the periodic save protects your changes.
* Tip: clicking inside a Windows console window *pauses* the program (QuickEdit mode) until you press Enter or Esc.

**Windows Firewall** - on first start Windows asks whether to allow the program: tick **Private** (and **Public** if needed) networks.
Or add the rules yourself from an *administrator* command prompt:

```
netsh advfirewall firewall add rule name="BACnet Simulator (UDP)" dir=in action=allow protocol=UDP localport=47808
netsh advfirewall firewall add rule name="BACnet Simulator (web UI)" dir=in action=allow protocol=TCP localport=8080
```
(The second rule is only needed if you set `httpBind` to `0.0.0.0` to use the web UI from another PC.)

**Remote clients / foreign devices**: forward or allow only **UDP 47808** to this PC and register the client as a foreign device with BBMD address = this PC's IP, port 47808.
**Do not run YABE or another BACnet program on the same PC** - only one program can own UDP 47808 (the simulator tells you if it is taken).

---------------------------------------------------------------------------------------------------
## 3. Settings

On first run a `bacnet-sim.json` is created beside the exe (edit it, then restart):

| Setting | Default | Meaning |
|---|---|---|
| `udpPort` | 47808 | The single BACnet/IP port used on the IP network. |
| `bindAddress` | 0.0.0.0 | Local IP to listen on. Set to one NIC's address on multi-homed PCs. |
| `broadcastAddress` | 255.255.255.255 | Where broadcasts go. On PCs with several network cards or VPN adapters use your subnet's directed broadcast, e.g. `192.168.1.255`. |
| `network` | 1000 | Virtual BACnet network number. Used for a **new** state file; afterwards the number stored in the state file wins (change it in the UI, or start once with `--network N`). |
| `httpPort` | 8080 | Web UI/API port; `0` disables it. |
| `httpBind` | 127.0.0.1 | `127.0.0.1` = this PC only. `0.0.0.0` = other PCs can open the UI. **There is no login** - only do that on a trusted network. |
| `allowedHosts` | `[]` | Extra host names accepted in the `Host` header while `httpBind` is local, e.g. `["sim.example.com"]`. Needed when a reverse proxy on this PC passes its public host name on; see *Behind a reverse proxy*. |
| `stateFile` | bacnet-sim-state.json | Devices, objects, alarms, recipients, event state. Relative paths are beside the exe. |
| `verbose` | false | Print every protocol log line (Who-Is, I-Am, reads, writes, COV, events) to the console. |
| `scHub` | `{"enabled": false, ...}` | BACnet/SC hub settings (port, certificate files, ...); see [bacnet-sc.md](bacnet-sc.md). |

Command-line options override the file: `--config <file> --udp-port N --bind IP --broadcast IP --network N --http-port N --http-bind IP --allow-host name1,name2 --state <file> --verbose --help --version`.
BACnet/SC: `--sc-hub --sc-port N`, and the certificate commands `--sc-make-certs [--sc-names a,b] --sc-sign-csr <file> --sc-make-node <name>` (see [bacnet-sc.md](bacnet-sc.md)).

### Behind a reverse proxy

The web pages and the API work behind a reverse proxy (nginx, IIS with ARR, Apache, Caddy), including HTTPS and a path prefix: every page works out its links and API calls from its own address, so `https://bms.example.com/sim/` mapped to `http://127.0.0.1:8080/bacnet-sim/` works as well as the plain `/bacnet-sim` path. Keep `httpBind` at `127.0.0.1` with the proxy on the same PC, so only the proxy can reach the simulator.

- **Host check.** With a local `httpBind` the simulator refuses requests whose `Host` header is not `localhost`/`127.0.0.1` (403 "forbidden host"), which blocks DNS-rebinding attacks from web pages. A proxy that forwards its own public name (nginx `proxy_set_header Host $host`, Apache `ProxyPreserveHost On`, Caddy, IIS ARR "preserve host") must have that name listed in `allowedHosts` (or `--allow-host`). nginx's default (`Host` = the upstream address) needs nothing.
- **Upload size.** EDE imports are sent as one JSON request (up to 5 MB). Raise the proxy's limit if a large import fails with "HTTP 413" (nginx `client_max_body_size 10m;`, IIS `maxAllowedContentLength`).
- **Login.** The simulator has no login of its own; add authentication on the proxy if it is reachable by others.

nginx example (simulator under `/sim/` on the proxy's HTTPS site):

```
location /sim/ {
    proxy_pass http://127.0.0.1:8080/bacnet-sim/;
    proxy_set_header Host $host;          # then: "allowedHosts": ["bms.example.com"]
    client_max_body_size 10m;
}
```

**Moving from the Node-RED version**: copy its `bacnet-sim-state.json` (in the Node-RED user folder) next to `bacnet-sim.exe` - same format, all your devices and alarm settings carry over.

---------------------------------------------------------------------------------------------------
## 4. Run as a Windows service (optional, starts at boot)

Using the free NSSM tool (<https://nssm.cc>), from an administrator prompt:

```
nssm install BACnetSim "C:\BACnetSim\bacnet-sim.exe"
nssm set BACnetSim AppDirectory "C:\BACnetSim"
nssm set BACnetSim Start SERVICE_AUTO_START
nssm start BACnetSim
```
Check the service account can write to the folder (the state file lives there). Service output goes to NSSM's log settings (`nssm set BACnetSim AppStdout C:\BACnetSim\sim.log`). I have not tested the service setup.

---------------------------------------------------------------------------------------------------
## 5. Using the simulator

Everything described in the Node-RED README applies unchanged: clients address a device as **network 1000 (or your number), MAC n** behind this PC's IP:47808; discovery by global Who-Is, Who-Is-Router-To-Network, or foreign-device registration;
intrinsic alarming is **disabled by default** and is enabled per object (Event_Enable) with recipients set per Notification Class (`NC:1`, `NC:2`) - see the "Alarm configuration" and "Notification classes" sections of the web UI.
Admin API examples (PowerShell): `Invoke-RestMethod http://127.0.0.1:8080/bacnet-sim/api/state` and
`Invoke-RestMethod -Method Post -ContentType application/json -Uri http://127.0.0.1:8080/bacnet-sim/api/override -Body '{"deviceInstance":1001,"object":"AI:1","value":25}'`
(POSTs must send `Content-Type: application/json`).
Every device also has a Trend Log (`TL:1`, logs `AI:1` every 60 s by default) and a Schedule (`SCH:1`, weekly 07:00/18:00, no targets until you add one); see "Trend Log and Schedule" in the Node-RED README and the Trend log / Schedule panels on the web page. ReadRange is supported for reading trend buffers.

---------------------------------------------------------------------------------------------------
## 6. For developers

* `src/engine.js` and `src/bacnet-codec.js` are byte-for-byte the engine used in the Node-RED flow; `src/main.js` is the runner (UDP socket, HTTP server, state file, 1 s tick); `src/bacnet-sc.js` is the BACnet/SC hub and certificate tools (standalone only). No npm dependencies.
* `node test/sc-hub.test.js` tests the BACnet/SC hub end to end over real TLS/WebSocket connections (certificates, connect, discovery and ReadProperty over SC, forwarding between nodes, duplicate VMAC, heartbeat, NAKs).
* `npm start` runs from source; `npm test` runs the end-to-end test (real UDP/HTTP sockets: discovery, routed ReadProperty, web API, alarm delivery, foreign-device registration, persistence across restart, port-conflict handling). `set ENTRY=dist\bacnet-sim.js && npm test` tests the bundle; `set ENTRY=dist\bacnet-sim.exe` tests the exe.
* `node build.js --bundle-only` writes just `dist\bacnet-sim.js`.
* To pick up engine changes from the Node-RED project, copy its `engine.js`, `bacnet-codec.js`, `ui.html` into `src\` and rebuild.
* Verified on Linux with Node 22 (source and bundle). **Not verified here**: the final injection step and running the finished exe on Windows (no internet/Windows in my environment) - if `build.bat` or the exe misbehaves, send me the console output.

## Creating a state file from a BACnet EDE file

`tools/ede-to-state.js` converts an EDE export (the main `.csv`, plus the optional
`<name>StateTexts.csv` and `<name>UnitTexts.csv` beside it) into a simulator state file.
It needs only Node.js (no packages).

    node tools/ede-to-state.js site_ede.csv
    copy site_ede-state.json  bacnet-sim-state.json      (simulator stopped)

Options: `-o file`, `--network 1000`, `--mac 1001=5,1002=6` (virtual MACs, default 1,2,3...),
`--sim default|static` (default gives AI/BI/MSI a running simulation; static leaves values fixed),
`--i-am-mode unicast|broadcast`, `--state-texts f`, `--unit-texts f`, `-f` (overwrite), `-q`.

What is taken from the EDE: device name/description, object names and descriptions, units,
binary and multi-state texts, present-value-default (start value), min/max (simulated AI range),
hi/low limits (alarm limits, alarms stay disabled). Notification classes 1-3, a schedule and a
trend log are added to every device. Settable, COV and vendor address columns are ignored.
Any number of notification classes, schedules and trend logs in the EDE is kept (the engine supports any instance numbers); a trend log named after a point with a `_TL` (or `-TL`, ` TL`, `_Trend`) suffix logs that point, e.g. `564.C02.RT601_TL` logs `564.C02.RT601`; otherwise trend log n logs AI:n when it exists, else AV:n or BI:n, else the first point (change it in the web page). Object types the simulator does not have (calendar, loop, file, program, group, ...) are skipped with a warning. Test: `node tools/ede-to-state.test.js`.

Comma- and semicolon-separated files are both read (the delimiter is detected; semicolon files may use decimal commas such as `21,5`), the `PROJECT_NAME` / `VERSION_OF_LAYOUT` ... header lines are skipped, and files in UTF-8 or Windows-1252 (common in European exports) keep their accented letters.

Siemens Desigo exports work too: the texts files may be named `<name>-State-Texts.csv` / `<name>-Unit-Texts.csv`, an optional `<name>-Object-Types.csv` supplies the names of Siemens-specific object types in the "not supported" warnings (Hierarchy, Block object ... are skipped), descriptions that run over several lines without quotes are joined back into their row, and a trend log whose description equals a point's description (optionally with ` Trend` added) logs that point.

Single-file EDE exports are handled on a best-effort basis: if no `...StateTexts.csv` / `...UnitTexts.csv` files
are present, the script looks for the tables inside the EDE file itself (lines like `100,Stopped,Running` and
`62,°C`, with or without a `#State Text Reference` / `#Unit Texts` heading above them), accepts units written
as text (`degrees-celsius`, `°C`, `%RH`, `kPa`, `l/s` ...) and state texts written in the column itself
(`Stopped;Running`, `0=Off,1=Low,2=High`). Anything it cannot work out keeps the simulator default and is listed
as a warning. Separate files, when present, take priority over tables inside the EDE file.
