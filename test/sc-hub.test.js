'use strict';
// End-to-end test of the BACnet/SC hub: real TLS 1.3 + WebSocket connections to the standalone program.
//   node test/sc-hub.test.js                            tests src/main.js
//   ENTRY=dist/bacnet-sim.js node test/sc-hub.test.js   tests the bundle
const assert = require('assert'), cp = require('child_process'), tls = require('tls'), crypto = require('crypto'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const B = require('../src/bacnet-codec.js'), E = B.enc, SC = require('../src/bacnet-sc.js');
const entry = path.resolve(__dirname, '..', process.env.ENTRY || 'src/main.js');
const UDP = 47941, HTTP = 18941, SCPORT = 18443, NET = 1000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bacsim-sc-'));
const cfgFile = path.join(dir, 'bacnet-sim.json');
fs.writeFileSync(cfgFile, JSON.stringify({ udpPort: UDP, httpPort: HTTP, network: NET, bindAddress: '127.0.0.1', scHub: { enabled: true, port: SCPORT, bind: '127.0.0.1', heartbeatTimeout: 10, keyLogFile: 'hub-keys.log' } }));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let n = 0; const ok = m => { n++; console.log('ok -', m); };
const isExe = entry.endsWith('.exe') || !entry.endsWith('.js');
const runSync = a => cp.spawnSync(isExe ? entry : process.execPath, (isExe ? [] : [entry]).concat(['--config', cfgFile], a), { cwd: dir, encoding: 'utf8' });

function start() {
  const child = cp.spawn(isExe ? entry : process.execPath, (isExe ? [] : [entry]).concat(['--config', cfgFile]), { cwd: dir });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  child.output = () => out;
  return new Promise((res, rej) => {
    const t = setInterval(() => { if (/\bready\b/.test(out)) { clearInterval(t); res(child); } if (child.exitCode !== null) { clearInterval(t); rej(new Error('exited early:\n' + out)); } }, 50);
    setTimeout(() => { clearInterval(t); rej(new Error('startup timeout:\n' + out)); }, 8000);
  });
}
const stop = c => new Promise(res => { if (c.exitCode !== null) return res(c.exitCode); c.once('exit', code => res(code)); c.kill('SIGINT'); });
const getJson = p => new Promise((res, rej) => http.get({ host: '127.0.0.1', port: HTTP, path: p }, r => { let t = ''; r.on('data', d => t += d); r.on('end', () => res(JSON.parse(t))); }).on('error', rej));

// ---- a minimal BACnet/SC node (hub connector) for the tests
function wsFrame(op, data) {
  const mask = crypto.randomBytes(4), n = data.length; let h;
  if (n < 126) h = Buffer.from([0x80 | op, 0x80 | n]); else { h = Buffer.from([0x80 | op, 0x80 | 126, 0, 0]); h.writeUInt16BE(n, 2); }
  const m = Buffer.from(data); for (let i = 0; i < n; i++) m[i] ^= mask[i & 3];
  return Buffer.concat([h, mask, m]);
}
function node(name, { vmac, uuid, cert = true, proto = SC.HUB_PROTOCOL } = {}) {
  const certs = path.join(dir, 'sc-certs');
  const opts = { host: '127.0.0.1', port: SCPORT, ca: fs.readFileSync(path.join(certs, 'ca.crt')), servername: 'localhost', minVersion: 'TLSv1.3' };
  if (cert) { opts.cert = fs.readFileSync(path.join(certs, name + '.crt')); opts.key = fs.readFileSync(path.join(certs, name + '.key')); }
  const me = { vmac: vmac || SC.randomVmac(), uuid: uuid || crypto.randomBytes(16), got: [], closed: false, id: 1 };
  // half the nodes use the RFC 6455 section 1.3 sample key, whose answer is fixed in the RFC (independent of the module's own constant)
  me.wsKey = Math.random() < 0.5 ? 'dGhlIHNhbXBsZSBub25jZQ==' : crypto.randomBytes(16).toString('base64');
  return new Promise((resolve, reject) => {
    const s = tls.connect(opts, () => {
      s.write('GET /hub HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + me.wsKey + '\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: ' + proto + '\r\n\r\n');
    });
    let buf = Buffer.alloc(0), upgraded = false;
    s.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (!upgraded) {
        const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
        const head = buf.slice(0, i).toString(); buf = buf.slice(i + 4);
        if (!/^HTTP\/1\.1 101/.test(head)) { me.httpStatus = head.split('\r\n')[0]; s.destroy(); return resolve(me); }
        const acc = (/\r\nSec-WebSocket-Accept: *(\S+)/i.exec(head) || [])[1];
        assert.strictEqual(acc, crypto.createHash('sha1').update(me.wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'), 'Sec-WebSocket-Accept per RFC 6455');
        if (me.wsKey === 'dGhlIHNhbXBsZSBub25jZQ==') assert.strictEqual(acc, 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
        assert.ok(new RegExp('Sec-WebSocket-Protocol: ' + SC.HUB_PROTOCOL.replace(/\./g, '\\.'), 'i').test(head));
        upgraded = true; resolve(me);
      }
      while (buf.length >= 2) {
        let len = buf[1] & 0x7F, p = 2; if (len === 126) { len = buf.readUInt16BE(2); p = 4; }
        if (buf.length < p + len) return;
        const op = buf[0] & 0x0F, data = buf.slice(p, p + len); buf = buf.slice(p + len);
        if (op === 2) me.got.push(SC.decode(data)); else if (op === 8) me.wsClosed = true;
      }
    });
    s.on('error', e => { me.error = e; if (!upgraded) resolve(me); });
    s.on('close', () => { me.closed = true; resolve(me); });
    me.sock = s;
    me.raw = b => s.write(wsFrame(2, b));
    me.send = (fn, o = {}) => { const id = o.id !== undefined ? o.id : me.id++; me.raw(SC.encode(fn, id, o)); return id; };
    me.wait = async (pred, ms = 3000) => { const t0 = Date.now(); for (;;) { const i = me.got.findIndex(pred); if (i >= 0) return me.got.splice(i, 1)[0]; if (Date.now() - t0 > ms) throw new Error(name + ': timeout waiting for message'); await sleep(15); } };
    me.connect = async () => {
      const id = me.send(SC.FN.CONNECT_REQ, { payload: Buffer.concat([me.vmac, me.uuid, Buffer.from([0x06, 0x40, 0x05, 0xD9])]) });
      return me.wait(m => m.id === id && (m.fn === SC.FN.CONNECT_ACCEPT || m.fn === SC.FN.RESULT));
    };
    me.npdu = (dest, npdu, o = {}) => me.send(SC.FN.NPDU, Object.assign({ dest, payload: npdu }, o));
    me.end = () => s.destroy();
  });
}
const npduOf = frame => frame.slice(4);                                 // our codec builds BVLL+NPDU: strip the 4-byte BACnet/IP header
const parseNpdu = (npdu, bcast) => { const f = B.parseFrame(B.bvlc(bcast ? 0x0B : 0x0A, npdu)); return { f, a: f.apdu ? B.parseApdu(f.apdu) : null }; };
const rp = (inv, oid, pid) => B.apdu.confirmedReq(inv, 12, Buffer.concat([E.objId(oid[0], oid[1], 0), E.enum(pid, 1)]));

(async () => {
  // --- certificate tool
  let r = runSync(['--sc-make-certs', '--sc-names', 'sim.test,10.1.2.3']);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  for (const f of ['ca.key', 'ca.crt', 'ca.cer', 'hub.key', 'hub.crt', 'hub.cer']) assert.ok(fs.existsSync(path.join(dir, 'sc-certs', f)), f);
  const ca = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'sc-certs', 'ca.crt'))), hubCert = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'sc-certs', 'hub.crt')));
  assert.ok(ca.ca && !hubCert.ca && hubCert.verify(ca.publicKey) && hubCert.checkIssued(ca));
  assert.ok(/DNS:sim\.test/.test(hubCert.subjectAltName) && /IP Address:10\.1\.2\.3/.test(hubCert.subjectAltName) && /DNS:localhost/.test(hubCert.subjectAltName));
  assert.ok(fs.readFileSync(path.join(dir, 'sc-certs', 'hub.cer')).equals(hubCert.raw));
  ok('--sc-make-certs: lab CA + hub certificate (CA:TRUE / leaf, chain verifies, SANs, PEM and DER)');
  for (const nm of ['node-a', 'node-b', 'node-c']) assert.strictEqual(runSync(['--sc-make-node', nm]).status, 0);
  const caKeyBefore = fs.readFileSync(path.join(dir, 'sc-certs', 'ca.key'), 'utf8');
  assert.ok(new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'sc-certs', 'node-a.crt'))).checkIssued(ca));
  ok('--sc-make-node: node certificates issued by the same CA (CA reused, not replaced)');
  // CSR signing (request made with Node's crypto, PKCS#10 written with the module's DER helpers would be circular - use a fixed RSA CSR built here)
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const csr = makeCsr(kp, 'DesigoCC test station');
  fs.writeFileSync(path.join(dir, 'station.csr'), SC.certs.pem('CERTIFICATE REQUEST', csr));
  r = runSync(['--sc-sign-csr', 'station.csr']); assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const st = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'station.crt')));
  assert.ok(st.checkIssued(ca) && st.verify(ca.publicKey) && /CN=DesigoCC test station/.test(st.subject) && st.publicKey.export({ type: 'spki', format: 'der' }).equals(kp.publicKey.export({ type: 'spki', format: 'der' })));
  const bad = Buffer.from(csr); bad[bad.length - 5] ^= 0xFF; fs.writeFileSync(path.join(dir, 'bad.csr'), bad);
  r = runSync(['--sc-sign-csr', 'bad.csr']); assert.notStrictEqual(r.status, 0); assert.ok(/does not verify/.test(r.stderr));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'sc-certs', 'ca.key'), 'utf8'), caKeyBefore);
  ok('--sc-sign-csr: signs a PKCS#10 request (subject + key kept), refuses a damaged one');

  // --- hub
  let srv = await start();
  try {
    assert.ok(/BACnet\/SC\s+hub wss:\/\/127\.0\.0\.1:18443\s+VMAC ([0-9A-F]{2}:){5}[0-9A-F]{2}/.test(srv.output()), srv.output());
    const status0 = await getJson('/bacnet-sim/api/sc');
    const HUB = Buffer.from(status0.vmac.replace(/:/g, ''), 'hex');
    assert.strictEqual(HUB[0] & 0x0F, 0x02); ok('hub starts; random-48 VMAC ' + status0.vmac + ', UUID ' + status0.uuid);

    const a = await node('node-a');
    let m = await a.connect();
    assert.strictEqual(m.fn, SC.FN.CONNECT_ACCEPT); assert.ok(m.payload.slice(0, 6).equals(HUB)); assert.strictEqual(SC.uuidStr(m.payload.slice(6, 22)), status0.uuid);
    assert.strictEqual(m.payload.readUInt16BE(24), 1497);
    ok('TLS 1.3 with a CA-signed client certificate + Connect-Request -> Connect-Accept with the hub VMAC/UUID');

    // discovery: global Who-Is broadcast on the SC network -> I-Am from every virtual device, from the hub's VMAC, routed (SNET/SADR)
    a.npdu(SC.BCAST, npduOf(B.frame(B.apdu.whoIs(), { dnet: 0xFFFF, hop: 255 })));
    const iams = [];
    for (let i = 0; i < 3; i++) { const x = await a.wait(q => q.fn === SC.FN.NPDU); assert.ok(x.orig.equals(HUB) && !x.dest); iams.push(parseNpdu(x.payload)); }
    assert.deepStrictEqual(iams.map(x => x.f.snet), [NET, NET, NET]); assert.deepStrictEqual(iams.map(x => x.f.sadr[0]).sort(), [1, 2, 3]);
    assert.ok(iams.every(x => x.a.type === 1 && x.a.svc === 0));
    ok('Who-Is (SC broadcast) -> 3 I-Am unicast from the hub VMAC with SNET ' + NET + ' / SADR');

    // ReadProperty to a virtual device behind the router
    a.npdu(HUB, npduOf(B.frame(rp(7, [8, 1002], 77), { dnet: NET, dadr: Buffer.from([2]), hop: 255, expectReply: true })));
    m = await a.wait(q => q.fn === SC.FN.NPDU); let pr = parseNpdu(m.payload);
    assert.strictEqual(pr.a.type, 3); assert.strictEqual(pr.a.invoke, 7); assert.strictEqual(pr.f.snet, NET); assert.strictEqual(pr.f.sadr[0], 2);
    ok('ReadProperty Object_Name over SC -> ComplexACK routed from virtual device MAC 2');

    // Who-Is-Router-To-Network
    a.npdu(HUB, Buffer.from([0x01, 0x80, 0x00]));
    m = await a.wait(q => q.fn === SC.FN.NPDU); pr = parseNpdu(m.payload);
    assert.ok(pr.f.netmsg && pr.f.nmType === 0x01 && pr.f.nmData.readUInt16BE(0) === NET);
    ok('Who-Is-Router-To-Network -> I-Am-Router-To-Network ' + NET);

    // heartbeat, advertisement, address resolution, unknown function, proprietary
    let id = a.send(SC.FN.HEARTBEAT_REQ); m = await a.wait(q => q.id === id); assert.strictEqual(m.fn, SC.FN.HEARTBEAT_ACK); assert.strictEqual(m.payload.length, 0);
    id = a.send(SC.FN.ADVERT_SOL, { dest: HUB }); m = await a.wait(q => q.id === id); assert.strictEqual(m.fn, SC.FN.ADVERT); assert.ok(m.orig.equals(HUB)); assert.deepStrictEqual([...m.payload.slice(0, 2)], [1, 0]);
    id = a.send(SC.FN.ADDR_RES, { dest: HUB }); m = await a.wait(q => q.id === id); assert.strictEqual(m.fn, SC.FN.ADDR_RES_ACK); assert.strictEqual(m.payload.length, 0);
    id = a.send(0x2A, { dest: HUB }); m = await a.wait(q => q.id === id); assert.strictEqual(m.fn, SC.FN.RESULT); assert.deepStrictEqual([m.payload[0], m.payload[1]], [0x2A, 1]); assert.strictEqual(m.payload.readUInt16BE(5), SC.ERR.BVLC_FUNCTION_UNKNOWN);
    id = a.send(SC.FN.NPDU, { orig: a.vmac, dest: HUB, payload: Buffer.from([1, 0]) }); m = await a.wait(q => q.id === id); assert.strictEqual(m.payload.readUInt16BE(5), SC.ERR.HEADER_ENCODING_ERROR);
    id = a.send(SC.FN.NPDU, { dest: HUB }); m = await a.wait(q => q.id === id); assert.strictEqual(m.payload.readUInt16BE(5), SC.ERR.PAYLOAD_EXPECTED);
    id = a.send(SC.FN.NPDU, { dest: HUB, destOpts: Buffer.from([0x40 | 0x05]), payload: Buffer.from([1, 0]) }); m = await a.wait(q => q.id === id); assert.strictEqual(m.payload.readUInt16BE(5), SC.ERR.HEADER_NOT_UNDERSTOOD); assert.strictEqual(m.payload[2], 0x45);
    ok('Heartbeat-ACK, Advertisement, Address-Resolution-ACK, and BVLC-Result NAKs (unknown function, origin present, no payload, must-understand option)');

    // a second node: unicast and broadcast forwarding between nodes
    const b = await node('node-b'); m = await b.connect(); assert.strictEqual(m.fn, SC.FN.CONNECT_ACCEPT);
    a.npdu(b.vmac, Buffer.from([1, 0, 0x10, 0x08]), { dataOpts: Buffer.from([0x01]) });
    m = await b.wait(q => q.fn === SC.FN.NPDU); assert.ok(m.orig.equals(a.vmac) && !m.dest && m.dataOpts && m.dataOpts.list[0].type === 1);
    b.npdu(SC.BCAST, Buffer.from([1, 0, 0x10, 0x08]));
    m = await a.wait(q => q.fn === SC.FN.NPDU && q.orig.equals(b.vmac)); assert.ok(m.dest.equals(SC.BCAST));
    for (let i = 0; i < 3; i++) await b.wait(q => q.fn === SC.FN.NPDU && q.orig.equals(HUB));   // the simulator answered b's local Who-Is too
    await sleep(150); assert.ok(!b.got.some(q => q.orig && q.orig.equals(b.vmac)), 'broadcast must not echo to its sender');
    ok('hub forwarding: unicast (origin added, destination removed, data options kept), broadcast (origin added, not echoed)');

    // duplicate VMAC with another UUID is refused; same UUID replaces the old connection
    const c = await node('node-c', { vmac: a.vmac }); m = await c.connect();
    assert.strictEqual(m.fn, SC.FN.RESULT); assert.strictEqual(m.payload[0], SC.FN.CONNECT_REQ); assert.strictEqual(m.payload.readUInt16BE(5), SC.ERR.NODE_DUPLICATE_VMAC);
    await sleep(400); assert.ok(c.closed || c.wsClosed);
    const c2 = await node('node-c', { vmac: HUB }); m = await c2.connect(); assert.strictEqual(m.payload.readUInt16BE(5), SC.ERR.NODE_DUPLICATE_VMAC);
    const a2 = await node('node-a', { uuid: a.uuid }); m = await a2.connect(); assert.strictEqual(m.fn, SC.FN.CONNECT_ACCEPT);
    m = await a.wait(q => q.fn === SC.FN.DISCONNECT_REQ); a.send(SC.FN.DISCONNECT_ACK, { id: m.id });
    await sleep(300); assert.ok(a.closed || a.wsClosed);
    ok('duplicate VMAC -> NAK NODE_DUPLICATE_VMAC (also for the hub VMAC); same Device UUID -> new connection accepted, old one sent Disconnect-Request');

    // status API
    const s = await getJson('/bacnet-sim/api/sc');
    assert.strictEqual(s.nodes.length, 2); assert.ok(s.nodes.some(x => x.certificate === 'node-b')); assert.ok(s.recentFailures.some(f => /already used/.test(f.error)));
    const log = await getJson('/bacnet-sim/api/log'); assert.ok(JSON.stringify(log).includes('SC-Connect'));
    ok('GET api/sc lists connected nodes and refused connections; connections appear in the protocol log');

    // security: no client certificate, wrong sub-protocol
    const x = await node('none', { cert: false }); await sleep(300);
    assert.ok(x.error || x.closed || x.httpStatus, 'connection without a certificate must fail');
    const y = await node('node-b', { proto: 'dc.bsc.bacnet.org' }); assert.ok(/^HTTP\/1\.1 400/.test(y.httpStatus));
    await sleep(100); const s2 = await getJson('/bacnet-sim/api/sc');
    assert.ok(s2.recentFailures.some(f => /sent no certificate/.test(f.error)) && s2.recentFailures.some(f => /direct connections/.test(f.error)));
    ok('refused: TLS client without a certificate, direct-connect sub-protocol');

    // handshake diagnostics: what the refused-connection list says for typical node-side certificate problems
    const otherCa = SC.certs.loadOrMakeCa(path.join(dir, 'other-ca'));
    const probe = o => new Promise(res => { const s = tls.connect(Object.assign({ host: '127.0.0.1', port: SCPORT, cert: fs.readFileSync(path.join(dir, 'sc-certs', 'node-b.crt')), key: fs.readFileSync(path.join(dir, 'sc-certs', 'node-b.key')) }, o), () => setTimeout(() => s.destroy(), 600)); s.on('error', e => res(e.code)); s.on('close', () => res('closed')); });
    const lastFailure = async () => { await sleep(250); return (await getJson('/bacnet-sim/api/sc')).recentFailures[0]; };
    assert.ok(/CERT|SIGNATURE/.test(await probe({ ca: otherCa.cert.toString(), servername: 'localhost' })));
    let f = await lastFailure();
    assert.ok(/after receiving the hub certificate/.test(f.error) && /does not accept the hub certificate/.test(f.hint) && /TLS 1\.3/.test(f.offered) && /"localhost"/.test(f.offered), JSON.stringify(f));
    await probe({ ca: fs.readFileSync(path.join(dir, 'sc-certs', 'ca.crt')), servername: 'wrong.example' }); f = await lastFailure();
    assert.ok(/connects to "wrong\.example" but the hub certificate is only for .*localhost/.test(f.hint), JSON.stringify(f));
    await probe({ maxVersion: 'TLSv1.2', ca: fs.readFileSync(path.join(dir, 'sc-certs', 'ca.crt')) }); f = await lastFailure();
    assert.ok(/offered only TLS 1\.2/.test(f.error), JSON.stringify(f));
    await new Promise(res => { const s = require('net').connect(SCPORT, '127.0.0.1', () => s.end('GET / HTTP/1.1\r\n\r\n')); s.on('close', res); }); f = await lastFailure();
    assert.ok(/did not start TLS/.test(f.error) && /ws:\/\//.test(f.hint), JSON.stringify(f));
    const stranger = SC.certs.makeOperational(path.join(dir, 'other-ca'), otherCa, 'stranger', 'stranger', []);
    await probe({ ca: fs.readFileSync(path.join(dir, 'sc-certs', 'ca.crt')), servername: 'localhost', cert: fs.readFileSync(path.join(dir, 'other-ca', 'stranger.crt')), key: fs.readFileSync(path.join(dir, 'other-ca', 'stranger.key')) }); f = await lastFailure();
    assert.ok(/"stranger" rejected/.test(f.error) && /not in caFile/.test(f.hint), JSON.stringify(f)); assert.ok(stranger);
    ok('refused-connection diagnostics: untrusted hub certificate, name mismatch (SNI), TLS 1.2 only, plain ws://, node certificate from an unknown CA');

    // a node that closes right after the WebSocket upgrade (what Desigo CC did) is reported, with its request and the hub's response
    const quitter = await node('node-c'); quitter.end(); f = await lastFailure();
    assert.ok(/ms after the hub accepted its WebSocket upgrade, without sending a Connect-Request/.test(f.error) && /HTTP 101/.test(f.hint), JSON.stringify(f));
    assert.ok(/^GET \/hub HTTP\/1\.1/.test(f.request) && /Sec-WebSocket-Protocol: hub\.bsc\.bacnet\.org/.test(f.request) && /^HTTP\/1\.1 101/.test(f.response) && /"localhost"/.test(f.offered), JSON.stringify(f));
    assert.ok(/node request:\n\s+GET \/hub HTTP\/1\.1[\s\S]*hub response:\n\s+HTTP\/1\.1 101/.test(srv.output()), srv.output());
    ok('node closing right after the WebSocket upgrade is listed, with its HTTP request and the hub\'s 101 response (web page and console)');

    // the node test client (--sc-test), as run on a node's PC: .pfx with password, DER CA file
    if (cp.spawnSync('openssl', ['version']).status === 0) {
      cp.spawnSync('openssl', ['pkcs12', '-export', '-in', 'node-a.crt', '-inkey', 'node-a.key', '-out', 'node-a.pfx', '-passout', 'pass:pw1'], { cwd: path.join(dir, 'sc-certs') });
      const tc = a => cp.spawnSync(isExe ? entry : process.execPath, (isExe ? [] : [entry]).concat(a), { cwd: dir, encoding: 'utf8', timeout: 40000 });
      let t = tc(['--sc-test', 'wss://localhost:' + SCPORT + '/hub', '--sc-pfx', 'sc-certs/node-a.pfx', '--sc-pass', 'pw1', '--sc-ca', 'sc-certs/ca.cer']);
      assert.strictEqual(t.status, 0, t.stdout + t.stderr);
      for (const re of [/\[ OK \] TLS handshake - TLSv1\.3/, /\[ OK \] Hub certificate trusted/, /\[ OK \] Hub certificate matches "localhost"/, /\[ OK \] WebSocket upgrade/, /\[ OK \] BACnet\/SC Connect-Accept - our VMAC .* hub VMAC/, /\[ OK \] Who-Is .* 3 I-Am/, /Object_Name: "/, /\[ OK \] ReadProperty Object_Name - 3 of 3/, /\[ OK \] Disconnect/, /0 failed/]) assert.ok(re.test(t.stdout), re + '\n' + t.stdout);
      const rep = fs.readdirSync(dir).find(x => /^sc-test-.*\.txt$/.test(x)); assert.ok(rep && /Connect-Accept/.test(fs.readFileSync(path.join(dir, rep), 'utf8')));
      t = tc(['--sc-test', 'wss://wrong.example:' + SCPORT, '--sc-ip', '127.0.0.1', '--sc-pfx', 'sc-certs/node-a.pfx', '--sc-pass', 'pw1', '--sc-ca', 'sc-certs/ca.cer']);
      assert.strictEqual(t.status, 1); assert.ok(/\[FAIL\] Hub certificate matches "wrong\.example"/.test(t.stdout) && /stopping here like a strict node/.test(t.stdout), t.stdout);
      t = tc(['--sc-test', 'wss://localhost:' + SCPORT, '--sc-pfx', 'sc-certs/node-a.pfx', '--sc-pass', 'pw1', '--sc-ca', 'other-ca/ca.crt']);
      assert.strictEqual(t.status, 1); assert.ok(/\[FAIL\] Hub certificate trusted/.test(t.stdout), t.stdout);
      t = tc(['--sc-test', 'wss://localhost:' + SCPORT, '--sc-pfx', 'sc-certs/node-a.pfx', '--sc-pass', 'nope', '--sc-ca', 'sc-certs/ca.cer']);
      assert.ok(/wrong password/.test(t.stdout), t.stdout);
      t = tc(['--sc-test', 'wss://localhost:' + SCPORT, '--sc-pfx', 'sc-certs/node-a.pfx', '--sc-pass', 'pw1', '--sc-ca', 'sc-certs/ca.cer', '--sc-no-read', '--sc-keylog', 'client-keys.log']);
      const kl = f => fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '';
      for (const f of ['client-keys.log', 'hub-keys.log']) assert.ok(/^CLIENT_TRAFFIC_SECRET_0 [0-9a-f]{64} [0-9a-f]+$/m.test(kl(f)) && /SERVER_HANDSHAKE_TRAFFIC_SECRET/.test(kl(f)), f + ': ' + kl(f).slice(0, 300));
      const cr = kl('client-keys.log').split('\n').filter(l => l.startsWith('CLIENT_TRAFFIC_SECRET_0')).pop().split(' ')[1];
      assert.ok(kl('hub-keys.log').includes(cr), 'hub and client key logs agree');
      ok('TLS key log (keyLogFile / --sc-keylog) written by hub and test client in Wireshark format');
      ok('--sc-test node client: full run passes and writes a report; host-name mismatch, untrusted hub CA and wrong .pfx password reported');
    } else console.log('skip - --sc-test client tests (no openssl command)');

    // disconnect
    id = b.send(SC.FN.DISCONNECT_REQ); m = await b.wait(q => q.id === id && q.fn !== SC.FN.NPDU); assert.strictEqual(m.fn, SC.FN.DISCONNECT_ACK);
    await sleep(300); assert.ok(b.closed || b.wsClosed);
    ok('Disconnect-Request -> Disconnect-ACK and close');

    // heartbeat timeout (2 x 10 s configured) closes a silent node
    const z = await node('node-c'); await z.connect();
    const t0 = Date.now(); while (!z.closed && Date.now() - t0 < 25000) await sleep(200);
    assert.ok(z.closed && Date.now() - t0 > 15000); ok('silent node disconnected after 2 x heartbeat timeout');
    a2.end();
  } finally {
    const code = await stop(srv); assert.strictEqual(code, 0);
  }
  // identity is kept across restarts
  const id1 = JSON.parse(fs.readFileSync(path.join(dir, 'bacnet-sim-state-sc-identity.json'), 'utf8'));
  srv = await start(); const s3 = await getJson('/bacnet-sim/api/sc'); await stop(srv);
  assert.strictEqual(s3.vmac, id1.vmac); assert.strictEqual(s3.uuid, id1.uuid); ok('hub VMAC and Device UUID kept across restarts');
  // PKCS#12 (.pfx) certificate + DER CA file, as exported from Windows / AD CS (needs the openssl command to build the test files)
  const certs = path.join(dir, 'sc-certs'), ossl = a => cp.spawnSync('openssl', a, { cwd: certs, encoding: 'utf8' });
  if (ossl(['version']).status === 0) {
    assert.strictEqual(ossl(['pkcs12', '-export', '-in', 'hub.crt', '-inkey', 'hub.key', '-certfile', 'ca.crt', '-out', 'hub.pfx', '-passout', 'pass:s3cret']).status, 0);
    assert.strictEqual(ossl(['pkcs12', '-export', '-nokeys', '-in', 'hub.crt', '-out', 'nokey.pfx', '-passout', 'pass:s3cret']).status, 0);
    const legacyOk = ossl(['pkcs12', '-export', '-legacy', '-in', 'hub.crt', '-inkey', 'hub.key', '-out', 'old.pfx', '-passout', 'pass:s3cret']).status === 0;
    const base = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    const withPfx = (pfx, pw) => fs.writeFileSync(cfgFile, JSON.stringify(Object.assign({}, base, { scHub: Object.assign({}, base.scHub, { pfxFile: 'sc-certs/' + pfx, keyPassphrase: pw, caFile: 'sc-certs/ca.cer', certFile: 'missing.crt', keyFile: 'missing.key' }) })));
    withPfx('hub.pfx', 's3cret');
    srv = await start();
    try {
      const p = await node('node-b'); const m = await p.connect(); assert.strictEqual(m.fn, SC.FN.CONNECT_ACCEPT);
      const chain = p.sock.getPeerCertificate(true); assert.ok(/BACnet-Sim hub/.test(chain.subject.CN) && /lab CA/.test(chain.issuerCertificate.subject.CN));
      p.end();
    } finally { await stop(srv); }
    ok('pfxFile + keyPassphrase (certificate, key and chain in one .pfx) with a DER caFile: node connects');
    withPfx('hub.pfx', 'wrong'); r = runSync([]); assert.notStrictEqual(r.status, 0); assert.ok(/wrong password/.test(r.stderr), r.stderr);
    withPfx('nokey.pfx', 's3cret'); r = runSync([]); assert.ok(/contains no private key/.test(r.stderr), r.stderr);
    if (legacyOk) { withPfx('old.pfx', 's3cret'); r = runSync([]); assert.ok(/RC2/.test(r.stderr), r.stderr); }
    fs.writeFileSync(cfgFile, JSON.stringify(base));
    ok('pfxFile errors explained: wrong password, no private key' + (legacyOk ? ', old RC2 encryption' : ''));
  } else console.log('skip - pfxFile tests (no openssl command)');
  // missing certificate files: clear message
  fs.renameSync(path.join(dir, 'sc-certs', 'hub.key'), path.join(dir, 'sc-certs', 'hub.key.bak'));
  r = runSync([]); assert.notStrictEqual(r.status, 0); assert.ok(/keyFile .* not found[\s\S]*--sc-make-certs/.test(r.stderr), r.stderr);
  ok('missing hub key -> clear error pointing at --sc-make-certs');
  console.log('\nall ' + n + ' BACnet/SC hub tests passed');
  fs.rmSync(dir, { recursive: true, force: true });
})().catch(e => { console.error('FAILED:', e); process.exit(1); });

// PKCS#10 request for the CSR test (minimal DER writer, independent of the module's own)
function makeCsr(kp, cn) {
  const der = (tag, body) => { const n = body.length, l = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255]; return Buffer.concat([Buffer.from([tag, ...l]), body]); };
  const seq = (...c) => der(0x30, Buffer.concat(c));
  const name = seq(der(0x31, seq(Buffer.from('0603550403', 'hex'), der(0x0C, Buffer.from(cn)))));
  const info = seq(Buffer.from([2, 1, 0]), name, kp.publicKey.export({ type: 'spki', format: 'der' }), Buffer.from([0xA0, 0]));
  const sig = crypto.sign('sha256', info, kp.privateKey);
  return seq(info, seq(Buffer.from('06082a8648ce3d040302', 'hex')), der(0x03, Buffer.concat([Buffer.from([0]), sig])));
}
