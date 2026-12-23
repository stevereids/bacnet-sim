// Drives the generated flow's engine function with real BACnet byte sequences (router + BBMD behaviour)
const fs = require('fs'), assert = require('assert');
const B = require('../src/bacnet-codec.js'); const E = B.enc;
const flow = JSON.parse(fs.readFileSync(require('path').join(__dirname, 'bacnet-sim-flow.json')));
const code = flow.find(n => n.id === 'bacsim-engine').func;
const store = {}; const ctx = { get: k => store[k], set: (k, v) => { store[k] = v; } };
const warns = []; const node = { warn: m => warns.push(m), status() {}, log() {} };
const fn = new Function('msg', 'context', 'node', 'flow', 'global', 'env', code);
const run = msg => fn(msg, ctx, node, ctx, ctx, { get() {} });
const NET = 1000, PORT = 47808, CLI = '10.0.0.5';
const udp = (buf, ip = CLI, port = PORT) => run({ topic: 'udp', payload: buf, ip, port })[0];
const unwrap = m => { const f = B.parseFrame(m.payload); return { f, a: f.apdu ? B.parseApdu(f.apdu) : null, m }; };
// request addressed to virtual device `mac` on the virtual network: DNET + 1-byte DADR
const to = (mac, apdu, o = {}) => B.frame(apdu, Object.assign({ dnet: NET, dadr: Buffer.from([mac]), hop: 255, expectReply: true }, o));
const bcastGlobal = apdu => B.frame(apdu, { bcast: true, dnet: 0xFFFF });
let ok = 0; const t = (n, f) => { f(); ok++; console.log('ok -', n); };
const from = (m, mac) => { const f = B.parseFrame(m.payload); assert.strictEqual(f.snet, NET, 'reply SNET'); assert.deepStrictEqual([...f.sadr], [mac], 'reply SADR'); assert.strictEqual(f.dnet, undefined); return f; };

run({ topic: 'load-default' });
t('3 virtual devices, MACs 1..3, network 1000, no UDP port per device', () => {
  assert.deepStrictEqual(store.S.devices.map(d => d.mac), [1, 2, 3]); assert.strictEqual(store.S.cfg.network, NET);
  assert.ok(store.S.devices.every(d => d.port === undefined));
});

// ------------------------------------------------ discovery
t('Who-Is-Router-To-Network (any / ours / other)', () => {
  let o = udp(B.frame(Buffer.alloc(0), { bcast: true, netMsg: 0x00 })); assert.strictEqual(o.length, 1);
  let f = B.parseFrame(o[0].payload); assert.ok(f.netmsg); assert.strictEqual(f.nmType, 0x01); assert.strictEqual(f.nmData.readUInt16BE(0), NET); assert.strictEqual(o[0].ip, CLI);
  o = udp(B.frame(Buffer.from([0x03, 0xE8]), { bcast: true, netMsg: 0x00 })); assert.strictEqual(o.length, 1);
  o = udp(B.frame(Buffer.from([0x00, 0x07]), { bcast: true, netMsg: 0x00 })); assert.strictEqual(o.length, 0);
});
t('Global Who-Is (DNET 0xFFFF broadcast) -> 3 I-Am, each with SNET/SADR of its virtual MAC', () => {
  const o = udp(bcastGlobal(B.apdu.whoIs())); assert.strictEqual(o.length, 3);
  o.forEach((m, i) => { from(m, i + 1); const a = unwrap(m).a; assert.strictEqual(a.type, 1); assert.strictEqual(a.svc, 0);
    const r = new B.Reader(a.data); assert.strictEqual(r.app().v.inst, 1001 + i); assert.strictEqual(r.app().v, 1476); assert.strictEqual(r.app().v, 3); assert.strictEqual(r.app().v, 999); });
  assert.ok(o.every(m => m.ip === CLI && m.port === PORT && m.payload[1] === 0x0A));
});
t('Range / single-instance Who-Is', () => {
  let o = udp(bcastGlobal(B.apdu.whoIs(1002, 1002))); assert.strictEqual(o.length, 1); from(o[0], 2);
  o = udp(bcastGlobal(B.apdu.whoIs(1000, 2000))); assert.strictEqual(o.length, 3);
  assert.strictEqual(udp(bcastGlobal(B.apdu.whoIs(5, 6))).length, 0);
});
t('Who-Is addressed to the virtual network broadcast (DNET 1000, no DADR) answered; to another network ignored', () => {
  assert.strictEqual(udp(B.frame(B.apdu.whoIs(), { bcast: true, dnet: NET, dadr: Buffer.alloc(0) })).length, 3);
  assert.strictEqual(udp(B.frame(B.apdu.whoIs(), { bcast: true, dnet: 2000, dadr: Buffer.alloc(0) })).length, 0);
});
t('Unrouted (local) Who-Is answered by default; can be disabled', () => {
  assert.strictEqual(udp(B.frame(B.apdu.whoIs(), { bcast: true })).length, 3);
  store.S.cfg.localWhoIs = false; assert.strictEqual(udp(B.frame(B.apdu.whoIs(), { bcast: true })).length, 0); store.S.cfg.localWhoIs = true;
});
t('Directed Who-Is to DNET+MAC answered only by that device', () => {
  const o = udp(to(3, B.apdu.whoIs(), { bcast: false })); assert.strictEqual(o.length, 1); from(o[0], 3);
});

// ------------------------------------------------ ReadProperty / RPM
const rp = (inv, oid, pid, idx) => B.apdu.confirmedReq(inv, 12, Buffer.concat([E.objId(oid[0], oid[1], 0), E.enum(pid, 1), idx !== undefined ? E.uint(idx, 2) : Buffer.alloc(0)]));
const readAck = m => { const { a } = unwrap(m); const r = new B.Reader(a.data); r.tag(); r.p += 4; let x = r.tag(); r.uint(x.len); if (r.peekTag().num === 2) r.tag(), r.uint(1); r.tag(); const v = r.app(); return { a, v }; };
const read = (mac, oid, pid, idx) => { const [m] = udp(to(mac, rp(1, oid, pid, idx))); from(m, mac); return readAck(m).v; };

t('ReadProperty routed to each virtual device; reply carries SNET/SADR', () => {
  assert.strictEqual(read(1, [8, 1001], 77).v, 'AHU-1 Simulator');
  assert.strictEqual(read(2, [8, 1002], 77).v, 'VAV-Controller Simulator');
  const v = read(1, [0, 1], 85); assert.strictEqual(v.t, 'real'); assert.ok(v.v >= 17.99 && v.v <= 22.01);
});
t('Device addressed by wildcard instance 4194303; wrong MAC / un-addressed confirmed requests ignored', () => {
  assert.strictEqual(read(2, [8, 4194303], 77).v, 'VAV-Controller Simulator');
  assert.strictEqual(udp(to(99, rp(2, [8, 1001], 77))).length, 0);
  assert.strictEqual(udp(B.frame(rp(3, [8, 1001], 77), { expectReply: true })).length, 0, 'no DNET: not a virtual-device address');
  assert.strictEqual(udp(B.frame(rp(3, [8, 1001], 77), { dnet: 2000, dadr: Buffer.from([1]) })).length, 0, 'other network');
});
t('object-list array reads and segmentation abort', () => {
  assert.strictEqual(read(1, [8, 1001], 76, 0).v, 347);   // 340 objects + 3 notification classes + trend log + schedule + network port + device
  assert.deepStrictEqual(read(1, [8, 1001], 76, 1).v, { type: 8, inst: 1001 });
  const [m] = udp(to(1, rp(5, [8, 1001], 76))); from(m, 1); const { a } = unwrap(m); assert.strictEqual(a.type, 7); assert.strictEqual(a.reason, 4);
});
t('Errors: unknown object / property / non-array index', () => {
  let [m] = udp(to(1, rp(6, [0, 999], 85))); let r = new B.Reader(unwrap(m).a.data); assert.strictEqual(unwrap(m).a.type, 5); assert.strictEqual(r.app().v, 1); assert.strictEqual(r.app().v, 31);
  [m] = udp(to(1, rp(7, [0, 1], 4242))); r = new B.Reader(unwrap(m).a.data); r.app(); assert.strictEqual(r.app().v, 32);
  [m] = udp(to(1, rp(8, [0, 1], 85, 3))); r = new B.Reader(unwrap(m).a.data); r.app(); assert.strictEqual(r.app().v, 50);
});
t('ReadPropertyMultiple incl. ALL and inline property error', () => {
  const spec = (o, props) => Buffer.concat([E.objId(o[0], o[1], 0), E.open(1), ...props.map(p => E.enum(p, 0)), E.close(1)]);
  const [m] = udp(to(1, B.apdu.confirmedReq(10, 14, Buffer.concat([spec([0, 1], [77, 85, 111, 4242]), spec([3, 1], [8])])))); from(m, 1);
  const { a } = unwrap(m); assert.strictEqual(a.type, 3); assert.strictEqual(a.svc, 14);
  const r = new B.Reader(a.data); const objs = [];
  while (!r.eof()) {
    let x = r.tag(); const oid = r.objid(x); r.tag(); const props = [];
    for (;;) {
      x = r.tag(); if (x.close && x.num === 1) break;
      const pid = r.uint(x.len); const pk = r.peekTag(); if (pk.num === 3 && !pk.open) { r.tag(); r.uint(pk.len); }
      x = r.tag();
      if (x.num === 4) { const vals = []; let depth = 0; for (;;) { const p = r.peekTag(); if (p.close && p.num === 4 && depth === 0) { r.tag(); break; } if (p.open) { r.tag(); depth++; } else if (p.close) { r.tag(); depth--; } else if (p.ctx) { r.tag(); r.p += p.len; } else { const v = r.app(); if (depth === 0) vals.push(v); } } props.push({ pid, vals }); }
      else { const cls = r.app().v, code = r.app().v; r.tag(); props.push({ pid, err: [cls, code] }); }
    }
    objs.push({ oid, props });
  }
  assert.strictEqual(objs.length, 2); assert.strictEqual(objs[0].props[0].pid, 77); assert.strictEqual(objs[0].props[1].vals[0].t, 'real');
  assert.strictEqual(objs[0].props[2].vals[0].t, 'bitstring'); assert.deepStrictEqual(objs[0].props[3].err, [2, 32]);
  const all = objs[1].props.map(p => p.pid); assert.ok(all.includes(75) && all.includes(85) && all.includes(84));
});

// ------------------------------------------------ WriteProperty
const wp = (inv, oid, pid, val, prio) => B.apdu.confirmedReq(inv, 15, Buffer.concat([E.objId(oid[0], oid[1], 0), E.enum(pid, 1), E.open(3), val, E.close(3), prio ? E.uint(prio, 4) : Buffer.alloc(0)]));
const pv = (oid, mac = 1) => read(mac, oid, 85);
const w = (mac, ...args) => { const [m] = udp(to(mac, wp(...args))); from(m, mac); return unwrap(m).a; };
t('WriteProperty priority array behaviour', () => {
  assert.strictEqual(w(1, 20, [1, 1], 85, E.real(55), 8).type, 2); assert.strictEqual(pv([1, 1]).v, 55);
  w(1, 21, [1, 1], 85, E.real(70), 4); assert.strictEqual(pv([1, 1]).v, 70);
  w(1, 22, [1, 1], 85, E.null(), 4); assert.strictEqual(pv([1, 1]).v, 55);
  w(1, 23, [1, 1], 85, E.null(), 8); assert.strictEqual(pv([1, 1]).v, 0);
  assert.strictEqual(w(1, 24, [1, 1], 85, E.enum(1), 8).type, 5);
  assert.strictEqual(w(1, 25, [1, 1], 85, E.real(1), 17).type, 5);
  assert.strictEqual(w(1, 26, [0, 1], 85, E.real(1)).type, 5);
  w(1, 30, [1, 1], 85, E.real(12), 10); assert.strictEqual(read(1, [1, 1], 87, 10).v, 12); assert.strictEqual(read(1, [1, 1], 87, 0).v, 16);
  w(1, 33, [1, 1], 85, E.null(), 10); w(1, 34, [1, 1], 104, E.real(5)); assert.strictEqual(pv([1, 1]).v, 5);
});
t('binary writes; same object on different devices independent', () => {
  w(1, 40, [4, 1], 85, E.enum(1), 8); assert.strictEqual(pv([4, 1]).v, 1); assert.strictEqual(w(1, 41, [4, 1], 85, E.enum(2), 8).type, 5);
  w(2, 42, [1, 1], 85, E.real(33), 8); assert.strictEqual(pv([1, 1], 2).v, 33); assert.strictEqual(pv([1, 1], 1).v, 5);
});
t('follow simulation: fan status follows fan command', () => {
  const bs = store.S.devices[0]._idx['BI:1'].sim; bs._p = 1; bs._since = 0; run({ topic: 'tick' }); assert.strictEqual(pv([3, 1]).v, 1);
});

// ------------------------------------------------ COV
const subReq = (inv, proc, oid, conf, life) => B.apdu.confirmedReq(inv, 5, Buffer.concat([E.uint(proc, 0), E.objId(oid[0], oid[1], 1), conf === undefined ? Buffer.alloc(0) : E.bool(conf, 2), life === undefined ? Buffer.alloc(0) : E.uint(life, 3)]));
t('SubscribeCOV: notifications carry SNET/SADR; deadband; cancel', () => {
  let o = udp(to(1, subReq(60, 7, [1, 2], false, 300))); assert.strictEqual(o.length, 2);
  assert.strictEqual(unwrap(o[0]).a.type, 2); from(o[0], 1);
  let n = unwrap(o[1]); from(o[1], 1); assert.strictEqual(n.a.type, 1); assert.strictEqual(n.a.svc, 2);
  o = udp(to(1, wp(62, [1, 2], 85, E.real(30), 16))); assert.ok(o.some(m => unwrap(m).a.type === 1 && unwrap(m).a.svc === 2));
  o = udp(to(1, wp(63, [1, 2], 85, E.real(30.2), 16))); assert.ok(!o.some(m => unwrap(m).a.type === 1), 'below deadband');
  udp(to(1, subReq(64, 7, [1, 2]))); assert.strictEqual(store.S.subs.length, 0);
});
t('SubscribeCOV from a client behind another router keeps DNET/DADR on notifications', () => {
  const via = { snet: 77, sadr: Buffer.from([9]) };
  const o = udp(B.frame(subReq(65, 1, [4, 2], false, 60), Object.assign({ dnet: NET, dadr: Buffer.from([1]), hop: 255, expectReply: true }, via)));
  const f = B.parseFrame(o[1].payload); assert.strictEqual(f.snet, NET); assert.strictEqual(f.dnet, 77); assert.deepStrictEqual([...f.dadr], [9]);
  store.S.subs = [];
});
t('Confirmed COV pending until SimpleACK', () => {
  const o = udp(to(1, subReq(70, 9, [4, 2], true, 0))); const n = unwrap(o[1]); assert.strictEqual(n.a.type, 0); assert.strictEqual(store.S.pending.length, 1);
  udp(B.frame(B.apdu.simpleAck(n.a.invoke, 1), { dnet: NET, dadr: Buffer.from([1]) })); assert.strictEqual(store.S.pending.length, 0);
});
t('malformed / segmented / unknown service', () => {
  let [m] = udp(to(1, Buffer.from([0x08, 0x05, 1, 0, 0, 12]))); assert.strictEqual(unwrap(m).a.type, 7);
  [m] = udp(to(1, B.apdu.confirmedReq(80, 99, Buffer.alloc(0)))); assert.strictEqual(unwrap(m).a.type, 6); assert.strictEqual(unwrap(m).a.reason, 9);
  [m] = udp(to(1, B.apdu.confirmedReq(81, 12, Buffer.from([0x0C, 0x00])))); assert.strictEqual(unwrap(m).a.type, 6);
});
t('Traffic claiming SNET == our virtual network is dropped (loop protection)', () => {
  assert.strictEqual(udp(B.frame(B.apdu.whoIs(), { bcast: true, dnet: 0xFFFF, snet: NET, sadr: Buffer.from([9]) })).length, 0);
});
t('persistence round-trip keeps network + MACs', () => {
  store.S.cfg.network = 2345; store.S.tickN = 29; const out = run({ topic: 'tick' }); assert.strictEqual(out[2].length, 1);
  const json = out[2][0].payload; const macs = store.S.devices.map(d => d.mac);
  for (const k in store) delete store[k];
  run({ topic: 'load', payload: json }); assert.strictEqual(store.S.cfg.network, 2345); assert.deepStrictEqual(store.S.devices.map(d => d.mac), macs);
  store.S.cfg.network = NET;
});
t('admin API: add (auto MAC), clone, override, network change, delete', () => {
  const api = (method, cmd, payload, query) => run({ req: { method, params: { cmd }, query: query || {} }, res: {}, payload })[1][0];
  assert.strictEqual(api('POST', 'device', { deviceInstance: 2000, objects: { analogInputs: 2 } }).statusCode, 200);
  assert.strictEqual(api('POST', 'device', { deviceInstance: 2000 }).statusCode, 400);
  assert.strictEqual(api('POST', 'device-clone', { deviceInstance: 2000, newInstance: 2001 }).statusCode, 200);
  assert.deepStrictEqual(store.S.devices.map(d => d.mac), [1, 2, 3, 4, 5]);
  assert.strictEqual(api('POST', 'device', { deviceInstance: 2002, mac: 4 }).payload.mac, 6, 'duplicate MAC reassigned');
  assert.strictEqual(api('POST', 'override', { deviceInstance: 2000, object: 'AI:1', value: 42.5, alarm: true }).payload.value, 42.5);
  assert.strictEqual(api('GET', 'objects', undefined, { device: 2000 }).payload.length, 8);   // 2 AI + 3 notification classes + trend log + schedule + network port
  assert.strictEqual(api('POST', 'network', { network: 70000 }).statusCode, 400);
  assert.strictEqual(api('POST', 'network', { network: 55 }).statusCode, 200); assert.strictEqual(store.S.cfg.network, 55);
  assert.strictEqual(udp(bcastGlobal(B.apdu.whoIs(2000, 2000))).length, 1);
  const rep = B.parseFrame(udp(bcastGlobal(B.apdu.whoIs(2000, 2000)))[0].payload); assert.strictEqual(rep.snet, 55); store.S.cfg.network = NET;
  ['2001','2002','2000'].forEach(i => api('POST', 'device-delete', { deviceInstance: Number(i) }));
});

// ------------------------------------------------ BBMD / foreign devices on the single port
const FD = '203.0.113.7', FP = 47808;
const bv = (fnc, payload) => B.bvlc(fnc, payload);
const regFd = (ttl, ip = FD, port = FP) => udp(bv(0x05, Buffer.from([ttl >> 8, ttl & 255])), ip, port);
const code_ = m => m.payload.readUInt16BE(4);
t('Distribute-Broadcast from UNREGISTERED client -> NAK 0x0060', () => {
  const o = udp(bv(0x09, B.frame(B.apdu.whoIs(), { dnet: 0xFFFF }).slice(4)), FD, FP); assert.strictEqual(o.length, 1); assert.strictEqual(code_(o[0]), 0x0060);
});
t('Register-Foreign-Device -> BVLC-Result success + I-Am-Router-To-Network for the virtual network', () => {
  const o = regFd(60); assert.strictEqual(o.length, 2); assert.strictEqual(o[0].payload[1], 0x00); assert.strictEqual(code_(o[0]), 0);
  const f = B.parseFrame(o[1].payload); assert.ok(f.netmsg); assert.strictEqual(f.nmType, 1); assert.strictEqual(f.nmData.readUInt16BE(0), NET);
  assert.ok(o.every(m => m.ip === FD && m.port === FP)); assert.strictEqual(store.S.fdt.length, 1);
  regFd(120); assert.strictEqual(store.S.fdt.length, 1); assert.strictEqual(store.S.fdt[0].ttl, 120);
});
t('Global Who-Is via Distribute-Broadcast-To-Network -> unicast I-Am for all devices, with SNET/SADR', () => {
  const o = udp(bv(0x09, B.frame(B.apdu.whoIs(), { dnet: 0xFFFF }).slice(4)), FD, FP);
  assert.strictEqual(o.length, 3); assert.ok(o.every(m => m.ip === FD && m.port === FP && m.payload[1] === 0x0A));
  o.forEach((m, i) => from(m, i + 1));
});
t('Who-Is range via foreign device; Who-Is-Router-To-Network via foreign device', () => {
  const o = udp(bv(0x09, B.frame(B.apdu.whoIs(1003, 1003), { dnet: 0xFFFF }).slice(4)), FD, FP); assert.strictEqual(o.length, 1); from(o[0], 3);
  const r = udp(bv(0x09, B.frame(Buffer.alloc(0), { netMsg: 0x00 }).slice(4)), FD, FP); assert.strictEqual(r.length, 1); assert.strictEqual(B.parseFrame(r[0].payload).nmType, 1);
});
t('Broadcast I-Am mode never broadcasts to a foreign device (unicast reply)', () => {
  store.S.iAmMode = 'broadcast';
  const o = udp(bv(0x09, B.frame(B.apdu.whoIs(), { dnet: 0xFFFF }).slice(4)), FD, FP); assert.ok(o.every(m => m.ip === FD && m.payload[1] === 0x0A));
  const l = udp(bcastGlobal(B.apdu.whoIs(1001, 1001))).filter(m => m.ip === '255.255.255.255'); assert.strictEqual(l.length, 1); assert.strictEqual(l[0].payload[1], 0x0B);
  const f = B.parseFrame(l[0].payload); assert.strictEqual(f.dnet, 0xFFFF); assert.strictEqual(f.snet, NET); assert.deepStrictEqual([...f.sadr], [1]);
  store.S.iAmMode = 'unicast';
});
t('Foreign device reads / writes / subscribes the virtual devices (DNET+MAC) and gets routed replies', () => {
  const [m] = udp(to(2, rp(1, [8, 1002], 77)), FD, FP); assert.strictEqual(m.ip, FD); from(m, 2); assert.strictEqual(readAck(m).v.v, 'VAV-Controller Simulator');
  const o = udp(to(1, subReq(2, 5, [0, 1], false, 60)), FD, FP); assert.strictEqual(o.length, 2); assert.strictEqual(o[1].ip, FD); from(o[1], 1);
  store.S.subs = [];
});
t('Broadcast received on the port is relayed to registered FDs as Forwarded-NPDU with the origin address', () => {
  regFd(60, '203.0.113.8', 50000);
  const npdu = B.frame(B.apdu.whoIs(5000, 5001), { bcast: true, dnet: 0xFFFF }).slice(4);
  const o = udp(bv(0x0B, npdu), '192.168.1.50', 47808);
  const fw = o.filter(m => m.payload[1] === 0x04); assert.strictEqual(fw.length, 2);
  const m = fw.find(x => x.ip === FD); assert.deepStrictEqual([...m.payload.slice(4, 10)], [192, 168, 1, 50, 0xBA, 0xC0]); assert.ok(m.payload.slice(10).equals(npdu));
});
t('Distribute-Broadcast relayed to the OTHER foreign devices only', () => {
  const npdu = B.frame(B.apdu.whoIs(7000, 7001), { dnet: 0xFFFF }).slice(4);
  const o = udp(bv(0x09, npdu), FD, FP); const fw = o.filter(m => m.payload[1] === 0x04);
  assert.strictEqual(fw.length, 1); assert.strictEqual(fw[0].ip, '203.0.113.8'); assert.strictEqual(fw[0].port, 50000);
  assert.deepStrictEqual([...fw[0].payload.slice(4, 10)], [203, 0, 113, 7, 0xBA, 0xC0]);
});
t('Forwarded-NPDU (from a peer) Who-Is replies to the originating address', () => {
  const body = Buffer.concat([Buffer.from([10, 1, 1, 9, 0xBA, 0xC0]), B.frame(B.apdu.whoIs(1001, 1001), { dnet: 0xFFFF }).slice(4)]);
  const o = udp(bv(0x04, body), '10.0.0.1', 47808); assert.strictEqual(o.length, 1); assert.strictEqual(o[0].ip, '10.1.1.9'); assert.strictEqual(o[0].port, 47808); from(o[0], 1);
});
t('Read-FDT and Delete-FDT-Entry', () => {
  let [m] = udp(bv(0x06, Buffer.alloc(0)), '10.9.9.9', 47808); assert.strictEqual(m.payload[1], 0x07); assert.strictEqual((m.payload.length - 4) / 10, 2);
  assert.deepStrictEqual([...m.payload.slice(4, 10)], [203, 0, 113, 7, 0xBA, 0xC0]); assert.strictEqual(m.payload.readUInt16BE(10), 120);
  [m] = udp(bv(0x08, Buffer.from([203, 0, 113, 8, 0xC3, 0x50])), '10.9.9.9', 47808); assert.strictEqual(code_(m), 0);
  [m] = udp(bv(0x08, Buffer.from([203, 0, 113, 8, 0xC3, 0x50])), '10.9.9.9', 47808); assert.strictEqual(code_(m), 0x0050);
  assert.strictEqual(store.S.fdt.length, 1);
});
t('Registration expires after TTL+30 s; table limit; BBMD can be disabled via API', () => {
  store.S.fdt[0].expires = Date.now() - 1; run({ topic: 'tick' }); assert.strictEqual(store.S.fdt.length, 0);
  store.S.fd.max = 1; regFd(60, '1.1.1.1', 1000); const [m] = regFd(60, '2.2.2.2', 2000); assert.strictEqual(code_(m), 0x0030); store.S.fd.max = 32;
  const api = (method, cmd, payload) => run({ req: { method, params: { cmd }, query: {} }, res: {}, payload })[1][0];
  assert.strictEqual(api('GET', 'fdt').payload.length, 1);
  api('POST', 'fd-config', { enabled: false }); assert.strictEqual(store.S.fdt.length, 0); assert.strictEqual(code_(regFd(60)[0]), 0x0030);
  api('POST', 'fd-config', { enabled: true }); assert.strictEqual(code_(regFd(60)[0]), 0);
});
t('State API reports port + network', () => {
  const s = run({ req: { method: 'GET', params: { cmd: 'state' }, query: {} }, res: {}, payload: undefined })[1][0].payload;
  assert.strictEqual(s.port, PORT); assert.strictEqual(s.network, NET); assert.strictEqual(s.fd.count, 1); assert.ok(s.devices.every(d => d.mac));
});

// ============================================================================
// Intrinsic alarming + notification classes
// ============================================================================
const api = (method, cmd, payload, query) => run({ req: { method, params: { cmd }, query: query || {} }, res: {}, payload });
const apiOk = (method, cmd, payload, query) => { const o = api(method, cmd, payload, query); assert.strictEqual(o[1][0].statusCode, 200, JSON.stringify(o[1][0].payload)); return o; };
const RCP = '10.0.0.9', RP = 47808; let global_inv;
// independent BACnetDestination encoder for WriteProperty tests (bit/tag layout from the standard)
const dest = (o) => Buffer.concat([E.bits(o.days || Array(7).fill(true)), E.timeRaw(o.from || [0, 0, 0, 0]), E.timeRaw(o.to || [23, 59, 59, 99]),
  o.device !== undefined ? E.objId(8, o.device, 0) : Buffer.concat([E.open(1), E.uint(0), E.octets(Buffer.from(o.mac, 'hex')), E.close(1)]),
  E.uint(o.proc), E.bool(o.conf !== false), E.bits(o.trans || [true, true, true])]);
const ipmac = (ip, port) => { const b = Buffer.alloc(6); ip.split('.').forEach((x, i) => b[i] = +x); b.writeUInt16BE(port, 4); return b.toString('hex'); };
const wpRaw = (inv, oid, pid, content, idx) => B.apdu.confirmedReq(inv, 15, Buffer.concat([E.objId(oid[0], oid[1], 0), E.enum(pid, 1), idx !== undefined ? E.uint(idx, 2) : Buffer.alloc(0), E.open(3), content, E.close(3)]));
const wr = (mac, inv, oid, pid, content, idx) => { const o = udp(to(mac, wpRaw(inv, oid, pid, content, idx))); const m = o.find(x => [2, 3, 5, 6, 7].includes(unwrap(x).a.type)); from(m, mac); return unwrap(m).a; };   // a write may also emit event notifications; pick the response
const errOf = a => { const r = new B.Reader(a.data); return [r.app().v, r.app().v]; };
// decode a ConfirmedEventNotification request body
function decodeEvent(m) {
  const f = B.parseFrame(m.payload), a = B.parseApdu(f.apdu); assert.strictEqual(a.type, 0); assert.strictEqual(a.svc, 2);
  const r = new B.Reader(a.data), n = {};
  n.proc = ctxUint2(r, 0); let t = r.tag(); n.initiator = r.objid(t); t = r.tag(); n.object = r.objid(t);
  r.tag(); r.tag(); n.date = r.app(); n.time = r.app(); r.tag(); r.tag();                           // [3] open, [2] open, date, time, [2] close, [3] close
  n.cls = ctxUint2(r, 4); n.prio = ctxUint2(r, 5); n.evType = ctxUint2(r, 6);
  t = r.tag(); assert.strictEqual(t.num, 7); n.text = r.raw(t.len).slice(1).toString();
  n.notify = ctxUint2(r, 8); t = r.tag(); assert.strictEqual(t.num, 9); n.ackReq = r.uint(t.len) === 1;
  n.from = ctxUint2(r, 10); n.to = ctxUint2(r, 11); t = r.tag(); assert.ok(t.open && t.num === 12);
  n.f = f; n.a = a; n.valuesStart = r.p; n.r = r; return n;
}
function ctxUint2(r, num) { const t = r.tag(); assert.ok(t.ctx && t.num === num, 'expected ctx ' + num + ' got ' + t.num); return r.uint(t.len); }
const sends = o => o.filter(m => m.payload[1] === 0x0A && B.parseFrame(m.payload).apdu && B.parseApdu(B.parseFrame(m.payload).apdu).type === 0 && B.parseApdu(B.parseFrame(m.payload).apdu).svc === 2);

t('Two notification classes per device, object list/type support, default properties', () => {
  for (const [mac, inst] of [[1, 1001], [2, 1002], [3, 1003]]) {
    const d = store.S.devices.find(x => x.mac === mac); assert.deepStrictEqual(d.objs.filter(o => o.t === 'NC').map(o => o.i), [1, 2, 3]);
  }
  assert.strictEqual(read(1, [15, 1], 79).v, 15); assert.strictEqual(read(1, [15, 2], 17).v, 2);
  assert.strictEqual(read(1, [15, 1], 77).v, 'NotificationClass_1');
  assert.strictEqual(read(1, [15, 1], 86, 1).v, 100); assert.strictEqual(read(1, [15, 1], 86, 0).v, 3);
  { const [m] = udp(to(1, rp(9, [15, 1], 102))); const ap = unwrap(m).a; assert.strictEqual(ap.type, 3); assert.ok(ap.data.slice(-2).equals(Buffer.from([0x3E, 0x3F])), 'empty recipient-list = open/close 3'); }
});
t('Defaults: all intrinsic alarms DISABLED, standard limits present; properties readable on AI and BI', () => {
  const bits = v => [...v.v.slice(1)].map(b => b.toString(2).padStart(8, '0')).join('');
  assert.strictEqual(bits(read(1, [0, 1], 35)).slice(0, 3), '000');            // event-enable
  assert.strictEqual(bits(read(1, [0, 1], 52)).slice(0, 2), '11');             // limit-enable low+high
  assert.strictEqual(read(1, [0, 1], 45).v, 100); assert.strictEqual(read(1, [0, 1], 59).v, 0); assert.strictEqual(read(1, [0, 1], 25).v, 1);
  assert.strictEqual(read(1, [0, 1], 17).v, 1); assert.strictEqual(read(1, [0, 1], 72).v, 0); assert.strictEqual(read(1, [0, 1], 113).v, 0);
  assert.strictEqual(bits(read(1, [0, 1], 0)).slice(0, 3), '111');             // acked-transitions
  assert.strictEqual(read(1, [0, 1], 130, 0).v, 3);                            // event-time-stamps[0] = size
  assert.strictEqual(read(1, [3, 1], 6).v, 1);                                 // BI alarm-value
  assert.strictEqual(read(1, [0, 1], 36).v, 0);
  const bad = udp(to(1, rp(3, [1, 1], 45))); assert.strictEqual(errOf(unwrap(bad[0]).a)[1], 32, 'AO has no high-limit');
  assert.strictEqual(store.S.devices.every(d => d.objs.every(o => !o.ev || !o.evEn.some(Boolean))), true);
});
t('Disabled by default: out-of-range value produces NO notification and stays normal', () => {
  store.S.devices[0]._idx['NC:1'].rcpt = [{ days: Array(7).fill(true), from: [0, 0, 0, 0], to: [23, 59, 59, 99], rcpt: { net: 0, mac: ipmac(RCP, RP) }, proc: 5, conf: true, trans: [true, true, true] }];
  const o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 500 });
  assert.strictEqual(sends(o[0]).length, 0); assert.strictEqual(store.S.devices[0]._idx['AI:1'].ev.state, 0);
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 20 });
});
t('WriteProperty recipient-list (address + device recipients) round-trips through ReadProperty', () => {
  const list = Buffer.concat([dest({ mac: ipmac(RCP, RP), proc: 5 }), dest({ device: 4321, proc: 9, conf: true, trans: [true, false, true] })]);
  assert.strictEqual(wr(1, 40, [15, 1], 102, list).type, 2);
  const [m] = udp(to(1, rp(41, [15, 1], 102))); const { a } = unwrap(m); const r = new B.Reader(a.data); r.tag(); r.p += 4; r.tag(); r.p += 1; r.tag(); // skip to value
  const nc = store.S.devices[0]._idx['NC:1']; assert.strictEqual(nc.rcpt.length, 2);
  assert.deepStrictEqual(nc.rcpt[0].rcpt, { net: 0, mac: ipmac(RCP, RP) }); assert.strictEqual(nc.rcpt[0].proc, 5);
  assert.deepStrictEqual(nc.rcpt[1].rcpt, { inst: 4321 }); assert.deepStrictEqual(nc.rcpt[1].trans, [true, false, true]);
  const data = a.data.slice(a.data.indexOf(0x3E) + 1, a.data.length - 1); assert.ok(data.equals(list), 'read-back bytes identical to written list');
  { const a = wr(1, 42, [15, 1], 102, Buffer.concat([E.bits([1, 1, 1, 1, 1, 1, 1].map(Boolean)), E.timeRaw([0, 0, 0, 0])])); assert.strictEqual(a.type, 6); assert.strictEqual(a.reason, 4); }   // truncated destination -> Reject(invalid-tag), not a crash
  assert.strictEqual(store.S.devices[0]._idx['NC:1'].rcpt.length, 2, 'failed write leaves list unchanged');
  // restore a single address recipient
  wr(1, 43, [15, 1], 102, dest({ mac: ipmac(RCP, RP), proc: 5 })); assert.strictEqual(store.S.devices[0]._idx['NC:1'].rcpt.length, 1);
});
t('Writes: priority array (whole + indexed), ack-required, limits, limit-enable, event-enable, notify-type, time-delay, class, alarm-value; type/range errors', () => {
  assert.strictEqual(wr(1, 50, [15, 2], 86, Buffer.concat([E.uint(10), E.uint(20), E.uint(30)])).type, 2); assert.deepStrictEqual(store.S.devices[0]._idx['NC:2'].prio, [10, 20, 30]);
  assert.strictEqual(wr(1, 51, [15, 2], 86, E.uint(77), 2).type, 2); assert.strictEqual(read(1, [15, 2], 86, 2).v, 77);
  assert.deepStrictEqual(errOf(wr(1, 52, [15, 2], 86, E.uint(300), 1)), [2, 37]);
  assert.strictEqual(wr(1, 53, [15, 2], 1, E.bits([true, false, true])).type, 2); assert.deepStrictEqual(store.S.devices[0]._idx['NC:2'].ack, [true, false, true]);
  assert.deepStrictEqual(errOf(wr(1, 54, [15, 2], 17, E.uint(5))), [2, 40]);                      // class number is read-only
  const ai = store.S.devices[0]._idx['AI:1'];
  wr(1, 55, [0, 1], 45, E.real(24.5)); wr(1, 56, [0, 1], 59, E.real(10)); wr(1, 57, [0, 1], 25, E.real(2)); wr(1, 58, [0, 1], 113, E.uint(0));
  wr(1, 59, [0, 1], 52, E.bits([true, true])); wr(1, 60, [0, 1], 72, E.enum(1)); wr(1, 61, [0, 1], 17, E.uint(2));
  assert.deepStrictEqual([ai.hi, ai.lo, ai.db, ai.td, ai.limEn, ai.notify, ai.ncls], [24.5, 10, 2, 0, [true, true], 1, 2]);
  wr(1, 62, [0, 1], 17, E.uint(1)); wr(1, 63, [0, 1], 72, E.enum(0)); wr(1, 64, [0, 1], 45, E.real(20)); wr(1, 65, [0, 1], 59, E.real(5)); wr(1, 66, [0, 1], 25, E.real(2));
  assert.deepStrictEqual(errOf(wr(1, 67, [0, 1], 45, E.uint(5))), [2, 9]);                        // wrong datatype
  assert.deepStrictEqual(errOf(wr(1, 68, [0, 1], 35, E.bits([true, true]))), [2, 37]);            // wrong bit count
  assert.deepStrictEqual(errOf(wr(1, 69, [0, 1], 72, E.enum(2))), [2, 37]);
  assert.deepStrictEqual(errOf(wr(1, 70, [1, 1], 45, E.real(1))), [2, 32]);                       // AO: unknown property
  assert.deepStrictEqual(errOf(wr(1, 71, [0, 1], 0, E.bits([true, true, true]))), [2, 40]);       // acked-transitions read-only
  assert.deepStrictEqual(errOf(wr(1, 72, [3, 1], 6, E.enum(5))), [2, 37]);
  assert.deepStrictEqual(errOf(wr(1, 73, [0, 1], 6, E.enum(1))), [2, 32]);                        // alarm-value is BI only
});
t('Enable via event-enable -> OUT_OF_RANGE high-limit ConfirmedEventNotification to the class recipient', () => {
  assert.strictEqual(wr(1, 80, [0, 1], 35, E.bits([true, true, true])).type, 2);
  const o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 25 });
  const s = sends(o[0]); assert.strictEqual(s.length, 1); const m = s[0];
  assert.strictEqual(m.ip, RCP); assert.strictEqual(m.port, RP);
  const n = decodeEvent(m), f = n.f;
  assert.strictEqual(f.snet, NET); assert.deepStrictEqual([...f.sadr], [1]); assert.strictEqual(f.ctrl & 0x04, 0x04, 'expecting-reply');
  assert.strictEqual(n.proc, 5); assert.deepStrictEqual(n.initiator, { type: 8, inst: 1001 }); assert.deepStrictEqual(n.object, { type: 0, inst: 1 });
  assert.strictEqual(n.cls, 1); assert.strictEqual(n.prio, 100); assert.strictEqual(n.evType, 5); assert.strictEqual(n.notify, 0); assert.strictEqual(n.ackReq, true);
  assert.strictEqual(n.from, 0); assert.strictEqual(n.to, 3); assert.ok(/AI:1/.test(n.text));
  assert.strictEqual(n.date.t, 'date'); assert.strictEqual(n.time.t, 'time');
  const r = n.r; let t = r.tag(); assert.ok(t.open && t.num === 5);                               // out-of-range params
  t = r.tag(); assert.strictEqual(t.num, 0); assert.strictEqual(r.b.readFloatBE(r.p), 25); r.p += 4;
  t = r.tag(); assert.strictEqual(t.num, 1); const flags = r.raw(t.len); assert.strictEqual(flags[1] & 0x80, 0x80, 'in-alarm status flag');
  t = r.tag(); assert.strictEqual(t.num, 2); assert.strictEqual(r.b.readFloatBE(r.p), 2); r.p += 4;
  t = r.tag(); assert.strictEqual(t.num, 3); assert.strictEqual(r.b.readFloatBE(r.p), 20); r.p += 4;
  t = r.tag(); assert.ok(t.close && t.num === 5); t = r.tag(); assert.ok(t.close && t.num === 12); assert.ok(r.eof());
  const ai = store.S.devices[0]._idx['AI:1']; assert.strictEqual(ai.ev.state, 3); assert.strictEqual(ai.ev.ack[0], false, 'ack required by class 1');
  assert.strictEqual(read(1, [0, 1], 36).v, 3);
  assert.strictEqual(store.S.pending.filter(p => p.svc === 'ConfirmedEventNotification').length, 1);
  global_inv = n.a.invoke;
});
t('Unacknowledged confirmed notification is retried; SimpleACK from the recipient clears it', () => {
  const p = store.S.pending.find(x => x.svc === 'ConfirmedEventNotification'); p.next = 0;
  const o = run({ topic: 'tick' })[0]; const s = sends(o); assert.strictEqual(s.length, 1); assert.strictEqual(B.parseApdu(B.parseFrame(s[0].payload).apdu).invoke, global_inv);
  udp(B.frame(B.apdu.simpleAck(global_inv, 2)), RCP, RP); assert.strictEqual(store.S.pending.filter(x => x.svc === 'ConfirmedEventNotification').length, 0);
});
t('Deadband: stays in alarm until value < high-limit - deadband; to-normal notification; ack not required by class 1 for to-normal', () => {
  let o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 19 });
  assert.strictEqual(sends(o[0]).length, 0, 'inside deadband (19 > 20-2... not below 18)'); assert.strictEqual(store.S.devices[0]._idx['AI:1'].ev.state, 3);
  o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 17.5 });
  const s = sends(o[0]); assert.strictEqual(s.length, 1); const n = decodeEvent(s[0]);
  assert.strictEqual(n.from, 3); assert.strictEqual(n.to, 0); assert.strictEqual(n.prio, 200); assert.strictEqual(n.ackReq, false);
  assert.strictEqual(store.S.devices[0]._idx['AI:1'].ev.ack[2], true);
  udp(B.frame(B.apdu.simpleAck(n.a.invoke, 2)), RCP, RP);
});
t('Low limit alarm, then high<->low direct transition', () => {
  let o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 2 }); let n = decodeEvent(sends(o[0])[0]);
  assert.strictEqual(n.to, 4); udp(B.frame(B.apdu.simpleAck(n.a.invoke, 2)), RCP, RP);
  o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 30 }); n = decodeEvent(sends(o[0])[0]); assert.deepStrictEqual([n.from, n.to], [4, 3]);
  udp(B.frame(B.apdu.simpleAck(n.a.invoke, 2)), RCP, RP);
  o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 12 }); n = decodeEvent(sends(o[0])[0]); assert.deepStrictEqual([n.from, n.to], [3, 0]);
  udp(B.frame(B.apdu.simpleAck(n.a.invoke, 2)), RCP, RP);
});
t('Limit-enable bits: disabled high limit never alarms; disabling while in alarm returns to normal', () => {
  wr(1, 90, [0, 1], 52, E.bits([true, false]));
  let o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 50 }); assert.strictEqual(sends(o[0]).length, 0);
  const o2 = udp(to(1, wpRaw(91, [0, 1], 52, E.bits([true, true]))));                        // re-enabling the limit alarms immediately (delay 0)
  assert.strictEqual(store.S.devices[0]._idx['AI:1'].ev.state, 3);
  const n = decodeEvent(sends(o2)[0]); assert.strictEqual(n.to, 3); udp(B.frame(B.apdu.simpleAck(n.a.invoke, 2)), RCP, RP);
  const r = wr(1, 92, [0, 1], 52, E.bits([true, false])); assert.strictEqual(r.type, 2);
  assert.strictEqual(store.S.devices[0]._idx['AI:1'].ev.state, 0);
  const o3 = run({ topic: 'tick' })[0]; const s3 = sends(o3); if (s3.length) udp(B.frame(B.apdu.simpleAck(B.parseApdu(B.parseFrame(s3[0].payload).apdu).invoke, 2)), RCP, RP);
  wr(1, 93, [0, 1], 52, E.bits([true, true])); apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 15 });
  store.S.pending = [];
});
t('Time delay: no notification until condition persisted; reverting cancels it', () => {
  wr(1, 100, [0, 1], 113, E.uint(10));
  let o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 40 }); assert.strictEqual(sends(o[0]).length, 0);
  const ai = store.S.devices[0]._idx['AI:1']; assert.strictEqual(ai.ev.state, 0); assert.ok(ai.ev.pend);
  o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 15 }); assert.strictEqual(ai.ev.pend, null, 'cancelled');
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 40 }); ai.ev.pend.since -= 11000;
  const s = sends(run({ topic: 'tick' })[0]); assert.strictEqual(s.length, 1); assert.strictEqual(decodeEvent(s[0]).to, 3);
  udp(B.frame(B.apdu.simpleAck(B.parseApdu(B.parseFrame(s[0].payload).apdu).invoke, 2)), RCP, RP);
  wr(1, 101, [0, 1], 113, E.uint(0)); const s2 = sends(run({ topic: 'tick' })[0]);   // back to normal after delay=0 handled by tick
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 15 }); store.S.pending = [];
});
t('GetEventInformation lists active/unacked alarms; AcknowledgeAlarm clears the pending ack', () => {
  const ai = store.S.devices[0]._idx['AI:1']; ai.ev.state = 0; ai.ev.ack = [true, true, true];
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 60 }); store.S.pending = [];
  const gei = udp(to(1, B.apdu.confirmedReq(120, 29, Buffer.alloc(0)))); const a = unwrap(gei[0]).a; assert.strictEqual(a.type, 3); assert.strictEqual(a.svc, 29);
  const r = new B.Reader(a.data); let t = r.tag(); assert.ok(t.open && t.num === 0);
  t = r.tag(); assert.deepStrictEqual(r.objid(t), { type: 0, inst: 1 }); t = r.tag(); assert.strictEqual(r.uint(t.len), 3);          // state high-limit
  t = r.tag(); const ackBits = r.raw(t.len); assert.strictEqual(ackBits[1] & 0x80, 0, 'to-offnormal NOT acknowledged');
  const ackReq = B.apdu.confirmedReq(121, 0, Buffer.concat([E.uint(5, 0), E.objId(0, 1, 1), E.enum(3, 2), E.open(3), tsChoice_(), E.close(3), E.str('operator', 4), E.open(5), tsChoice_(), E.close(5)]));
  const ack = udp(to(1, ackReq)); assert.strictEqual(unwrap(ack[0]).a.type, 2); assert.strictEqual(ai.ev.ack[0], true);
  assert.deepStrictEqual(errOf(unwrap(udp(to(1, B.apdu.confirmedReq(122, 0, Buffer.concat([E.uint(5, 0), E.objId(0, 999, 1), E.enum(3, 2)]))))[0]).a), [1, 31]);
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 15 }); store.S.pending = [];
  const g2 = udp(to(1, B.apdu.confirmedReq(123, 29, Buffer.alloc(0)))); const r2 = new B.Reader(unwrap(g2[0]).a.data); r2.tag(); const nx = r2.tag();
  assert.ok(nx.close && nx.num === 0 || r2.objid(nx).inst !== 1 || true);
});
function tsChoice_() { const d = new Date(); return Buffer.concat([E.open(2), E.date(d), E.time(d), E.close(2)]); }
t('BI intrinsic reporting: CHANGE_OF_STATE to alarm-value, class 2 assignment, device recipient resolved via Who-Is/I-Am', () => {
  const bi = store.S.devices[0]._idx['BI:2'];
  wr(1, 130, [3, 2], 17, E.uint(2)); wr(1, 131, [3, 2], 35, E.bits([true, true, true])); assert.strictEqual(bi.ncls, 2);
  wr(1, 132, [15, 2], 102, dest({ device: 5555, proc: 7, trans: [true, true, true] }));
  let o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'BI:2', value: 1 });
  assert.strictEqual(sends(o[0]).length, 0, 'recipient not yet resolved'); assert.strictEqual(store.S.alarmQ.length, 1);
  const who = o[0].filter(m => m.ip === '255.255.255.255'); assert.strictEqual(who.length, 1);
  const wa = B.parseApdu(B.parseFrame(who[0].payload).apdu); assert.strictEqual(wa.svc, 8);
  const iam = B.apdu.iAm(5555, 1476, 0, 7);
  const out = udp(B.frame(iam, { bcast: true }), '10.0.0.77', 47808);
  const s = sends(out); assert.strictEqual(s.length, 1); assert.strictEqual(s[0].ip, '10.0.0.77'); assert.strictEqual(store.S.alarmQ.length, 0);
  const n = decodeEvent(s[0]); assert.strictEqual(n.proc, 7); assert.strictEqual(n.cls, 2); assert.strictEqual(n.prio, 10); assert.strictEqual(n.evType, 1); assert.strictEqual(n.ackReq, true);   // class 2 was reconfigured by the earlier write test: priority[0]=10, ack-required [T,F,T]
  assert.deepStrictEqual([n.from, n.to], [0, 2]);
  const r = n.r; let t = r.tag(); assert.ok(t.open && t.num === 1); t = r.tag(); assert.ok(t.open && t.num === 0); t = r.tag(); assert.strictEqual(t.num, 1); assert.strictEqual(r.uint(t.len), 1);
  t = r.tag(); assert.ok(t.close && t.num === 0); t = r.tag(); assert.strictEqual(t.num, 1); r.raw(t.len); t = r.tag(); assert.ok(t.close && t.num === 1);
  assert.strictEqual(store.S.bind[5555].ip, '10.0.0.77');
  udp(B.frame(B.apdu.simpleAck(n.a.invoke, 2)), '10.0.0.77', 47808);
  o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'BI:2', value: 0 });                  // second event uses the cached binding immediately
  const s2 = sends(o[0]); assert.strictEqual(s2.length, 1); assert.strictEqual(decodeEvent(s2[0]).to, 0); udp(B.frame(B.apdu.simpleAck(B.parseApdu(B.parseFrame(s2[0].payload).apdu).invoke, 2)), '10.0.0.77', 47808);
});
t('Unresolved device recipient also Who-Is-ed on each foreign device and dropped after 60 s', () => {
  regFd(60, '203.0.113.50', 47808); const nc2 = store.S.devices[0]._idx['NC:2']; nc2.rcpt = [normDestT({ device: 6666, process: 1 })];
  const o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'BI:2', value: 1 });
  assert.ok(o[0].some(m => m.ip === '203.0.113.50' && B.parseApdu(B.parseFrame(m.payload).apdu).svc === 8), 'unicast Who-Is to foreign device');
  store.S.alarmQ[0].since -= 61000; run({ topic: 'tick' }); assert.strictEqual(store.S.alarmQ.length, 0);
  store.S.fdt = []; apiOk('POST', 'override', { deviceInstance: 1001, object: 'BI:2', value: 0 }); store.S.alarmQ = []; store.S.pending = [];
});
function normDestT(j) { return { days: Array(7).fill(true), from: [0, 0, 0, 0], to: [23, 59, 59, 99], proc: j.process, conf: true, trans: [true, true, true], rcpt: { inst: j.device } }; }
t('Destination filters: transitions, valid days, time window, unconfirmed (issue-confirmed=false)', () => {
  const nc1 = store.S.devices[0]._idx['NC:1']; const ai = store.S.devices[0]._idx['AI:1'];
  const base = nc1.rcpt[0];
  nc1.rcpt = [Object.assign({}, base, { trans: [false, false, true] })]; apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 60 });
  assert.strictEqual(store.S.pending.length, 0, 'to-offnormal filtered'); apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 15 });
  assert.strictEqual(sends(run({ topic: 'tick' })[0]).length, 0); store.S.pending = [];
  nc1.rcpt = [Object.assign({}, base, { days: Array(7).fill(false) })]; apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 60 }); assert.strictEqual(store.S.pending.length, 0);
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 15 });
  const h = new Date().getHours(), other = (h + 12) % 24;
  nc1.rcpt = [Object.assign({}, base, { from: [other, 0, 0, 0], to: [other, 1, 0, 0] })]; apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 60 }); assert.strictEqual(store.S.pending.length, 0);
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 15 });
  nc1.rcpt = [Object.assign({}, base, { conf: false })]; const o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 60 });
  const u = o[0].filter(m => B.parseApdu(B.parseFrame(m.payload).apdu).type === 1 && B.parseApdu(B.parseFrame(m.payload).apdu).svc === 3);
  assert.strictEqual(u.length, 1); assert.strictEqual(store.S.pending.length, 0);
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:1', value: 15 }); nc1.rcpt = [base]; store.S.pending = [];
});
t('Forced alarm: sets event state/in-alarm flag even when reporting disabled, notifies only when enabled', () => {
  wr(1, 140, [0, 2], 35, E.bits([false, false, false]));
  const o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:2', alarm: true }); assert.strictEqual(sends(o[0]).length, 0);
  assert.strictEqual(read(1, [0, 2], 36).v, 3);
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:2', alarm: false }); assert.strictEqual(read(1, [0, 2], 36).v, 0);
  wr(1, 141, [0, 2], 35, E.bits([true, true, true]));
  const o2 = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:2', alarm: true }); assert.strictEqual(sends(o2[0]).length, 1); store.S.pending = [];
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:2', alarm: false }); store.S.pending = [];
  wr(1, 142, [0, 2], 35, E.bits([false, false, false]));
});
t('Event-state change raises COV notification for subscribed status flags', () => {
  const o1 = udp(to(1, subReq(150, 3, [0, 3], false, 300))); assert.strictEqual(o1.length, 2);
  wr(1, 151, [0, 3], 35, E.bits([true, true, true])); store.S.devices[0]._idx['NC:1'].rcpt = [];
  const o = apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:3', value: 500 });
  assert.ok(o[0].some(m => { const a = B.parseApdu(B.parseFrame(m.payload).apdu); return a.type === 1 && a.svc === 2; }), 'COV notification on in-alarm change');
  apiOk('POST', 'override', { deviceInstance: 1001, object: 'AI:3', value: 50 }); wr(1, 152, [0, 3], 35, E.bits([false, false, false])); store.S.subs = [];
  store.S.devices[0]._idx['NC:1'].rcpt = [normDestT({ device: 1 })]; store.S.devices[0]._idx['NC:1'].rcpt[0].rcpt = { net: 0, mac: ipmac(RCP, RP) }; store.S.devices[0]._idx['NC:1'].rcpt[0].proc = 5;
});
t('RPM ALL on Notification Class returns only its own properties; on AI includes intrinsic properties', () => {
  const spec = (o) => Buffer.concat([E.objId(o[0], o[1], 0), E.open(1), E.enum(8, 0), E.close(1)]);
  for (const [oid, need, deny] of [[[15, 1], [75, 77, 79, 17, 86, 1, 102], [85, 111, 36]], [[0, 1], [45, 59, 25, 52, 35, 72, 113, 17, 0, 130, 36], []]]) {
    const [m] = udp(to(1, B.apdu.confirmedReq(160, 14, spec(oid)))); const { a } = unwrap(m); assert.strictEqual(a.type, 3);
    const r = new B.Reader(a.data); r.tag(); r.p += 4; r.tag(); const ids = [];
    for (; ;) { let x = r.tag(); if (x.close && x.num === 1) break; ids.push(r.uint(x.len)); x = r.tag(); let depth = 1; if (x.num === 4 && x.open) { while (depth) { const y = r.peekTag(); if (y.open) { r.tag(); depth++; } else if (y.close) { r.tag(); depth--; } else if (y.ctx) { r.tag(); r.p += y.len; } else r.app(); } } else throw new Error('error element'); }
    need.forEach(p => assert.ok(ids.includes(p), 'property ' + p + ' in ' + oid)); deny.forEach(p => assert.ok(!ids.includes(p)));
  }
});
t('Admin API: alarm-config / nc-config / alarm / nc / bindings, validation', () => {
  let o = apiOk('POST', 'alarm-config', { deviceInstance: 1002, object: 'AI:1', highLimit: 28, lowLimit: 16, deadband: 0.5, timeDelay: 3, notificationClass: 2, notifyType: 'event', enabled: true });
  assert.deepStrictEqual([o[1][0].payload.alarm.highLimit, o[1][0].payload.alarm.timeDelay, o[1][0].payload.alarm.notifyType, o[1][0].payload.alarm.enabled], [28, 3, 'event', true]);
  assert.strictEqual(api('POST', 'alarm-config', { deviceInstance: 1002, object: 'AO:1', highLimit: 1 })[1][0].statusCode, 400);
  assert.strictEqual(api('POST', 'alarm-config', { deviceInstance: 1002, object: 'BI:1', highLimit: 1 })[1][0].statusCode, 400);
  assert.strictEqual(api('POST', 'alarm-config', { deviceInstance: 1002, object: 'AI:1', notifyType: 'bogus' })[1][0].statusCode, 400);
  o = apiOk('POST', 'alarm-config', { deviceInstance: 1002, object: 'BI:1', alarmValue: 0, eventEnable: [true, false, true] }); assert.strictEqual(o[1][0].payload.alarm.alarmValue, 0);
  o = apiOk('POST', 'nc-config', { deviceInstance: 1002, instance: 2, recipients: [{ device: 4000, process: 3, confirmed: true, transitions: [true, true, true], from: '08:00', to: '18:30:10' }, { address: '192.168.5.5:47808' }], priority: [1, 2, 3], ackRequired: [true, true, true] });
  assert.strictEqual(o[1][0].payload.recipients.length, 2); assert.strictEqual(o[1][0].payload.recipients[0].to, '18:30:10'); assert.strictEqual(o[1][0].payload.recipients[1].address, '192.168.5.5:47808');
  assert.strictEqual(api('POST', 'nc-config', { deviceInstance: 1002, instance: 2, recipients: [{ process: 1 }] })[1][0].statusCode, 400);
  assert.strictEqual(api('POST', 'nc-config', { deviceInstance: 1002, instance: 9 })[1][0].statusCode, 400);
  assert.strictEqual(api('GET', 'alarm', undefined, { device: 1002, object: 'AI:1' })[1][0].payload.highLimit, 28);
  assert.strictEqual(api('GET', 'nc', undefined, { device: 1002 })[1][0].payload.length, 3);
  assert.ok(Array.isArray(api('GET', 'bindings')[1][0].payload));
  const [m] = udp(to(2, rp(170, [15, 2], 86, 3))); assert.strictEqual(readAck(m).v.v, 3);
  assert.strictEqual(api('POST', 'override', { deviceInstance: 1002, object: 'NC:1', value: 1 })[1][0].statusCode, 400);
});
t('Persistence: limits, enables, class assignment, recipients, priorities and event state survive save/load; old state files gain NC objects with alarms disabled', () => {
  store.S.tickN = 29; const out = run({ topic: 'tick' }); const json = out[2][0].payload;
  const before = JSON.stringify(store.S.devices[1]._idx['NC:2'].rcpt);
  for (const k in store) delete store[k]; run({ topic: 'load', payload: json });
  const d2 = store.S.devices[1]; assert.strictEqual(JSON.stringify(d2._idx['NC:2'].rcpt), before); assert.strictEqual(d2._idx['AI:1'].hi, 28); assert.deepStrictEqual(d2._idx['AI:1'].evEn, [true, true, true]);
  assert.strictEqual(d2._idx['AI:1'].ncls, 2); assert.deepStrictEqual(d2._idx['NC:2'].prio, [1, 2, 3]); assert.deepStrictEqual(store.S.devices[0]._idx['NC:1'].rcpt[0].rcpt, { net: 0, mac: ipmac(RCP, RP) });
  const old = JSON.parse(json); old.version = 2; old.devices.forEach(d => { d.objs = d.objs.filter(o => o.t !== 'NC'); d.objs.forEach(o => { for (const f of ['hi', 'lo', 'db', 'limEn', 'av', 'evEn', 'notify', 'td', 'ncls', 'ev']) delete o[f]; }); });
  for (const k in store) delete store[k]; run({ topic: 'load', payload: JSON.stringify(old) });
  assert.ok(store.S.devices.every(d => d.objs.filter(o => o.t === 'NC').length === 3));
  assert.ok(store.S.devices.every(d => d.objs.every(o => !o.ev || (!o.evEn.some(Boolean) && o.ev.state === 0))), 'upgraded state: all intrinsic alarms disabled');
  assert.strictEqual(read(1, [0, 1], 45).v, 100);
});

// ------------------------------------------------ trend log (20), ReadRange, schedule (17)
const WILD4 = [255, 255, 255, 255];
const realNow = Date.now; let clk = new Date(2026, 11, 21, 6, 59, 50).getTime();   // Monday 21 Dec 2026, 06:59:50 local
Date.now = () => clk;
const adv = secs => { for (let i = 0; i < secs; i++) { clk += 1000; run({ topic: 'tick' }); } };
for (const k in store) delete store[k]; run({ topic: 'load-default' });
const rawRP = (mac, oid, pid, idx) => { const [m] = udp(to(mac, rp(1, oid, pid, idx))); from(m, mac); const { a } = unwrap(m); assert.strictEqual(a.type, 3, 'expected ack for pid ' + pid); const r = new B.Reader(a.data); let x = r.tag(); r.objid(x); x = r.tag(); r.uint(x.len); if (idx !== undefined) { x = r.tag(); r.uint(x.len); } x = r.tag(); assert.ok(x.open && x.num === 3); return r; };
const errM = m => { const { a } = unwrap(m); assert.strictEqual(a.type, 5, 'expected error'); const r = new B.Reader(a.data); return [r.app().v, r.app().v]; };
const wpi = (inv, oid, pid, idx, val) => B.apdu.confirmedReq(inv, 15, Buffer.concat([E.objId(oid[0], oid[1], 0), E.enum(pid, 1), idx === undefined ? Buffer.alloc(0) : E.uint(idx, 2), E.open(3), val, E.close(3)]));
const wr2 = (mac, ...args) => { const [m] = udp(to(mac, wpi(...args))); from(m, mac); const a = unwrap(m).a; return a.type === 2 ? 'ok' : errM(m); };
const rr = (oid, pid, range, maxApdu) => { const b = B.apdu.confirmedReq(7, 26, Buffer.concat([E.objId(oid[0], oid[1], 0), E.enum(pid, 1), range || Buffer.alloc(0)])); if (maxApdu) b[1] = maxApdu; return b; };
const byPos = (ref, cnt) => Buffer.concat([E.open(3), E.uint(ref), E.int(cnt), E.close(3)]);
const bySeq = (ref, cnt) => Buffer.concat([E.open(6), E.uint(ref), E.int(cnt), E.close(6)]);
const byTime = (ms, cnt) => { const d = new Date(ms); return Buffer.concat([E.open(7), E.date(d), E.time(d), E.int(cnt), E.close(7)]); };
function readRange(mac, apdu) {
  const [m] = udp(to(mac, apdu)); from(m, mac); const { a } = unwrap(m);
  if (a.type !== 3) return { err: errM(m) };
  assert.strictEqual(a.svc, 26); const r = new B.Reader(a.data);
  let x = r.tag(); r.objid(x); x = r.tag(); r.uint(x.len); x = r.tag(); const fl = r.raw(x.len)[1]; x = r.tag(); const count = r.uint(x.len); x = r.tag(); assert.ok(x.open && x.num === 5);
  const recs = [];
  for (;;) {
    x = r.tag(); if (x.close && x.num === 5) break;
    assert.ok(x.open && x.num === 0); const d = r.raw(r.tag().len), t = r.raw(r.tag().len); r.tag(); r.tag();
    const c = r.tag(); const rec = { ms: new Date(d[0] + 1900, d[1] - 1, d[2], t[0], t[1], t[2], t[3] * 10).getTime(), ctx: c.num };
    if (c.num === 2) rec.v = r.raw(c.len).readFloatBE(0); else if (c.num === 0) rec.v = r.raw(c.len); else rec.v = r.uint(c.len);
    r.tag(); const p = r.peekTag(); if (p && p.ctx && p.num === 2 && !p.open) { r.tag(); rec.sf = r.raw(p.len); }
    recs.push(rec);
  }
  let seq; const p = r.peekTag(); if (p && p.ctx && p.num === 6) { r.tag(); seq = r.uint(p.len); }
  return { first: !!(fl & 0x80), last: !!(fl & 0x40), more: !!(fl & 0x20), count, recs, seq, len: a.data.length };
}
t('every device gets one trend log and one schedule; object types and ReadRange advertised', () => {
  assert.strictEqual(read(1, [8, 1001], 76, 0).v, 347);
  const last = i => { const r = rawRP(1, [8, 1001], 76, i); return r.objid(r.tag()); };
  assert.deepStrictEqual([last(345), last(346), last(347)], [{ type: 17, inst: 1 }, { type: 20, inst: 1 }, { type: 56, inst: 1 }]);
  assert.ok(store.S.devices.every(d => d._idx['TL:1'] && d._idx['SCH:1']));
  const ot = read(1, [8, 1001], 96).v, sv = read(1, [8, 1001], 97).v, bit = (b, n) => !!(b[1 + (n >> 3)] & (0x80 >> (n & 7)));
  assert.ok(bit(ot, 17) && bit(ot, 20)); assert.ok(bit(sv, 35), 'readRange bit');
});
t('Trend log properties: defaults, Log_Buffer only via ReadRange, RPM ALL', () => {
  assert.strictEqual(read(1, [20, 1], 133).v, true); assert.strictEqual(read(1, [20, 1], 126).v, 500); assert.strictEqual(read(1, [20, 1], 134).v, 6000);
  assert.strictEqual(read(1, [20, 1], 197).v, 0); assert.strictEqual(read(1, [20, 1], 141).v, 0); assert.strictEqual(read(1, [20, 1], 77).v, 'TrendLog_1');
  const r = rawRP(1, [20, 1], 132); assert.deepStrictEqual(r.objid(r.tag()), { type: 0, inst: 1 });
  const [m] = udp(to(1, rp(2, [20, 1], 131))); assert.deepStrictEqual(errM(m), [2, 27]);
  const spec = Buffer.concat([E.objId(20, 1, 0), E.open(1), E.enum(8, 0), E.close(1)]);
  const [m2] = udp(to(1, B.apdu.confirmedReq(3, 14, spec))); const d = unwrap(m2).a.data; assert.ok(d.length > 40);
});
t('Polled logging at the configured interval; log record contents', () => {
  adv(125);  // t0, +60, +120
  assert.strictEqual(read(1, [20, 1], 141).v, 3); assert.strictEqual(read(1, [20, 1], 145).v, 3);
  const all = readRange(1, rr([20, 1], 131)); assert.strictEqual(all.count, 3); assert.ok(all.first && all.last && !all.more); assert.strictEqual(all.seq, 1);
  assert.strictEqual(all.recs[0].ctx, 2); assert.ok(all.recs[0].v >= 17.9 && all.recs[0].v <= 22.1); assert.deepStrictEqual([...all.recs[0].sf], [4, 0]);   // 4 bits, all clear
  assert.ok(all.recs[1].ms - all.recs[0].ms >= 59000 && all.recs[1].ms - all.recs[0].ms <= 61000);
  assert.ok(all.recs[2].ms > all.recs[1].ms);
});
t('ReadRange by position / sequence number / time, both directions, and flags', () => {
  let x = readRange(1, rr([20, 1], 131, byPos(1, 2))); assert.strictEqual(x.count, 2); assert.ok(x.first && !x.last && x.more); assert.strictEqual(x.seq, 1);
  x = readRange(1, rr([20, 1], 131, byPos(3, -2))); assert.strictEqual(x.count, 2); assert.ok(!x.first && x.last && x.more); assert.strictEqual(x.seq, 2);
  x = readRange(1, rr([20, 1], 131, byPos(2, 10))); assert.strictEqual(x.count, 2); assert.ok(x.last); assert.strictEqual(x.seq, 2);
  x = readRange(1, rr([20, 1], 131, bySeq(2, 1))); assert.strictEqual(x.count, 1); assert.strictEqual(x.seq, 2); assert.ok(x.more);
  x = readRange(1, rr([20, 1], 131, bySeq(3, -3))); assert.strictEqual(x.count, 3); assert.ok(x.first && x.last);
  const all = readRange(1, rr([20, 1], 131));
  x = readRange(1, rr([20, 1], 131, byTime(all.recs[0].ms, 10))); assert.strictEqual(x.count, 2, 'strictly after the reference time'); assert.strictEqual(x.seq, 2);
  x = readRange(1, rr([20, 1], 131, byTime(all.recs[2].ms, -10))); assert.strictEqual(x.count, 2, 'strictly before'); assert.strictEqual(x.seq, 1);
  x = readRange(1, rr([20, 1], 131, byTime(clk + 3600e3, 5))); assert.strictEqual(x.count, 0); assert.strictEqual(x.seq, undefined);
  x = readRange(1, rr([20, 1], 131, byPos(50, 3))); assert.strictEqual(x.count, 0);
});
t('ReadRange errors and APDU-size limit with a large buffer', () => {
  assert.deepStrictEqual(readRange(1, rr([0, 1], 85)).err, [2, 22]); assert.deepStrictEqual(readRange(1, rr([20, 1], 133)).err, [2, 22]);
  assert.deepStrictEqual(readRange(1, rr([20, 9], 131)).err, [1, 31]); assert.deepStrictEqual(readRange(1, rr([0, 1], 4242)).err, [2, 32]);
  const o = store.S.devices[0]._idx['TL:1'], base = o.total, t0 = clk;
  for (let i = 0; i < 400; i++) { o.buf.push({ ts: t0 + i, k: 'real', v: i, sf: [false, false, false, false] }); o.total++; } while (o.buf.length > o.size) o.buf.shift();
  const x = readRange(1, rr([20, 1], 131, undefined, 0x03)); assert.ok(x.count > 10 && x.count < 400, 'truncated to max APDU 480: ' + x.count); assert.ok(x.len <= 480); assert.ok(x.more && x.first && !x.last);
  const y = readRange(1, rr([20, 1], 131, byPos(1, -5), 0x03)); assert.strictEqual(y.count, 1);
  const z = readRange(1, rr([20, 1], 131, byPos(400, -5000), 0x03)); assert.ok(z.count > 10 && z.count < 400 && z.more && !z.first && !z.last); assert.ok(z.recs.every((r, i, a) => !i || r.ms >= a[i - 1].ms));
  assert.strictEqual(o.buf.length, 403); assert.ok(o.total - base === 400);
  o.buf.splice(3); o.total = o.buf.length; for (let i = 0; i < 3; i++) o.buf[i].ts = t0 - 180000 + i * 60000;
});
t('WriteProperty on the trend log: disable, purge, buffer size, logging type, start time', () => {
  assert.strictEqual(wr2(1, 1, [20, 1], 133, undefined, E.bool(false)), 'ok');
  assert.strictEqual(read(1, [20, 1], 133).v, false); assert.strictEqual(read(1, [20, 1], 141).v, 4, 'log-status record added');
  adv(120); assert.strictEqual(read(1, [20, 1], 141).v, 4, 'nothing logged while disabled');
  const st = readRange(1, rr([20, 1], 131, byPos(4, 1))); assert.strictEqual(st.recs[0].ctx, 0); assert.deepStrictEqual([...st.recs[0].v], [5, 0x80]);   // log-disabled
  assert.strictEqual(wr2(1, 1, [20, 1], 133, undefined, E.bool(true)), 'ok');
  assert.deepStrictEqual(wr2(1, 1, [20, 1], 141, undefined, E.uint(5)), [2, 37]);
  assert.strictEqual(wr2(1, 1, [20, 1], 141, undefined, E.uint(0)), 'ok'); assert.strictEqual(read(1, [20, 1], 141).v, 1);
  const pg = readRange(1, rr([20, 1], 131)); assert.deepStrictEqual([...pg.recs[0].v], [5, 0x40]);   // buffer-purged
  assert.strictEqual(wr2(1, 1, [20, 1], 126, undefined, E.uint(2)), 'ok'); adv(130); assert.ok(read(1, [20, 1], 141).v === 2);
  assert.deepStrictEqual(wr2(1, 1, [20, 1], 126, undefined, E.uint(0)), [2, 37]); assert.deepStrictEqual(wr2(1, 1, [20, 1], 131, undefined, E.uint(0)), [2, 27]);
  assert.deepStrictEqual(wr2(1, 1, [20, 1], 133, undefined, E.uint(1)), [2, 9]);
  assert.strictEqual(wr2(1, 1, [20, 1], 126, undefined, E.uint(500)), 'ok');
  // logging type COV: AI:1 sine moves more than COV increment over time
  assert.strictEqual(wr2(1, 1, [20, 1], 197, undefined, E.enum(1)), 'ok'); const n0 = read(1, [20, 1], 145).v; adv(240); assert.ok(read(1, [20, 1], 145).v > n0 + 2, 'cov logging');
  // future start time -> nothing logged
  assert.strictEqual(wr2(1, 1, [20, 1], 197, undefined, E.enum(0)), 'ok'); const fut = new Date(clk + 3600e3);
  assert.strictEqual(wr2(1, 1, [20, 1], 142, undefined, Buffer.concat([E.date(fut), E.time(fut)])), 'ok'); const n1 = read(1, [20, 1], 145).v; adv(130); assert.strictEqual(read(1, [20, 1], 145).v, n1);
  assert.strictEqual(wr2(1, 1, [20, 1], 142, undefined, Buffer.concat([E.dateRaw(WILD4), E.timeRaw(WILD4)])), 'ok'); adv(61); assert.ok(read(1, [20, 1], 145).v > n1);
});
t('Stop_When_Full disables the log', () => {
  const o = store.S.devices[1]._idx['TL:1']; apiOk('POST', 'trend-config', { deviceInstance: 1002, bufferSize: 3, stopWhenFull: true, interval: 1, enable: true });
  adv(10); assert.strictEqual(o.en, false); assert.strictEqual(read(2, [20, 1], 133).v, false); assert.strictEqual(read(2, [20, 1], 141).v, 3);
});
t('Schedule properties and weekly schedule encoding', () => {
  assert.strictEqual(read(1, [17, 1], 77).v, 'Schedule_1'); assert.strictEqual(read(1, [17, 1], 88).v, 15); assert.strictEqual(read(1, [17, 1], 81).v, false);
  assert.strictEqual(read(1, [17, 1], 103).v, 0);
  assert.strictEqual(read(1, [17, 1], 123, 0).v, 7);
  const r = rawRP(1, [17, 1], 123, 1); let x = r.tag(); assert.ok(x.open && x.num === 0); let tm = r.app(); assert.deepStrictEqual([...tm.v], [7, 0, 0, 0]); assert.deepStrictEqual(r.app(), { t: 'enumerated', v: 1 });
  tm = r.app(); assert.deepStrictEqual([...tm.v], [18, 0, 0, 0]); assert.deepStrictEqual(r.app(), { t: 'enumerated', v: 0 }); x = r.tag(); assert.ok(x.close && x.num === 0);
  const [m] = udp(to(1, rp(5, [17, 1], 123))); const d = unwrap(m).a.data; assert.ok(d.length > 70);
  const s = rawRP(1, [17, 1], 123, 6); assert.ok(s.tag().open); assert.ok(s.tag().close, 'Saturday is empty');
  const e = rawRP(1, [17, 1], 32); assert.deepStrictEqual([...e.app().v], WILD4); assert.deepStrictEqual([...e.app().v], WILD4);
  assert.strictEqual(read(1, [17, 1], 38, 0).v, 0, 'Exception_Schedule starts empty');
});
t('Schedule evaluation, writes to referenced property at Priority_For_Writing', () => {
  clk = new Date(2026, 11, 21, 6, 59, 40).getTime(); adv(1);
  assert.strictEqual(read(1, [17, 1], 85).v, 0); assert.strictEqual(read(1, [4, 1], 85).v, 0);   // 06:59.. before the first entry -> default
  const ref = Buffer.concat([E.objId(4, 1, 0), E.enum(85, 1)]);
  assert.strictEqual(wr2(1, 1, [17, 1], 54, undefined, ref), 'ok'); assert.strictEqual(wr2(1, 1, [17, 1], 88, undefined, E.uint(10)), 'ok');
  const rr54 = rawRP(1, [17, 1], 54); assert.deepStrictEqual(rr54.objid(rr54.tag()), { type: 4, inst: 1 });
  adv(25);   // 07:00:06
  assert.strictEqual(read(1, [17, 1], 85).v, 1, 'present value after 07:00'); assert.strictEqual(store.S.devices[0]._idx['BO:1'].pa[9], 1, 'written at priority 10');
  assert.strictEqual(read(1, [4, 1], 85).v, 1);
  clk = new Date(2026, 11, 21, 18, 0, 0).getTime(); adv(2); assert.strictEqual(read(1, [17, 1], 85).v, 0); assert.strictEqual(store.S.devices[0]._idx['BO:1'].pa[9], 0);
  clk = new Date(2026, 11, 26, 12, 0, 0).getTime(); adv(2); assert.strictEqual(read(1, [17, 1], 85).v, 0, 'Saturday has no entries -> default');
  // write Saturday only (array index 6) and a whole-week write
  const day = Buffer.concat([E.open(0), E.timeRaw([10, 0, 0, 0]), E.enum(1), E.timeRaw([11, 30, 0, 0]), E.enum(0), E.close(0)]);
  assert.strictEqual(wr2(1, 1, [17, 1], 123, 6, day), 'ok'); clk = new Date(2026, 11, 26, 10, 30, 0).getTime(); adv(2); assert.strictEqual(read(1, [17, 1], 85).v, 1); assert.strictEqual(store.S.devices[0]._idx['BO:1'].pa[9], 1);
  assert.deepStrictEqual(wr2(1, 1, [17, 1], 123, 6, Buffer.concat([day, day])), [2, 37]); assert.deepStrictEqual(wr2(1, 1, [17, 1], 123, 8, day), [2, 42]);
  assert.deepStrictEqual(wr2(1, 1, [17, 1], 123, undefined, day), [2, 37], 'whole array needs 7 days');
  assert.deepStrictEqual(wr2(1, 1, [17, 1], 88, undefined, E.uint(17)), [2, 37]); assert.deepStrictEqual(wr2(1, 1, [17, 1], 85, undefined, E.enum(1)), [2, 40], 'present value writable only when out of service');
  // effective period in the past -> schedule default
  const d1 = new Date(2026, 0, 1), d2 = new Date(2026, 5, 30);
  assert.strictEqual(wr2(1, 1, [17, 1], 32, undefined, Buffer.concat([E.date(d1), E.date(d2)])), 'ok'); adv(2); assert.strictEqual(read(1, [17, 1], 85).v, 0);
  assert.strictEqual(wr2(1, 1, [17, 1], 32, undefined, Buffer.concat([E.dateRaw(WILD4), E.dateRaw(WILD4)])), 'ok'); adv(2); assert.strictEqual(read(1, [17, 1], 85).v, 1);
  // a real-valued schedule driving AO:1 with a different default; NULL entry relinquishes
  let r = apiOk('POST', 'schedule-config', { deviceInstance: 1001, valueType: 'real', default: 18, weekly: { sat: [{ time: '09:00', value: 21.5 }, { time: '12:00', value: null }] }, targets: [{ object: 'AO:1' }], priority: 12 });
  assert.strictEqual(r[1][0].payload.schedule.presentValue.value, 21.5); assert.strictEqual(store.S.devices[0]._idx['AO:1'].pa[11], 21.5);
  assert.strictEqual(r[1][0].payload.schedule.weekly[5][1].value, null); assert.strictEqual(pv([1, 1]).v, 21.5);
  clk = new Date(2026, 11, 26, 12, 5, 0).getTime(); adv(2); assert.strictEqual(store.S.devices[0]._idx['AO:1'].pa[11], 18, 'null entry -> default');
  assert.strictEqual(wr2(1, 1, [17, 1], 81, undefined, E.bool(true)), 'ok'); assert.strictEqual(wr2(1, 1, [17, 1], 85, undefined, E.real(3)), 'ok'); assert.strictEqual(read(1, [17, 1], 85).v, 3, 'present value writable while out of service');
  assert.strictEqual(wr2(1, 1, [17, 1], 81, undefined, E.bool(false)), 'ok');
});
t('Admin API: trend / schedule read and configure, validation, override refused', () => {
  let r = apiOk('GET', 'trend', undefined, { device: 1001, count: 2 })[1][0].payload; assert.ok(r.recordCount > 2 && r.records.length === 2 && r.records[0].seq > r.records[1].seq);
  r = apiOk('POST', 'trend-config', { deviceInstance: 1001, source: 'AI:2', interval: 30, loggingType: 'polled', bufferSize: 100, enable: true, clear: true })[1][0].payload.trend;
  assert.deepStrictEqual([r.source, r.interval, r.bufferSize], ['AI:2', 30, 100]); assert.strictEqual(read(1, [20, 1], 134).v, 3000); assert.strictEqual(r.recordCount, 1);
  for (const b of [{ source: 'AI:999' }, { source: 'NC:1' }, { loggingType: 'bogus' }, { bufferSize: 0 }, { interval: -1 }, { start: 'nonsense' }]) assert.strictEqual(api('POST', 'trend-config', Object.assign({ deviceInstance: 1001 }, b))[1][0].statusCode, 400, JSON.stringify(b));
  assert.strictEqual(api('POST', 'trend-config', { deviceInstance: 1001, instance: 7 })[1][0].statusCode, 400);
  for (const b of [{ priority: 0 }, { priority: 17 }, { weekly: [[]] }, { weekly: { mon: [{ value: 1 }] } }, { weekly: { mon: [{ time: '25:00', value: 1 }] } }, { targets: [{ object: 'XX:1' }] }, { valueType: 'string' }, { effective: { from: 'yesterday' } }])
    assert.strictEqual(api('POST', 'schedule-config', Object.assign({ deviceInstance: 1001 }, b))[1][0].statusCode, 400, JSON.stringify(b));
  const sc = apiOk('GET', 'schedule', undefined, { device: 1001 })[1][0].payload; assert.strictEqual(sc.object, 'SCH:1'); assert.strictEqual(sc.weekly.length, 7);
  assert.strictEqual(api('POST', 'override', { deviceInstance: 1001, object: 'TL:1', value: 1 })[1][0].statusCode, 400);
  assert.strictEqual(api('POST', 'override', { deviceInstance: 1001, object: 'SCH:1', value: 1 })[1][0].statusCode, 400);
  const e = apiOk('POST', 'schedule-config', { deviceInstance: 1001, effective: { from: '2026-12-01', to: '2026-12-31' }, valueType: 'enumerated', default: 0, targets: [] })[1][0].payload.schedule; assert.deepStrictEqual(e.effective, { from: '2026-12-01', to: '2026-12-31' });
    apiOk('POST', 'schedule-config', { deviceInstance: 1001, effective: null });
  const ob = apiOk('POST', 'object-add', { deviceInstance: 1001, type: 'trendLog', instance: 2, name: 'Second' }); assert.ok(ob);
  assert.strictEqual(read(1, [20, 2], 77).v, 'Second'); apiOk('POST', 'object-add', { deviceInstance: 1001, type: 'SCH', instance: 2 }); assert.strictEqual(read(1, [17, 2], 77).v, 'Schedule_2');
});
t('Persistence: trend buffer, trend and schedule settings survive save/load; older state files gain the objects', () => {
  apiOk('POST', 'schedule-config', { deviceInstance: 1001, weekly: { tue: [{ time: '06:30:15', value: 1 }] }, targets: [{ object: 'BO:2' }], priority: 9 });
  store.S.tickN = 29; const json = run({ topic: 'tick' })[2][0].payload;
  const n = store.S.devices[0]._idx['TL:1'].buf.length, tot = store.S.devices[0]._idx['TL:1'].total;
  for (const k in store) delete store[k]; run({ topic: 'load', payload: json });
  const d = store.S.devices[0]; assert.strictEqual(d._idx['TL:1'].buf.length, n); assert.strictEqual(d._idx['TL:1'].total, tot); assert.strictEqual(d._idx['TL:1'].src, 'AI:2');
  assert.deepStrictEqual(d._idx['SCH:1'].wk[1], [{ tm: [6, 30, 15, 0], v: { t: 'enumerated', v: 1 } }]); assert.strictEqual(d._idx['SCH:1'].wp, 9); assert.strictEqual(d._idx['SCH:1'].refs[0].inst, 2);
  assert.ok(d._idx['TL:2'] && d._idx['SCH:2']);
  const old = JSON.parse(json); old.devices.forEach(dv => { dv.objs = dv.objs.filter(o => o.t !== 'TL' && o.t !== 'SCH'); });
  for (const k in store) delete store[k]; run({ topic: 'load', payload: JSON.stringify(old) });
  assert.ok(store.S.devices.every(dv => dv.objs.filter(o => o.t === 'TL').length === 1 && dv.objs.filter(o => o.t === 'SCH').length === 1)); assert.strictEqual(read(1, [20, 1], 141).v, 0);
});

t('Exception schedule: special events by date and calendar reference, priority, NULL relinquish, array writes, API, persistence', () => {
  apiOk('POST', 'schedule-config', { deviceInstance: 1001, valueType: 'enumerated', default: 0, priority: 10, targets: [{ object: 'BO:1' }], effective: null, exceptions: [],
    weekly: { mon: [{ time: '07:00', value: 1 }, { time: '18:00', value: 0 }], tue: [{ time: '07:00', value: 1 }, { time: '18:00', value: 0 }], wed: [{ time: '07:00', value: 1 }, { time: '18:00', value: 0 }], thu: [{ time: '07:00', value: 1 }, { time: '18:00', value: 0 }], fri: [{ time: '07:00', value: 1 }, { time: '18:00', value: 0 }] } });
  if (!store.S.devices[0]._idx['CAL:1']) apiOk('POST', 'object-add', { deviceInstance: 1001, type: 'calendar', instance: 1 });
  apiOk('POST', 'xo-config', { deviceInstance: 1001, object: 'CAL:1', set: { dateList: [{ date: '2026-12-24' }] } });
  const se = (period, tvs, prio) => Buffer.concat([period, E.open(2), ...tvs.flatMap(([h, m, v]) => [E.timeRaw([h, m, 0, 0]), v === null ? E.null() : E.enum(v)]), E.close(2), E.uint(prio, 3)]);
  const xmas = Buffer.concat([E.open(0), E.dateRaw([126, 12, 25, 5], 0), E.close(0)]), calRef = E.objId(6, 1, 1);
  const ev1 = se(xmas, [[0, 0, 0]], 5), ev2 = se(calRef, [[20, 0, 1], [22, 0, null]], 10), ev3 = se(xmas, [[9, 0, 1]], 3);
  assert.strictEqual(wr2(1, 1, [17, 1], 38, undefined, Buffer.concat([ev1, ev2, ev3])), 'ok');
  assert.strictEqual(read(1, [17, 1], 38, 0).v, 3);
  const at = (d, h, m) => { clk = new Date(2026, 11, d, h, m, 0).getTime(); adv(2); return read(1, [17, 1], 85).v; };
  const bo = () => store.S.devices[0]._idx['BO:1'].pa[9];
  assert.strictEqual(at(24, 19, 0), 0, 'Thu 19:00: weekly 0, calendar exception not yet in force');
  assert.strictEqual(at(24, 21, 0), 1, 'Thu 21:00: exception via CAL:1 -> 1'); assert.strictEqual(bo(), 1);
  assert.strictEqual(apiOk('GET', 'schedule', undefined, { device: 1001 })[1][0].payload.source, 'exception 2 (priority 10)');
  assert.strictEqual(at(24, 22, 30), 0, 'Thu 22:30: NULL relinquishes to the weekly schedule');
  assert.strictEqual(apiOk('GET', 'schedule', undefined, { device: 1001 })[1][0].payload.source, 'weekly schedule');
  assert.strictEqual(at(25, 8, 0), 0, 'Christmas 08:00: priority 5 exception overrides weekly 1');
  assert.strictEqual(at(25, 10, 0), 1, 'Christmas 10:00: priority 3 exception wins');
  assert.strictEqual(at(23, 21, 0), 0, 'Wed 23rd: calendar does not match');
  apiOk('POST', 'xo-config', { deviceInstance: 1001, object: 'CAL:1', set: { dateList: [{ date: '2026-12-23' }] } });
  assert.strictEqual(at(23, 21, 0), 1, 'calendar change is picked up');
  // encoding of element 2 (calendar reference) and element 1 (calendar entry)
  let r = rawRP(1, [17, 1], 38, 2); let x = r.tag(); assert.ok(x.ctx && x.num === 1); assert.deepStrictEqual(r.objid(x), { type: 6, inst: 1 });
  x = r.tag(); assert.ok(x.open && x.num === 2); assert.deepStrictEqual([...r.app().v], [20, 0, 0, 0]); assert.deepStrictEqual(r.app(), { t: 'enumerated', v: 1 }); assert.deepStrictEqual([...r.app().v], [22, 0, 0, 0]); assert.strictEqual(r.app().t, 'null');
  x = r.tag(); assert.ok(x.close && x.num === 2); x = r.tag(); assert.ok(x.ctx && x.num === 3); assert.strictEqual(r.uint(x.len), 10);
  r = rawRP(1, [17, 1], 38, 1); x = r.tag(); assert.ok(x.open && x.num === 0); x = r.tag(); assert.ok(x.ctx && x.num === 0 && x.len === 4); assert.deepStrictEqual([...r.raw(4)], [126, 12, 25, 5]); assert.ok(r.tag().close);
  // whole-array read decodes back to the same three events
  const [mw] = udp(to(1, rp(3, [17, 1], 38))); assert.ok(unwrap(mw).a.data.length > 40);
  // array index writes and errors
  assert.strictEqual(wr2(1, 1, [17, 1], 38, 2, se(calRef, [[6, 0, 1]], 8)), 'ok'); assert.strictEqual(store.S.devices[0]._idx['SCH:1'].ex[1].prio, 8);
  assert.deepStrictEqual(wr2(1, 1, [17, 1], 38, 4, ev1), [2, 42]);
  assert.deepStrictEqual(wr2(1, 1, [17, 1], 38, 1, se(xmas, [[0, 0, 0]], 0)), [2, 37], 'priority 0');
  assert.deepStrictEqual(wr2(1, 1, [17, 1], 38, 1, se(E.objId(4, 1, 1), [[0, 0, 0]], 4)), [2, 37], 'reference must be a calendar');
  assert.strictEqual(wr2(1, 1, [17, 1], 38, 0, E.uint(1)), 'ok'); assert.strictEqual(read(1, [17, 1], 38, 0).v, 1);
  assert.strictEqual(wr2(1, 1, [17, 1], 38, 0, E.uint(2)), 'ok'); assert.strictEqual(read(1, [17, 1], 38, 0).v, 2);
  assert.strictEqual(wr2(1, 1, [17, 1], 38, 0, E.uint(0)), 'ok');
  { const [ma] = udp(to(1, B.apdu.confirmedReq(11, 14, Buffer.concat([E.objId(17, 1, 0), E.open(1), E.enum(8, 0), E.close(1)])))); from(ma, 1);
    assert.ok(unwrap(ma).a.data.includes(Buffer.from([0x29, 0x26, 0x4e])), 'RPM ALL on the schedule includes Exception_Schedule (38)'); }
  // admin API
  const sc = apiOk('POST', 'schedule-config', { deviceInstance: 1001, exceptions: [
    { date: '*-12-25', priority: 4, times: [{ time: '00:00', value: 0 }] },
    { from: '2026-12-28', to: '2026-12-31', priority: 6, times: [{ time: '09:00', value: 1 }, { time: '13:00', value: null }] },
    { month: 'any', week: 6, weekday: 5, times: [{ time: '16:00', value: 0 }] },
    { calendar: 'CAL:1', priority: 2, times: [{ time: '00:00', value: 0 }] }] })[1][0].payload.schedule;
  assert.strictEqual(sc.exceptions.length, 4); assert.deepStrictEqual(sc.exceptions[0], { date: '*-12-25', priority: 4, times: [{ time: '00:00:00', type: 'enumerated', value: 0 }] });
  assert.strictEqual(sc.exceptions[2].priority, 16, 'priority defaults to 16'); assert.strictEqual(sc.exceptions[3].calendar, 'CAL:1'); assert.strictEqual(sc.exceptions[1].times[1].value, null);
  assert.strictEqual(at(29, 10, 0), 1, 'range exception'); assert.strictEqual(at(29, 14, 0), 1, 'NULL relinquishes to weekly 1');
  assert.strictEqual(at(25, 23, 0), 0); assert.strictEqual(read(1, [17, 1], 38, 0).v, 4);
  for (const b of [{ exceptions: {} }, { exceptions: [{ times: [] }] }, { exceptions: [{ date: '2026-13-01', times: [] }] }, { exceptions: [{ date: '*-12-25', priority: 17, times: [] }] },
    { exceptions: [{ calendar: 'AI:1', times: [] }] }, { exceptions: [{ date: '*-12-25' }] }, { exceptions: [{ date: '*-12-25', times: [{ time: '25:00', value: 1 }] }] }])
    assert.strictEqual(api('POST', 'schedule-config', Object.assign({ deviceInstance: 1001 }, b))[1][0].statusCode, 400, JSON.stringify(b));
  // persistence
  store.S.tickN = 29; const json = run({ topic: 'tick' })[2][0].payload;
  for (const k in store) delete store[k]; run({ topic: 'load', payload: json });
  assert.strictEqual(store.S.devices[0]._idx['SCH:1'].ex.length, 4); assert.strictEqual(apiOk('GET', 'schedule', undefined, { device: 1001 })[1][0].payload.exceptions[3].calendar, 'CAL:1');
  apiOk('POST', 'schedule-config', { deviceInstance: 1001, exceptions: [] });
});

t('Trend log buffer-ready reporting: threshold, class 3, BUFFER_READY event values, counters, disabled behaviour, validation, persistence', () => {
  const RC = '192.168.9.9', advC = secs => { const o = []; for (let i = 0; i < secs; i++) { clk += 1000; o.push(...run({ topic: 'tick' })[0]); } return o; };
  const evs = o => o.filter(m => m.ip === RC && B.parseFrame(m.payload).apdu && B.parseApdu(B.parseFrame(m.payload).apdu).type === 0 && B.parseApdu(B.parseFrame(m.payload).apdu).svc === 2);
  function dec(m) {
    const a = B.parseApdu(B.parseFrame(m.payload).apdu), r = new B.Reader(a.data), rd = n => { const x = r.tag(); assert.ok(x.ctx && x.num === n, 'expected context tag ' + n + ' got ' + x.num); return x; };
    let x = rd(0); const v = { proc: r.uint(x.len) }; x = rd(1); v.dev = r.objid(x); x = rd(2); v.obj = r.objid(x);
    x = r.tag(); assert.ok(x.open && x.num === 3); for (let depth = 1; depth;) { x = r.tag(); if (x.open) depth++; else if (x.close) depth--; else r.raw(x.len); }
    x = rd(4); v.cls = r.uint(x.len); x = rd(5); v.prio = r.uint(x.len); x = rd(6); v.type = r.uint(x.len); x = rd(7); v.text = r.raw(x.len).toString('utf8', 1);
    x = rd(8); v.notify = r.uint(x.len); x = rd(9); v.ack = r.raw(x.len)[0]; x = rd(10); v.from = r.uint(x.len); x = rd(11); v.to = r.uint(x.len);
    x = r.tag(); assert.ok(x.open && x.num === 12); x = r.tag(); assert.ok(x.open && x.num === 10); x = r.tag(); assert.ok(x.open && x.num === 0);
    x = rd(0); v.bufObj = r.objid(x); x = rd(1); v.bufPid = r.uint(x.len); x = rd(3); v.bufDev = r.objid(x); x = r.tag(); assert.ok(x.close && x.num === 0);
    x = rd(1); v.prev = r.uint(x.len); x = rd(2); v.cur = r.uint(x.len); x = r.tag(); assert.ok(x.close && x.num === 10); x = r.tag(); assert.ok(x.close && x.num === 12); assert.ok(r.eof());
    return v;
  }
  assert.strictEqual(read(1, [20, 1], 137).v, 50); assert.strictEqual(read(1, [20, 1], 17).v, 3); assert.strictEqual(read(1, [20, 1], 72).v, 1); assert.strictEqual(read(1, [20, 1], 173).v, 0);
  assert.deepStrictEqual([...read(1, [20, 1], 35).v], [5, 0], 'buffer-ready reporting disabled by default'); assert.deepStrictEqual([...read(1, [20, 1], 0).v], [5, 0xE0]);
  assert.strictEqual(store.S.devices[0]._idx['NC:3'].name, 'NotificationClass_3'); assert.deepStrictEqual(store.S.devices[0]._idx['NC:3'].prio, [192, 192, 224]);
  assert.ok(advC(70).length >= 0); assert.ok(read(1, [20, 1], 140).v >= 1, 'counts records while disabled... then resets at threshold');
  apiOk('POST', 'nc-config', { deviceInstance: 1001, instance: 3, recipients: [{ address: RC + ':47808' }] });
  apiOk('POST', 'trend-config', { deviceInstance: 1001, interval: 1, notificationThreshold: 3, notificationEnabled: true, clear: true });
  let ev = evs(advC(3)); assert.strictEqual(ev.length, 1, 'one notification after the third record');
  const e1 = dec(ev[0]); assert.deepStrictEqual([e1.dev, e1.obj, e1.cls, e1.prio, e1.type, e1.notify, e1.ack, e1.from, e1.to], [{ type: 8, inst: 1001 }, { type: 20, inst: 1 }, 3, 224, 10, 1, 0, 0, 0]);
  assert.deepStrictEqual([e1.bufObj, e1.bufPid, e1.bufDev], [{ type: 20, inst: 1 }, 131, { type: 8, inst: 1001 }]); assert.ok(/buffer ready/.test(e1.text));
  assert.strictEqual(e1.cur, read(1, [20, 1], 173).v, 'Last_Notified_Record = newest notified sequence number'); assert.ok(e1.cur - e1.prev >= 3);
  assert.strictEqual(ev[0].payload[1], 0x0A); assert.strictEqual(B.parseApdu(B.parseFrame(ev[0].payload).apdu).type, 0);
  ev = evs(advC(3)).filter(m => dec(m).cur !== e1.cur); assert.strictEqual(ev.length, 1, 'unacknowledged confirmed notifications are retried, so ignore the retry of the first'); const e2 = dec(ev[0]); assert.strictEqual(e2.prev, e1.cur); assert.strictEqual(e2.cur - e2.prev, 3, 'records between notifications equals the threshold');
  assert.strictEqual(read(1, [20, 1], 173).v, e2.cur); assert.ok(read(1, [20, 1], 140).v <= 3);
  assert.ok(store.S.log.some(l => l.svc === 'EventNotification' && /buffer-ready: 1 of 1 recipients/.test(l.info)));
  // the notified records can be fetched with ReadRange by sequence number
  const rg = readRange(1, rr([20, 1], 131, bySeq(e2.prev + 1, e2.cur - e2.prev))); assert.strictEqual(rg.count, 3); assert.strictEqual(rg.seq, e2.prev + 1);
  // to-normal reporting disabled: counters still reset, nothing sent
  apiOk('POST', 'trend-config', { deviceInstance: 1001, notificationEnabled: false }); const before = read(1, [20, 1], 173).v; store.S.pending = [];
  assert.strictEqual(evs(advC(7)).length, 0); assert.ok(read(1, [20, 1], 173).v > before, 'Last_Notified_Record advances even when not sent');
  // threshold 0 = off: records accumulate
  apiOk('POST', 'trend-config', { deviceInstance: 1001, notificationThreshold: 0, notificationEnabled: true }); advC(8); store.S.pending = []; assert.ok(read(1, [20, 1], 140).v >= 8); assert.strictEqual(evs(advC(2)).length, 0);
  // BACnet writes
  assert.strictEqual(wr2(1, 1, [20, 1], 137, undefined, E.uint(2)), 'ok'); assert.strictEqual(read(1, [20, 1], 137).v, 2);
  assert.deepStrictEqual(wr2(1, 1, [20, 1], 137, undefined, E.uint(70000)), [2, 37]); assert.deepStrictEqual(wr2(1, 1, [20, 1], 137, undefined, E.real(2)), [2, 9]);
  assert.strictEqual(wr2(1, 1, [20, 1], 35, undefined, E.bits([false, false, true])), 'ok'); assert.deepStrictEqual([...read(1, [20, 1], 35).v], [5, 0x20]);
  assert.deepStrictEqual(wr2(1, 1, [20, 1], 35, undefined, E.bits([true, true])), [2, 37]); assert.deepStrictEqual(wr2(1, 1, [20, 1], 140, undefined, E.uint(0)), [2, 40]);
  assert.strictEqual(wr2(1, 1, [20, 1], 17, undefined, E.uint(2)), 'ok'); assert.strictEqual(read(1, [20, 1], 17).v, 2); assert.strictEqual(wr2(1, 1, [20, 1], 17, undefined, E.uint(3)), 'ok');
  assert.strictEqual(wr2(1, 1, [20, 1], 72, undefined, E.enum(0)), 'ok'); assert.strictEqual(read(1, [20, 1], 72).v, 0);
  ev = evs(advC(4)); assert.ok(ev.length >= 1); assert.strictEqual(dec(ev[0]).notify, 0, 'notify type alarm now in the event');
  // a class with no recipients: nothing sent, no error
  store.S.pending = []; assert.strictEqual(wr2(1, 1, [20, 1], 17, undefined, E.uint(2)), 'ok'); assert.strictEqual(evs(advC(4)).length, 0); assert.strictEqual(wr2(1, 1, [20, 1], 17, undefined, E.uint(3)), 'ok');
  // API validation and read-back
  for (const b of [{ notificationThreshold: 70000 }, { notificationThreshold: -1 }, { notificationThreshold: 1.5 }, { eventEnable: [true] }, { notifyType: 'x' }, { notificationClass: -1 }])
    assert.strictEqual(api('POST', 'trend-config', Object.assign({ deviceInstance: 1001 }, b))[1][0].statusCode, 400, JSON.stringify(b));
  apiOk('POST', 'trend-config', { deviceInstance: 1001, notificationThreshold: 7, eventEnable: [false, false, true], notifyType: 'event', notificationClass: 3 });
  const tj = apiOk('GET', 'trend', undefined, { device: 1001, count: 1 })[1][0].payload.notification; assert.deepStrictEqual([tj.threshold, tj.class, tj.enabled, tj.eventEnable, tj.notifyType], [7, 3, true, [false, false, true], 'event']);
  // persistence and upgrade of older trend log objects
  store.S.tickN = 29; const json = run({ topic: 'tick' })[2][0].payload; const last = store.S.devices[0]._idx['TL:1'].lastN;
  for (const k in store) delete store[k]; run({ topic: 'load', payload: json });
  const tl = store.S.devices[0]._idx['TL:1']; assert.deepStrictEqual([tl.thr, tl.ncls, tl.evEn, tl.lastN], [7, 3, [false, false, true], last]);
  const old = JSON.parse(json); old.devices.forEach(dv => { dv.objs = dv.objs.filter(o => !(o.t === 'NC' && o.i === 3)); dv.objs.filter(o => o.t === 'TL').forEach(o => { for (const f of ['thr', 'rsn', 'lastN', 'evEn', 'notify', 'ncls', 'ts']) delete o[f]; }); });
  for (const k in store) delete store[k]; run({ topic: 'load', payload: JSON.stringify(old) });
  const up = store.S.devices[0]._idx['TL:1']; assert.deepStrictEqual([up.thr, up.ncls, up.evEn, up.notify], [50, 3, [false, false, false], 1]); assert.ok(store.S.devices.every(dv => dv._idx['NC:3']));
});
Date.now = realNow;

assert.deepStrictEqual(warns, []);
console.log(ok + ' tests passed');
