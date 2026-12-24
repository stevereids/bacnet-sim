'use strict';
// End-to-end test of the HVAC plant control objects (Staging, Timer, Averaging, Pulse Converter, Load Control, Command, Program,
// Group, Global Group) and of Database_Revision, over real UDP and HTTP.
//   node test/hvac.test.js                         tests src/main.js
//   ENTRY=dist/bacnet-sim.js node test/hvac.test.js   tests the bundle
const assert = require('assert'), cp = require('child_process'), dgram = require('dgram'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const B = require('../src/bacnet-codec.js'), E = B.enc, OT = B.OT;
const entry = path.resolve(__dirname, '..', process.env.ENTRY || 'src/main.js');
const UDP = 47942, HTTP = 18942, NET = 1000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bacsim-hv-'));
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
  const rpv = async (t, i, pid, idx) => { const a = await req(12, rpData(t, i, pid, idx)); if (a.type !== 3) return { err: a }; const d = a.data, s = d.indexOf(0x3E); return { raw: d.slice(s + 1, d.length - 1) }; };
  const vals = raw => { const r = new B.Reader(raw), out = []; while (!r.eof()) out.push(r.app()); return out; };
  const v1 = async (t, i, pid, idx) => { const x = await rpv(t, i, pid, idx); if (x.err) throw new Error('RP ' + t + ':' + i + ' ' + pid + ' -> error ' + JSON.stringify([...x.err.data])); return vals(x.raw)[0].v; };
  const wp = (t, i, pid, valBuf, prio, idx) => req(15, Buffer.concat([E.objId(OT[t], i, 0), E.enum(pid, 1), idx !== undefined ? E.uint(idx, 2) : Buffer.alloc(0), E.open(3), valBuf, E.close(3), prio ? E.uint(prio, 4) : Buffer.alloc(0)]));
  const errOf = a => { assert.strictEqual(a.type, 5, 'expected an Error PDU, got type ' + a.type); const r = new B.Reader(a.data); return [r.app().v, r.app().v]; };
  const okW = async (...a) => { const r = await wp(...a); assert.strictEqual(r.type, 2, 'write ' + a.slice(0, 3).join(' ') + ' -> type ' + r.type + ' ' + (r.data ? [...r.data] : '')); };
  const xo = async (k, set) => { const r = await web('POST', 'xo-config', { deviceInstance: 1001, object: k, set }); assert.strictEqual(r.status, 200, k + ': ' + r.text); return r.json; };
  const xg = async k => (await web('GET', 'xo?device=1001&object=' + k)).json.fields;
  const pa = async (k, p) => (await web('GET', 'objects?device=1001')).json.find(o => o.k === k).value;
  const add = async t => { const r = await web('POST', 'object-add', { deviceInstance: 1001, type: t }); assert.strictEqual(r.status, 200, r.text); return r.json.object; };
  const rpmAll = async (t, i) => { const a = await req(14, Buffer.concat([E.objId(OT[t], i, 0), E.open(1), E.enum(8, 0), E.close(1)])); assert.strictEqual(a.type, 3); assert.strictEqual(a.data.indexOf(Buffer.from([0x5E, 0x91, 0x02, 0x91, 0x20])), -1, t + ':' + i + ' lists a property it cannot read'); };
  try {
    c = await client();

    // --- Database_Revision
    const rev = () => v1('DEV', 1001, 155);
    let r0 = await rev();
    await add('staging'); assert.strictEqual(await rev(), r0 + 1, 'object added');
    await xo('SG:1', { name: 'Boiler_Staging' }); assert.strictEqual(await rev(), r0 + 2, 'object renamed');
    await xo('SG:1', { value: 10 }); assert.strictEqual(await rev(), r0 + 2, 'a value change is not a database change');
    await web('POST', 'object-delete', { deviceInstance: 1001, object: 'SG:1' }); assert.strictEqual(await rev(), r0 + 3, 'object deleted');
    let r = await web('POST', 'db-revision', { deviceInstance: 1001, value: 500 }); assert.strictEqual(r.json.databaseRevision, 500); assert.strictEqual(await rev(), 500);
    r = await web('POST', 'db-revision', { deviceInstance: 1001, increment: true }); assert.strictEqual(await rev(), 501);
    assert.strictEqual((await web('POST', 'db-revision', { deviceInstance: 1001, value: -1 })).status, 400);
    r = await web('GET', 'state'); assert.strictEqual(r.json.devices.find(d => d.inst === 1001).dbRev, 501);
    const revOf = async i => (await web('GET', 'state')).json.devices.find(d => d.inst === i).dbRev;
    const r3 = await revOf(1003);
    await web('POST', 'device-delete', { deviceInstance: 1003 }); await web('POST', 'device', { deviceInstance: 1003, deviceName: 'Again', objects: { analogInputs: 1 } });
    assert.ok(await revOf(1003) > r3, 'a device deleted and created again keeps counting up: ' + r3 + ' -> ' + await revOf(1003));
    ok('Database_Revision: +1 for add, rename, delete (not for value changes); set and +1 by hand; keeps counting when a device is re-created');

    // --- Staging: three stages driving BO:1, BV:1, BV:2
    const sg = await add('staging'); assert.strictEqual(sg, 'SG:1');
    await xo('SG:1', { targets: ['BO:1', 'BV:1', 'BV:2'], priority: 10, stages: [{ limit: 20, deadband: 5, values: '100' }, { limit: 50, deadband: 5, values: '110', name: 'Two boilers' }, { limit: 80, deadband: 5, values: '111' }] });
    await okW('SG', 1, 85, E.real(60), 8); await sleep(1300);
    assert.strictEqual(await v1('SG', 1, 493), 2); let bo = vals((await rpv('BO', 1, 87, 10)).raw)[0].v, bv1 = { v: await v1('BV', 1, 85) }, bv2 = { v: await v1('BV', 2, 85) };
    assert.strictEqual(bo, 1); assert.strictEqual(bv1.v, 1); assert.strictEqual(bv2.v, 0);
    await okW('SG', 1, 85, E.real(47), 8); await sleep(1300); assert.strictEqual(await v1('SG', 1, 493), 2, 'deadband keeps stage 2 at 47');
    await okW('SG', 1, 85, E.real(44), 8); await sleep(1300); assert.strictEqual(await v1('SG', 1, 493), 1);
    assert.strictEqual((await v1('BV', 1, 85)), 0);
    let x = await rpv('SG', 1, 494, 2); const st2 = vals(x.raw); assert.deepStrictEqual([st2[0].t, st2[0].v, st2[1].t, st2[2].v], ['real', 50, 'bitstring', 5]);
    x = await rpv('SG', 1, 495, 2); assert.strictEqual(vals(x.raw)[0].v, 'Two boilers');
    assert.strictEqual((await wp('SG', 1, 85, E.real(150), 8)).type, 5, 'above Max_Pres_Value refused');
    await rpmAll('SG', 1);
    ok('Staging: PV 60 -> stage 2 writes BO:1, BV:1 on and BV:2 off at priority 10; deadband holds stage 2 at 47; 44 -> stage 1; Stages/Stage_Names read; limits checked');

    // --- Timer: run-on of BV:3
    await add('timer'); await xo('TMR:1', { targets: ['BV:3'], priority: 11 });
    await okW('TMR', 1, 85, E.uint(2000)); assert.strictEqual(await v1('TMR', 1, 398), 1); assert.strictEqual(await v1('TMR', 1, 397), true);
    assert.strictEqual((await v1('BV', 3, 85)), 1, 'idle-to-running writes 1');
    await sleep(3200); assert.strictEqual(await v1('TMR', 1, 398), 2, 'expired'); assert.strictEqual(await v1('TMR', 1, 395), 4);
    assert.strictEqual((await v1('BV', 3, 85)), 0, 'running-to-expired writes 0');
    await okW('TMR', 1, 397, E.bool(true)); assert.strictEqual(await v1('TMR', 1, 395), 7); assert.ok(await v1('TMR', 1, 85) > 50000, 'default timeout 60 s');
    await okW('TMR', 1, 397, E.bool(false)); assert.strictEqual(await v1('TMR', 1, 398), 0);
    assert.strictEqual((await wp('TMR', 1, 85, E.uint(10))).type, 5, 'below Min_Pres_Value refused');
    x = await rpv('TMR', 1, 396); assert.strictEqual(x.raw[0] >> 4, 9, 'state change value 1 is an enumerated for a BV');
    await rpmAll('TMR', 1);
    ok('Timer: 2 s run starts BV:3, expiry stops it; Timer_Running starts the default timeout and stops; State_Change_Values; limits checked');

    // --- Averaging of AI:1 over 3 s
    await add('averaging'); await xo('AVG:1', { source: 'AI:1', windowInterval: 3, windowSamples: 3 }); await sleep(4200);
    const avg = await v1('AVG', 1, 125), mn = await v1('AVG', 1, 136), mx = await v1('AVG', 1, 135);
    assert.ok(await v1('AVG', 1, 146) >= 2); assert.ok(mn <= avg + 1e-4 && avg <= mx + 1e-4, mn + ' ' + avg + ' ' + mx);
    await okW('AVG', 1, 124, E.uint(0)); assert.strictEqual(await v1('AVG', 1, 146), 0); assert.ok(isNaN(await v1('AVG', 1, 125)));
    await rpmAll('AVG', 1);
    ok('Averaging: min <= average <= max of AI:1 over a 3 s window; Attempted_Samples = 0 resets');

    // --- Pulse converter on an accumulator
    await add('accumulator'); await web('POST', 'xo-config', { deviceInstance: 1001, object: 'ACC:1', set: { rate: 600 } });
    await add('pulseConverter'); await xo('PC:1', { input: 'ACC:1', scaleFactor: 0.5, units: 19 }); await sleep(2300);
    const cnt = await v1('PC', 1, 177), pv = await v1('PC', 1, 85); assert.ok(cnt >= 10, 'count ' + cnt); assert.ok(Math.abs(pv - cnt * 0.5) < 1e-3, pv + ' vs ' + cnt);
    await okW('PC', 1, 176, E.real(100)); assert.ok(await v1('PC', 1, 85) >= pv + 100); assert.ok(await v1('PC', 1, 178) >= cnt);
    await rpmAll('PC', 1);
    ok('Pulse Converter: counts the accumulator (' + cnt + ' pulses x 0.5); Adjust_Value adds 100 and records Count_Before_Change');

    // --- Load control holding AV:5 at the shed limit
    await add('loadControl'); await xo('LC:1', { target: 'AO:2', fullDutyBaseline: 200, shedDuration: 0 });
    await okW('LC', 1, 218, E.uint(75, 0)); await sleep(1300);
    assert.strictEqual(await v1('LC', 1, 85), 2, 'compliant'); assert.strictEqual(vals((await rpv('AO', 2, 87, 9)).raw)[0].v, 150);
    x = await rpv('LC', 1, 212); assert.deepStrictEqual([...x.raw], [0x09, 75], 'Actual_Shed_Level percent 75');
    await xo('LC:1', { startTime: '2099-01-01 08:00', requestedShedLevel: { amount: 30 } }); await sleep(1200); assert.strictEqual(await v1('LC', 1, 85), 1, 'request pending until the start time');
    await okW('LC', 1, 218, E.uint(100, 0)); await sleep(1200); assert.strictEqual(await v1('LC', 1, 85), 0);
    assert.strictEqual(vals((await rpv('AO', 2, 87, 9)).raw)[0].t, 'null', 'target released');
    await rpmAll('LC', 1);
    ok('Load Control: 75 % shed -> compliant, AO:2 held at 150 (of 200) at priority 9; a future start time is request-pending; 100 % releases');

    // --- Command: two action lists
    await add('command');
    await xo('CMD:1', { actions: [{ text: 'Occupied', commands: [{ object: 'BO:2', value: 1, priority: 12 }, { object: 'AV:6', value: 21.5, priority: 12 }] },
      { text: 'Unoccupied', commands: [{ object: 'BO:2', value: 0, priority: 12, postDelay: 1 }, { object: 'AV:6', value: 16, priority: 12 }] }] });
    await okW('CMD', 1, 85, E.uint(1)); assert.strictEqual(await v1('CMD', 1, 47), false); assert.strictEqual(await v1('CMD', 1, 9), true);
    assert.strictEqual(vals((await rpv('BO', 2, 87, 12)).raw)[0].v, 1); assert.strictEqual((await v1('AV', 6, 85)), 21.5);
    await okW('CMD', 1, 85, E.uint(2)); assert.strictEqual(await v1('CMD', 1, 47), true, 'in process during the post-delay');
    assert.deepStrictEqual(errOf(await wp('CMD', 1, 85, E.uint(1))), [2, 82], 'busy while in process');
    await sleep(2200); assert.strictEqual(await v1('CMD', 1, 47), false); assert.strictEqual((await v1('AV', 6, 85)), 16);
    x = await rpv('CMD', 1, 2, 1); assert.ok(x.raw.includes(E.objId(OT.BO, 2, 1)) && x.raw.includes(E.real(21.5)));
    x = await rpv('CMD', 1, 3, 2); assert.strictEqual(vals(x.raw)[0].v, 'Unoccupied');
    await rpmAll('CMD', 1);
    ok('Command: action 1 writes BO:2 and AV:6; action 2 waits its post-delay (In_Process, busy) then writes; Action and Action_Text read');

    // --- Program with a run target
    await add('program'); await xo('PRG:1', { runTarget: 'BV:4' });
    await okW('PRG', 1, 90, E.enum(2)); assert.strictEqual(await v1('PRG', 1, 92), 2); assert.strictEqual(await v1('PRG', 1, 90), 0, 'Program_Change back to ready');
    await sleep(1200); assert.strictEqual((await v1('BV', 4, 85)), 1);
    await okW('PRG', 1, 90, E.enum(3)); assert.strictEqual(await v1('PRG', 1, 92), 4); await sleep(1200); assert.strictEqual((await v1('BV', 4, 85)), 0);
    assert.strictEqual((await wp('PRG', 1, 90, E.enum(3))).type, 5, 'halt when not running refused');
    await rpmAll('PRG', 1);
    ok('Program: run -> running (BV:4 on), halt -> halted (BV:4 off), Program_Change returns to ready; invalid change refused');

    // --- Group and Global Group
    await add('group'); await xo('GRP:1', { members: [{ object: 'AI:1', properties: ['presentValue', 'objectName'] }, 'AI:2'] });
    x = await rpv('GRP', 1, 85); assert.ok(x.raw.includes(Buffer.from('AHU_SupplyAirTemp')) || x.raw.includes(E.str((await xg('GRP:1')).values[0].values['object-name'])));
    x = await rpv('GRP', 1, 53); assert.ok(x.raw.includes(E.objId(OT.AI, 2, 0)));
    await add('globalGroup'); await xo('GG:1', { members: ['AI:1', { object: '1002/AI:1', name: 'Other device' }, 'AI:999'] });
    x = await rpv('GG', 1, 85, 2); assert.ok(x.raw.includes(E.objId(8, 1002, 3)) && x.raw.includes(Buffer.from([0x4E])), 'remote member value');
    x = await rpv('GG', 1, 85, 3); assert.ok(x.raw.includes(Buffer.from([0x5E])), 'missing member -> access error');
    assert.strictEqual(vals((await rpv('GG', 1, 347)).raw)[0].t, 'bitstring');
    let g = await xg('GG:1'); assert.ok(g.memberStatusFlags.includes('fault'));
    await rpmAll('GRP', 1); await rpmAll('GG', 1);
    ok('Group: ReadAccessResults of its members; Global Group: values from this and another simulated device, an error for a missing member, Member_Status_Flags');

    // --- COV on the staging value, and persistence
    let a = await req(5, Buffer.concat([E.uint(3, 0), E.objId(OT.SG, 1, 1), E.bool(false, 2), E.uint(300, 3)])); assert.strictEqual(a.type, 2);
    await c.wait(m => { const p = parse(m); return p.a && p.a.type === 1 && p.a.svc === 2; });
    await okW('SG', 1, 85, E.real(85), 8); await c.wait(m => { const p = parse(m); return p.a && p.a.type === 1 && p.a.svc === 2 && p.a.data.includes(E.real(85)); });
    const revBefore = await rev();
    assert.strictEqual(await stop(srv), 0); srv = await start();
    assert.strictEqual(await rev(), revBefore, 'a restart does not change Database_Revision');
    assert.deepStrictEqual((await xg('TMR:1')).targets, ['BV:3']); assert.strictEqual((await xg('CMD:1')).actions.length, 2); assert.strictEqual((await xg('GG:1')).members.length, 3);
    assert.strictEqual((await xg('SG:1')).stages[1].name, 'Two boilers');
    ok('COV on Staging; restart keeps every setting and the same Database_Revision');

    console.log('\nall ' + n + ' HVAC object tests passed');
  } catch (e) {
    console.error('\nFAILED:', e.stack || e); console.error('--- program output ---\n' + srv.output().slice(-3000)); process.exitCode = 1;
  } finally {
    if (c) c.s.close(); await stop(srv); fs.rmSync(dir, { recursive: true, force: true });
  }
})();
