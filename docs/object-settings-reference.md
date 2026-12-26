# BACnet Simulator - Object Settings Reference

Dec 25, 2026 · Steve Reid

## How to use this reference

Every setting below is a JSON field sent to the simulator’s API (base `http://127.0.0.1:8080/bacnet-sim/api` for the standalone program; the same requests the web page makes). This reference covers simulator version 1.8.0.

| To | Request | Body or query |
| --- | --- | --- |
| See an object’s current settings and which fields can be set | `GET xo?device=1001&object=SG:1` | Answers `fields` (current values), `settable` (field names) and, for value objects, `format` |
| Change an object’s settings | `POST xo-config` | `{"deviceInstance": 1001, "object": "SG:1", "set": { ...fields... }}` |
| Add an object | `POST object-add` | `{"deviceInstance": 1001, "type": "staging", "instance": 2}`; leave out `instance` for the next free one |
| Delete an object | `POST object-delete` | `{"deviceInstance": 1001, "object": "SG:2"}` |

`xo-config` applies to every object type except the standard points (AI to MSV), notification classes, trend logs and schedules, which have their own requests in the sections below. Only the fields you send change; a field that cannot be set on that type is refused with the list of fields that can.

**Object keys.** An object is named by its short type and instance, such as `AI:1`, `SG:1` or `NP:1`. Fields that point at another object (sources, targets, members) take `AI:1` for this device or `1002/AI:1` for another simulated device.

**Times.** Unless a field says otherwise, durations are in seconds and date-times are local time written `2026-12-25 07:30` (or `"now"` where noted).

**Commanding.** For commandable objects, `value` writes at priority 8 (as the web page’s override does), `release: true` clears priority 8, `relinquishDefault` sets the value used when no priority is active, and `command: {"priority": 5, "value": ...}` writes any priority (`"value": null` releases it).

**Units.** Unit fields take the BACnet engineering-units number, for example 62 = °C, 98 = %, 95 = no units, 48 = kW, 47 = W, 19 = kWh, 18 = Wh, 80 = m³.

## Devices and network

### Create a device: `POST device`

| Field | Default | Meaning |
| --- | --- | --- |
| `deviceInstance` | required | Device instance, 0 to 4194302, unique in the simulator |
| `deviceName` | `SimDevice-<instance>` | Object\_Name of the Device object |
| `description` | `BACnet simulator device` | Description |
| `vendorId`, `vendorName` | 999, `Node-RED BACnet Simulator` | Vendor\_Identifier and Vendor\_Name |
| `modelName`, `firmwareRevision`, `applicationSoftwareVersion` | `NR-BACSIM-1`, `1.0.0`, `1.0.0` | Device identification properties |
| `mac` | first free | 1-byte MAC on the virtual network, 1 to 254 |
| `databaseRevision` | 1 | Starting Database\_Revision; a device instance used before carries on above its old revision |
| `objects` | none | How many of each to create: `analogInputs`, `analogOutputs`, `analogValues`, `binaryInputs`, `binaryOutputs`, `binaryValues`, `multiStateInputs`, `multiStateOutputs`, `multiStateValues`, `trendLogs`, `schedules` (0 = none; without these two, one of each is added) |
| `simulate` | true | false = created points hold their values instead of moving |
| `objectList` | none | Extra or replacement points: `[{"type": "analogInput", "instance": 7, "name": "Room temp", "units": 62, "value": 21, "covInc": 0.5, "sim": {...}, "alarm": {...}}]`; also `desc`, `states`, `stateText`, `rd`, `prio`, `ack` |
| `structuredView` | false | true = build a Structured View hierarchy for the new device |

Every device also gets NC:1 to NC:3, a Network Port NP:1 and, unless counted above, TL:1 and SCH:1.

### Other device requests

| Request | Body | What it does |
| --- | --- | --- |
| `POST device-delete` | `{"deviceInstance": 1003}` | Removes the device and its COV subscriptions |
| `POST device-clone` | `{"deviceInstance": 1001, "newInstance": 1010, "name": "AHU-2"}` | Copies a device with all its objects; `name` defaults to the old name plus “(copy)” |
| `POST db-revision` | `{"deviceInstance": 1001, "value": 500}` or `{"deviceInstance": 1001, "increment": true}` | Sets Database\_Revision by hand, 0 to 4294967295 |
| `POST network` | `{"network": 1000, "localWhoIs": true}` | `network` = the virtual network number (1 to 65534); `localWhoIs` = answer a Who-Is with no network number from the local network too |
| `POST mode` | `{"iAmMode": "unicast"}` | `unicast` answers I-Am to the asker; `broadcast` broadcasts I-Am and announces the router every 5 minutes |
| `POST fd-config` | `{"enabled": true, "max": 32}` | Foreign device registrations: allow them, and the most kept at once |
| `POST restart` | `{}` | Stops and starts the simulation from its saved state |
| `POST clear-devices` | `{"restart": true}` | Removes every device |
| `POST ede-import` | `files`, `mode` (`update`, `add`, `replace`), `removeMissing`, `updateValues`, `sim`, `dryRun`, `restart` | Imports an EDE export (see the User Guide’s import section) |

### Device identity: `POST device-config`

`{"deviceInstance": 1001, "deviceName": "AHU-1", "description": "Air handling unit 1"}`. Also takes `vendorId` (0 to 65535), `vendorName`, `modelName`, `firmwareRevision` and `applicationSoftwareVersion`. Device names must be unique in the simulator.

### Point identity: `POST point-config`

`{"deviceInstance": 1001, "object": "AI:3", ...fields}`. Changes how an analog, binary or multi-state object is named and shown; `name` and `desc` work on any object.

| Field | Objects | Meaning |
| --- | --- | --- |
| `name`, `desc` | all | Object\_Name (unique in the device) and Description |
| `units`, `covInc` | AI, AO, AV | Engineering units number and COV\_Increment |
| `activeText`, `inactiveText` | BI, BO, BV | Texts for 1 and 0 |
| `states` | MSI, MSO, MSV | Number\_Of\_States, 1 to 255 |
| `stateText` | MSI, MSO, MSV | `["Off", "Low", "High"]` or `"Off, Low, High"`; sets the number of states when `states` is not given |
| `relinquishDefault` | AO, BO, MSO | Value when no priority is commanded |

### Excel workbook

The same settings can be edited in bulk in Excel: **Download Excel** / **Upload Excel** on the web page, or `--export-xlsx` / `--import-xlsx` offline (see the User Guide). Each column heading in the workbook corresponds to a field in this reference, and the column’s help text names it.

## Points: analog, binary and multi-state objects

AI, AO, AV, BI, BO, BV, MSI, MSO and MSV are changed with `POST override` (the simulation page uses the same request), and their alarms with `POST alarm-config`.

### `POST override`

`{"deviceInstance": 1001, "object": "AI:1", ...fields}`

| Field | Meaning |
| --- | --- |
| `value` | Commandable objects (AO, BO, MSO): writes priority 8. Others: sets the present value and stops a moving simulation (a `follow` simulation keeps running) |
| `release` | true = clears priority 8 of a commandable object |
| `oos` | Out\_Of\_Service on or off |
| `fault` | Puts the point in fault: Reliability and the fault status flag |
| `alarm` | Forces the alarm state on or off, whatever the value |
| `covInc` | COV\_Increment (analog objects) |
| `sim` | The simulation, as below |

### Simulation (`sim`)

A simulation moves the present value of an input or value object every second. It does not run on commandable objects or while Out\_Of\_Service is on.

| `mode` | Fields (default) | Behaviour |
| --- | --- | --- |
| `static` | none | Holds the value |
| `sine` | `min` (0), `max` (100), `period` s (600), `phase` rad (0), `noise` (0) | Sine wave between min and max; noise adds a random amount up to ±noise/2 |
| `ramp` | `min` (0), `max` (100), `rate` per s (1) | Rises to max, then falls to min, and again |
| `random` | Analog: `min` (0), `max` (100), `step` (5 % of the range). Binary and multi-state: `period` s (30) | Analog: random walk by up to ±step each second. Binary and multi-state: a random state every period |
| `toggle` | `period` s (30) | Binary: changes state every period |
| `follow` | `source` (object key), analog: `gain` (1), `offset` (0), `lag` s (5); binary and multi-state: `delay` s (0), `invert` (false) | Analog: moves towards source x gain + offset with a first-order lag. Binary and multi-state: copies the source after the delay; invert reverses a binary source |

Example: `{"deviceInstance": 1001, "object": "AI:4", "sim": {"mode": "follow", "source": "AO:1", "lag": 8}}` makes a valve feedback follow its command.

### Alarms: `POST alarm-config`

Intrinsic reporting on AI (out of range) and BI (change of state). `{"deviceInstance": 1001, "object": "AI:5", ...fields}`

| Field | Objects | Meaning |
| --- | --- | --- |
| `enabled` | AI, BI | Shortcut: true sets all three event-enable bits, false clears them |
| `eventEnable` | AI, BI | `[toOffnormal, toFault, toNormal]` |
| `highLimit`, `lowLimit` | AI | Alarm limits |
| `limitEnable` | AI | `[low, high]` |
| `deadband` | AI | How far back inside the limit before returning to normal |
| `alarmValue` | BI | The state that is the alarm: 0 or 1 |
| `timeDelay` | AI, BI | Seconds the condition must last before the transition |
| `notifyType` | AI, BI | `alarm` or `event` |
| `notificationClass` | AI, BI | Notification class number (1 to 3 exist by default) |

### Notification classes: `POST nc-config`

`{"deviceInstance": 1001, "instance": 1, ...fields}`

| Field | Meaning |
| --- | --- |
| `name` | Object\_Name |
| `priority` | `[toOffnormal, toFault, toNormal]`, each 0 to 255 |
| `ackRequired` | `[toOffnormal, toFault, toNormal]` booleans |
| `recipients` | List of recipients: `device` (instance, found with Who-Is) or `address` (`"192.168.1.20:47808"`); `process` (1), `confirmed` (true), `transitions` (\[true, true, true\]), `days` (7 booleans, Monday first), `from` (“00:00:00”), `to` (“23:59:59”) |

## Logs, schedules and calendars

### Trend Log, Trend Log Multiple and Event Log: `POST trend-config`

`{"deviceInstance": 1001, "object": "TL:2", ...fields}`. Use `instance` instead of `object` for a Trend Log; `object` also reaches `TLM:n` and `EL:n`.

| Field | Objects | Meaning |
| --- | --- | --- |
| `name` | all | Object\_Name |
| `source` | TL | The point recorded, for example `"AI:1"` (analog, binary or multi-state) |
| `sources` | TLM | List of points, `["AI:1", "AI:2", "BO:1"]` or `"AI:1, AI:2"`; changing the list clears the buffer. Value objects, Loop and Accumulator can be logged too |
| `loggingType` | TL, TLM | `polled` (every interval) or `cov` (on each change of value). TLM is polled only |
| `interval` | TL, TLM | Seconds between polled records (fastest 1 s) |
| `bufferSize` | all | Records kept, 1 to 5000 |
| `stopWhenFull` | all | true = stop logging when full; false = overwrite the oldest |
| `enable` | all | Log\_Enable |
| `start`, `stop` | all | Start\_Time and Stop\_Time, `"2026-12-25 08:00"`; `null` = no limit |
| `clear` | all | true = empty the buffer |
| `notificationThreshold` | all | Records after which a buffer-ready notification is sent (0 = off) |
| `notificationClass` | all | Notification class for buffer-ready notifications |
| `notificationEnabled` | all | Shortcut: true sets all three event-enable bits |
| `eventEnable` | all | `[toOffnormal, toFault, toNormal]` |
| `notifyType` | all | `alarm` or `event` |

The Event Log records every event notification the device sends; it has no source, type or interval.

### Schedule: `POST schedule-config`

`{"deviceInstance": 1001, "instance": 1, ...fields}`

| Field | Meaning |
| --- | --- |
| `name` | Object\_Name |
| `valueType` | `real`, `enumerated` (binary and multi-state: 0/1, state number), `unsigned`, `signed` or `boolean` |
| `default` | Schedule\_Default; `null` = relinquish |
| `weekly` | Seven days, Monday first: `[[{"time": "07:00", "value": 1}, {"time": "18:00", "value": 0}], [...], ...]`, or by name: `{"mon": [...], "sat": []}`. A value of `null` relinquishes; `{"type": "real", "value": 21}` sets the type for one entry |
| `exceptions` | List of special days. Each: `times` `[{time, value}]`, `priority` 1 to 16 (16), and one of `date` (“2026-12-25”), `from`/`to` (a date range), `month`/`week`/`weekday` (as Calendar below) or `calendar` (“CAL:1”) |
| `targets` | Objects written: `[{"object": "BO:1"}, {"object": "AV:3", "device": 1002}]`; `device` reaches another device |
| `priority` | Priority\_For\_Writing, 1 to 16 |
| `effective` | Effective\_Period: `{"from": "2026-01-01", "to": "2026-12-31"}`; a blank date = any; `null` = always |
| `oos` | Out\_Of\_Service (the schedule stops writing) |

### Calendar: `POST xo-config`

`{"deviceInstance": 1001, "object": "CAL:1", "set": {"dateList": [...]}}`. Each entry is one of:

- `{"date": "2026-12-25"}`: one date. Any part can be `*`, so `"*-12-25"` is every Christmas Day.
- `{"from": "2026-07-20", "to": "2026-08-31"}`: a date range.
- `{"month": 12, "week": "any", "weekday": 1}`: a week and day pattern. `month` 1 to 12, `odd` or `even`; `week` 1 to 5 (week of the month) or 6 (last 7 days); `weekday` 1 (Monday) to 7. `any` or `*` matches all.

Present\_Value is true while today matches an entry. `name` and `desc` can be set too.

## Event enrollment, loop, life safety, accumulator and access objects

All of these are set with `POST xo-config`: `{"deviceInstance": 1001, "object": "LP:1", "set": {...fields}}`. Every type also takes `name` and `desc`. Short field names are kept as the simulator stores them; the BACnet property is given beside each one.

### Event Enrollment (EE)

| Field | Default | Meaning |
| --- | --- | --- |
| `etype` | 5 | Event\_Type: 1 = change of state, 5 = out of range |
| `ref` | `AI:1` | Object\_Property\_Reference: the point watched (its Present\_Value) |
| `hi`, `lo` | 100, 0 | High and low limits (out of range) |
| `db` | 1 | Deadband (out of range) |
| `limEn` | \[true, true\] | Limit enable `[low, high]` |
| `av` | 1 | Alarm value 0 or 1 (change of state) |
| `td` | 0 | Time delay, seconds |
| `ncls` | 1 | Notification class |
| `notify` | 0 | 0 = alarm, 1 = event |
| `evEn` | \[false, false, false\] | Event\_Enable `[toOffnormal, toFault, toNormal]`; all off by default |

### Loop (LP): PID control

| Field | Default | Meaning |
| --- | --- | --- |
| `cv` | `AI:1` | Controlled\_Variable\_Reference: the measured point |
| `mv` | `AO:1` | Manipulated\_Variable\_Reference: the point the output is written to (a Staging object works too) |
| `sp` | 21 | Setpoint |
| `spRef` | `""` | Setpoint\_Reference: read the setpoint from a point such as `AV:1` instead; `""` = use `sp` |
| `action` | 1 | 0 = direct (output rises as the measured value rises above setpoint, cooling), 1 = reverse (output rises as it falls below setpoint, heating) |
| `kp`, `ki`, `kd` | 2, 0.05, 0 | Proportional, integral (per second) and derivative constants |
| `bias` | 0 | Added to the output |
| `minOut`, `maxOut` | 0, 100 | Output limits |
| `prio` | 15 | Priority\_For\_Writing to `mv`, 1 to 16 |
| `intv` | 1000 | Update interval, milliseconds (fastest 1000) |
| `units` | 98 (%) | Output\_Units |
| `covInc` | 1 | COV\_Increment |
| `value` | 0 | Present\_Value, settable while `oos` is true |
| `oos`, `fault` | false | Out\_Of\_Service; fault (Reliability) |

Changing any field restarts the integral term.

### Life Safety Point (LSP) and Life Safety Zone (LSZ)

| Field | Meaning |
| --- | --- |
| `value` | Present\_Value (BACnetLifeSafetyState): 0 quiet, 1 pre-alarm, 2 alarm, 3 fault, 4 fault-pre-alarm, 5 fault-alarm, 6 not-ready, 7 active, 8 tamper, 9 test-alarm, 10 test-active, 11 test-fault, 12 test-fault-alarm, 13 holdup, 14 duress, 15 tamper-alarm, 16 abnormal, 17 emergency-power, 18 delayed, 19 blocked, 20 local-alarm, 21 general-alarm, 22 supervisory, 23 test-supervisory |
| `mode` | Mode (BACnetLifeSafetyMode), default 1: 0 off, 1 on, 2 test, 3 manned, 4 unmanned, 5 armed, 6 disarmed, 7 prearmed, 8 slow, 9 fast, 10 disconnected, 11 enabled, 12 disabled, 13 automatic-release-disabled, 14 default |
| `accepted` | Accepted\_Modes, default \[0, 1, 2\] |
| `silenced` | 0 unsilenced, 1 audible silenced, 2 visible silenced, 3 all silenced |
| `opExp` | Operation\_Expected, 0 to 9: 0 none, 1 silence, 2 silence-audible, 3 silence-visual, 4 reset, 5 reset-alarm, 6 reset-fault, 7 unsilence, 8 unsilence-audible, 9 unsilence-visual |
| `maint` | LSP only, Maintenance\_Required: 0 none, 1 periodic test, 2 need service (operational), 3 need service (inoperative) |
| `members` | LSZ only, Zone\_Members: `["LSP:1", "LSP:2"]` |
| `oos`, `fault` | Out\_Of\_Service; fault |

A LifeSafetyOperation request from a client changes `silenced`, and a reset (4 to 6) returns the point to quiet.

States and modes take 0 to 65535: 256 and above are vendor values, such as Siemens’ 256 ISA system fault, 267 ISA non-default mode, 269 ISA activated and 285 ISA walk test.

**Alarm reporting (CHANGE\_OF\_LIFE\_SAFETY): `POST alarm-config`**

`{"deviceInstance": 1, "object": "LSZ:1203", ...fields}`. Off until event enable is set; a SiB-X import sets it from the file.

| Field | Meaning |
| --- | --- |
| `lifeSafetyAlarmValues` | States that give event state life-safety-alarm, for example `[2]` (alarm) |
| `alarmValues` | States that give offnormal, for example `[1, 16, 267]` (pre-alarm, abnormal, vendor 267) |
| `faultValues` | States that give fault (Reliability multi-state-fault), for example `[3]` |
| `eventEnable`, `enabled`, `notifyType`, `timeDelay`, `notificationClass` | As for analog and binary inputs |

States can be numbers or names (`quiet`, `pre-alarm`, `alarm`, `fault`, `fault-pre-alarm`, `fault-alarm`, `not-ready`, `active`, `tamper`, `test-alarm`, `test-active`, `test-fault`, `test-fault-alarm`, `holdup`, `duress`, `tamper-alarm`, `abnormal`, `emergency-power`, `delayed`, `blocked`, `local-alarm`, `general-alarm`, `supervisory`, `test-supervisory`). A change of `mode` while in alarm is reported again with the new mode.

### Accumulator (ACC): pulse meter

| Field | Default | Meaning |
| --- | --- | --- |
| `rate` | 0 | Simulated pulses per minute; 0 = not counting |
| `value` | 0 | Present\_Value, the pulse count |
| `max` | 65535 | Max\_Pres\_Value; the count wraps to 0 after it |
| `scale` | `{"type": "float", "value": 1}` | Scale: `float` = engineering units per pulse, `integer` = power of ten |
| `prescale` | none | `{"multiplier": 1, "moduloDivide": 1}`; `null` removes it |
| `units` | 95 | Units |
| `lim` | 60 | Limit\_Monitoring\_Interval, seconds; Pulse\_Rate is pulses counted in this interval |
| `vbc` | 0 | Value\_Before\_Change |
| `vset` | 0 | Value\_Set |
| `oos`, `fault` | false | Out\_Of\_Service; fault |

### Access Door (AD)

| Field | Default | Meaning |
| --- | --- | --- |
| `command` | none | Writes priority 8: 0 lock, 1 unlock, 2 pulse unlock, 3 extended pulse unlock |
| `release` | none | true = clears priority 8 |
| `rd` | 0 | Relinquish\_Default, 0 to 3 as above |
| `doorStatus` | 0 | 0 closed, 1 opened, 2 unknown, 3 door fault, 4 unused, 5 none, 6 closing, 7 opening, 8 safety locked, 9 limited opened |
| `lockFault` | false | true = Lock\_Status shows a lock fault |
| `pulse` | 30 | Door\_Pulse\_Time, tenths of a second (30 = 3 s) |
| `ext` | 100 | Door\_Extended\_Pulse\_Time, tenths of a second |
| `delay` | 0 | Door\_Unlock\_Delay\_Time, seconds |
| `tooLong` | 300 | Door\_Open\_Too\_Long\_Time, seconds |
| `members` | \[\] | Door\_Members, list of objects |
| `oos`, `fault` | false | Out\_Of\_Service; fault |

Lock\_Status and Door\_Alarm\_State follow from the command and the times.

### Access Point (AP)

| Field | Default | Meaning |
| --- | --- | --- |
| `accessEvent` | 0 | Simulates a badge event (BACnetAccessEvent): for example 1 granted, 128 denied (unknown credential); updates Access\_Event, its tag and time |
| `credential` | `""` | Access\_Event\_Credential, `"objectType:instance"`, for example `"32:7"` |
| `authStatus` | 1 | Authentication\_Status: 0 not ready, 1 ready, 2 disabled, 3 waiting for authentication factor, 4 waiting for accompaniment, 5 waiting for verification, 6 in progress |
| `authMode` | 0 | Authorization\_Mode: 0 authorize, 1 grant active, 2 deny all, 3 verification required, 4 authorization delayed, 5 none |
| `policy`, `nPolicies` | 0, 1 | Active\_Authentication\_Policy and Number\_Of\_Authentication\_Policies |
| `doors` | \[\] | Access\_Doors, `["AD:1"]` |
| `prio` | 15 | Priority\_For\_Writing to the doors |
| `oos`, `fault` | false | Out\_Of\_Service; fault |

## Value objects, Structured View and Network Port

Set with `POST xo-config` and a `set` object, as above. Every type takes `name`, `desc`, `oos` and `fault`.

### Value objects

CharacterString (CSV), Integer (IV), Positive Integer (PIV), Large Analog (LAV), BitString (BSV), OctetString (OSV), Date (DV), Time (TV), DateTime (DTV) and the pattern objects Date Pattern (DPV), Time Pattern (TPV) and DateTime Pattern (DTPV). All are commandable.

| Field | Objects | Meaning |
| --- | --- | --- |
| `value` | all | Writes priority 8, in the format below |
| `release` | all | true = clears priority 8 |
| `command` | all | Writes other priorities: `{"priority": 5, "value": ...}` or a list of them; `"value": null` clears that priority |
| `relinquishDefault` | all | Value used when no priority is set |
| `units` | IV, PIV, LAV | Engineering units number |
| `covInc` | IV, PIV, LAV | COV\_Increment (whole number for IV and PIV) |
| `bitText` | BSV | Name of each bit: `["Fan", "Pump", "Alarm"]` |

| Object | Value format | Example |
| --- | --- | --- |
| CSV | Text | `"Occupied"` |
| IV | Signed whole number | `-40` |
| PIV | Whole number, 0 or more | `1200` |
| LAV | Number (double precision) | `123456789.25` |
| BSV | 1s and 0s, first bit first | `"10110000"` |
| OSV | Hex bytes | `"0a1b2c"` |
| DV | `YYYY-MM-DD` | `"2026-12-25"` |
| TV | `hh:mm` or `hh:mm:ss` | `"07:30:00"` |
| DTV | `YYYY-MM-DD hh:mm:ss` | `"2026-12-25 07:30:00"` |
| DPV, TPV, DTPV | As above, with `*` for any part; dates also take `odd` or `even` months and days, `last` day, and a weekday | `"*-*-* Mon"`, `"2026-odd-last"`, `"*:00:00"` |

### Structured View (SV)

| Field | Meaning |
| --- | --- |
| `nodeType` | A name or number: unknown, system, network, device, organizational, area, equipment, point, collection, property, functional, other, subsystem, building, floor, section, module, tree, member, protocol, room, zone |
| `nodeSubtype` | Free text, for example `"AHU"` |
| `subordinates` | Children: `["AI:1", "1002/AI:1", {"object": "SV:2", "annotation": "Floor 1"}]`; `1002/` points into another device |

`POST sv-build` `{"deviceInstance": 1001, "replace": true}` builds a root view with one collection per kind of object. Without `replace` it is refused if the device already has Structured Views; with `replace: true` all of the device’s existing Structured Views, including ones you made, are deleted first.

### Network Port (NP)

| Field | Meaning |
| --- | --- |
| `networkType` | `ethernet`, `mstp`, `ipv4` or `virtual` (default) |
| `networkNumber` | 0 to 65534; `null` = not set |
| `linkSpeed` | Bits per second |
| `ipAddress`, `subnetMask`, `gateway` | IPv4 addresses |
| `dnsServers` | List of IPv4 addresses |
| `udpPort` | BACnet/IP UDP port, 1 to 65535 (47808) |
| `ipMode` | `normal`, `foreign` or `bbmd` |
| `macAddress` | Six hex bytes, `"00:1a:2b:3c:4d:5e"` |
| `maxMaster`, `maxInfoFrames` | MS/TP settings: 1 to 127 (127) and 1 to 255 (1) |

These only change what the object reports; the simulator’s own network settings are in the settings file.

## HVAC plant control objects

Set with `POST xo-config` and a `set` object. Every type takes `name` and `desc`, and all but Command, Group and Averaging take `oos` and `fault`. Objects that write to other points (targets) accept `"BO:1"` in the same device or `"1002/BO:1"` in another simulated device; a commandable target is written at the object’s priority, a value object without a priority array has its value set.

### Staging (SG)

Switches a set of outputs in stages as its Present\_Value (0 to 100 by default) rises. A Loop can write to it.

| Field | Default | Meaning |
| --- | --- | --- |
| `value` | none | Writes priority 8 |
| `release` | none | true = clears priority 8 |
| `command` | none | `{"priority": 5, "value": 60}` or a list; `null` value clears |
| `relinquishDefault` | 0 | Value with no priority set |
| `stages` | three stages at 20, 50 and 80, deadband 5 | `[{"limit": 20, "deadband": 5, "values": "100", "name": "Stage 1"}, ...]`. A stage starts when the value reaches `limit` and ends when it falls below `limit - deadband`. `values` has one digit per target, 1 = on; limits must rise. Below the first stage all targets are off |
| `targets` | \[\] | Outputs switched, in the order of the `values` digits |
| `priority` | 10 | Priority for writing the targets, 1 to 16 |
| `units` | 98 (%) | Units |
| `min`, `max` | 0, 100 | Min\_Pres\_Value and Max\_Pres\_Value |

### Timer (TMR)

| Field | Default | Meaning |
| --- | --- | --- |
| `start` | none | `true` = run for `defaultTimeout`; a number = run for that many seconds |
| `stop` | none | true = stop (running → idle; expired → idle) |
| `expire` | none | true = force the timer to expire now |
| `defaultTimeout` | 60 | Seconds |
| `minimum`, `maximum` | 1, 86400 | Shortest and longest run allowed, seconds |
| `targets` | \[\] | Points written on each change of state |
| `stateChangeValues` | idleToRunning 1, runningToIdle 0, runningToExpired 0, forcedToExpired 0, expiredToRunning 1 | Value written to the targets on each transition. Keys: `idleToRunning`, `runningToIdle`, `runningToRunning`, `runningToExpired`, `forcedToExpired`, `expiredToIdle`, `expiredToRunning`; `null` = write nothing |
| `priority` | 10 | Priority for writing the targets |

### Averaging (AVG)

| Field | Default | Meaning |
| --- | --- | --- |
| `source` | none | Point averaged, `"AI:1"` |
| `windowInterval` | 900 | Window length, seconds |
| `windowSamples` | 15 | Samples in the window (1 to 1000); one sample every interval ÷ samples |
| `reset` | none | true = empties the window and the min/max |

Changing the source or window starts it again.

### Pulse Converter (PC)

| Field | Default | Meaning |
| --- | --- | --- |
| `input` | none | Accumulator or counter read, `"ACC:1"`; each increase is converted |
| `scaleFactor` | 1 | Engineering units per pulse |
| `units` | 18 (Wh) | Units |
| `adjust` | none | Adds this amount to Present\_Value (Adjust\_Value); records the count before the change and its time |
| `value` | 0 | Sets Present\_Value |
| `covInc` | 1 | COV\_Increment |
| `covPeriod` | 0 | COV\_Period, seconds (0 = off) |

### Load Control (LC)

| Field | Default | Meaning |
| --- | --- | --- |
| `requestedShedLevel` | `{"percent": 100}` | `{"percent": 80}`, `{"level": 2}` or `{"amount": 15}` (kW) |
| `startTime` | none | `"YYYY-MM-DD hh:mm"` or `"now"` |
| `shedDuration` | 60 | Minutes; 0 = until cancelled |
| `dutyWindow` | 15 | Minutes, 0 to 1440 |
| `enable` | true | false = the request is ignored |
| `shedLevels` | \[1, 2, 3\] | Level numbers |
| `shedLevelDescriptions` | Light shed, Medium shed, Heavy shed | Text for each level |
| `fullDutyBaseline` | 100 | Full load, kW |
| `stateDescription` | `""` | Free text |
| `target` | none | Point written while shedding (for example an AO limit) |
| `priority` | 9 | Priority for writing the target |
| `nonCompliant` | false | true = report non-compliant instead of compliant while shedding |

Present\_Value shows inactive, request-pending, compliant or non-compliant.

### Command (CMD)

| Field | Meaning |
| --- | --- |
| `actions` | `[{"text": "Night setback", "commands": [{"object": "AV:1", "property": 85, "value": 16, "priority": 10, "postDelay": 2, "quitOnFailure": false}]}]`. `property` is 85 (Present\_Value, default) or 81 (Out\_Of\_Service); `postDelay` in seconds; `quitOnFailure` stops the action at a failed write |
| `run` | Runs action n (1 = the first); 0 = none. Refused while an action is running |

### Program (PRG)

| Field | Default | Meaning |
| --- | --- | --- |
| `programChange` |  | `ready`, `load`, `run`, `halt`, `restart` or `unload`; refused if the change does not fit the current state |
| `location`, `instanceOf` |  | Free text |
| `runTarget` | none | Point set to 1 while the program runs and 0 otherwise |
| `priority` | 10 | Priority for writing the run target |

### Group (GRP) and Global Group (GG)

| Field | Objects | Meaning |
| --- | --- | --- |
| `members` | GRP | `["AI:2", {"object": "AV:1", "properties": [85, 77]}]`; points in this device; Present\_Value (85) by default |
| `members` | GG | `["AI:1", "1002/AI:1", {"object": "AV:1", "property": 85, "name": "Setpoint"}]`; may reach other devices |
| `requestedUpdateInterval` | GG | Seconds, 0 to 86400 |

## Settings file: bacnet-sim.json

The standalone program reads `bacnet-sim.json` beside the program (or the file given with `--config`) and creates it on first run. Restart the program after editing it. In Node-RED these settings are on the flow’s nodes instead; the Secure Connect settings apply to the standalone program only.

### General

| Setting | Default | Meaning |
| --- | --- | --- |
| `udpPort` | 47808 | The BACnet/IP UDP port used on the real network |
| `bindAddress` | `0.0.0.0` | Local IP to listen on; 0.0.0.0 = all interfaces |
| `broadcastAddress` | `255.255.255.255` | Use the subnet’s directed broadcast (for example 192.168.1.255) on a PC with several network cards |
| `network` | 1000 | Virtual network number for a new state file (the stored one is used after that) |
| `httpPort` | 8080 | Web page and API port; 0 = off |
| `httpBind` | `127.0.0.1` | 127.0.0.1 = this PC only; 0.0.0.0 = reachable from the network |
| `allowedHosts` | \[\] | Extra Host names accepted, for a reverse proxy |
| `stateFile` | `bacnet-sim-state.json` | Where devices, objects and Database\_Revision numbers are saved |
| `verbose` | false | Print every protocol log entry to the console |

### `scHub`: BACnet/SC hub

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | false | Run a hub that nodes (for example PXC7 controllers) connect to |
| `port`, `bind` | 4443, `0.0.0.0` | TCP port and address of the `wss://` hub |
| `certDir` | `sc-certs` | Where `--sc-make-certs` writes a lab CA and certificates |
| `certFile`, `keyFile` | `sc-certs/hub.crt`, `sc-certs/hub.key` | Hub certificate (PEM, may include the chain) and private key |
| `pfxFile` | `""` | A .pfx or .p12 with certificate, key and chain; used instead of certFile and keyFile |
| `keyPassphrase` | `""` | Password of an encrypted key or .pfx. Leave it empty to be asked at start-up, or set the `BACNET_SC_PASS` environment variable |
| `caFile` | `sc-certs/ca.crt` | Issuer certificates trusted for connecting nodes (PEM, several may be joined, or one DER .cer) |
| `verifyPeers` | true | false = accept nodes without a valid certificate (troubleshooting only) |
| `heartbeatTimeout` | 300 | Seconds; a node silent for twice this long is disconnected |
| `maxConnections` | 64 | Most nodes at once |
| `traceTls` | false | Print each TLS handshake message (deep troubleshooting) |
| `keyLogFile` | `""` | Write TLS session keys here for Wireshark decryption |
| `upgradeToken` | `WebSocket` | Upgrade header in the hub’s HTTP 101 answer (troubleshooting only) |
| `vmac`, `uuid` | random | Hub VMAC (12 hex digits) and Device UUID; empty = random, kept in the identity file |

### `scNode`: join an external hub

Not used together with `scHub`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | false | Connect to an external hub as a node |
| `primaryHub` | `""` | `wss://host:port` of the hub |
| `failoverHub` | `""` | Second hub, tried when the primary cannot be reached |
| `pfxFile`, `certFile`, `keyFile`, `keyPassphrase` | `""` | Node certificate; empty = use the scHub certificate settings |
| `caFile` | `""` | CA that issued the hub certificate; empty = `scHub.caFile` |
| `verifyHub` | true | false = accept any hub certificate and host name (troubleshooting only) |
| `heartbeatTimeout` | 60 | Seconds without traffic before a heartbeat is sent |
| `reconnectDelay` | 10 | Seconds before the first reconnect; doubles up to 300 s |
| `keyLogFile` | `""` | TLS session keys for Wireshark |
| `vmac`, `uuid` | random | Node VMAC and Device UUID, kept in the identity file |
