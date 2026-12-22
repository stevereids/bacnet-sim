'use strict';
// End-to-end test of BACnet/SC node mode: one simulator runs the hub, a second one joins it as a node (scNode),
// and a test node (the SC.Node class) talks to the second simulator's devices through the hub.
//   node test/sc-node.test.js                            tests src/main.js
//   ENTRY=dist/bacnet-sim.js node test/sc-node.test.js   tests the bundle
const assert = require('assert'), cp = require('child_process'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const B = require('../src/bacnet-codec.js'), E = B.enc, SC = require('../src/bacnet-sc.js');
const entry = path.resolve(__dirname, '..', process.env.ENTRY || 'src/main.js');
const isExe = entry.endsWith('.exe') || !entry.endsWith('.js');
const SCPORT = 18543;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let n = 0; const ok = m => { n++; console.log('ok -', m); };

const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bacsim-sch-')), nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bacsim-scn-'));
const certs = path.join(hubDir, 'sc-certs');
const A = { dir: hubDir, http: 18951, cfg: { udpPort: 47951, httpPort: 18951, network: 1000, bindAddress: '127.0.0.1', scHub: { enabled: true, port: SCPORT, bind: '127.0.0.1', heartbeatTimeout: 10 } } };
const N = { dir: nodeDir, http: 18952, cfg: { udpPort: 47952, httpPort: 18952, network: 2000, bindAddress: '127.0.0.1',
  scNode: { enabled: true, primaryHub: 'wss://localhost:' + SCPORT, certFile: path.join(certs, 'sim2.crt'), keyFile: path.join(certs, 'sim2.key'), caFile: path.join(certs, 'ca.crt'), reconnectDelay: 1, heartbeatTimeout: 5 } } };
for (const x of [A, N]) { x.cfgFile = path.join(x.dir, 'bacnet-sim.json'); fs.writeFileSync(x.cfgFile, JSON.stringify(x.cfg)); }
const args = (x, a) => (isExe ? [] : [entry]).concat(['--config', x.cfgFile], a || []);
const runSync = (x, a) => cp.spawnSync(isExe ? entry : process.execPath, args(x, a), { cwd: x.dir, encoding: 'utf8' });
function start(x, a) {
  const child = cp.spawn(isExe ? entry : process.execPath, args(x, a), { cwd: x.dir });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d); child.output = () => out;
  return new Promise((res, rej) => {
    const t = setInterval(() => { if (/\bready\b/.test(out)) { clearInterval(t); res(child); } if (child.exitCode !== null) { clearInterval(t); rej(new Error('exited early:\n' + out)); } }, 50);
    setTimeout(() => { clearInterval(t); rej(new Error('startup timeout:\n' + out)); }, 8000);
  });
}
const stop = c => new Promise(res => { if (c.exitCode !== null) return res(c.exitCode); c.once('exit', code => res(code)); c.kill('SIGINT'); });
const api = (x, method, p, body) => new Promise((res, rej) => {
  const d = body ? JSON.stringify(body) : null;
  const r = http.request({ host: '127.0.0.1', port: x.http, path: '/bacnet-sim/api/' + p, method, headers: d ? { 'content-type': 'application/json' } : {} }, rs => { let t = ''; rs.on('data', c => t += c); rs.on('end', () => { try { res(JSON.parse(t)); } catch (e) { res({ text: t }); } }); });
  r.on('error', rej); if (d) r.write(d); r.end();
});
const until = async (fn, ms, what) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + what); await sleep(100); } };

(async () => {
  let hub, sim, probe;
  try {
    assert.strictEqual(runSync(A, ['--sc-make-certs']).status, 0);
    for (const nm of ['sim2', 'probe']) assert.strictEqual(runSync(A, ['--sc-make-node', nm]).status, 0);

    // both modes at once is refused
    fs.writeFileSync(path.join(nodeDir, 'both.json'), JSON.stringify(Object.assign({}, N.cfg, { scHub: { enabled: true } })));
    let r = cp.spawnSync(isExe ? entry : process.execPath, (isExe ? [] : [entry]).concat(['--config', path.join(nodeDir, 'both.json')]), { cwd: nodeDir, encoding: 'utf8' });
    assert.notStrictEqual(r.status, 0); assert.ok(/cannot both be enabled/.test(r.stderr), r.stderr);
    fs.writeFileSync(path.join(nodeDir, 'bad.json'), JSON.stringify(Object.assign({}, N.cfg, { scNode: Object.assign({}, N.cfg.scNode, { primaryHub: 'https://x' }) })));
    r = cp.spawnSync(isExe ? entry : process.execPath, (isExe ? [] : [entry]).concat(['--config', path.join(nodeDir, 'bad.json')]), { cwd: nodeDir, encoding: 'utf8' });
    assert.notStrictEqual(r.status, 0); assert.ok(/primaryHub must be a hub URI/.test(r.stderr), r.stderr);
    ok('settings checked: hub and node together refused, a non-wss hub URI refused');

    // node started before the hub: it keeps retrying
    sim = await start(N);
    assert.ok(/BACnet\/SC\s+node of hub wss:\/\/localhost:18543/.test(sim.output()), sim.output());
    await api(N, 'POST', 'device', { deviceInstance: 2001, deviceName: 'Node-side device', objects: { analogInputs: 2 } });
    let st = await until(async () => { const s = await api(N, 'GET', 'sc'); return s.lastError ? s : null; }, 5000, 'first failed attempt');
    assert.strictEqual(st.mode, 'node'); assert.ok(/ECONNREFUSED/.test(st.lastError.text), st.lastError.text); assert.ok(/nothing is listening/.test(st.lastError.text));
    ok('node without a hub: connection refused reported with a hint, retries (state ' + st.state + ')');

    hub = await start(A);
    st = await until(async () => { const s = await api(N, 'GET', 'sc'); return s.state === 'connected' ? s : null; }, 15000, 'node connected');
    assert.strictEqual(st.connected.hub, 'primary'); assert.ok(/localhost|BACnet-Sim hub/.test(st.connected.hubCertificate));
    const hs = await api(A, 'GET', 'sc'); const me = hs.nodes.find(x => x.vmac === st.vmac);
    assert.ok(me, 'hub lists the simulator node'); assert.strictEqual(me.uuid, st.uuid);
    ok('simulator joins the hub as a node: Connect-Accept, hub lists VMAC ' + st.vmac);

    // a test node on the same hub reaches the node simulator's devices
    const pem = f => fs.readFileSync(path.join(certs, f));
    const got = [];
    probe = new SC.Node({ primary: 'wss://localhost:' + SCPORT, cert: pem('probe.crt'), key: pem('probe.key'), ca: pem('ca.crt'), vmac: SC.randomVmac(), uuid: crypto.randomBytes(16), reconnect: 1 },
      { npdu: (from, npdu, bcast) => got.push({ from, npdu, bcast }) });
    probe.start(); await until(() => probe.state === 'connected', 8000, 'probe connected');
    probe.sendNpdu('FFFFFFFFFFFF', B.frame(B.apdu.whoIs(2001, 2001), { dnet: 0xFFFF, hop: 255 }).slice(4));
    const iam = await until(() => got.find(g => { try { const f = B.parseFrame(B.bvlc(0x0B, g.npdu)), a = B.parseApdu(f.apdu); return a.type === 1 && a.svc === 0; } catch (e) { return false; } }), 4000, 'I-Am 2001');
    const f = B.parseFrame(B.bvlc(0x0B, iam.npdu)); assert.strictEqual(iam.from, st.vmac.replace(/:/g, '')); assert.strictEqual(f.snet, 2000);
    const rv = new B.Reader(B.parseApdu(f.apdu).data); assert.strictEqual(rv.objid(rv.tag()).inst, 2001);
    ok('Who-Is broadcast through the hub -> I-Am from device 2001 on network 2000, from the node simulator\'s VMAC');
    got.length = 0;
    probe.sendNpdu(iam.from, B.frame(B.apdu.confirmedReq(9, 12, Buffer.concat([E.objId(8, 2001, 0), E.enum(77, 1)])), { dnet: 2000, dadr: f.sadr, hop: 255, expectReply: true }).slice(4));
    const ack = await until(() => got.find(g => { try { const a = B.parseApdu(B.parseFrame(B.bvlc(0x0A, g.npdu)).apdu); return a.type === 3 && a.invoke === 9; } catch (e) { return false; } }), 4000, 'ReadProperty ack');
    assert.ok(ack.npdu.includes('Node-side device'));
    ok('ReadProperty(Object_Name) routed through the hub to the node simulator -> "Node-side device"');

    // heartbeat keeps an idle connection open (hub drops nodes silent for 2 x 10 s; node heartbeat every 5 s)
    await sleep(22000);
    st = await api(N, 'GET', 'sc'); assert.strictEqual(st.state, 'connected'); assert.strictEqual(st.stats.connects, 1, 'never reconnected');
    ok('idle for 22 s: heartbeats keep the connection (hub timeout 20 s)');

    // the hub goes away and comes back: the node reconnects by itself
    await stop(hub); hub = null;
    await until(async () => (await api(N, 'GET', 'sc')).state !== 'connected', 5000, 'node notices');
    hub = await start(A);
    st = await until(async () => { const s = await api(N, 'GET', 'sc'); return s.state === 'connected' ? s : null; }, 20000, 'reconnected');
    assert.ok(st.stats.connects >= 2); ok('hub restarted: node reconnects on its own (' + st.stats.connects + ' connections)');

    // a clean stop of the node simulator sends Disconnect-Request: the hub drops it at once
    await stop(sim); sim = null;
    await until(async () => !(await api(A, 'GET', 'sc')).nodes.some(x => x.vmac === st.vmac), 3000, 'hub forgets the node');
    ok('node simulator stopped: Disconnect, the hub no longer lists it');

    // the identity file keeps the node VMAC and UUID
    const id = JSON.parse(fs.readFileSync(path.join(nodeDir, 'bacnet-sim-state-sc-identity.json'), 'utf8'));
    assert.strictEqual(id.vmac, st.vmac); assert.strictEqual(id.uuid, st.uuid); ok('node VMAC and UUID kept in the identity file');

    // wrong trust: a hub certificate from a CA the node does not know
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'bacsim-oca-')); SC.certs.loadOrMakeCa(other);
    const bad = new SC.Node({ primary: 'wss://localhost:' + SCPORT, cert: pem('probe.crt'), key: pem('probe.key'), ca: fs.readFileSync(path.join(other, 'ca.crt')), vmac: SC.randomVmac(), uuid: crypto.randomBytes(16), reconnect: 60 }, {});
    bad.start(); await until(() => bad.lastError, 5000, 'trust error'); bad.stop();
    assert.ok(/not in caFile/.test(bad.lastError.text), bad.lastError.text);
    ok('hub certificate from an unknown CA refused with a clear reason');
    fs.rmSync(other, { recursive: true, force: true });

    // duplicate VMAC: a second node with the probe's VMAC gets a new random one and connects
    const dup = new SC.Node({ primary: 'wss://localhost:' + SCPORT, cert: pem('probe.crt'), key: pem('probe.key'), ca: pem('ca.crt'), vmac: Buffer.from(probe.o.vmac), uuid: crypto.randomBytes(16), reconnect: 1 }, {});
    dup.start(); await until(() => dup.state === 'connected', 10000, 'dup reconnect with new VMAC'); dup.stop();
    assert.ok(!dup.o.vmac.equals(probe.o.vmac)); assert.ok(dup.events.some(e => /used by another node/.test(e.text)));
    ok('duplicate VMAC refused by the hub -> node picks a new random VMAC and connects');
    probe.stop(); probe = null;

    console.log('\nall ' + n + ' BACnet/SC node tests passed');
  } catch (e) {
    console.error('\nFAILED:', e.stack || e);
    if (sim) console.error('--- node simulator output ---\n' + sim.output());
    if (hub) console.error('--- hub simulator output ---\n' + hub.output());
    process.exitCode = 1;
  } finally {
    if (probe) probe.stop();
    if (sim) await stop(sim); if (hub) await stop(hub);
    await sleep(500);
    for (const d of [hubDir, nodeDir]) fs.rmSync(d, { recursive: true, force: true });
    process.exit(process.exitCode || 0);
  }
})();
