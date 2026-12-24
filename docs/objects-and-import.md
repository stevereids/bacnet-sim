# Additional object types, EDE import page and restart

## Object types added in v1.1

Add them from the web page (**Other objects** panel) or the API (`POST /bacnet-sim/api/object-add` with `type` = `calendar`, `eventEnrollment`, `loop`, `lifeSafetyPoint`, `lifeSafetyZone`, `accumulator`, `accessDoor`, `accessPoint`). Read the simulator-side settings with `GET api/xo?device=1001&object=LP:1`; change them with `POST api/xo-config` `{"deviceInstance":1001,"object":"LP:1","set":{...}}`. The response of `xo` lists the settable field names.

| Object | Simulated behaviour | Writable over BACnet |
|---|---|---|
| **Calendar** (6) | Present_Value is true when today matches the Date_List (single dates, ranges, week-and-day patterns with wildcards, odd/even months). | Date_List |
| **Event Enrollment** (9) | Watches another object (`ref`, default `AI:1`) and raises an event through the existing Notification Classes. Event type 5 = out of range (`hi`, `lo`, `db`), type 1 = change of state (`av`). | Notification_Class, event enable |
| **Loop** (12) | PID controller: reads the controlled variable `cv`, set point `sp` (or `spRef`), writes the output to the manipulated variable `mv` at `prio`. Gains `kp`, `ki`, `kd`, `bias`, output limits, direct/reverse action, anti-windup. | Setpoint, gains, limits, action |
| **Life Safety Point** (21) / **Zone** (22) | State holders with mode, accepted modes, silenced and operation-expected. LifeSafetyOperation (silence, unsilence, reset) is implemented. A zone lists member points. | Mode; Present_Value when out of service |
| **Accumulator** (23) | Counts at `rate` pulses per minute, wraps at `max`, keeps Value_Before_Change; scale and prescale are reported. | Present_Value when out of service |
| **Access Door** (30) | Commandable with a priority array: lock, unlock, pulse unlock, extended pulse unlock. Lock_Status and Secured_Status follow the command, delay and pulse times (pulse times are in tenths of a second). | Present_Value (priority array), timing properties |
| **Access Point** (33) | State holder: authentication status, access event, credential, access doors, authorization mode. Set events with `accessEvent` / `credential`. | Authorization_Mode |

Limits: Event_Parameters and Object_Property_Reference of an Event Enrollment are read-only over BACnet (use the API/UI). Prescale is informational. Access and life safety objects are state holders - they do not model credentials, schedules or real field devices.

## Object types added in v1.5 (for Desigo CC / PXC7 style databases)

Add them from the **Other objects** panel (leave the instance empty for the next free one) or `POST api/object-add` with `type` =
`characterStringValue`, `integerValue`, `positiveIntegerValue`, `largeAnalogValue`, `bitStringValue`, `octetStringValue`, `dateValue`,
`timeValue`, `dateTimeValue`, `datePatternValue`, `timePatternValue`, `dateTimePatternValue`, `structuredView`, `networkPort`,
`trendLogMultiple` or `eventLog`. EDE files with these object types are imported too (present-value-default and units are used).

| Object | Behaviour | Writable over BACnet |
|---|---|---|
| **Value objects** (39-50): CharacterString, Integer, Positive Integer, Large Analog (double), BitString, OctetString, Date, Time, DateTime, Date/Time/DateTime Pattern | Commandable: 16-level Priority_Array, Relinquish_Default, Current_Command_Priority, COV. Integer, Positive Integer and Large Analog have Units and COV_Increment; BitString has optional Bit_Text. Date, Time and DateTime values must be complete; the pattern objects accept wildcards (`*`), odd/even months and days, last day and a weekday. | Present_Value (with priority), Priority_Array, Relinquish_Default, COV_Increment |
| **Structured View** (29) | Node_Type, Node_Subtype, Subordinate_List (objects in this device as `AI:1`, or in another as `1002/AI:1`) with Subordinate_Annotations. **Build structured view** (or `POST api/sv-build {deviceInstance, replace}`, or `"structuredView": true` when creating a device) makes a device view with one collection per kind of object. | Node_Type, Node_Subtype, Subordinate_List, Subordinate_Annotations |
| **Network Port** (56) | Every device gets `NP:1` describing its port: by default the simulator's virtual network (Network_Type virtual, the virtual network number, the 1-byte MAC). Set `networkType` to `ipv4` (with `ipAddress`, `subnetMask`, `gateway`, `dnsServers`, `udpPort`, `ipMode`), `mstp` (`maxMaster`, `maxInfoFrames`) or `ethernet` (`macAddress`) to present it as a real controller would. Deleting NP:1 keeps it deleted. | - (read only) |
| **Trend Log Multiple** (27) | Logs several points (`sources`, default the first four points) at a polled interval into BACnetLogMultipleRecords; ReadRange, buffer-ready notifications, start/stop times, stop when full. A missing point is logged as a failure. | Log_DeviceObjectProperty, Enable, Log_Interval, Buffer_Size, Record_Count (0 clears), notification settings |
| **Event Log** (25) | Records every event notification its device generates (alarms, returns to normal, acknowledgements, buffer-ready), as the full ConfirmedEventNotification parameters; ReadRange. | Enable, Buffer_Size, Stop_When_Full, Record_Count (0 clears), notification settings |

All objects now have **Property_List**. Values in the API are text: dates `2026-12-25`, times `07:30:00`, date-times `2026-12-25 07:30`,
patterns `*-12-25`, `*-*-* Mon`, `*:30`, bit strings `10110000`, octet strings `0A1B2C`. For a value object `"value"` commands it at
priority 8 (like the override of other objects), `"release": true` releases it, `"relinquishDefault"` sets the default and
`"command": {"priority": 5, "value": ...}` writes any priority (`null` releases). The web page's **Trend and event logs** panel shows and
configures trend logs, trend logs multiple and event logs (`GET api/trend?device=1001&object=TLM:1`, `POST api/trend-config` with `object`).

## HVAC plant control objects (v1.6)

These objects let you glue simulated points together into control sequences. Several of them **command other objects**: a target
is `"BO:1"` (this device) or `"1002/BO:1"` (another simulated device). A commandable target is written at the object's
Priority_For_Writing; a non-commandable value object (AV, BV, MSV without priority array) gets its value directly.

Add them from **Other objects** or `POST api/object-add` with `type` = `staging`, `timer`, `averaging`, `pulseConverter`,
`loadControl`, `command`, `program`, `group` or `globalGroup`; configure them with `POST api/xo-config` (`GET api/xo` lists the settable
fields). EDE files with these types import too.

| Object | What it does | Settings (xo-config) | Writable over BACnet |
|---|---|---|---|
| **Staging** (60) | Present_Value (REAL, commandable) picks a stage: the highest stage whose limit is reached; a stage is only left when the value falls below limit - deadband. Each stage's bit string switches the targets on/off. Below the first limit (stage 0) all targets are off. | `stages: [{limit, deadband, values: "110", name}]`, `targets`, `priority`, `units`, `min`, `max`, `value` / `release` / `command` | Present_Value, Priority_Array, Relinquish_Default, Priority_For_Writing, Target_References, Stage_Names |
| **Timer** (31) | Idle / running / expired, Present_Value = time left (ms). Writes its State_Change_Values to the targets on each transition (default: 1 when started, 0 when it expires or is stopped), e.g. a fan run-on. | `start: true` or seconds, `stop`, `expire`, `defaultTimeout` (s), `targets`, `stateChangeValues: {idleToRunning: 1, runningToExpired: 0, ...}`, `priority`, `minimum`, `maximum` | Present_Value (starts it; 0 = expire), Timer_Running, Default_Timeout, Priority_For_Writing, List_Of_Object_Property_References |
| **Averaging** (18) | Minimum, average, maximum and variance of a point over a sliding window (Window_Interval seconds, Window_Samples samples), with time stamps. | `source`, `windowInterval`, `windowSamples`, `reset` | Attempted_Samples (0 resets), Window_Interval, Window_Samples, Object_Property_Reference |
| **Pulse Converter** (24) | Counts pulses from an Accumulator (with roll-over) or the rising edges of a binary point; Present_Value = pulses x Scale_Factor. | `input`, `scaleFactor`, `units`, `adjust`, `covInc` | Adjust_Value (adds to Present_Value, records Count_Before_Change), Scale_Factor, COV_Increment |
| **Load Control** (28) | Shed state machine: inactive, request-pending (start time in the future), compliant for Shed_Duration minutes (0 = until cancelled), then inactive. Simulator extension: `target` is held at the shed limit (Full_Duty_Baseline x percent, or baseline - amount) while compliant. | `requestedShedLevel: {percent \| level \| amount}`, `startTime` ("2026-12-24 17:00" or "now"), `shedDuration`, `enable`, `fullDutyBaseline`, `shedLevels`, `target`, `priority`, `nonCompliant` | Requested_Shed_Level, Start_Time, Shed_Duration, Duty_Window, Enable, Full_Duty_Baseline |
| **Command** (7) | Writing Present_Value = n runs action list n: writes to other objects in order, waiting each post-delay (In_Process, All_Writes_Successful; busy while running). | `actions: [{text, commands: [{object, value, priority, postDelay, quitOnFailure}]}]`, `run` | Present_Value |
| **Program** (16) | Program_State follows Program_Change (load, run, halt, restart, unload); Program_Change returns to ready. Simulator extension: `runTarget` is 1 while running, 0 otherwise. | `programChange`, `runTarget`, `priority`, `location`, `instanceOf` | Program_Change |
| **Group** (11) | Present_Value = the members' properties as a list of ReadAccessResult (like ReadPropertyMultiple). | `members: [{object: "AI:1", properties: ["presentValue", "objectName"]}, "AI:2"]` | - |
| **Global Group** (26) | Present_Value = an array of BACnetPropertyAccessResult for members in this or another simulated device; Member_Status_Flags is the OR of the members' status flags. | `members: ["AI:1", {object: "1002/AI:1", property: 85, name: "..."}]` | Group_Members, Group_Member_Names, Requested_Update_Interval |

Example - two boilers staged from a PID loop:

```powershell
$b = @{ deviceInstance = 1001; object = 'SG:1'; set = @{ targets = @('BO:1','BO:2'); stages = @(@{limit=10;deadband=5;values='10'}, @{limit=60;deadband=10;values='11'}) } }
Invoke-RestMethod "$api/xo-config" -Method Post -ContentType 'application/json' -Body ($b | ConvertTo-Json -Depth 5)
# point the loop's output at the staging object: xo-config LP:1 set mv = 'SG:1'; the loop output (0-100 %) then drives the stages
```

## Database_Revision

Database_Revision (Device property 155) goes up by one whenever an object is added or deleted or an object or device is renamed -
through the web page, the API, an EDE import or a BACnet write. Value changes, alarms and restarts do not change it, and it never goes
back: a device that is deleted and created again (also by an EDE import in replace mode) continues from its last revision. Every change
is written to the protocol log (`Database_Revision 41 -> 42 (reason)`).

To test how a client reacts, set it by hand while the simulator runs: the **DB revision** column of the Devices panel has **+1** and
**Set**, or `POST api/db-revision {"deviceInstance":1001,"value":500}` (or `"increment": true`).

## EDE import page

Open `http://<host>:8080/bacnet-sim/import` (a link is on the main page).

1. Drop the EDE files (`name.csv`, optionally `nameStateTexts.csv`, `nameUnitTexts.csv`) or choose them. Single-file EDEs work.
2. Pick a mode: **Update** (match devices by instance, refresh names, descriptions, units, texts, limits, add new objects; keep live values, simulation, alarm settings, recipients, schedules and trend logs), **Add** (new devices only) or **Replace** (remove all devices first).
3. Options: remove objects missing from the EDE, reset values, static simulation, restart afterwards.
4. **Preview** shows what would change; **Import** applies it.

**Clear all devices** empties the simulator. **Restart simulator** (also on the main page and `POST api/restart`) rebuilds all devices from the saved configuration, drops COV subscriptions and pending requests, and announces the devices again; foreign device registrations are kept.

API: `POST api/ede-import` `{files:[{name,text}], mode:"update|add|replace", removeMissing, updateValues, sim:"default|static", dryRun, restart}`; `POST api/clear-devices`; `POST api/restart`.
