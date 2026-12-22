'use strict';
// End-to-end test of the standalone program over real UDP/HTTP sockets.
//   node test/standalone.test.js                       tests src/main.js
//   ENTRY=dist/bacnet-sim.js node test/standalone.test.js   tests the bundle (or ENTRY=dist/bacnet-sim.exe)
const assert = require('assert'), cp = require('child_process'), dgram = require('dgram'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const B = require('../src/bacnet-codec.js'), E = B.enc;
const entry = path.resolve(__dirname, '..', process.env.ENTRY || 'src/main.js');
const UDP = 47931, HTTP = 18931, NET = 1000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bacsim-'));
const cfgFile = path.join(dir, 'bacnet-sim.json');
fs.writeFileSync(cfgFile, JSON.stringify({ udpPort: UDP, httpPort: HTTP, network: NET, bindAddress: '127.0.0.1' }));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let n = 0; const ok = m => { n++; console.log('ok -', m); };

function start(extra = []) {
  const isExe = entry.endsWith('.exe') || !entry.endsWith('.js');
  const child = cp.spawn(isExe ? entry : process.execPath, (isExe ? [] : [entry]).concat(['--config', cfgFile], extra), { cwd: dir });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  child.output = () => out;
  return new Promise((res, rej) => {
    const t = setInterval(() => { if (/ready/.test(out)) { clearInterval(t); res(child); } if (child.exitCode !== null) { clearInterval(t); rej(new Error('exited early:\n' + out)); } }, 50);
    setTimeout(() => { clearInterval(t); rej(new Error('startup timeout:\n' + out)); }, 8000);
  });
}
const stop = c => new Promise(res => { c.once('exit', code => res(code)); c.kill('SIGINT'); });
function web(method, p, body, headers) {
  return new Promise((res, rej) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port: HTTP, path: p, method, headers: Object.assign(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}, headers || {}) }, rs => {
      let t = ''; rs.on('data', d => t += d); rs.on('end', () => { let j = null; try { j = JSON.parse(t); } catch (e) { } res({ status: rs.statusCode, text: t, json: j, headers: rs.headers }); });
    });
    r.on('error', rej); if (data) r.write(data); r.end();
  });
}
// UDP client with its own socket
function client() {
  const s = dgram.createSocket('udp4'), got = [];
  s.on('message', (b, r) => got.push({ b, r }));
  return new Promise(res => s.bind(0, '127.0.0.1', () => res({ s, got, port: s.address().port,
    send: buf => s.send(buf, UDP, '127.0.0.1'),
    wait: async (pred, ms = 3000) => { const t0 = Date.now(); for (;;) { const i = got.findIndex(pred); if (i >= 0) return got.splice(i, 1)[0]; if (Date.now() - t0 > ms) throw new Error('timeout waiting for datagram'); await sleep(20); } } })));
}
const parse = m => { const f = B.parseFrame(m.b); return { f, a: f.apdu ? B.parseApdu(f.apdu) : null }; };
const to = (mac, apdu) => B.frame(apdu, { dnet: NET, dadr: Buffer.from([mac]), hop: 255, expectReply: true });
const rp = (inv, oid, pid) => B.apdu.confirmedReq(inv, 12, Buffer.concat([E.objId(oid[0], oid[1], 0), E.enum(pid, 1)]));

(async () => {
  let srv = await start();
  try {
    assert.ok(/virtual net\s+1000 with 3 devices/i.test(srv.output())); ok('program starts and prints the ready banner');
    assert.ok(/UDP 127\.0\.0\.1:47931/.test(srv.output()));
    const c = await client();

    // --- discovery over real UDP: un-routed Who-Is is answered by all 3 virtual devices, with SNET/SADR
    c.send(B.frame(B.apdu.whoIs(), { bcast: false }));
    const iams = []; for (let i = 0; i < 3; i++) iams.push(parse(await c.wait(m => parse(m).a && parse(m).a.type === 1 && parse(m).a.svc === 0)));
    assert.deepStrictEqual(iams.map(x => x.f.snet), [NET, NET, NET]); assert.deepStrictEqual(iams.map(x => x.f.sadr[0]).sort(), [1, 2, 3]);
    ok('Who-Is -> 3 I-Am, each from virtual network ' + NET);

    // --- ReadProperty routed to device MAC 2
    c.send(to(2, rp(7, [8, 1002], 77)));
    const ack = parse(await c.wait(m => parse(m).a && parse(m).a.type === 3)); assert.strictEqual(ack.f.sadr[0], 2);
    assert.ok(ack.a.data.toString('latin1').includes('VAV-Controller Simulator')); ok('ReadProperty(Device.Object_Name) via DNET/DADR');

    // --- web UI + API
    let r = await web('GET', '/bacnet-sim'); assert.strictEqual(r.status, 200); assert.ok(/BACnet\/IP Simulator/.test(r.text)); ok('web UI served');
    r = await web('GET', '/bacnet-sim/api/state'); assert.strictEqual(r.json.network, NET); assert.strictEqual(r.json.devices.length, 3); assert.strictEqual(r.json.port, UDP);
    assert.ok(!/_idx/.test((await web('GET', '/bacnet-sim/api/config')).text), 'internal fields not exposed'); ok('GET /api/state, /api/config');
    r = await web('POST', '/bacnet-sim/api/override', { deviceInstance: 1001, object: 'AV:1', value: 12.5 }); assert.strictEqual(r.status, 200); assert.strictEqual(r.json.value, 12.5); ok('POST /api/override');
    assert.strictEqual((await web('POST', '/bacnet-sim/api/override', '{"a":1}', { 'content-type': 'text/plain' })).status, 415);
    assert.strictEqual((await web('POST', '/bacnet-sim/api/override', '{bad json')).status, 400);
    assert.strictEqual((await web('GET', '/nothing')).status, 404);
    assert.strictEqual((await web('GET', '/bacnet-sim/api/state', undefined, { host: 'evil.example.com' })).status, 403);
    assert.strictEqual((await web('GET', '/')).status, 302); ok('hardening: 415 non-JSON POST, 400 bad JSON, 404, 403 foreign Host header, / redirect');

    // --- alarm over the real network: recipient = this test client's UDP address
    r = await web('POST', '/bacnet-sim/api/nc-config', { deviceInstance: 1001, instance: 1, ackRequired: [true, true, true], recipients: [{ address: '127.0.0.1:' + c.port, process: 42 }] }); assert.strictEqual(r.status, 200);
    r = await web('POST', '/bacnet-sim/api/alarm-config', { deviceInstance: 1001, object: 'AI:5', enabled: true, highLimit: 10, lowLimit: 0, deadband: 1 }); assert.strictEqual(r.status, 200);
    await web('POST', '/bacnet-sim/api/override', { deviceInstance: 1001, object: 'AI:5', value: 50 });
    const ev = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.type === 0 && p.a.svc === 2; }));
    assert.strictEqual(ev.f.snet, NET); assert.strictEqual(ev.f.sadr[0], 1); const inv = ev.a.invoke;
    c.send(B.frame(B.apdu.simpleAck(inv, 2))); await sleep(200);
    ok('ConfirmedEventNotification delivered over UDP from virtual device (invoke ' + inv + '), acknowledged');

    // --- AcknowledgeAlarm from the operator workstation -> SimpleACK, then an ACK_NOTIFICATION to the recipients
    const tsOf = d => { const i = d.indexOf(0x3E); return d.slice(i + 1, d.indexOf(0x3F, i)); };   // BACnetTimeStamp inside [3]
    const offTs = tsOf(ev.a.data);
    const ackReq = (inv, state, tsRaw) => to(1, B.apdu.confirmedReq(inv, 0, Buffer.concat([E.uint(42, 0), E.objId(0, 5, 1), E.enum(state, 2), E.open(3), tsRaw, E.close(3),
      E.str('Test operator', 4), E.open(5), tsRaw, E.close(5)])));
    const isEv = m => { const p = parse(m); return p.a && p.a.type === 0 && p.a.svc === 2; };
    const has = (d, ...b) => d.includes(Buffer.from(b));
    const ackedTrans = async inv => { c.send(to(1, rp(inv, [0, 5], 0))); const x = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.type === 3 && p.a.invoke === inv; })); return x.a.data.slice(-2)[0] >> 5; };
    assert.strictEqual(await ackedTrans(60), 0b011, 'to-offnormal unacknowledged before the ack');
    c.send(ackReq(61, 3, offTs));
    let sa = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.invoke === 61 && p.a.type >= 2; }));
    assert.strictEqual(sa.a.type, 2, 'SimpleACK'); assert.strictEqual(sa.a.svc, 0);
    let an = parse(await c.wait(isEv)); c.send(B.frame(B.apdu.simpleAck(an.a.invoke, 2)));
    assert.ok(has(an.a.data, 0x89, 0x02), 'notifyType ACK_NOTIFICATION'); assert.ok(has(an.a.data, 0xB9, 0x03), 'toState high-limit');
    assert.ok(tsOf(an.a.data).equals(offTs), 'time stamp of the acknowledged transition'); assert.ok(!has(an.a.data, 0xAE), 'no fromState/eventValues');
    assert.ok(an.a.data.includes('Test operator'));
    assert.strictEqual(await ackedTrans(62), 0b111, 'all transitions acknowledged');
    ok('AcknowledgeAlarm -> SimpleACK, Acked_Transitions updated, ACK_NOTIFICATION (time stamp of the transition, toState) sent to the recipient');

    // return to normal (ack required for to-normal here), then the operator's "reset"
    await sleep(1100);                                               // a later second than the offnormal transition
    await web('POST', '/bacnet-sim/api/override', { deviceInstance: 1001, object: 'AI:5', value: 5 });
    const nev = parse(await c.wait(isEv)); c.send(B.frame(B.apdu.simpleAck(nev.a.invoke, 2)));
    assert.ok(has(nev.a.data, 0xB9, 0x00), 'to-normal notification'); assert.ok(has(nev.a.data, 0x99, 0x01), 'ack required');
    assert.strictEqual(await ackedTrans(63), 0b110, 'to-normal unacknowledged');
    c.send(ackReq(64, 3, offTs));                                    // offnormal is acknowledged and no longer current
    let er = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.invoke === 64; }));
    assert.strictEqual(er.a.type, 5); assert.ok(has(er.a.data, 0x91, 0x05, 0x91, 0x49), 'services / invalid-event-state');
    c.send(ackReq(65, 0, offTs));                                    // to-normal with the older (offnormal) time stamp
    er = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.invoke === 65; }));
    assert.strictEqual(er.a.type, 5); assert.ok(has(er.a.data, 0x91, 0x05, 0x91, 0x0E), 'services / invalid-time-stamp');
    c.send(ackReq(66, 0, tsOf(nev.a.data)));
    sa = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.invoke === 66; })); assert.strictEqual(sa.a.type, 2);
    an = parse(await c.wait(isEv)); c.send(B.frame(B.apdu.simpleAck(an.a.invoke, 2)));
    assert.ok(has(an.a.data, 0x89, 0x02) && has(an.a.data, 0xB9, 0x00)); assert.strictEqual(await ackedTrans(67), 0b111);
    c.send(to(1, B.apdu.confirmedReq(68, 29, Buffer.alloc(0))));
    const gei = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.invoke === 68; }));
    assert.ok(!gei.a.data.includes(Buffer.from([0x0C, 0x00, 0x00, 0x00, 0x05])), 'AI:5 no longer in GetEventInformation');
    ok('return to normal: to-normal notification, ack (reset) -> ACK_NOTIFICATION; wrong state / older time stamp refused; GetEventInformation clear');

    // --- foreign device registration over UDP
    c.send(B.bvlc(0x05, Buffer.from([0, 60])));
    const res = await c.wait(m => m.b[0] === 0x81 && m.b[1] === 0x00); assert.strictEqual(res.b.readUInt16BE(4), 0);
    assert.strictEqual((await web('GET', '/bacnet-sim/api/fdt')).json.length, 1); ok('Register-Foreign-Device -> BVLC-Result success, FDT listed');

    // --- extra trend logs and schedules: add (next free instance), BACnet sees them, delete; device counts
    r = await web('POST', '/bacnet-sim/api/object-add', { deviceInstance: 1001, type: 'trendLog' }); assert.strictEqual(r.json.object, 'TL:2', r.text);
    r = await web('POST', '/bacnet-sim/api/object-add', { deviceInstance: 1001, type: 'schedule' }); assert.strictEqual(r.json.object, 'SCH:2', r.text);
    r = await web('POST', '/bacnet-sim/api/object-add', { deviceInstance: 1001, type: 'trendLog', instance: 7 }); assert.strictEqual(r.json.object, 'TL:7');
    assert.strictEqual((await web('POST', '/bacnet-sim/api/object-add', { deviceInstance: 1001, type: 'trendLog', instance: 7 })).status, 400);
    r = await web('GET', '/bacnet-sim/api/trend?device=1001&instance=2'); assert.ok(r.json.source, 'new trend log logs a point: ' + r.text);
    r = await web('GET', '/bacnet-sim/api/schedule?device=1001&instance=2'); assert.strictEqual(r.status, 200, r.text);
    c.send(to(1, rp(70, [20, 7], 77))); let x = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.invoke === 70; })); assert.strictEqual(x.a.type, 3); assert.ok(x.a.data.includes('TrendLog_7'));
    c.send(to(1, rp(71, [17, 2], 77))); x = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.invoke === 71; })); assert.strictEqual(x.a.type, 3); assert.ok(x.a.data.includes('Schedule_2'));
    r = await web('POST', '/bacnet-sim/api/object-delete', { deviceInstance: 1001, object: 'TL:7' }); assert.strictEqual(r.status, 200);
    c.send(to(1, rp(72, [20, 7], 77))); x = parse(await c.wait(m => { const p = parse(m); return p.a && p.a.invoke === 72; })); assert.strictEqual(x.a.type, 5, 'deleted trend log is unknown');
    assert.strictEqual((await web('POST', '/bacnet-sim/api/object-delete', { deviceInstance: 1001, object: 'TL:7' })).status, 400);
    await web('POST', '/bacnet-sim/api/object-delete', { deviceInstance: 1001, object: 'SCH:1' });
    r = await web('POST', '/bacnet-sim/api/device', { deviceInstance: 3333, deviceName: 'Counts', objects: { analogInputs: 3, trendLogs: 3, schedules: 0 } }); assert.strictEqual(r.status, 200, r.text);
    r = await web('GET', '/bacnet-sim/api/objects?device=3333'); const ks = r.json.map(o => o.k);
    assert.deepStrictEqual(ks.filter(k => /^TL:/.test(k)), ['TL:1', 'TL:2', 'TL:3']); assert.ok(!ks.some(k => /^SCH:/.test(k)));
    const srcs = []; for (const i of [1, 2, 3]) srcs.push((await web('GET', '/bacnet-sim/api/trend?device=3333&instance=' + i)).json.source); assert.deepStrictEqual(srcs, ['AI:1', 'AI:2', 'AI:3']);
    ok('trend logs and schedules: add with next free instance, read over BACnet, delete; device created with 3 trend logs (different points) and no schedule');

    // --- persistence across a clean shutdown
    await web('POST', '/bacnet-sim/api/device', { deviceInstance: 2222, deviceName: 'Persist me', objects: { analogInputs: 1 } });
    const code = await stop(srv); assert.strictEqual(code, 0, 'exit code 0 on SIGINT');
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'bacnet-sim-state.json'), 'utf8'));
    assert.ok(state.devices.some(d => d.inst === 2222)); assert.strictEqual(state.cfg.network, NET); ok('state saved on shutdown');
    c.s.close();

    srv = await start();
    r = await web('GET', '/bacnet-sim/api/state'); assert.strictEqual(r.json.devices.length, 5);
    r = await web('GET', '/bacnet-sim/api/objects?device=1001'); const k2 = r.json.map(o => o.k);
    assert.ok(k2.includes('TL:2') && k2.includes('SCH:2') && !k2.includes('TL:7') && !k2.includes('SCH:1'), 'added/deleted trend logs and schedules kept; deleted SCH:1 not re-created: ' + k2.filter(k => /TL|SCH/.test(k)));
    r = await web('GET', '/bacnet-sim/api/alarm?device=1001&object=AI:5'); assert.strictEqual(r.json.enabled, true); assert.strictEqual(r.json.highLimit, 10);
    r = await web('GET', '/bacnet-sim/api/nc?device=1001'); assert.strictEqual(r.json[0].recipients[0].process, 42); ok('state, alarm config and recipients restored after restart');
    await stop(srv);

    // --- import page, EDE import over HTTP, clear, restart persistence
    srv = await start();
    r = await web('GET', '/bacnet-sim/sim'); assert.strictEqual(r.status, 200); assert.ok(/Simulation settings/.test(r.text)); assert.ok(/text\/html/.test(r.headers['content-type']));
    r = await web('POST', '/bacnet-sim/api/override', { deviceInstance: 1001, object: 'AI:2', sim: { mode: 'ramp', min: 10, max: 20, rate: 2 } }); assert.strictEqual(r.status, 200, r.text);
    r = await web('GET', '/bacnet-sim/api/objects?device=1001'); assert.strictEqual(r.json.find(o => o.k === 'AI:2').sim, 'ramp'); ok('simulation page served; sim settings change over the API');
    r = await web('GET', '/bacnet-sim/import'); assert.strictEqual(r.status, 200); assert.ok(/EDE import/.test(r.text)); assert.ok(/text\/html/.test(r.headers['content-type']));
    const sd = path.join(__dirname, '..', 'tools', 'sample'), ff = ['site_ede.csv', 'site_edeStateTexts.csv', 'site_edeUnitTexts.csv'].map(f => ({ name: f, text: fs.readFileSync(path.join(sd, f), 'latin1') }));
    r = await web('POST', '/bacnet-sim/api/ede-import', { files: ff, mode: 'replace' }); assert.strictEqual(r.status, 200, r.text); assert.strictEqual(r.json.restarted, true);
    r = await web('GET', '/bacnet-sim/api/state'); assert.deepStrictEqual(r.json.devices.map(d => d.inst), [1001, 1002, 1003]);
    r = await web('POST', '/bacnet-sim/api/clear-devices', {}); assert.strictEqual(r.status, 200); assert.strictEqual((await web('GET', '/bacnet-sim/api/state')).json.devices.length, 0);
    await stop(srv); srv = await start(); assert.strictEqual((await web('GET', '/bacnet-sim/api/state')).json.devices.length, 0, 'empty list survives a restart of the program');
    r = await web('POST', '/bacnet-sim/api/ede-import', { files: ff, mode: 'add' }); assert.strictEqual(r.json.devices.length, 3); r = await web('POST', '/bacnet-sim/api/restart', {}); assert.strictEqual(r.json.devices, 3);
    await stop(srv); ok('import page served; EDE import (replace/add), clear and restart work over HTTP; an empty device list persists');

    // --- behind a reverse proxy: /bms/site1/... -> /bacnet-sim/..., the proxy passes the public Host header on (like ProxyPreserveHost / $host)
    const PX = HTTP + 1, proxy = http.createServer((q, s) => {
      const m = q.url.match(/^\/bms\/site1(\/.*)?$/); if (!m) { s.writeHead(404); return s.end('proxy: no route'); }
      const up = http.request({ host: '127.0.0.1', port: HTTP, method: q.method, path: '/bacnet-sim' + (m[1] || ''), headers: Object.assign({}, q.headers, { 'x-forwarded-proto': 'https' }) },
        u => { s.writeHead(u.statusCode, u.headers); u.pipe(s); });
      up.on('error', e => { s.writeHead(502); s.end(e.message); }); q.pipe(up);
    });
    await new Promise(res => proxy.listen(PX, '127.0.0.1', res));
    const pw = (method, p, body, host) => new Promise((res, rej) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const r = http.request({ host: '127.0.0.1', port: PX, path: p, method, headers: Object.assign({ host: host || 'sim.example.com' }, data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) }, rs => {
        let t = ''; rs.on('data', d => t += d); rs.on('end', () => { let j = null; try { j = JSON.parse(t); } catch (e) { } res({ status: rs.statusCode, text: t, json: j, headers: rs.headers }); });
      }); r.on('error', rej); if (data) r.write(data); r.end();
    });
    srv = await start();
    r = await pw('GET', '/bms/site1/api/state'); assert.strictEqual(r.status, 403); assert.ok(/allowedHosts/.test(r.text), 'the 403 says how to fix it');
    await stop(srv); srv = await start(['--allow-host', 'sim.example.com,other.example.com']);
    for (const pg of ['/bms/site1/', '/bms/site1', '/bms/site1/sim', '/bms/site1/import']) { r = await pw('GET', pg); assert.strictEqual(r.status, 200, pg); assert.ok(/text\/html/.test(r.headers['content-type'])); }
    r = await pw('GET', '/bms/site1/api/state', undefined, 'SIM.example.com:443'); assert.strictEqual(r.status, 200); assert.strictEqual(r.json.devices.length, 3);
    r = await pw('POST', '/bms/site1/api/override', { deviceInstance: 1001, object: 'AV:2', value: 7 }); assert.strictEqual(r.status, 200); assert.strictEqual(r.json.value, 7);
    assert.strictEqual((await pw('GET', '/bms/site1/api/state', undefined, 'evil.example.com')).status, 403, 'hosts not listed are still refused');
    r = await web('GET', '/'); assert.strictEqual(r.headers.location, 'bacnet-sim', 'root redirect is relative');
    for (const f of ['ui.html', 'sim.html', 'import.html']) assert.ok(!/(href|src|fetch\()\s*=?\s*["'(]\/(?!\/)/.test(fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8')), f + ' has no absolute paths');
    await stop(srv); proxy.close(); ok('reverse proxy: pages and API work under a path prefix; allowedHosts / --allow-host admits the proxy host, others still get 403');

    // --- --network override and port conflict message
    srv = await start(['--network', '2468']); assert.strictEqual((await web('GET', '/bacnet-sim/api/state')).json.network, 2468); await stop(srv); ok('--network overrides the stored network');
    const hold = dgram.createSocket('udp4'); await new Promise(res => hold.bind(UDP, '127.0.0.1', res));
    const c2 = cp.spawn(entry.endsWith('.js') ? process.execPath : entry, (entry.endsWith('.js') ? [entry] : []).concat(['--config', cfgFile]), { cwd: dir }); let o2 = ''; c2.stderr.on('data', d => o2 += d); c2.stdout.on('data', d => o2 += d);
    const code2 = await new Promise(res => c2.on('exit', res)); hold.close(); assert.strictEqual(code2, 1); assert.ok(/already in use/.test(o2)); ok('clear error and exit code 1 when the UDP port is taken');
    console.log('\n' + n + ' checks passed'); fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) { console.error('\nFAILED:', e.stack || e); console.error('--- program output ---\n' + srv.output()); try { srv.kill('SIGKILL'); } catch (x) { } process.exit(1); }
})();
