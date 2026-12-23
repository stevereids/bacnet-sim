'use strict';
// End-to-end test of the value objects, Structured View, Network Port, Trend Log Multiple and Event Log over real UDP and HTTP.
//   node test/objects.test.js                       tests src/main.js
//   ENTRY=dist/bacnet-sim.js node test/objects.test.js   tests the bundle
const assert = require('assert'), cp = require('child_process'), dgram = require('dgram'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const B = require('../src/bacnet-codec.js'), E = B.enc, OT = B.OT;
const entry = path.resolve(__dirname, '..', process.env.ENTRY || 'src/main.js');
const UDP = 47941, HTTP = 18941, NET = 1000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bacsim-obj-'));
const cfgFile = path.join(dir, 'bacnet-sim.json');
fs.writeFileSync(cfgFile, JSON.stringify({ udpPort: UDP, httpPort: HTTP, network: NET, bindAddress: '127.0.0.1' }));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let n = 0; const ok = m => { n++; console.log('ok -', m); };

function start() {
  const isExe = entry.endsWith('.exe') || !entry.endsWith('.js');
  const child = cp.spawn(isExe ? entry : process.execPath, (isExe ? [] : [entry]).concat(['--config', cfgFile]), { cwd: dir });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d); child.output = () => out;
  return new Promise((res, rej) => {
    const t = setInterval(() => { if (/\bready\b/.test(out)) { clearInterval(t); res(child); } if (child.exitCode !== null) { clearInterval(t); rej(new Error('exited early:\n' + out)); } }, 50);
    setTimeout(() => { clearInterval(t); rej(new Error('startup timeout:\n' + out)); }, 8000);
  });
}
const stop = c => new Promise(res => { if (c.exitCode !== null) return res(c.exitCode); c.once('exit', code => res(code)); c.kill('SIGINT'); });
function web(method, p, body) {
  return new Promise((res, rej) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port: HTTP, path: '/bacnet-sim/api/' + p, method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, rs => {
      let t = ''; rs.on('data', d => t += d); rs.on('end', () => { let j = null; try { j = JSON.parse(t); } catch (e) { } res({ status: rs.statusCode, text: t, json: j }); });
    });
    r.on('error', rej); if (data) r.write(data); r.end();
  });
}
function client() {
  const s = dgram.createSocket('udp4'), got = [];
  s.on('message', (b, r) => got.push({ b, r }));
  return new Promise(res => s.bind(0, '127.0.0.1', () => res({ s, got, port: s.address().port,
    send: buf => s.send(buf, UDP, '127.0.0.1'),
    wait: async (pred, ms = 3000) => { const t0 = Date.now(); for (;;) { const i = got.findIndex(pred); if (i >= 0) return got.splice(i, 1)[0]; if (Date.now() - t0 > ms) throw new Error('timeout waiting for datagram'); await sleep(20); } } })));
}
const parse = m => { const f = B.parseFrame(m.b); return { f, a: f.apdu ? B.parseApdu(f.apdu) : null }; };
const to = (mac, apdu) => B.frame(apdu, { dnet: NET, dadr: Buffer.from([mac]), hop: 255, expectReply: true });

(async () => {
  let srv = await start(), c;
  let inv = 0;
  const req = async (svc, data) => { const i = ++inv & 255; c.send(to(1, B.apdu.confirmedReq(i, svc, data))); return parse(await c.wait(m => { const p = parse(m); return p.a && p.a.invoke === i && p.a.type >= 2; })).a; };
  const rpData = (t, i, pid, idx) => Buffer.concat([E.objId(t === 'DEV' ? 8 : OT[t], i, 0), E.enum(pid, 1), idx !== undefined ? E.uint(idx, 2) : Buffer.alloc(0)]);
  const rpv = async (t, i, pid, idx) => {                      // ReadProperty -> the raw value between [3] open and close, or an error
    const a = await req(12, rpData(t, i, pid, idx)); if (a.type !== 3) return { err: a };
    const d = a.data, s = d.indexOf(0x3E); return { raw: d.slice(s + 1, d.length - 1) };
  };
  const vals = raw => { const r = new B.Reader(raw), out = []; while (!r.eof()) out.push(r.app()); return out; };
  const wp = (t, i, pid, valBuf, prio, idx) => req(15, Buffer.concat([E.objId(OT[t], i, 0), E.enum(pid, 1), idx !== undefined ? E.uint(idx, 2) : Buffer.alloc(0), E.open(3), valBuf, E.close(3), prio ? E.uint(prio, 4) : Buffer.alloc(0)]));
  const errOf = a => { assert.strictEqual(a.type, 5, 'expected an Error PDU, got type ' + a.type); const r = new B.Reader(a.data); return [r.app().v, r.app().v]; };
  try {
    c = await client();

    // --- the Network Port every device now has, Property_List, object types supported
    let x = await rpv('DEV', 1001, 76, 0); const nObj = vals(x.raw)[0].v; x = await rpv('DEV', 1001, 76, nObj);   // Object_List is long: read by index
    const list = []; for (let i = nObj; i > nObj - 4; i--) { x = await rpv('DEV', 1001, 76, i); const v = vals(x.raw)[0].v; list.push((B.OTN[v.type] || v.type) + ':' + v.inst); }
    assert.ok(list.includes('NP:1'), 'object list: ' + list.join(' '));
    x = await rpv('DEV', 1001, 96); const ots = vals(x.raw)[0].v; const bit = k => !!(ots[1 + (k >> 3)] & (0x80 >> (k & 7)));
    for (const k of [25, 27, 29, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 56]) assert.ok(bit(k), 'object type ' + k + ' supported');
    x = await rpv('AI', 1, 371); const pl = vals(x.raw).map(v => v.v); assert.ok(pl.includes(85) && pl.includes(111) && !pl.includes(75) && !pl.includes(371), 'AI Property_List ' + pl);
    x = await rpv('NP', 1, 427); assert.strictEqual(vals(x.raw)[0].v, 7); x = await rpv('NP', 1, 425); assert.strictEqual(vals(x.raw)[0].v, NET);
    x = await rpv('NP', 1, 423); assert.deepStrictEqual([...vals(x.raw)[0].v], [1]);
    x = await rpv('TL', 1, 173); assert.strictEqual(vals(x.raw)[0].t, 'unsigned');
    ok('every device has NP:1 (virtual, network ' + NET + ', MAC 01); Property_List; the new object types are listed as supported; TL Last_Notify_Record (173)');

    // --- value objects: create one of each, read Present_Value with the right datatype
    const kinds = { BSV: 'bitstring', CSV: 'string', DPV: 'date', DV: 'date', DTPV: 'date', DTV: 'date', IV: 'signed', LAV: 'double', OSV: 'octets', PIV: 'unsigned', TPV: 'time', TV: 'time' };
    const tk = { BSV: 'bitStringValue', CSV: 'characterStringValue', DPV: 'datePatternValue', DV: 'dateValue', DTPV: 'dateTimePatternValue', DTV: 'dateTimeValue', IV: 'integerValue', LAV: 'largeAnalogValue', OSV: 'octetStringValue', PIV: 'positiveIntegerValue', TPV: 'timePatternValue', TV: 'timeValue' };
    for (const t of Object.keys(kinds)) {
      const r = await web('POST', 'object-add', { deviceInstance: 1001, type: tk[t] }); assert.strictEqual(r.json.object, t + ':1', r.text);
      x = await rpv(t, 1, 85); const v = vals(x.raw); assert.strictEqual(v[0].t, kinds[t], t + ' PV type'); if (t === 'DTV' || t === 'DTPV') assert.strictEqual(v[1].t, 'time');
      x = await rpv(t, 1, 87); assert.strictEqual(vals(x.raw).length, 16, t + ' priority array'); x = await rpv(t, 1, 79); assert.strictEqual(vals(x.raw)[0].v, OT[t]);
    }
    ok('12 value object types created; Present_Value has the right datatype, 16-level priority array, Object_Type');

    // --- commanding over BACnet
    let a = await wp('CSV', 1, 85, E.str('Occupied'), 8); assert.strictEqual(a.type, 2, 'CSV write');
    x = await rpv('CSV', 1, 85); assert.strictEqual(vals(x.raw)[0].v, 'Occupied'); x = await rpv('CSV', 1, 431); assert.strictEqual(vals(x.raw)[0].v, 8);
    a = await wp('CSV', 1, 85, E.null(), 8); assert.strictEqual(a.type, 2); x = await rpv('CSV', 1, 431); assert.strictEqual(vals(x.raw)[0].t, 'null');
    assert.deepStrictEqual(errOf(await wp('CSV', 1, 85, E.real(1), 8)), [2, 9], 'wrong datatype -> invalid-data-type');
    a = await wp('IV', 1, 85, E.int(-42), 10); assert.strictEqual(a.type, 2); x = await rpv('IV', 1, 85); assert.strictEqual(vals(x.raw)[0].v, -42);
    a = await wp('PIV', 1, 85, E.uint(4000000000)); assert.strictEqual(a.type, 2); x = await rpv('PIV', 1, 85); assert.strictEqual(vals(x.raw)[0].v, 4000000000);
    a = await wp('LAV', 1, 85, E.double(1.5e12)); assert.strictEqual(a.type, 2); x = await rpv('LAV', 1, 85); assert.strictEqual(vals(x.raw)[0].v, 1.5e12);
    a = await wp('DTV', 1, 85, Buffer.concat([E.dateRaw([126, 12, 25, 5]), E.timeRaw([7, 30, 0, 0])])); assert.strictEqual(a.type, 2);
    x = await rpv('DTV', 1, 85); assert.deepStrictEqual(vals(x.raw).map(v => [...v.v]), [[126, 12, 25, 5], [7, 30, 0, 0]]);
    assert.deepStrictEqual(errOf(await wp('DV', 1, 85, E.dateRaw([255, 12, 25, 255]))), [2, 37], 'wildcard in a Date Value -> value-out-of-range');
    a = await wp('DPV', 1, 85, E.dateRaw([255, 12, 25, 255])); assert.strictEqual(a.type, 2, 'wildcard in a Date Pattern Value');
    a = await wp('BSV', 1, 85, E.bits([true, false, true])); assert.strictEqual(a.type, 2); x = await rpv('BSV', 1, 85); assert.deepStrictEqual([...vals(x.raw)[0].v], [5, 0xA0]);
    a = await wp('OSV', 1, 104, E.octets(Buffer.from('0a1b', 'hex'))); assert.strictEqual(a.type, 2); x = await rpv('OSV', 1, 85); assert.strictEqual(vals(x.raw)[0].v.toString('hex'), '0a1b');
    ok('WriteProperty with priority and relinquish (CSV), integer, positive integer, double, date-time; wrong datatype and wildcards in non-pattern objects refused');

    // --- the API in plain text
    let r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'DTV:1', set: { value: '2027-01-02 08:15' } }); assert.strictEqual(r.status, 200, r.text);
    r = await web('GET', 'xo?device=1001&object=DTV:1'); assert.strictEqual(r.json.fields.presentValue, '2027-01-02 08:15:00'); assert.strictEqual(r.json.fields.activePriority, 8);
    r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'TPV:1', set: { relinquishDefault: '*:30' } }); assert.strictEqual(r.status, 200, r.text);
    x = await rpv('TPV', 1, 85); assert.deepStrictEqual([...vals(x.raw)[0].v], [255, 30, 0, 0]);
    r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'TV:1', set: { value: '*:30' } }); assert.strictEqual(r.status, 400); assert.ok(/full time/.test(r.json.error), r.text);
    r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'IV:1', set: { units: 98, covInc: 2 } }); assert.strictEqual(r.status, 200);
    r = await web('GET', 'objects?device=1001'); assert.strictEqual(r.json.find(o => o.k === 'DTV:1').value, '2027-01-02 08:15:00');
    ok('API: values as text ("2027-01-02 08:15", "*:30"), units and COV increment; wildcards refused in a Time Value');

    // --- COV on a CharacterString Value
    a = await req(5, Buffer.concat([E.uint(9, 0), E.objId(OT.CSV, 1, 1), E.bool(false, 2), E.uint(300, 3)])); assert.strictEqual(a.type, 2);
    let cov = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.type === 1 && p.a.svc === 2; }));
    await web('POST', 'xo-config', { deviceInstance: 1001, object: 'CSV:1', set: { value: 'Night mode' } });
    cov = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.type === 1 && p.a.svc === 2 && p.a.data.includes('Night mode'); }));
    ok('SubscribeCOV on CSV:1: initial notification, then one with the new text');

    // --- Structured View
    r = await web('POST', 'sv-build', { deviceInstance: 1001 }); assert.strictEqual(r.status, 200, r.text); assert.strictEqual(r.json.created[0], 'SV:1');
    x = await rpv('SV', 1, 208); assert.strictEqual(vals(x.raw)[0].v, 3);
    x = await rpv('SV', 1, 211); let rd = new B.Reader(x.raw), t0 = rd.tag(); assert.ok(t0.ctx && t0.num === 1); assert.strictEqual(rd.objid(t0).type, OT.SV);
    x = await rpv('SV', 2, 211, 0); assert.ok(vals(x.raw)[0].v >= 5, 'analog inputs collection');
    a = await wp('SV', 2, 211, Buffer.concat([E.objId(OT.AI, 1, 1), E.objId(8, 1002, 0), E.objId(OT.AV, 1, 1)])); assert.strictEqual(a.type, 2);
    r = await web('GET', 'xo?device=1001&object=SV:2'); assert.deepStrictEqual(r.json.fields.subordinates.map(s => s.object), ['AI:1', '1002/AV:1']);
    x = await rpv('SV', 2, 211); assert.ok(x.raw.includes(E.objId(8, 1002, 0)));
    assert.strictEqual((await web('POST', 'sv-build', { deviceInstance: 1001 })).status, 400);
    ok('Structured View: sv-build makes a device view with collections; Subordinate_List read (with array index) and written over BACnet, including another device\'s object');

    // --- Network Port presented as a BACnet/IP port
    r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'NP:1', set: { networkType: 'ipv4', ipAddress: '10.20.30.40', subnetMask: '255.255.255.0', gateway: '10.20.30.1', udpPort: 47808 } }); assert.strictEqual(r.status, 200, r.text);
    x = await rpv('NP', 1, 400); assert.deepStrictEqual([...vals(x.raw)[0].v], [10, 20, 30, 40]); x = await rpv('NP', 1, 423); assert.strictEqual(vals(x.raw)[0].v.toString('hex'), '0a141e28bac0');
    x = await rpv('NP', 1, 371); assert.ok(vals(x.raw).map(v => v.v).includes(412));
    a = await req(14, Buffer.concat([E.objId(OT.NP, 1, 0), E.open(1), E.enum(8, 0), E.close(1)])); assert.strictEqual(a.type, 3); assert.ok(!a.data.includes(Buffer.from([0x5E])), 'RPM ALL without errors');
    ok('Network Port as IPv4: IP address, MAC = IP + port, Property_List and ReadPropertyMultiple(ALL)');

    // --- Trend Log Multiple: three points, 1 s interval, ReadRange
    r = await web('POST', 'object-add', { deviceInstance: 1001, type: 'trendLogMultiple' }); assert.strictEqual(r.json.object, 'TLM:1');
    r = await web('POST', 'trend-config', { deviceInstance: 1001, object: 'TLM:1', sources: ['AI:1', 'BI:1', 'IV:1'], interval: 1 }); assert.strictEqual(r.status, 200, r.text);
    await sleep(2500);
    x = await rpv('TLM', 1, 132); assert.strictEqual((x.raw.toString('hex').match(/0c/g) || []).length >= 3, true);
    a = await req(26, Buffer.concat([E.objId(OT.TLM, 1, 0), E.enum(131, 1)])); assert.strictEqual(a.type, 3);
    rd = new B.Reader(a.data); rd.tag(); rd.raw(4); rd.tag(); rd.raw(1); let tg = rd.tag(); rd.raw(tg.len); tg = rd.tag(); const cnt = rd.uint(tg.len); assert.ok(cnt >= 2, 'records: ' + cnt);
    r = await web('GET', 'trend?device=1001&object=TLM:1&count=1'); const rec = r.json.records[0]; assert.strictEqual(rec.kind, 'multi'); assert.strictEqual(rec.value.length, 3); assert.strictEqual(rec.value[2], -42);
    assert.ok(a.data.includes(Buffer.from([0x1E])) && a.data.includes(E.int(-42, 4)), 'log-data list with the integer value');
    ok('Trend Log Multiple: three points logged every second, ReadRange returns BACnetLogMultipleRecords (' + cnt + ' records)');

    // --- Event Log: an alarm is recorded with its notification
    r = await web('POST', 'object-add', { deviceInstance: 1001, type: 'eventLog' }); assert.strictEqual(r.json.object, 'EL:1');
    await web('POST', 'alarm-config', { deviceInstance: 1001, object: 'AI:5', enabled: true, highLimit: 10, lowLimit: 0, deadband: 1 });
    await web('POST', 'override', { deviceInstance: 1001, object: 'AI:5', value: 50 }); await sleep(1500);
    r = await web('GET', 'trend?device=1001&object=EL:1&count=5'); const ev = r.json.records.find(q => q.kind === 'notif'); assert.ok(ev && /AI:5/.test(ev.value) && /high-limit/.test(ev.value), r.text);
    a = await req(26, Buffer.concat([E.objId(OT.EL, 1, 0), E.enum(131, 1)])); assert.strictEqual(a.type, 3);
    assert.ok(a.data.includes(E.objId(OT.AI, 5, 2)) && a.data.includes(Buffer.from([0x1E])), 'notification inside the log record');
    assert.deepStrictEqual(errOf(await req(12, rpData('EL', 1, 131))), [2, 27], 'Log_Buffer only through ReadRange');
    ok('Event Log: the AI:5 high-limit notification is recorded and returned by ReadRange');

    // --- ReadPropertyMultiple(ALL) on every object of the device: each listed property is readable
    r = await web('GET', 'objects?device=1001');
    for (const o of r.json) {
      const [t, i] = o.k.split(':');
      a = await req(14, Buffer.concat([E.objId(OT[t], Number(i), 0), E.open(1), E.enum(8, 0), E.close(1)]));
      if (a.type === 7) continue;                                                    // too long for one APDU (big logs): not this test's concern
      assert.strictEqual(a.type, 3, o.k + ' RPM ALL type ' + a.type);
      const bad = a.data.indexOf(Buffer.from([0x5E, 0x91, 0x02, 0x91, 0x20])); assert.strictEqual(bad, -1, o.k + ': a property in its list is unknown-property');
      x = await rpv(t, Number(i), 371); assert.ok(!x.err, o.k + ' Property_List');
    }
    ok('ReadPropertyMultiple(ALL) and Property_List on all ' + r.json.length + ' objects: no listed property is missing');

    // --- persistence, and a deleted Network Port stays deleted
    await web('POST', 'object-delete', { deviceInstance: 1002, object: 'NP:1' });
    assert.strictEqual(await stop(srv), 0); srv = await start();
    r = await web('GET', 'xo?device=1001&object=NP:1'); assert.strictEqual(r.json.fields.ipAddress, '10.20.30.40');
    r = await web('GET', 'xo?device=1001&object=SV:2'); assert.strictEqual(r.json.fields.subordinates.length, 2);
    r = await web('GET', 'xo?device=1001&object=IV:1'); assert.strictEqual(r.json.fields.priorityArray[9], -42); assert.strictEqual(r.json.fields.units, 98);
    r = await web('GET', 'objects?device=1002'); assert.ok(!r.json.some(o => o.k === 'NP:1'), 'deleted NP not re-created');
    r = await web('GET', 'objects?device=1001'); assert.ok(r.json.some(o => o.k === 'TLM:1') && r.json.some(o => o.k === 'EL:1'));
    ok('restart keeps value objects, structured views, network port settings, logs; a deleted NP:1 is not re-created');

    // --- device creation with a structured view
    r = await web('POST', 'device', { deviceInstance: 4444, deviceName: 'Plant', objects: { analogInputs: 2, binaryOutputs: 1 }, structuredView: true }); assert.strictEqual(r.status, 200, r.text);
    r = await web('GET', 'xo?device=4444&object=SV:1'); assert.deepStrictEqual(r.json.fields.subordinates.map(s => s.annotation).slice(0, 2), ['Analog inputs', 'Binary outputs']);
    ok('new device with structuredView: true gets its view hierarchy');

    // --- EDE import of the new types (present-value-default as text, units)
    const HDR = '# keyname,device obj.-instance,object-name,object-type,object-instance,description,present-value-default,min-present-value,max-present-value,settable,supports COV,hi-limit,low-limit,state-text-reference,unit-code,vendor-specific-address\r\n';
    const row = (k, ty, i, name, pv, unit) => [k, 5555, name, ty, i, name, pv || '', '', '', '', '', '', '', '', unit || '', ''].join(',');
    const ede = HDR + [row('d', 8, 5555, 'PXC7-Sim'), row('c', 40, 1, 'Mode text', 'Comfort'), row('i', 45, 1, 'Counter', '-3', '98'), row('t', 50, 1, 'Start time', '06:45'),
      row('v', 29, 1, 'Plant view'), row('m', 27, 1, 'Plant log'), row('e', 25, 1, 'Event log'), row('a', 0, 1, 'Temp')].join('\r\n') + '\r\n';
    r = await web('POST', 'ede-import', { files: [{ name: 'pxc.csv', text: ede }], mode: 'add' }); assert.strictEqual(r.status, 200, r.text); assert.deepStrictEqual(r.json.warnings, [], r.text);
    await sleep(1500);
    r = await web('GET', 'xo?device=5555&object=CSV:1'); assert.strictEqual(r.json.fields.presentValue, 'Comfort'); assert.strictEqual(r.json.fields.name, 'Mode text');
    r = await web('GET', 'xo?device=5555&object=IV:1'); assert.strictEqual(r.json.fields.presentValue, -3); assert.strictEqual(r.json.fields.units, 98);
    r = await web('GET', 'xo?device=5555&object=TV:1'); assert.strictEqual(r.json.fields.presentValue, '06:45:00');
    r = await web('GET', 'objects?device=5555'); const ek = r.json.map(o => o.k); for (const k of ['SV:1', 'TLM:1', 'EL:1', 'NP:1']) assert.ok(ek.includes(k), k + ' in ' + ek);
    ok('EDE import (web page) of CharacterString, Integer, Time Value, Structured View, Trend Log Multiple and Event Log, with defaults and units');

    console.log('\nall ' + n + ' object tests passed');
  } catch (e) {
    console.error('\nFAILED:', e.stack || e); console.error('--- program output ---\n' + srv.output().slice(-3000)); process.exitCode = 1;
  } finally {
    if (c) c.s.close(); await stop(srv); fs.rmSync(dir, { recursive: true, force: true });
  }
})();
