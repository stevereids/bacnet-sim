'use strict';
// End-to-end test of CHANGE_OF_LIFE_SAFETY alarm reporting of life safety zones and points over real UDP and HTTP.
//   node test/objects.test.js                       tests src/main.js
//   ENTRY=dist/bacnet-sim.js node test/objects.test.js   tests the bundle
const assert = require('assert'), cp = require('child_process'), dgram = require('dgram'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const B = require('../src/bacnet-codec.js'), E = B.enc, OT = B.OT;
const entry = path.resolve(__dirname, '..', process.env.ENTRY || 'src/main.js');
const UDP = 47943, HTTP = 18943, NET = 1000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bacsim-ls-'));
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
  const rpv = async (t, i, pid) => { const a = await req(12, Buffer.concat([E.objId(OT[t], i, 0), E.enum(pid, 1)])); if (a.type !== 3) return { err: a }; const d = a.data, s = d.indexOf(0x3E); return { raw: d.slice(s + 1, d.length - 1) }; };
  const vals = raw => { const r = new B.Reader(raw), out = []; while (!r.eof()) out.push(r.app()); return out; };
  const has = (buf, bytes) => buf.indexOf(Buffer.from(bytes)) >= 0;
  const event = () => c.wait(m => { const p = parse(m); return p.a && p.a.type === 1 && p.a.svc === 3; }, 4000).then(m => parse(m).a.data);   // UnconfirmedEventNotification
  try {
    c = await client();
    let r = await web('POST', 'object-add', { deviceInstance: 1001, type: 'LSZ', instance: 1203, name: 'LZ_ZONE_1_1/1203' }); assert.strictEqual(r.status, 200, r.text);
    r = await web('POST', 'nc-config', { deviceInstance: 1001, instance: 3, recipients: [{ address: '127.0.0.1:' + c.port, confirmed: false }], ackRequired: [true, true, false] }); assert.strictEqual(r.status, 200, r.text);
    r = await web('POST', 'alarm-config', { deviceInstance: 1001, object: 'LSZ:1203', alarmValues: ['pre-alarm', 'abnormal', 267], lifeSafetyAlarmValues: ['alarm'], faultValues: ['fault'], enabled: true, notificationClass: 3 });
    assert.strictEqual(r.status, 200, r.text); assert.deepStrictEqual(r.json.alarm.alarmValues, [1, 16, 267]); assert.deepStrictEqual(r.json.alarm.lifeSafetyAlarmValues, [2]);
    let x = await rpv('LSZ', 1203, 7); assert.deepStrictEqual(vals(x.raw).map(v => v.v), [1, 16, 267]);
    x = await rpv('LSZ', 1203, 166); assert.deepStrictEqual(vals(x.raw).map(v => v.v), [2]);
    x = await rpv('LSZ', 1203, 17); assert.strictEqual(vals(x.raw)[0].v, 3);
    x = await rpv('LSZ', 1203, 371); const pl = vals(x.raw).map(v => v.v); for (const p of [7, 166, 39, 35, 0, 17, 72, 113, 130]) assert.ok(pl.includes(p), 'Property_List has ' + p);
    ok('LSZ alarm values, life safety alarm values, fault values, notification class and Property_List');

    r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'LSZ:1203', set: { value: 2 } }); assert.strictEqual(r.status, 200, r.text);
    let d = await event();
    assert.ok(has(d, [0x69, 0x08]), 'event type CHANGE_OF_LIFE_SAFETY'); assert.ok(has(d, [0xA9, 0x00]) && has(d, [0xB9, 0x05]), 'normal -> life-safety-alarm');
    assert.ok(has(d, [0x09, 0x02, 0x19, 0x01]), 'new-state alarm (2), new-mode on (1)');
    x = await rpv('LSZ', 1203, 36); assert.strictEqual(vals(x.raw)[0].v, 5);
    x = await rpv('LSZ', 1203, 111); assert.ok(vals(x.raw)[0].v[1] & 0x80, 'in-alarm flag');
    ok('zone value ALARM -> CHANGE_OF_LIFE_SAFETY notification to the recipient, event state life-safety-alarm (5)');

    r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'LSZ:1203', set: { mode: 2 } }); assert.strictEqual(r.status, 200, r.text);
    d = await event(); assert.ok(has(d, [0xA9, 0x05]) && has(d, [0xB9, 0x05]) && has(d, [0x19, 0x02]), 'mode change in alarm: life-safety-alarm -> life-safety-alarm with new mode test (2)');
    ok('mode change while in alarm is reported again with the new mode');

    r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'LSZ:1203', set: { value: 267 } }); d = await event();
    assert.ok(has(d, [0xA9, 0x05]) && has(d, [0xB9, 0x02]) && has(d, [0x0A, 0x01, 0x0B]), 'vendor state 267 is an alarm value: offnormal');
    r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'LSZ:1203', set: { value: 3 } }); d = await event();
    assert.ok(has(d, [0xB9, 0x01]), 'fault value -> fault'); x = await rpv('LSZ', 1203, 103); assert.strictEqual(vals(x.raw)[0].v, 9);
    x = await rpv('LSZ', 1203, 111); assert.ok(vals(x.raw)[0].v[1] & 0x40, 'fault flag');
    r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'LSZ:1203', set: { value: 0 } }); d = await event();
    assert.ok(has(d, [0xA9, 0x01]) && has(d, [0xB9, 0x00]), 'fault -> normal');
    ok('vendor state 267 (alarm value) -> offnormal, FAULT -> fault (reliability multi-state-fault), QUIET -> normal');

    r = await web('GET', 'alarm?device=1001&object=LSZ:1203'); assert.strictEqual(r.json.eventState, 'normal');
    const a = await req(29, Buffer.alloc(0)); assert.strictEqual(a.type, 3);
    assert.ok(a.data.indexOf(Buffer.from(E.objId(OT.LSZ, 1203, 0))) >= 0, 'GetEventInformation lists the zone (unacknowledged transitions)');
    ok('GetEventInformation lists the zone with its unacknowledged transitions');
    // the simulation page's JSON editor: GET settings gives the values in the shape its POST accepts
    r = await web('GET', 'settings?device=1001&object=LSZ:1203'); assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.json.sections.map(x => x.cmd), ['xo-config', 'alarm-config']);
    const al = r.json.sections[1]; assert.deepStrictEqual(al.values.alarmValues, [1, 16, 267]);
    r = await web('POST', al.cmd, Object.assign({}, al.base, { faultValues: [3, 256] })); assert.strictEqual(r.status, 200, r.text);
    r = await web('POST', 'xo-config', { deviceInstance: 1001, object: 'LSZ:1203', set: { mode: 77 } }); assert.strictEqual(r.status, 400); assert.ok(/accepted modes/.test(r.json.error));
    for (const k of ['NC:1', 'TL:1', 'SCH:1']) { r = await web('GET', 'settings?device=1001&object=' + k); assert.strictEqual(r.status, 200, k + ' ' + r.text); const sc = r.json.sections[0]; const b = Object.assign({}, sc.base, sc.wrap ? { [sc.wrap]: { name: sc.values.name } } : { name: sc.values.name }); const w = await web('POST', sc.cmd, b); assert.strictEqual(w.status, 200, k + ' ' + w.text); }
    r = await web('GET', 'settings?device=1001&object=AI:1'); assert.strictEqual(r.status, 400);
    ok('settings API for the JSON editor: life safety zone (settings + alarm reporting), NC, TL and SCH; mode must be an accepted mode');
  } catch (e) { console.error('FAIL', e.stack || e); console.error(srv.output().slice(-3000)); const lg = await web('GET', 'log?limit=30'); console.error((lg.json || []).slice ? JSON.stringify(lg.json).slice(-3000) : lg.text.slice(-3000)); process.exitCode = 1; }
  finally { if (c) c.s.close(); await stop(srv); }
  console.log(process.exitCode ? 'FAILED' : 'all ' + n + ' life safety alarm tests passed');
})();
