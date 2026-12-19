# BACnet/IP Virtual Router + BBMD Simulator for Node-RED

All simulated devices sit behind **one BACnet router** on a **virtual BACnet network** (default network number **1000**, changeable at runtime).
The outside IP network sees a **single UDP socket (default 47808)**; each device is identified by its **virtual MAC** (1 byte, 1-254) on the virtual network.
The same socket is a **BBMD with a foreign device table**.

```
 IP network                 UDP 47808                virtual network 1000
 YABE / Niagara  <----->  [ BVLC/BBMD ] -> [ router ] -> device 1001 (MAC 1)
 foreign devices          (FDT, relay)      (NPDU)  \-> device 1002 (MAC 2)  ...up to 254
```

## Install
1. Node-RED → Import → `bacnet-sim-flow.json` → Deploy (core nodes only). UI: `http://<host>:1880/bacnet-sim`.
2. Free UDP port 47808 (don't run YABE on the same PC). Allow UDP 47808 through the firewall; Docker needs `--network host` for LAN broadcasts.
3. Different port / default network number: `node node-red/build-flow.js <udpPort> <network>` and re-import. State is kept in `bacnet-sim-state.json`; delete it to reset.
4. Self-test: `node test.js` (54 byte-level tests).

## How a client addresses a device
* **Discovery**: global Who-Is (`DNET 0xFFFF` broadcast), Who-Is to the virtual-network broadcast (`DNET 1000`, empty DADR), or a plain un-routed Who-Is (answered by default; switch off with `POST /api/network {"localWhoIs":false}`).
  Every I-Am goes back with **SNET = 1000, SADR = [MAC]**, so clients bind the device as *network 1000, MAC n* behind the router's IP:port.
* **Confirmed services** (ReadProperty, RPM, WriteProperty, SubscribeCOV) must be addressed **DNET = 1000, DADR = [MAC]** (this is what clients do after discovery). Replies and COV notifications carry SNET/SADR.
  Anything not addressed to a virtual MAC is ignored (the router itself has no objects).
* **Router discovery**: Who-Is-Router-To-Network (any, or 1000) is answered with I-Am-Router-To-Network(1000), also sent to a device when it registers as a foreign device.
  Optional periodic broadcast announcement when I-Am mode = broadcast (every 5 min).
* Traffic from a client that is itself behind another router (SNET/SADR present) is answered with DNET/DADR back to that router; traffic claiming SNET = 1000 is dropped (loop protection); other DNETs are not routed.

## BBMD / foreign devices (same UDP port)
Register-Foreign-Device (TTL + 30 s grace), BVLC-Result (0x0000 / NAK 0x0030 table full or disabled / 0x0050 delete failed / 0x0060 distribute not registered),
Read-Foreign-Device-Table, Delete-FDT-Entry, Distribute-Broadcast-To-Network (registered only), and Original-Broadcast relay to every foreign device as Forwarded-NPDU.
Who-Is from a foreign device is answered by unicast.
Remote client (e.g. YABE *foreign device*): BBMD address `<simulator IP>`, port 47808, TTL 60-300 s → Who-Is. With one port, NAT/firewall are now trivial: forward/allow **UDP 47808 only**.
API: `GET /api/fdt`, `POST /api/fd-config {"enabled":true,"max":32}`. The FDT is not persisted; clients re-register.

## Admin API
`GET state|objects?device=N|log|config|fdt|trend?device=N|schedule?device=N` · `POST device|device-delete|device-clone|config|network|mode|fd-config|object-add|object-delete|override|trend-config|schedule-config`.
The pages (`/bacnet-sim`, `/bacnet-sim/sim`, `/bacnet-sim/import`) use relative addresses, so they work under Node-RED's `httpNodeRoot` and behind a reverse proxy with a path prefix; Node-RED itself has no Host check. Raise the proxy's upload limit for large EDE imports (nginx `client_max_body_size 10m;`).
Devices take an optional `"mac"`; auto-assigned if absent/duplicate. Changing the network number clears COV subscriptions (clients must re-discover).

## Implemented / not implemented
Implemented: Who-Is/I-Am, ReadProperty, ReadPropertyMultiple (ALL/REQUIRED/OPTIONAL, per-property errors), WriteProperty (priorities 1-16, Priority_Array, Relinquish_Default, Out_Of_Service, COV_Increment),
SubscribeCOV (confirmed/unconfirmed, lifetime, deadband), AI/AO/AV/BI/BO/BV/MSI/MSO/MSV + Device, simulation modes (static, ramp, random, sine, toggle, follow), persistence, UI, protocol log,
BVLC/NPDU routing with a virtual network, BBMD/FDT, Notification Class, Trend Log and Schedule objects, ReadRange.
**Not implemented**: segmentation (advertised "no segmentation"; a whole Object_List read over 1476 B returns Abort-segmentation-not-supported, clients fall back to indexed reads),
BBMD-to-BBMD Broadcast Distribution Table, re-broadcast of a foreign device's broadcast onto the local subnet, routing to *other* networks / Network-number-is, Program/File objects,
DeviceCommunicationControl, ReinitializeDevice, time sync, WritePropertyMultiple, SubscribeCOVProperty. Vendor ID defaults to 999 (unregistered).


## Intrinsic alarming and Notification Classes
**Objects.** Every device gets three Notification Class objects (`NC:3` is for trend log buffer-ready notifications, see below), `NC:1` (class 1, "critical", priorities 100/100/200, acknowledgement required for to-offnormal and to-fault) and `NC:2` (class 2, "minor", priorities 192/192/224, no acknowledgement). Their Recipient_List starts empty.
**Intrinsic reporting** is supported on **Analog Input** (OUT_OF_RANGE: High_Limit, Low_Limit, Deadband, Limit_Enable) and **Binary Input** (CHANGE_OF_STATE: Alarm_Value), with Time_Delay, Notify_Type (alarm/event), Notification_Class, Event_Enable, Acked_Transitions, Event_Time_Stamps and Event_State.
**Everything is disabled by default**: `Event_Enable = [F,F,F]`. Turn an object on by writing Event_Enable (property 35) or with `POST /api/alarm-config {"deviceInstance":1001,"object":"AI:1","enabled":true,"highLimit":24,"lowLimit":18,"deadband":1,"timeDelay":10,"notificationClass":2}`.
Defaults for new AI: high 100, low 0, deadband 1, both limits enabled, class 1. BI: alarm value = active (1).
**Assigning** an object to a class = write its Notification_Class property (17) (or `notificationClass` in the API / UI). Classes are looked up by the class *number* inside the same device.
**Recipients** are written with WriteProperty on `NC.Recipient_List` (property 102) from any client, via `POST /api/nc-config`, or in the UI:
```
POST /bacnet-sim/api/nc-config
{"deviceInstance":1001,"instance":1,
 "recipients":[{"device":5000,"process":1,"confirmed":true,"transitions":[true,true,true]},
               {"address":"10.1.2.3:47808","process":2,"from":"08:00","to":"18:00","days":[true,true,true,true,true,false,false]}],
 "priority":[100,100,200],"ackRequired":[true,true,false]}
```
* A **device** recipient is resolved from I-Am: any I-Am seen is cached; otherwise a Who-Is is broadcast (and unicast to every registered foreign device) and the notification waits up to 60 s. An **address** recipient (local IP:port) needs no resolution - use it when the client sits behind NAT or is a foreign device you cannot broadcast to. Remote-network (DNET) address recipients are rejected.
* Valid days (Monday first), time window, per-transition flags and `issue-confirmed-notifications` are all honoured. With `confirmed:true` (default) alarms are sent as **ConfirmedEventNotification** (service 2) from the *virtual device* (SNET/SADR set) to the recipient, retried 3 times at 3 s until a SimpleACK/Error/Reject/Abort comes back; `confirmed:false` sends UnconfirmedEventNotification.
* Notification content: process id, initiating device, event object, time stamp (date-time), class, priority, event type (OUT_OF_RANGE with exceeding value/status flags/deadband/exceeded limit, or CHANGE_OF_STATE with new state/status flags), message text, notify type, ack-required, from-state, to-state.
**Acknowledgement.** AcknowledgeAlarm updates Acked_Transitions; GetEventInformation lists active and unacknowledged alarms (for client resync). Manually *forcing* an alarm (UI "Alarm" checkbox / `override {"alarm":true}`) drives the same state machine; it notifies only when the object's reporting is enabled.
**Persistence.** Limits, enables, class assignments, priorities, recipients and event state live in the device JSON and are saved to the state file; older state files are upgraded on load (two classes added, all alarms disabled).
**Not implemented**: fault/reliability events, acknowledgement notifications (event type "ack-notification") and EventNotification of acknowledgements, GetAlarmSummary/GetEnrollmentSummary, Event Enrollment/Algorithmic reporting, Event_Message_Texts, DNET-addressed recipients, recipient-list editing via AddListElement/RemoveListElement (write the whole list instead).
Verified only by the included byte-level tests (54), **not yet against YABE / Niagara / Metasys**.

## Trend Log and Schedule (one of each per device)
Every device has `TL:1` and `SCH:1`; more can be added with `object-add` (`"type":"trendLog"` / `"schedule"`).

**Trend log (type 20).** Logs the present value (with status flags) of one source object (default `AI:1`) into a ring buffer: *polled* every `Log_Interval` (default 60 s) or *cov* on change (the source's COV increment). Logging is enabled by default. Properties: Enable, Start_Time, Stop_Time, Log_DeviceObjectProperty, Log_Interval (1/100 s, writable), Stop_When_Full, Buffer_Size (default 500, max 5000, writable), Record_Count (write 0 to purge), Total_Record_Count, Logging_Type. Enable changes and purges add log-status records. **Buffer-ready notifications:** intrinsic reporting for the trend log (event type BUFFER_READY) sends an event notification each time `Notification_Threshold` new records (default 50, 0 = off) have been logged since the last one; the notification carries the previous and current sequence numbers so a client can fetch exactly those records with ReadRange. It uses Notification_Class 3 (`NC:3`, a third class added to every device: priorities 192/192/224, no acknowledgement, empty recipient list) and the *to-normal* bits of `Event_Enable` / the class priority. Everything is **disabled by default** (`Event_Enable` all false). Records_Since_Notification and Last_Notified_Record are readable; Notification_Threshold, Event_Enable, Notify_Type and Notification_Class are writable. If to-normal reporting is off the counters still reset, nothing is sent. The buffer is read with **ReadRange** (by position, sequence number or time; a reply never exceeds the client's max APDU, `moreItems` is set when truncated). Log_Buffer cannot be read with ReadProperty. The buffer is kept in the state file.
API: `GET trend?device=1001&count=50`; `POST trend-config {"deviceInstance":1001,"source":"AI:2","loggingType":"polled","interval":30,"bufferSize":1000,"stopWhenFull":false,"enable":true,"notificationThreshold":100,"notificationEnabled":true,"notificationClass":3,"start":"2026-12-17T08:00:00","clear":true}` (every field except `deviceInstance` is optional; `instance` selects another trend log).

**Schedule (type 17).** Weekly_Schedule (Monday first), Schedule_Default, Effective_Period, List_Of_Object_Property_References (Present_Value of objects in the same device), Priority_For_Writing (default 15), Out_Of_Service. The default weekly schedule is Mon-Fri 07:00 = 1, 18:00 = 0 with a default of 0, and **no targets**, so nothing is driven until a target is added. The Present_Value is worked out from the PC's local clock once a second and written to each target at Priority_For_Writing whenever it changes (a NULL entry or a time with no entry yet gives Schedule_Default; writing to a commandable output uses its priority array, a value object is set and held). Weekly_Schedule, Schedule_Default, Effective_Period, Exception_Schedule and the reference list are writable over BACnet.

**Exception schedule.** Exception_Schedule (property 38) is an array of special events. Each event applies on the days its period matches - a date (wildcards allowed, such as every 25 December), a date range, a week-and-day pattern (such as the last Friday of each month), or a reference to a Calendar object on the same device (so editing the calendar's Date_List moves the event) - and carries its own list of time/value entries and a priority from 1 (highest) to 16. Each second the schedule takes, from every event that applies today, the value of the latest entry at or before the current time; the event with the highest priority wins (equal priority: the earlier array element). A NULL entry, or no entry yet that day, hands control to lower-priority events, then to the weekly schedule, then to Schedule_Default; Effective_Period applies to all of it. The array can be read and written whole or by index (index 0 = the number of events; writing it truncates or adds empty events). `GET schedule` reports the events and `source`, what set the present value (`exception 2 (priority 10)`, `weekly schedule` or `default`).
API: `GET schedule?device=1001`; `POST schedule-config {"deviceInstance":1001,"valueType":"real","default":18,"weekly":{"mon":[{"time":"06:30","value":21},{"time":"17:00","value":16}],"sat":[]},"targets":[{"object":"AO:1"}],"priority":12,"effective":{"from":"2026-01-01","to":"2026-12-31"}}`. `valueType` is `real`, `enumerated` (binary points: 0/1), `unsigned` (multi-state) or `boolean`; a `null` value means "no value".
Exceptions: add `"exceptions":[{"date":"*-12-25","priority":5,"times":[{"time":"00:00","value":16}]},{"from":"2026-12-28","to":"2026-12-31","times":[{"time":"08:00","value":19},{"time":"12:00","value":null}]},{"month":"any","week":6,"weekday":5,"times":[{"time":"15:00","value":16}]},{"calendar":"CAL:1","priority":8,"times":[{"time":"00:00","value":16}]}]`. The period is one of `date` (`YYYY-MM-DD`, `*` for any part), `from`/`to`, `month`/`week`/`weekday` (as in a Calendar's `dateList`; week 6 = last 7 days of the month) or `calendar`; `priority` defaults to 16; `"exceptions":[]` removes them all. On the web page, the Schedule section has a box for the exceptions next to the weekly schedule.
