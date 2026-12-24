'use strict';
// Byte-level and API tests for the additional object types (calendar, event enrollment, loop, life safety point/zone, accumulator,
// access door, access point), restart and the EDE import API. Drives the engine in-process, like a UDP client would.
//   node test/xobjects.test.js
const fs = require('fs'), path = require('path'), assert = require('assert');
const src = f => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
const mod = code => { const m = { exports: {} }; new Function('module', code)(m); return m.exports; };
const B = mod(src('bacnet-codec.js')), EDE = mod(src('ede-core.js')), E = B.enc;
function newEngine() {
  const engineSrc = src('engine.js').replace('__PORT__', '47808').replace('__NETWORK__', '1000');
  const fn = new Function('msg', 'context', 'node', 'B', 'EDE', engineSrc), store = {}, warns = [];
  const ctx = { get: k => store[k], set: (k, v) => { store[k] = v; } }, node = { warn: m => warns.push(m), status() { } };
  return { store, warns, run: msg => fn(msg, ctx, node, B, EDE) };
}
const eng = newEngine(), { store, run } = eng;
run({ topic: 'load-default' });
const api = (cmd, method, body, query) => { const o = run({ req: { method, params: { cmd }, query: query || {} }, res: {}, payload: body }); const m = o[1][0], pl = m.payload; if (Array.isArray(pl)) { pl._status = m.statusCode; return pl; } return Object.assign({ _status: m.statusCode }, pl); };
const get = (cmd, query) => api(cmd, 'GET', undefined, query), post = (cmd, body) => api(cmd, 'POST', body);
const ok = r => { assert.strictEqual(r._status, 200, JSON.stringify(r)); return r; };
const bad = (r, re) => { assert.strictEqual(r._status, 400, 'expected an error: ' + JSON.stringify(r)); if (re) assert.ok(re.test(r.error), r.error); };
const tick = () => run({ topic: 'tick' });
const tickWith = ms => { store.S.lastTick = Date.now() - ms; return tick(); };
const NET = 1000, CLI = '10.0.0.5', PORT = 47808, MAC = 3, DEVI = 1003;
const udp = buf => run({ payload: buf, ip: CLI, port: PORT })[0];
const to = (apdu, mac = MAC) => B.frame(apdu, { dnet: NET, dadr: Buffer.from([mac]), hop: 255, expectReply: true });
let inv = 0; const nextInv = () => (inv = (inv + 1) & 255);
const req = (svc, data) => { const [m] = udp(to(B.apdu.confirmedReq(nextInv(), svc, data))); assert.ok(m, 'no reply'); const f = B.parseFrame(m.payload); return B.parseApdu(f.apdu); };
const oidB = (t, i) => E.objId(t, i, 0);
const rpB = (t, i, pid, idx) => Buffer.concat([oidB(t, i), E.enum(pid, 1), idx !== undefined ? E.uint(idx, 2) : Buffer.alloc(0)]);
function valueBytes(a) {                                           // the bytes between the [3] open and close tags of a ReadProperty-ACK
  assert.strictEqual(a.type, 3, 'not a complex ack: type ' + a.type + ' ' + (a.data ? a.data.toString('hex') : ''));
  const r = new B.Reader(a.data); r.tag(); r.p += 4; let t = r.tag(); r.uint(t.len); if (r.peekTag().num === 2) { t = r.tag(); r.uint(t.len); } r.tag();
  return a.data.slice(r.p, a.data.length - 1);
}
const rpRaw = (t, i, pid, idx) => valueBytes(req(12, rpB(t, i, pid, idx)));
const rp = (t, i, pid, idx) => new B.Reader(rpRaw(t, i, pid, idx)).app();
const rpErr = (t, i, pid, idx) => { const a = req(12, rpB(t, i, pid, idx)); assert.strictEqual(a.type, 5, 'expected an error'); const r = new B.Reader(a.data); return [r.app().v, r.app().v]; };
const wpB = (t, i, pid, idx, val, prio) => Buffer.concat([oidB(t, i), E.enum(pid, 1), idx !== undefined ? E.uint(idx, 2) : Buffer.alloc(0), E.open(3), val, E.close(3), prio !== undefined ? E.uint(prio, 4) : Buffer.alloc(0)]);
const wp = (t, i, pid, val, prio, idx) => { const a = req(15, wpB(t, i, pid, idx, val, prio)); if (a.type === 2) return null; assert.strictEqual(a.type, 5, 'unexpected reply type ' + a.type); const r = new B.Reader(a.data); return [r.app().v, r.app().v]; };
const wpOk = (...x) => assert.strictEqual(wp(...x), null);
function rpm(t, i, pids) {
  const data = Buffer.concat([oidB(t, i), E.open(1), ...pids.map(p => E.enum(p, 0)), E.close(1)]), a = req(14, data), r = new B.Reader(a.data), out = [];
  r.tag(); r.p += 4; r.tag();
  for (; ;) {
    let x = r.tag(); if (x.close && x.num === 1) break;
    const pid = r.uint(x.len); x = r.tag(); if (x.num === 3 && !x.open) { r.uint(x.len); x = r.tag(); }
    let depth = 1; const okv = x.num === 4; const start = r.p;
    for (; depth > 0;) { const y = r.tag(); if (y.open) depth++; else if (y.close) depth--; else r.p += y.len; }
    out.push({ pid, ok: okv, bytes: r.b.slice(start, r.p - 1) });
  }
  return out;
}
const obj = k => store.S.devices.find(d => d.inst === DEVI)._idx[k];
const add = (type, instance, extra) => ok(post('object-add', Object.assign({ deviceInstance: DEVI, type, instance }, extra)));
let n = 0; const t = (name, f) => { f(); n++; console.log('ok - ' + name); };

// -------------------------------------------------------------------------------------------------- setup
for (const [ty, i] of [['calendar', 1], ['eventEnrollment', 1], ['loop', 1], ['lifeSafetyPoint', 1], ['lifeSafetyZone', 1], ['accumulator', 1], ['accessDoor', 1], ['accessPoint', 1]]) add(ty, i);
const TYPES = { CAL: 6, EE: 9, LP: 12, LSP: 21, LSZ: 22, ACC: 23, AD: 30, AP: 33 };

t('the Device object lists the new object types as supported and its object list contains the new objects', () => {
  const bits = rp(8, DEVI, 96).v, has = n => !!(bits[1 + (n >> 3)] & (0x80 >> (n & 7)));
  for (const n of Object.values(TYPES)) assert.ok(has(n), 'object type ' + n + ' not in Protocol_Object_Types_Supported');
  const list = rpRaw(8, DEVI, 76); for (const [k, ty] of Object.entries(TYPES)) assert.ok(list.includes(E.objId(ty, 1)), k + ' missing from Object_List');
  const svc = rp(8, DEVI, 97).v; assert.ok(svc[1 + (27 >> 3)] & (0x80 >> (27 & 7)), 'LifeSafetyOperation bit');
});
t('every object answers Object_Identifier, Object_Name and Object_Type; ReadPropertyMultiple of required and all properties has no errors', () => {
  for (const [k, ty] of Object.entries(TYPES)) {
    assert.deepStrictEqual(rpRaw(ty, 1, 75), E.objId(ty, 1)); assert.strictEqual(rp(ty, 1, 79).v, ty); assert.ok(rp(ty, 1, 77).v.endsWith('_1'), k);
    for (const which of [105, 8]) { const r = rpm(ty, 1, [which]); assert.ok(r.length >= 5, k + ' returned ' + r.length + ' properties'); const e = r.filter(x => !x.ok).map(x => x.pid); assert.deepStrictEqual(e, [], k + ' unreadable properties (' + which + '): ' + e); }
  }
  assert.deepStrictEqual(rpErr(6, 1, 81), [2, 32], 'a calendar has no Out_Of_Service');
});
t('summary lists the new objects; unknown objects and unsupported properties are refused', () => {
  const l = get('objects', { device: DEVI }); for (const k of ['CAL:1', 'EE:1', 'LP:1', 'LSP:1', 'LSZ:1', 'ACC:1', 'AD:1', 'AP:1']) assert.ok(l.some(x => x.k === k), k);
  bad(post('object-add', { deviceInstance: DEVI, type: 'calendar', instance: 1 }), /exists/);
  assert.deepStrictEqual(rpErr(30, 1, 85 + 1000), [2, 32]);
});

// -------------------------------------------------------------------------------------------------- calendar
t('calendar: Date_List write/read round trip (date, date range, week-and-day), Present_Value follows today', () => {
  const d = new Date(), today = [d.getFullYear() - 1900, d.getMonth() + 1, d.getDate(), d.getDay() || 7];
  const entries = Buffer.concat([E.dateRaw(today, 0), E.open(1), E.dateRaw([120, 1, 1, 255]), E.dateRaw([120, 12, 31, 255]), E.close(1), E.octets(Buffer.from([12, 4, 1]), 2)]);
  wpOk(6, 1, 23, entries); assert.deepStrictEqual(rpRaw(6, 1, 23), entries);
  assert.strictEqual(rp(6, 1, 23, 0).v, 3); assert.deepStrictEqual(rpRaw(6, 1, 23, 2), Buffer.concat([E.open(1), E.dateRaw([120, 1, 1, 255]), E.dateRaw([120, 12, 31, 255]), E.close(1)]));
  tick(); assert.strictEqual(rp(6, 1, 85).v, true);
  wpOk(6, 1, 23, Buffer.concat([E.open(1), E.dateRaw([120, 1, 1, 255]), E.dateRaw([120, 12, 31, 255]), E.close(1)])); tick(); assert.strictEqual(rp(6, 1, 85).v, false);
  assert.deepStrictEqual(wp(6, 1, 85, E.bool(true)), [2, 40], 'Present_Value is read-only');
});
t('calendar JSON: dates with wildcards, ranges, odd/even months, week-and-day patterns', () => {
  const d = new Date(), iso = '' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'), dow = d.getDay() || 7;
  const pv = list => { ok(post('xo-config', { deviceInstance: DEVI, object: 'CAL:1', set: { dateList: list } })); tick(); return obj('CAL:1').value; };
  assert.strictEqual(pv([{ date: iso }]), true); assert.strictEqual(pv([{ date: '*-' + (d.getMonth() + 1) + '-' + d.getDate() }]), true); assert.strictEqual(pv([{ date: '1999-01-01' }]), false);
  assert.strictEqual(pv([{ from: '2000-01-01', to: '2099-12-31' }]), true); assert.strictEqual(pv([{ from: '2000-01-01', to: '2000-12-31' }]), false);
  assert.strictEqual(pv([{ weekday: dow }]), true); assert.strictEqual(pv([{ weekday: dow % 7 + 1 }]), false);
  assert.strictEqual(pv([{ month: (d.getMonth() + 1) % 2 ? 'odd' : 'even' }]), true); assert.strictEqual(pv([{ month: (d.getMonth() + 1) % 2 ? 'even' : 'odd' }]), false);
  assert.strictEqual(pv([{ week: Math.ceil(d.getDate() / 7), weekday: dow }]), true);
  assert.strictEqual(pv([]), false); bad(post('xo-config', { deviceInstance: DEVI, object: 'CAL:1', set: { dateList: [{ date: 'yesterday' }] } }), /bad date/);
  assert.deepStrictEqual(get('xo', { device: DEVI, object: 'CAL:1' }).fields.dateList, []);
});

// -------------------------------------------------------------------------------------------------- access door
t('access door: priority array commands, lock status and secured status follow the command', () => {
  tick(); assert.strictEqual(rp(30, 1, 233).v, 0); assert.strictEqual(rp(30, 1, 235).v, 0); assert.strictEqual(rp(30, 1, 231).v, 0);
  wpOk(30, 1, 85, E.enum(1), 8); assert.strictEqual(rp(30, 1, 85).v, 1); assert.strictEqual(rp(30, 1, 87, 8).v, 1); assert.strictEqual(rp(30, 1, 87, 9).t, 'null');
  tick(); assert.strictEqual(rp(30, 1, 233).v, 1, 'unlocked'); assert.strictEqual(rp(30, 1, 235).v, 1, 'unsecured');
  wpOk(30, 1, 85, E.enum(0), 12); assert.strictEqual(rp(30, 1, 85).v, 1, 'priority 8 beats 12');
  wpOk(30, 1, 85, E.null(), 8); tick(); assert.strictEqual(rp(30, 1, 85).v, 0); assert.strictEqual(rp(30, 1, 233).v, 0); assert.strictEqual(rp(30, 1, 235).v, 0);
  assert.deepStrictEqual(wp(30, 1, 85, E.enum(1), 6), [2, 40], 'priority 6 is reserved'); assert.deepStrictEqual(wp(30, 1, 85, E.enum(7), 8), [2, 37]); assert.deepStrictEqual(wp(30, 1, 85, E.real(1), 8), [2, 9]);
  assert.deepStrictEqual(wp(30, 1, 233, E.enum(1)), [2, 40], 'Lock_Status is read-only'); assert.deepStrictEqual(wp(30, 1, 85, E.enum(1), 17), [2, 37]);
});
t('access door: a pulse unlock relocks after Door_Pulse_Time, an open door keeps it unsecured, a lock fault shows', () => {
  wpOk(30, 1, 85, E.enum(2), 8); tick(); assert.strictEqual(rp(30, 1, 233).v, 1, 'unlocked during the pulse');
  assert.strictEqual(rp(30, 1, 230).v, 30, 'Door_Pulse_Time is in tenths of a second'); obj('AD:1')._t0 = Date.now() - 1000; tick(); assert.strictEqual(rp(30, 1, 233).v, 1, 'still unlocked 1 s into a 3 s pulse'); obj('AD:1')._t0 = Date.now() - 4000; tick(); assert.strictEqual(rp(30, 1, 233).v, 0, 'relocked after the pulse'); wpOk(30, 1, 85, E.null(), 8); tick();
  ok(post('xo-config', { deviceInstance: DEVI, object: 'AD:1', set: { doorStatus: 1 } })); tick(); assert.strictEqual(rp(30, 1, 231).v, 1); assert.strictEqual(rp(30, 1, 235).v, 1, 'door open: unsecured'); ok(post('xo-config', { deviceInstance: DEVI, object: 'AD:1', set: { doorStatus: 0, lockFault: true } })); tick(); assert.strictEqual(rp(30, 1, 233).v, 2, 'lock-fault');
  ok(post('xo-config', { deviceInstance: DEVI, object: 'AD:1', set: { lockFault: false } }));
});

// -------------------------------------------------------------------------------------------------- loop
t('loop: PID output follows the controlled variable and is written to the manipulated variable at Priority_For_Writing', () => {
  ok(post('override', { deviceInstance: DEVI, object: 'AI:1', value: 20 })); ok(post('xo-config', { deviceInstance: DEVI, object: 'LP:1', set: { kp: 2, ki: 0, action: 1, sp: 22 } }));
  assert.strictEqual(rp(12, 1, 108).v, 22); assert.strictEqual(rp(12, 1, 2).v, 1); assert.strictEqual(rp(12, 1, 93).v, 2);
  obj('LP:1')._last = 0; tick(); const out = rp(12, 1, 85).v; assert.ok(Math.abs(out - 4) < 0.01, 'output ' + out); assert.ok(Math.abs(rp(12, 1, 21).v - 20) < 0.01);
  assert.ok(Math.abs(rp(1, 1, 85).v - 4) < 0.01, 'AO:1 follows'); assert.ok(Math.abs(rp(1, 1, 87, 15).v - 4) < 0.01, 'written at priority 15');
  assert.deepStrictEqual(rpRaw(12, 1, 60), Buffer.concat([E.objId(1, 1, 0), E.enum(85, 1)])); assert.deepStrictEqual(rpRaw(12, 1, 19), Buffer.concat([E.objId(0, 1, 0), E.enum(85, 1)]));
  ok(post('xo-config', { deviceInstance: DEVI, object: 'LP:1', set: { action: 0 } })); obj('LP:1')._last = 0; tick(); assert.strictEqual(rp(12, 1, 85).v, 0, 'direct acting, below set point: clamped to Minimum_Output');
  ok(post('xo-config', { deviceInstance: DEVI, object: 'LP:1', set: { action: 1, sp: 100, maxOut: 60 } })); obj('LP:1')._last = 0; tick(); assert.strictEqual(rp(12, 1, 85).v, 60, 'clamped to Maximum_Output');
  wpOk(12, 1, 108, E.real(25)); assert.strictEqual(rp(12, 1, 108).v, 25); wpOk(12, 1, 49, E.real(0.1)); assert.ok(Math.abs(rp(12, 1, 49).v - 0.1) < 1e-6);
  assert.deepStrictEqual(wp(12, 1, 85, E.real(5)), [2, 40], 'output is read-only unless out of service'); assert.deepStrictEqual(wp(12, 1, 2, E.enum(2)), [2, 37]);
  bad(post('xo-config', { deviceInstance: DEVI, object: 'LP:1', set: { cv: 'nonsense' } }), /needs an object/);
});

// -------------------------------------------------------------------------------------------------- event enrollment
t('event enrollment: out-of-range detection on a referenced object, event parameters, notification to a recipient', () => {
  ok(post('override', { deviceInstance: DEVI, object: 'AI:2', value: 20 }));
  ok(post('xo-config', { deviceInstance: DEVI, object: 'EE:1', set: { ref: 'AI:2', etype: 5, hi: 30, lo: 10, db: 1, td: 0, notify: 0 } }));
  ok(post('nc-config', { deviceInstance: DEVI, instance: 2, recipients: [{ address: '10.0.0.9:47808', confirmed: true }] })); ok(post('alarm-config', { deviceInstance: DEVI, object: 'EE:1', enabled: true, notificationClass: 2 }));
  tick(); assert.strictEqual(rp(9, 1, 36).v, 0); assert.strictEqual(rp(9, 1, 37).v, 5);
  assert.deepStrictEqual(rpRaw(9, 1, 83), Buffer.concat([E.open(5), E.uint(0, 0), E.real(10, 1), E.real(30, 2), E.real(1, 3), E.close(5)]));
  assert.deepStrictEqual(rpRaw(9, 1, 78), Buffer.concat([E.objId(0, 2, 0), E.enum(85, 1)]));
  ok(post('override', { deviceInstance: DEVI, object: 'AI:2', value: 50 })); const o = tick()[0].filter(m => m.ip === '10.0.0.9');
  assert.strictEqual(rp(9, 1, 36).v, 3, 'high-limit'); assert.strictEqual(o.length, 1, 'one notification'); const f = B.parseFrame(o[0].payload), a = B.parseApdu(f.apdu);
  assert.strictEqual(a.type, 0); assert.strictEqual(a.svc, 2); assert.ok(a.data.includes(E.objId(9, 1, 2)), 'event object is the enrollment'); assert.ok(a.data.includes(E.enum(5, 6)), 'event type out-of-range');
  assert.ok(a.data.includes(E.enum(0, 10)) && a.data.includes(E.enum(3, 11)), 'from normal to high-limit');
  ok(post('override', { deviceInstance: DEVI, object: 'AI:2', value: 20 })); tick(); assert.strictEqual(rp(9, 1, 36).v, 0, 'back to normal');
  const gei = req(29, Buffer.alloc(0)); assert.strictEqual(gei.type, 3);
  assert.strictEqual(wp(9, 1, 17, E.uint(3)), null); assert.strictEqual(rp(9, 1, 17).v, 3); assert.deepStrictEqual(wp(9, 1, 37, E.enum(1)), [2, 40]);
});
t('event enrollment: change-of-state on a binary object; a missing referenced object is a fault', () => {
  ok(post('xo-config', { deviceInstance: DEVI, object: 'EE:1', set: { etype: 1, ref: 'BI:1', av: 1 } })); ok(post('override', { deviceInstance: DEVI, object: 'BI:1', value: 0 })); tick(); assert.strictEqual(rp(9, 1, 36).v, 0);
  assert.deepStrictEqual(rpRaw(9, 1, 83), Buffer.concat([E.open(1), E.uint(0, 0), E.open(1), E.enum(1, 1), E.close(1), E.close(1)]));
  ok(post('override', { deviceInstance: DEVI, object: 'BI:1', value: 1 })); tick(); assert.strictEqual(rp(9, 1, 36).v, 2, 'offnormal');
  ok(post('xo-config', { deviceInstance: DEVI, object: 'EE:1', set: { ref: 'AI:99' } })); tick(); assert.strictEqual(rp(9, 1, 111).v[1] & 0x40, 0x40, 'fault flag');
  ok(post('xo-config', { deviceInstance: DEVI, object: 'EE:1', set: { ref: 'AI:2' } })); bad(post('xo-config', { deviceInstance: DEVI, object: 'EE:1', set: { etype: 3 } }), /must be 1 or 5/);
  bad(post('subscribe-nothing', {}), /unknown/);
});

// -------------------------------------------------------------------------------------------------- life safety
t('life safety point and zone: values, modes, silencing and the LifeSafetyOperation service', () => {
  assert.strictEqual(rp(21, 1, 85).v, 0); assert.strictEqual(rp(21, 1, 164).v, 0); assert.strictEqual(rp(21, 1, 160).v, 1); assert.strictEqual(rp(21, 1, 163).v, 0);
  assert.deepStrictEqual(wp(21, 1, 85, E.enum(2)), [2, 40], 'present value only writable out of service');
  ok(post('xo-config', { deviceInstance: DEVI, object: 'LSP:1', set: { oos: true } })); wpOk(21, 1, 85, E.enum(2)); tick(); assert.strictEqual(rp(21, 1, 85).v, 2); assert.strictEqual(rp(21, 1, 164).v, 0, 'tracking value stays while out of service');
  ok(post('xo-config', { deviceInstance: DEVI, object: 'LSP:1', set: { oos: false } })); tick(); assert.strictEqual(rp(21, 1, 164).v, 2, 'tracking value follows');
  assert.deepStrictEqual(wp(21, 1, 160, E.enum(9)), [2, 37], 'mode must be an accepted mode'); wpOk(21, 1, 160, E.enum(2)); assert.strictEqual(rp(21, 1, 160).v, 2);
  assert.strictEqual(rp(21, 1, 175, 0).v, 3); assert.strictEqual(rp(21, 1, 175, 2).v, 1);
  const lso = (request, tgt) => req(27, Buffer.concat([E.uint(1, 0), E.str('test', 1), E.enum(request, 2), tgt ? E.objId(tgt[0], tgt[1], 3) : Buffer.alloc(0)]));
  assert.strictEqual(lso(1, [21, 1]).type, 2); assert.strictEqual(rp(21, 1, 163).v, 3, 'silenced'); assert.strictEqual(lso(7, [21, 1]).type, 2); assert.strictEqual(rp(21, 1, 163).v, 0);
  lso(2, [21, 1]); assert.strictEqual(rp(21, 1, 163).v, 1, 'audible silenced'); lso(4);
  assert.strictEqual(rp(21, 1, 85).v, 0, 'reset with no object resets every point'); assert.strictEqual(rp(21, 1, 163).v, 0);
  assert.strictEqual(req(27, Buffer.concat([E.uint(1, 0), E.str('x', 1), E.enum(1, 2), E.objId(0, 1, 3)])).type, 5, 'not a life safety object');
  ok(post('xo-config', { deviceInstance: DEVI, object: 'LSZ:1', set: { members: ['LSP:1', 'LSP:2'] } })); assert.strictEqual(rp(22, 1, 165, 0).v, 2); assert.deepStrictEqual(rpRaw(22, 1, 165, 1), E.objId(21, 1, 1));
  bad(post('xo-config', { deviceInstance: DEVI, object: 'LSZ:1', set: { members: 'LSP:1' } }), /array/); bad(post('xo-config', { deviceInstance: DEVI, object: 'LSP:1', set: { members: [] } }), /cannot be set/);
});

// -------------------------------------------------------------------------------------------------- accumulator
t('accumulator: counts pulses, wraps at Max_Pres_Value, scale and prescale encodings', () => {
  assert.strictEqual(rp(23, 1, 85).v, 0); assert.deepStrictEqual(rpRaw(23, 1, 187), E.real(1, 0)); assert.strictEqual(rp(23, 1, 117).v, 95); assert.strictEqual(rp(23, 1, 65).v, 65535);
  ok(post('xo-config', { deviceInstance: DEVI, object: 'ACC:1', set: { rate: 120, units: 19 } })); tickWith(2000); assert.strictEqual(rp(23, 1, 85).v, 4); assert.strictEqual(rp(23, 1, 186).v, 120); assert.strictEqual(rp(23, 1, 117).v, 19);
  ok(post('xo-config', { deviceInstance: DEVI, object: 'ACC:1', set: { max: 9, value: 8 } })); tickWith(2000); assert.strictEqual(rp(23, 1, 85).v, 2, '(8 + 4) wraps at 9'); assert.strictEqual(rp(23, 1, 190).v, 8, 'Value_Before_Change');
  ok(post('xo-config', { deviceInstance: DEVI, object: 'ACC:1', set: { scale: { type: 'integer', value: -3 }, prescale: { multiplier: 5, moduloDivide: 100 } } }));
  assert.deepStrictEqual(rpRaw(23, 1, 187), E.int(-3, 1)); assert.deepStrictEqual(rpRaw(23, 1, 185), Buffer.concat([E.uint(5, 0), E.uint(100, 1)]));
  assert.deepStrictEqual(wp(23, 1, 85, E.uint(5)), [2, 40]); ok(post('xo-config', { deviceInstance: DEVI, object: 'ACC:1', set: { oos: true, rate: 0 } })); wpOk(23, 1, 85, E.uint(7)); assert.strictEqual(rp(23, 1, 85).v, 7);
  assert.deepStrictEqual(wp(23, 1, 85, E.uint(10)), [2, 37], 'above Max_Pres_Value');
});

// -------------------------------------------------------------------------------------------------- access point
t('access point: access events, credential, doors and authorization mode', () => {
  assert.strictEqual(rp(33, 1, 260).v, 1); assert.strictEqual(rp(33, 1, 247).v, 0); assert.strictEqual(rp(33, 1, 322).v, 0); assert.strictEqual(rp(33, 1, 88).v, 15);
  ok(post('xo-config', { deviceInstance: DEVI, object: 'AP:1', set: { accessEvent: 1, credential: '32:7', doors: ['AD:1'] } }));
  assert.strictEqual(rp(33, 1, 247).v, 1); assert.strictEqual(rp(33, 1, 322).v, 1); assert.deepStrictEqual(rpRaw(33, 1, 249), E.objId(32, 7, 1)); assert.deepStrictEqual(rpRaw(33, 1, 246, 1), E.objId(30, 1, 1));
  const ts = rpRaw(33, 1, 250); assert.strictEqual(ts[0], E.open(2)[0]); assert.strictEqual(ts[ts.length - 1], E.close(2)[0]);
  ok(post('xo-config', { deviceInstance: DEVI, object: 'AP:1', set: { accessEvent: 129 } })); assert.strictEqual(rp(33, 1, 322).v, 2, 'tag increases');
  wpOk(33, 1, 261, E.enum(2)); assert.strictEqual(rp(33, 1, 261).v, 2); assert.deepStrictEqual(wp(33, 1, 261, E.enum(9)), [2, 37]); assert.deepStrictEqual(wp(33, 1, 247, E.enum(2)), [2, 40]);
  bad(post('xo-config', { deviceInstance: DEVI, object: 'AP:1', set: { credential: 'abc' } }), /objectType:instance/);
});

// -------------------------------------------------------------------------------------------------- COV
t('COV works on the new objects; event enrollment cannot be subscribed to', () => {
  const sub = (ty, i) => req(5, Buffer.concat([E.uint(9, 0), E.objId(ty, i, 1), E.bool(false, 2), E.uint(300, 3)]));
  assert.strictEqual(sub(21, 1).type, 2); assert.strictEqual(sub(12, 1).type, 2); assert.strictEqual(sub(9, 1).type, 5);
  const res = run({ req: { method: 'POST', params: { cmd: 'xo-config' }, query: {} }, res: {}, payload: { deviceInstance: DEVI, object: 'LSP:1', set: { value: 3 } } }); assert.strictEqual(res[1][0].statusCode, 200); const out = res[0].concat(tick()[0]); assert.ok(out.some(m => { const a = B.parseApdu(B.parseFrame(m.payload).apdu); return a.type === 1 && a.svc === 2; }), 'unconfirmed COV notification');
  assert.ok(store.S.subs.length >= 2);
});

// -------------------------------------------------------------------------------------------------- persistence and restart
function saved() { store.S.tickN = 29; store.S.dirty = true; const o = tick(); assert.strictEqual(o[2].length, 1); return JSON.parse(o[2][0].payload); }
t('state file keeps the new objects and their settings; they load into a fresh simulator', () => {
  const st = saved(), d = st.devices.find(x => x.inst === DEVI), cal = d.objs.find(o => o.t === 'CAL'), lp = d.objs.find(o => o.t === 'LP');
  for (const k of Object.keys(TYPES)) assert.ok(d.objs.some(o => o.t === k), k + ' not saved');
  assert.strictEqual(lp.sp, 25); assert.ok(!JSON.stringify(st).includes('"_'), 'runtime fields are not saved'); assert.ok(cal.entries.length === 0);
  const e2 = newEngine(); e2.run({ topic: 'load', payload: JSON.stringify(st) });
  const o2 = e2.store.S.devices.find(x => x.inst === DEVI); for (const k of Object.keys(TYPES)) assert.ok(o2._idx[k + ':1'], k); assert.strictEqual(o2._idx['LP:1'].sp, 25); assert.strictEqual(o2._idx['ACC:1'].scale.k, 'int');
  assert.deepStrictEqual(e2.warns, []);
  const old = JSON.parse(JSON.stringify(st)); old.devices.forEach(x => { x.objs = x.objs.filter(o => !TYPES[o.t]); });
  const e3 = newEngine(); e3.run({ topic: 'load', payload: JSON.stringify(old) }); assert.strictEqual(e3.store.S.devices.find(x => x.inst === DEVI).objs.length, old.devices.find(x => x.inst === DEVI).objs.length, 'older state files load unchanged');
});
t('restart: COV subscriptions are dropped, devices and objects are rebuilt from the saved form, the state is written', () => {
  assert.ok(store.S.subs.length >= 2); store.S.fdt.push({ ip: '10.0.0.77', port: PORT, ttl: 60, expires: Date.now() + 60000 });
  const before = JSON.stringify(store.S.devices.map(d => [d.inst, d.mac, d.objs.length])); const r = ok(post('restart', {}));
  assert.strictEqual(r.devices, 3); assert.strictEqual(store.S.subs.length, 0); assert.strictEqual(JSON.stringify(store.S.devices.map(d => [d.inst, d.mac, d.objs.length])), before);
  assert.strictEqual(store.S.fdt.length, 1, 'foreign device registrations are kept'); assert.strictEqual(rp(12, 1, 108).v, 25); assert.ok(obj('AD:1')); assert.ok(store.S.log.some(e => e.svc === 'Restart'));
  assert.strictEqual(rp(8, DEVI, 77).t, 'string');
});

// -------------------------------------------------------------------------------------------------- EDE import
const sampleDir = path.join(__dirname, '..', 'tools', 'sample');
const files = () => ['site_ede.csv', 'site_edeStateTexts.csv', 'site_edeUnitTexts.csv'].map(f => ({ name: f, text: fs.readFileSync(path.join(sampleDir, f), 'latin1') }));
t('EDE import: preview changes nothing; replace builds exactly the devices of the EDE file and restarts', () => {
  const before = JSON.stringify(store.S.devices.map(d => [d.inst, d.objs.length]));
  const p = ok(post('ede-import', { files: files(), mode: 'replace', dryRun: true })); assert.strictEqual(p.dryRun, true); assert.strictEqual(p.restarted, false);
  assert.deepStrictEqual(p.devices.map(d => [d.inst, d.action]), [[1001, 'new'], [1002, 'new'], [1003, 'new']]); assert.strictEqual(JSON.stringify(store.S.devices.map(d => [d.inst, d.objs.length])), before);
  const r = ok(post('ede-import', { files: files(), mode: 'replace' })); assert.strictEqual(r.restarted, true); assert.deepStrictEqual(r.warnings, []);
  assert.deepStrictEqual(store.S.devices.map(d => [d.inst, d.objs.length]), [[1001, 346], [1002, 62], [1003, 24]]); assert.deepStrictEqual(store.S.devices.map(d => d.mac), [1, 2, 3]);
  assert.strictEqual(rp(0, 3, 117).v, 29, 'EDE units'); assert.ok(!obj('CAL:1'), 'old objects are gone');
  const d = store.S.devices[0]; assert.strictEqual(d._idx['BI:1'].activeText, 'Running'); assert.strictEqual(d.name, 'AHU-1 Simulator');
});
t('EDE import: update keeps live values, simulation and alarm settings; changes names; add mode only adds new devices', () => {
  const d1 = store.S.devices.find(d => d.inst === 1001); ok(post('override', { deviceInstance: 1001, object: 'AI:5', value: 42 })); ok(post('alarm-config', { deviceInstance: 1001, object: 'AI:5', enabled: true, highLimit: 77 })); ok(post('nc-config', { deviceInstance: 1001, instance: 1, recipients: [{ address: '10.0.0.9:47808' }] }));
  const f = files(); f[0].text = f[0].text.replace('Dev1001Obj0Ins5,', 'Dev1001Obj0Ins5,').replace(/(Dev1001Obj0Ins3,1001,)([^,]*)/, '$1Renamed_AI3');
  const p = ok(post('ede-import', { files: f, mode: 'update', dryRun: true })); const e1 = p.devices.find(d => d.inst === 1001); assert.ok(e1.updated >= 1, JSON.stringify(e1)); assert.strictEqual(e1.removed, 0);
  ok(post('ede-import', { files: f, mode: 'update' })); const d = store.S.devices.find(x => x.inst === 1001);
  assert.strictEqual(d._idx['AI:3'].name, 'Renamed_AI3'); assert.strictEqual(d._idx['AI:5'].value, 42, 'value survives an update'); assert.strictEqual(d._idx['AI:5'].hi, 77, 'alarm limits survive when the EDE has none'); assert.strictEqual(d._idx['AI:5'].evEn[0], true);
  assert.strictEqual(d._idx['NC:1'].rcpt.length, 1, 'notification class recipients survive'); assert.strictEqual(d.dbRev > 1, true);
  const p2 = ok(post('ede-import', { files: f, mode: 'update', dryRun: true })); assert.ok(p2.devices.every(x => x.updated === 0 && x.added === 0), 'a second update changes nothing: ' + JSON.stringify(p2.devices));
  // add mode: a new device plus one that exists
  const more = [{ name: 'more.csv', text: '# keyname,device obj.-instance,object-name,object-type,object-instance,description,present-value-default,min-present-value,max-present-value,settable,supports COV,hi-limit,low-limit,state-text-reference,unit-code,vendor-specific-address\r\n' +
    ['d,2001,Plant Room,8,2001', 'a,2001,Boiler Temp,0,1,,65,,,,,,,,62', 'b,1001,Ignored,8,1001', 'c,2001,Winter,6,1', 'e,2001,Alarm Rule,9,1', 'l,2001,Boiler Loop,12,1,,,0,100,,,,,,98', 'p,2001,Smoke,21,1', 'z,2001,Zone A,22,1', 'q,2001,Meter,23,1,,1200,,,,,,,,19', 'g,2001,Door 1,30,1', 'h,2001,Reader 1,33,1', 'x,2001,Unsupported,10,1', 'y,2001,Group,11,1'].map(r => r + ',,,,,,,,,,,,,,,,'.slice(0, 16 - r.split(',').length + 1 > 0 ? 16 - r.split(',').length + 1 : 0)).join('\r\n') + '\r\n' }];
  const a = ok(post('ede-import', { files: more, mode: 'add' })); assert.deepStrictEqual(a.devices.map(x => [x.inst, x.action]).sort((p, q) => p[0] - q[0]), [[1001, 'skipped (already exists)'], [2001, 'new']]);
  assert.ok(a.warnings.some(w => /type 10/.test(w)), a.warnings.join('|')); assert.strictEqual(store.S.devices.find(x => x.inst === 2001)._idx['GRP:1'] !== undefined, a.warnings.every(w => !/type 11/.test(w)));
  assert.strictEqual(store.S.devices.find(x => x.inst === 1001).name, 'AHU-1 Simulator'); const nd = store.S.devices.find(x => x.inst === 2001); assert.ok(nd.mac >= 4 && nd.mac <= 254, 'free MAC ' + nd.mac);
  assert.deepStrictEqual(['CAL', 'EE', 'LP', 'LSP', 'LSZ', 'ACC', 'AD', 'AP'].map(k => nd._idx[k + ':1'].name), ['Winter', 'Alarm Rule', 'Boiler Loop', 'Smoke', 'Zone A', 'Meter', 'Door 1', 'Reader 1']);
  assert.strictEqual(nd._idx['LP:1'].units, 98); assert.strictEqual(nd._idx['LP:1'].minOut, 0); assert.strictEqual(nd._idx['LP:1'].maxOut, 100); assert.strictEqual(nd._idx['ACC:1'].value, 1200); assert.strictEqual(nd._idx['ACC:1'].units, 19);
  const r2 = (tt, i, pid) => { const [m] = udp(to(B.apdu.confirmedReq(nextInv(), 12, rpB(tt, i, pid)), nd.mac)); return new B.Reader(valueBytes(B.parseApdu(B.parseFrame(m.payload).apdu))).app(); };
  assert.strictEqual(r2(23, 1, 85).v, 1200); assert.strictEqual(r2(30, 1, 77).v, 'Door 1');
});
t('EDE import: update with removeMissing deletes objects that are not in the EDE, but never notification classes, schedules or trend logs', () => {
  const f = files(); f[0].text = f[0].text.split(/\r?\n/).filter(l => !/^Dev1001Obj2Ins(9[0-9]|100),/.test(l) && !/^Dev1001Obj3Ins50,/.test(l)).join('\r\n');
  const d = store.S.devices.find(x => x.inst === 1001); const nb = d.objs.length; d.objs.push(Object.assign({}, d._idx['AV:1'], { i: 500, name: 'Extra' })); d._idx['AV:500'] = d.objs[d.objs.length - 1];
  const p = ok(post('ede-import', { files: f, mode: 'update', removeMissing: true })); const e1 = p.devices.find(x => x.inst === 1001); assert.ok(e1.removed >= 1, JSON.stringify(e1));
  assert.ok(!store.S.devices.find(x => x.inst === 1001)._idx['AV:500']); assert.ok(store.S.devices.find(x => x.inst === 1001)._idx['NC:1'] && store.S.devices.find(x => x.inst === 1001)._idx['TL:1']); assert.ok(nb > 0);
});
t('EDE import: bad requests are refused cleanly; clearing the device list leaves an empty simulator that stays empty after a restart and a reload', () => {
  bad(post('ede-import', { files: [], mode: 'update' }), /no files/); bad(post('ede-import', { files: files(), mode: 'sideways' }), /mode must be/); bad(post('ede-import', { files: [{ name: 'x.csv', text: '# nothing here\r\n' }], mode: 'replace' }), /no devices/);
  assert.ok(store.S.devices.length > 0); ok(post('clear-devices', {})); assert.strictEqual(store.S.devices.length, 0); assert.strictEqual(get('state').devices.length, 0);
  const st = saved(); assert.deepStrictEqual(st.devices, []); const e = newEngine(); e.run({ topic: 'load', payload: JSON.stringify(st) }); assert.strictEqual(e.store.S.devices.length, 0, 'an empty device list is not replaced by the defaults');
  ok(post('ede-import', { files: files(), mode: 'add' })); assert.strictEqual(store.S.devices.length, 3);
});

console.log(n + ' checks passed');
