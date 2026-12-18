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

## EDE import page

Open `http://<host>:8080/bacnet-sim/import` (a link is on the main page).

1. Drop the EDE files (`name.csv`, optionally `nameStateTexts.csv`, `nameUnitTexts.csv`) or choose them. Single-file EDEs work.
2. Pick a mode: **Update** (match devices by instance, refresh names, descriptions, units, texts, limits, add new objects; keep live values, simulation, alarm settings, recipients, schedules and trend logs), **Add** (new devices only) or **Replace** (remove all devices first).
3. Options: remove objects missing from the EDE, reset values, static simulation, restart afterwards.
4. **Preview** shows what would change; **Import** applies it.

**Clear all devices** empties the simulator. **Restart simulator** (also on the main page and `POST api/restart`) rebuilds all devices from the saved configuration, drops COV subscriptions and pending requests, and announces the devices again; foreign device registrations are kept.

API: `POST api/ede-import` `{files:[{name,text}], mode:"update|add|replace", removeMissing, updateValues, sim:"default|static", dryRun, restart}`; `POST api/clear-devices`; `POST api/restart`.
