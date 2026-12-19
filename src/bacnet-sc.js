// ============================================================================
// BACnet Secure Connect (ANSI/ASHRAE 135 Annex AB) - hub function for the standalone simulator
//   * BVLC-SC codec (AB.2)
//   * minimal WebSocket server (RFC 6455) on a TLS 1.3 server with mutual certificate authentication
//   * hub function (AB.5.3): accepts hub connectors, forwards unicast and broadcast messages
//   * the simulator's own node is attached to the hub internally (it has the hub's VMAC and Device UUID)
//   * lab certificate tools: CA, operational certificates and CSR signing (X.509 written with Node's crypto only)
// Zero npm dependencies - Node built-ins only - so it bundles into the single .exe.
// ============================================================================
'use strict';
const crypto = require('crypto'), https = require('https'), fs = require('fs'), path = require('path'), os = require('os');

// ------------------------------------------------------------------ constants
const FN = { RESULT: 0x00, NPDU: 0x01, ADDR_RES: 0x02, ADDR_RES_ACK: 0x03, ADVERT: 0x04, ADVERT_SOL: 0x05, CONNECT_REQ: 0x06, CONNECT_ACCEPT: 0x07, DISCONNECT_REQ: 0x08, DISCONNECT_ACK: 0x09, HEARTBEAT_REQ: 0x0A, HEARTBEAT_ACK: 0x0B, PROPRIETARY: 0x0C };
const FN_NAME = ['BVLC-Result', 'Encapsulated-NPDU', 'Address-Resolution', 'Address-Resolution-ACK', 'Advertisement', 'Advertisement-Solicitation', 'Connect-Request', 'Connect-Accept', 'Disconnect-Request', 'Disconnect-ACK', 'Heartbeat-Request', 'Heartbeat-ACK', 'Proprietary-Message'];
const CTRL = { DATA_OPT: 0x01, DEST_OPT: 0x02, DEST: 0x04, ORIG: 0x08 };
const OPT = { MORE: 0x80, MUST: 0x40, DATA: 0x20, TYPE: 0x1F, SECURE_PATH: 1, PROPRIETARY: 31 };
const ERR_CLASS_COMMUNICATION = 7;
const ERR = { INCONSISTENT_PARAMETERS: 7, OPTIONAL_FUNCTIONALITY_NOT_SUPPORTED: 45, BVLC_FUNCTION_UNKNOWN: 143, BVLC_PROPRIETARY_FUNCTION_UNKNOWN: 144, HEADER_ENCODING_ERROR: 145, HEADER_NOT_UNDERSTOOD: 146, MESSAGE_INCOMPLETE: 147, PAYLOAD_EXPECTED: 149, UNEXPECTED_DATA: 150, NODE_DUPLICATE_VMAC: 151 };
const BCAST = Buffer.alloc(6, 0xFF);
const HUB_PROTOCOL = 'hub.bsc.bacnet.org', DC_PROTOCOL = 'dc.bsc.bacnet.org';
const hex = b => Buffer.from(b).toString('hex').toUpperCase();
const vmacStr = b => hex(b).match(/../g).join(':');
const uuidStr = b => { const h = Buffer.from(b).toString('hex'); return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-'); };
// Random-48 VMAC (AB.1.5.2): the four least significant bits of the first octet are B'0010'
function randomVmac() { const b = crypto.randomBytes(6); b[0] = (b[0] & 0xF0) | 0x02; return b; }
function parseVmac(s) { const h = String(s || '').replace(/[^0-9a-f]/gi, ''); if (h.length !== 12) return null; const b = Buffer.from(h, 'hex'); return b.equals(BCAST) ? null : b; }
function parseUuid(s) { const h = String(s || '').replace(/[^0-9a-f]/gi, ''); return h.length === 32 ? Buffer.from(h, 'hex') : null; }

// ------------------------------------------------------------------ BVLC-SC codec (AB.2)
class ScError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
// header options: returns { list:[{marker,type,must,data}], raw, end }
function readOptions(b, p) {
  const start = p, list = [];
  for (;;) {
    if (p >= b.length) throw new ScError(ERR.MESSAGE_INCOMPLETE, 'header options truncated');
    const marker = b[p++], o = { marker, type: marker & OPT.TYPE, must: !!(marker & OPT.MUST), data: null };
    if (marker & OPT.DATA) {
      if (p + 2 > b.length) throw new ScError(ERR.MESSAGE_INCOMPLETE, 'header option length truncated');
      const n = b.readUInt16BE(p); p += 2;
      if (p + n > b.length) throw new ScError(ERR.MESSAGE_INCOMPLETE, 'header option data truncated');
      o.data = b.slice(p, p + n); p += n;
    }
    if (o.type === OPT.SECURE_PATH && o.data) throw new ScError(ERR.HEADER_ENCODING_ERROR, 'Secure Path option must not carry data');
    if (o.type === OPT.PROPRIETARY && !o.data) throw new ScError(ERR.HEADER_ENCODING_ERROR, 'proprietary option must carry data');
    list.push(o);
    if (!(marker & OPT.MORE)) break;
  }
  return { list, raw: b.slice(start, p), end: p };
}
function decode(b) {
  if (b.length < 4) return null;                                       // EA-001-4: shorter than four octets is discarded without a result
  const m = { fn: b[0], ctrl: b[1], id: b.readUInt16BE(2), orig: null, dest: null, destOpts: null, dataOpts: null, payload: null };
  let p = 4;
  if (m.ctrl & 0xF0) throw new ScError(ERR.HEADER_ENCODING_ERROR, 'reserved control bits set');
  if (m.ctrl & CTRL.ORIG) { if (p + 6 > b.length) throw new ScError(ERR.MESSAGE_INCOMPLETE, 'originating VMAC truncated'); m.orig = b.slice(p, p + 6); p += 6; }
  if (m.ctrl & CTRL.DEST) { if (p + 6 > b.length) throw new ScError(ERR.MESSAGE_INCOMPLETE, 'destination VMAC truncated'); m.dest = b.slice(p, p + 6); p += 6; }
  if (m.ctrl & CTRL.DEST_OPT) { const o = readOptions(b, p); m.destOpts = o; p = o.end; }
  if (m.ctrl & CTRL.DATA_OPT) { const o = readOptions(b, p); m.dataOpts = o; p = o.end; }
  m.payload = b.slice(p);
  return m;
}
function encode(fn, id, o = {}) {
  let ctrl = 0; const parts = [];
  if (o.orig) { ctrl |= CTRL.ORIG; parts.push(o.orig); }
  if (o.dest) { ctrl |= CTRL.DEST; parts.push(o.dest); }
  if (o.destOpts && o.destOpts.length) { ctrl |= CTRL.DEST_OPT; parts.push(o.destOpts); }
  if (o.dataOpts && o.dataOpts.length) { ctrl |= CTRL.DATA_OPT; parts.push(o.dataOpts); }
  const h = Buffer.from([fn, ctrl, id >> 8, id & 255]);
  return Buffer.concat([h, ...parts, o.payload || Buffer.alloc(0)]);
}
// rewrite the VMACs of a received message (hub forwarding), keeping options and payload as they are
const reframe = (m, orig, dest) => encode(m.fn, m.id, { orig, dest, destOpts: m.destOpts && m.destOpts.raw, dataOpts: m.dataOpts && m.dataOpts.raw, payload: m.payload });
function result(fnFor, id, o = {}) {                                   // BVLC-Result (AB.2.4): ACK when o.code is undefined, else NAK
  let p;
  if (o.code === undefined) p = Buffer.from([fnFor, 0]);
  else {
    p = Buffer.alloc(7); p[0] = fnFor; p[1] = 1; p[2] = o.marker || 0; p.writeUInt16BE(o.cls || ERR_CLASS_COMMUNICATION, 3); p.writeUInt16BE(o.code, 5);
    if (o.details) p = Buffer.concat([p, Buffer.from(String(o.details), 'utf8')]);
  }
  return encode(FN.RESULT, id, { orig: o.orig, dest: o.dest, payload: p });
}
// a BVLC-Result is returned only for unicast requests (AB.2.4 / bacnet-stack bvlc_sc_need_send_bvlc_result)
const needsResult = m => !(m.dest && m.dest.equals(BCAST)) && ([FN.CONNECT_REQ, FN.DISCONNECT_REQ, FN.NPDU, FN.ADDR_RES, FN.ADVERT_SOL, FN.HEARTBEAT_REQ].includes(m.fn) || m.fn > FN.PROPRIETARY);
function payloadError(m) {                                             // per-function payload rules (AB.2.x)
  const n = m.payload.length, needs = { [FN.RESULT]: 2, [FN.NPDU]: 1, [FN.ADVERT]: 6, [FN.CONNECT_REQ]: 26, [FN.CONNECT_ACCEPT]: 26 }[m.fn];
  if (needs && n === 0) return new ScError(ERR.PAYLOAD_EXPECTED, FN_NAME[m.fn] + ' needs a payload');
  if (needs && n < needs) return new ScError(ERR.MESSAGE_INCOMPLETE, FN_NAME[m.fn] + ' payload too short');
  if ([FN.ADDR_RES, FN.ADVERT_SOL, FN.DISCONNECT_REQ, FN.DISCONNECT_ACK, FN.HEARTBEAT_REQ, FN.HEARTBEAT_ACK].includes(m.fn) && n) return new ScError(ERR.UNEXPECTED_DATA, FN_NAME[m.fn] + ' carries no payload');
  if (m.dataOpts && m.fn !== FN.NPDU) return new ScError(ERR.INCONSISTENT_PARAMETERS, 'data options only allowed on Encapsulated-NPDU');
  return null;
}

// ------------------------------------------------------------------ WebSocket (server side only, RFC 6455)
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC11B85';
class WsConn {
  constructor(socket, maxMsg) {
    this.socket = socket; this.max = maxMsg; this.buf = Buffer.alloc(0); this.frag = null; this.closed = false;
    this.onmessage = null; this.onclose = null;
    socket.on('data', d => { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; try { this.parse(); } catch (e) { this.close(1002, e.message); } });
    socket.on('close', () => this.gone());
    socket.on('error', () => this.gone());
  }
  gone() { if (this.closed === 'done') return; this.closed = 'done'; clearTimeout(this.killer); if (this.onclose) this.onclose(); }
  parse() {
    while (this.closed !== 'done' && this.buf.length >= 2) {
      const b = this.buf, fin = !!(b[0] & 0x80), op = b[0] & 0x0F, masked = !!(b[1] & 0x80); let len = b[1] & 0x7F, p = 2;
      if (b[0] & 0x70) throw new Error('reserved bits set');
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); p = 4; }
      else if (len === 127) { if (b.length < 10) return; const hi = b.readUInt32BE(2); if (hi) throw new Error('frame too large'); len = b.readUInt32BE(6); p = 10; }
      if (!masked) throw new Error('client frames must be masked');
      if (len > this.max) { this.close(1009, 'message too big'); return; }
      if (b.length < p + 4 + len) return;
      const mask = b.slice(p, p + 4), data = Buffer.alloc(len); p += 4;
      for (let i = 0; i < len; i++) data[i] = b[p + i] ^ mask[i & 3];
      this.buf = b.slice(p + len);
      if (op >= 8) {                                                   // control frames
        if (op === 8) { const code = data.length >= 2 ? data.readUInt16BE(0) : 1000; this.close(code === 1005 || code === 1006 ? 1000 : code); return; }
        if (op === 9) this.frame(10, data);
        continue;
      }
      if (op === 0) { if (!this.frag) throw new Error('unexpected continuation'); this.frag.push(data); }
      else if (op === 1) { this.close(1003, 'BACnet/SC uses binary frames'); return; }
      else if (op === 2) { if (this.frag) throw new Error('expected continuation'); this.frag = [data]; }
      else throw new Error('unknown opcode ' + op);
      if (this.frag.reduce((s, x) => s + x.length, 0) > this.max) { this.close(1009, 'message too big'); return; }
      if (fin) { const msg = Buffer.concat(this.frag); this.frag = null; if (this.onmessage) this.onmessage(msg); }
    }
  }
  frame(op, data) {
    if (this.closed) return;
    const n = data.length; let h;
    if (n < 126) h = Buffer.from([0x80 | op, n]);
    else if (n < 65536) { h = Buffer.from([0x80 | op, 126, 0, 0]); h.writeUInt16BE(n, 2); }
    else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeUInt32BE(n, 6); }
    this.socket.write(Buffer.concat([h, data]));
  }
  send(data) { this.frame(2, data); }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    const r = Buffer.from(String(reason).slice(0, 120)), p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code); r.copy(p, 2);
    this.frame(8, p); this.closed = 'closing';
    try { this.socket.end(); } catch (e) { /* already gone */ }
    this.killer = setTimeout(() => this.socket.destroy(), 2000);
  }
}

// ------------------------------------------------------------------ hub function (AB.5.3) with the local node attached
// opts: { port, bind, cert + key | pfx, ca, passphrase, verifyPeers, vmac:Buffer, uuid:Buffer, heartbeat (s), maxConnections, maxBvlc, maxNpdu }
// cb:   { npdu(fromVmacHex, npdu, isBroadcast), log(dir, svc, src, dst, info) }
class Hub {
  constructor(opts, cb) {
    this.o = Object.assign({ port: 4443, bind: '0.0.0.0', verifyPeers: true, heartbeat: 300, maxConnections: 64, maxBvlc: 1600, maxNpdu: 1497, connectWait: 10 }, opts);
    this.cb = cb; this.conns = new Set(); this.failures = []; this.msgId = crypto.randomBytes(2).readUInt16BE(0); this.started = Date.now();
    this.stats = { forwarded: 0, local: 0, dropped: 0 };
  }
  nextId() { this.msgId = (this.msgId + 1) & 0xFFFF; return this.msgId; }
  log(svc, who, info) { if (this.cb.log) this.cb.log('SYS', svc, who, 'SC hub', info); }
  fail(addr, why, c) {
    this.failures.push({ time: new Date().toISOString(), address: addr, vmac: c && c.vmac ? vmacStr(c.vmac) : null, uuid: c && c.uuid ? uuidStr(c.uuid) : null, error: why });
    if (this.failures.length > 20) this.failures.shift();
    this.log('SC-Connection', addr, 'refused: ' + why);
  }
  start() {
    return new Promise((resolve, reject) => {
      const tlsOpts = Object.assign(this.o.pfx ? { pfx: this.o.pfx } : { cert: this.o.cert, key: this.o.key },
        { passphrase: this.o.passphrase || undefined, ca: this.o.ca, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: !!this.o.verifyPeers });
      let srv;
      try { srv = https.createServer(tlsOpts, (req, res) => { res.writeHead(426, { 'content-type': 'text/plain', upgrade: 'websocket', 'sec-websocket-protocol': HUB_PROTOCOL }); res.end('BACnet/SC hub: connect with a WebSocket using sub-protocol ' + HUB_PROTOCOL + '\n'); }); }
      catch (e) { return reject(new Error('TLS setup failed: ' + e.message)); }
      this.srv = srv;
      srv.on('upgrade', (req, socket) => this.upgrade(req, socket));
      srv.on('tlsClientError', (e, s) => this.fail((s && s.remoteAddress ? s.remoteAddress.replace(/^::ffff:/, '') + ':' + s.remotePort : '?'), 'TLS handshake failed: ' + String(e.message).replace(/^.*SSL routines:[^:]*:/, '').replace(/:\.\.\/.*$/, '').replace(/:$/, '').trim() + (e.code ? ' (' + e.code + ')' : '')));
      srv.once('error', reject);
      srv.listen(this.o.port, this.o.bind, () => { srv.removeListener('error', reject); srv.on('error', e => this.log('SC-Hub', '', 'server error: ' + e.message)); resolve(); });
    });
  }
  stop() {
    for (const c of this.conns) this.disconnect(c, 'hub stopping');
    return new Promise(r => { if (!this.srv) return r(); this.srv.close(() => r()); setTimeout(r, 1500); });
  }
  upgrade(req, socket) {
    const addr = (socket.remoteAddress || '').replace(/^::ffff:/, '') + ':' + socket.remotePort;
    const bad = (code, why) => { this.fail(addr, why); socket.end('HTTP/1.1 ' + code + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); };
    const protos = String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim());
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !req.headers['sec-websocket-key']) return bad('400 Bad Request', 'not a WebSocket upgrade');
    if (String(req.headers['sec-websocket-version']) !== '13') return bad('426 Upgrade Required\r\nSec-WebSocket-Version: 13', 'WebSocket version ' + req.headers['sec-websocket-version']);
    if (!protos.includes(HUB_PROTOCOL)) return bad('400 Bad Request', protos.includes(DC_PROTOCOL) ? 'direct connections are not supported (this is a hub)' : 'missing sub-protocol ' + HUB_PROTOCOL);
    if (this.conns.size >= this.o.maxConnections) return bad('503 Service Unavailable', 'connection limit ' + this.o.maxConnections + ' reached');
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\nSec-WebSocket-Protocol: ' + HUB_PROTOCOL + '\r\n\r\n');
    socket.setNoDelay(true);
    let subject = '';
    try { const pc = socket.getPeerCertificate(); subject = pc && pc.subject ? (pc.subject.CN || Object.values(pc.subject).join(',')) : ''; } catch (e) { /* none */ }
    const c = { ws: new WsConn(socket, this.o.maxBvlc + 64), addr, subject, state: 'awaiting', vmac: null, uuid: null, since: null, rx: 0, tx: 0, maxNpdu: 1497, maxBvlc: 1600 };
    this.conns.add(c);
    c.ws.onmessage = b => this.onMessage(c, b);
    c.ws.onclose = () => this.gone(c);
    this.arm(c, this.o.connectWait * 1000, 'no Connect-Request');
  }
  arm(c, ms, why) { clearTimeout(c.timer); c.timer = setTimeout(() => { if (c.state === 'awaiting') this.fail(c.addr, why, c); else this.log('SC-Connection', this.who(c), 'closed: ' + why); c.ws.close(1000, why); }, ms); }
  who(c) { return (c.vmac ? vmacStr(c.vmac) : '?') + ' ' + c.addr; }
  gone(c) {
    clearTimeout(c.timer); if (!this.conns.delete(c)) return;
    if (c.state === 'connected') this.log('SC-Disconnect', this.who(c), 'node disconnected' + (c.subject ? ' (' + c.subject + ')' : ''));
  }
  sendTo(c, buf) { if (c.ws.closed) return; c.tx++; c.ws.send(buf); }
  connected() { return [...this.conns].filter(c => c.state === 'connected'); }
  byVmac(v) { return this.connected().find(c => c.vmac.equals(v)); }
  disconnect(c, why) { if (c.state === 'connected') { c.state = 'disconnecting'; this.sendTo(c, encode(FN.DISCONNECT_REQ, this.nextId())); this.arm(c, 3000, why); } else c.ws.close(1000, why); }

  onMessage(c, b) {
    c.rx++;
    let m;
    try { m = decode(b); if (!m) return; const pe = payloadError(m); if (pe) throw Object.assign(pe, { m }); }
    catch (e) {
      if (!(e instanceof ScError)) throw e;
      const mm = e.m || (b.length >= 4 ? { fn: b[0], id: b.readUInt16BE(2), dest: null } : null);
      if (c.state === 'connected' && mm && needsResult(mm)) this.sendTo(c, result(mm.fn, mm.id, { code: e.code, details: e.message }));
      return;
    }
    if (c.state === 'awaiting') { if (m.fn === FN.CONNECT_REQ) this.connectReq(c, m); return; }   // anything else before Connect-Request is discarded
    if (c.state === 'disconnecting') { if (m.fn === FN.DISCONNECT_ACK) c.ws.close(1000, 'disconnected'); return; }
    this.arm(c, 2 * this.o.heartbeat * 1000, 'no traffic for ' + (2 * this.o.heartbeat) + ' s (heartbeat timeout)');   // every valid message restarts the heartbeat timer
    const notUnderstood = () => {                                      // AB.3.1.4: 'must understand' destination options on messages we process
      const o = m.destOpts && m.destOpts.list.find(x => x.must);
      if (!o) return false;
      if (needsResult(m)) this.sendTo(c, result(m.fn, m.id, { code: ERR.HEADER_NOT_UNDERSTOOD, marker: o.marker }));
      return true;
    };
    switch (m.fn) {
      case FN.HEARTBEAT_REQ: if (!notUnderstood()) this.sendTo(c, encode(FN.HEARTBEAT_ACK, m.id)); return;
      case FN.HEARTBEAT_ACK: return;
      case FN.DISCONNECT_REQ:
        if (notUnderstood()) return;
        this.sendTo(c, encode(FN.DISCONNECT_ACK, m.id)); c.state = 'closing'; this.log('SC-Disconnect', this.who(c), 'Disconnect-Request from node');
        c.ws.close(1000, 'disconnected'); return;
      case FN.DISCONNECT_ACK: c.ws.close(1000, 'unexpected Disconnect-ACK'); return;
      case FN.CONNECT_REQ: case FN.CONNECT_ACCEPT: return;           // already connected: ignored
    }
    if (m.fn > FN.PROPRIETARY) { if (needsResult(m)) this.sendTo(c, result(m.fn, m.id, { code: ERR.BVLC_FUNCTION_UNKNOWN })); return; }
    // messages a hub forwards: must carry a destination and no origin (the hub adds it)
    if (!m.dest || m.orig) { if (needsResult(m)) this.sendTo(c, result(m.fn, m.id, { code: ERR.HEADER_ENCODING_ERROR, details: m.orig ? "'Originating Virtual Address' present in a message to the hub" : "'Destination Virtual Address' missing" })); return; }
    if (m.dest.equals(BCAST)) {
      for (const d of this.connected()) if (d !== c) { this.sendTo(d, reframe(m, c.vmac, BCAST)); this.stats.forwarded++; }
      this.local(Object.assign({}, m, { orig: c.vmac, bcast: true }));
    } else if (m.dest.equals(this.o.vmac)) {
      this.local(Object.assign({}, m, { orig: c.vmac, bcast: false }));
    } else {
      const d = this.byVmac(m.dest);
      if (d) { this.sendTo(d, reframe(m, c.vmac, null)); this.stats.forwarded++; }
      else this.stats.dropped++;                                     // unknown destination: dropped (AB.5.3.3)
    }
  }

  connectReq(c, m) {
    const p = m.payload, vmac = Buffer.from(p.slice(0, 6)), uuid = Buffer.from(p.slice(6, 22));
    const nak = (code, why) => { c.vmac = vmac; c.uuid = uuid; this.fail(c.addr, why, c); this.sendTo(c, result(FN.CONNECT_REQ, m.id, { code })); c.state = 'closing'; setTimeout(() => c.ws.close(1000, why), 200); };
    if (m.destOpts && m.destOpts.list.some(x => x.must)) return nak(ERR.HEADER_NOT_UNDERSTOOD, "Connect-Request with a 'must understand' option");
    const same = this.connected().find(x => x.uuid.equals(uuid));
    if (!same) {
      if (this.byVmac(vmac)) return nak(ERR.NODE_DUPLICATE_VMAC, 'VMAC ' + vmacStr(vmac) + ' is already used by another node');
      if (vmac.equals(this.o.vmac) && !uuid.equals(this.o.uuid)) return nak(ERR.NODE_DUPLICATE_VMAC, 'VMAC ' + vmacStr(vmac) + ' is the hub\'s own VMAC');
      if (vmac.equals(BCAST)) return nak(ERR.NODE_DUPLICATE_VMAC, 'broadcast VMAC is not a node address');
    }
    c.vmac = vmac; c.uuid = uuid; c.maxBvlc = p.readUInt16BE(22); c.maxNpdu = p.readUInt16BE(24); c.state = 'connected'; c.since = new Date().toISOString();
    this.sendTo(c, encode(FN.CONNECT_ACCEPT, m.id, { payload: Buffer.concat([this.o.vmac, this.o.uuid, u16(this.o.maxBvlc), u16(this.o.maxNpdu)]) }));
    this.arm(c, 2 * this.o.heartbeat * 1000, 'no traffic for ' + (2 * this.o.heartbeat) + ' s (heartbeat timeout)');
    if (same) { this.log('SC-Connect', this.who(same), 'replaced by a new connection with the same Device UUID'); this.disconnect(same, 'replaced'); }
    this.log('SC-Connect', this.who(c), 'node connected, UUID ' + uuidStr(uuid) + (c.subject ? ', certificate ' + c.subject : '') + ', max NPDU ' + c.maxNpdu);
  }

  // ---- the simulator's own node (VMAC = hub VMAC): messages arriving through the hub
  local(m) {
    const reply = buf => { const d = this.byVmac(m.orig); if (d) this.sendTo(d, buf); };
    const nak = (code, marker) => { if (!m.bcast && needsResult(m)) reply(result(m.fn, m.id, { orig: this.o.vmac, code, marker })); };
    const must = (m.destOpts && m.destOpts.list.find(x => x.must)) || (m.dataOpts && m.dataOpts.list.find(x => x.must && x.type !== OPT.SECURE_PATH));
    if (must && [FN.NPDU, FN.ADDR_RES, FN.ADVERT_SOL].includes(m.fn)) return nak(ERR.HEADER_NOT_UNDERSTOOD, must.marker);
    switch (m.fn) {
      case FN.NPDU: this.stats.local++; if (this.cb.npdu) this.cb.npdu(hex(m.orig), m.payload, m.bcast); return;
      case FN.ADDR_RES: if (!m.bcast) reply(encode(FN.ADDR_RES_ACK, m.id, { orig: this.o.vmac, payload: Buffer.alloc(0) })); return;   // no direct-connect URIs
      case FN.ADVERT_SOL: if (!m.bcast) reply(encode(FN.ADVERT, m.id, { orig: this.o.vmac, payload: Buffer.concat([Buffer.from([1, 0]), u16(this.o.maxBvlc), u16(this.o.maxNpdu)]) })); return;   // connected to primary hub (itself), no direct connections
      case FN.PROPRIETARY: return nak(ERR.BVLC_PROPRIETARY_FUNCTION_UNKNOWN);
      default: return;                                                 // Result, Address-Resolution-ACK, Advertisement: nothing to do
    }
  }
  // ---- the simulator's own node sending an NPDU: vmacHex of the destination node, or FFFFFFFFFFFF for a broadcast
  sendNpdu(vmacHex, npdu) {
    const v = Buffer.from(vmacHex, 'hex');
    if (v.equals(BCAST)) { const buf = encode(FN.NPDU, this.nextId(), { orig: this.o.vmac, dest: BCAST, payload: npdu }); for (const d of this.connected()) if (npdu.length <= d.maxNpdu) this.sendTo(d, buf); return true; }
    const d = this.byVmac(v);
    if (!d || npdu.length > d.maxNpdu) { this.stats.dropped++; return false; }
    this.sendTo(d, encode(FN.NPDU, this.nextId(), { orig: this.o.vmac, payload: npdu }));
    return true;
  }
  status() {
    return {
      enabled: true, port: this.o.port, bind: this.o.bind, vmac: vmacStr(this.o.vmac), uuid: uuidStr(this.o.uuid), verifyPeers: !!this.o.verifyPeers, heartbeat: this.o.heartbeat,
      since: new Date(this.started).toISOString(), stats: this.stats,
      nodes: this.connected().map(c => ({ vmac: vmacStr(c.vmac), uuid: uuidStr(c.uuid), address: c.addr, certificate: c.subject, since: c.since, rx: c.rx, tx: c.tx, maxNpdu: c.maxNpdu })),
      recentFailures: this.failures.slice().reverse()
    };
  }
}
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };

// ------------------------------------------------------------------ lab certificates (X.509 v3, DER built by hand, signed with Node's crypto)
const der = (tag, ...c) => { const body = Buffer.concat(c.map(x => Buffer.isBuffer(x) ? x : Buffer.from(x))); const n = body.length; let l; if (n < 128) l = Buffer.from([n]); else if (n < 256) l = Buffer.from([0x81, n]); else if (n < 65536) l = Buffer.from([0x82, n >> 8, n & 255]); else l = Buffer.from([0x83, n >> 16, (n >> 8) & 255, n & 255]); return Buffer.concat([Buffer.from([tag]), l, body]); };
const SEQ = (...c) => der(0x30, ...c), SET = (...c) => der(0x31, ...c);
function OID(s) {
  const a = s.split('.').map(Number), out = [a[0] * 40 + a[1]];
  for (const v of a.slice(2)) { const t = []; let x = v; do { t.unshift(x & 0x7F); x = Math.floor(x / 128); } while (x); for (let i = 0; i < t.length - 1; i++) t[i] |= 0x80; out.push(...t); }
  return der(0x06, Buffer.from(out));
}
const INT = b => { b = Buffer.from(b); let i = 0; while (i < b.length - 1 && b[i] === 0 && !(b[i + 1] & 0x80)) i++; b = b.slice(i); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return der(0x02, b); };
const UTF8 = s => der(0x0C, Buffer.from(s, 'utf8'));
const BOOL = v => der(0x01, Buffer.from([v ? 0xFF : 0]));
const OCTETS = b => der(0x04, b);
const BITS = b => der(0x03, Buffer.concat([Buffer.from([0]), b]));
const CTX = (n, ...c) => der(0xA0 | n, ...c);
function TIME(d) {                                                      // UTCTime until 2049, GeneralizedTime after (RFC 5280 4.1.2.5)
  const p = n => String(n).padStart(2, '0'), y = d.getUTCFullYear(), s = p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + 'Z';
  return y < 2050 ? der(0x17, Buffer.from(String(y).slice(2) + s)) : der(0x18, Buffer.from(y + s));
}
const NAME = attrs => SEQ(...attrs.map(([oid, v]) => SET(SEQ(OID(oid), UTF8(v)))));
const ALG = { rsa: SEQ(OID('1.2.840.113549.1.1.11'), der(0x05)), ec: SEQ(OID('1.2.840.10045.4.3.2')) };   // sha256WithRSAEncryption / ecdsa-with-SHA256
function readDer(b, p = 0) {                                            // -> { tag, start (of content), end, hdr (start of TLV) }
  const tag = b[p]; let len = b[p + 1], q = p + 2;
  if (len & 0x80) { const n = len & 0x7F; len = 0; for (let i = 0; i < n; i++) len = len * 256 + b[q + i]; q += n; }
  if (q + len > b.length) throw new Error('DER data truncated');
  return { tag, hdr: p, start: q, end: q + len };
}
const children = (b, node) => { const out = []; let p = node.start; while (p < node.end) { const n = readDer(b, p); out.push(n); p = n.end; } return out; };
function spkiBits(spkiDer) { const top = readDer(spkiDer), kids = children(spkiDer, top); const bs = kids[1]; return spkiDer.slice(bs.start + 1, bs.end); }
const keyId = spkiDer => crypto.createHash('sha1').update(spkiBits(spkiDer)).digest();
function issueCert({ subject, spki, issuer, issuerKey, issuerSpki, days, ca, sans }) {
  const now = Date.now(), alg = issuerKey.asymmetricKeyType === 'ec' ? ALG.ec : ALG.rsa;
  const ext = [
    SEQ(OID('2.5.29.19'), BOOL(true), OCTETS(ca ? SEQ(BOOL(true)) : SEQ())),                                   // basicConstraints (critical)
    SEQ(OID('2.5.29.15'), BOOL(true), OCTETS(ca ? der(0x03, Buffer.from([1, 0x86])) : der(0x03, Buffer.from([5, 0xA0])))),   // keyUsage: CA = digitalSignature, keyCertSign, cRLSign; leaf = digitalSignature, keyEncipherment
    SEQ(OID('2.5.29.14'), OCTETS(OCTETS(keyId(spki)))),                                                        // subjectKeyIdentifier
    SEQ(OID('2.5.29.35'), OCTETS(SEQ(der(0x80, keyId(issuerSpki)))))                                           // authorityKeyIdentifier
  ];
  if (!ca) ext.push(SEQ(OID('2.5.29.37'), OCTETS(SEQ(OID('1.3.6.1.5.5.7.3.1'), OID('1.3.6.1.5.5.7.3.2')))));  // extKeyUsage: serverAuth + clientAuth (a BACnet/SC peer is both)
  if (sans && sans.length) ext.push(SEQ(OID('2.5.29.17'), OCTETS(SEQ(...sans.map(s => /^\d+\.\d+\.\d+\.\d+$/.test(s) ? der(0x87, Buffer.from(s.split('.').map(Number))) : der(0x82, Buffer.from(s, 'ascii')))))));
  const serial = crypto.randomBytes(16); serial[0] &= 0x7F; if (!serial[0]) serial[0] = 1;
  const tbs = SEQ(CTX(0, INT([2])), INT(serial), alg, issuer, SEQ(TIME(new Date(now - 3600e3)), TIME(new Date(now + days * 86400e3))), subject, spki, CTX(3, SEQ(...ext)));
  const sig = crypto.sign('sha256', tbs, issuerKey);
  return SEQ(tbs, alg, BITS(sig));
}
const pem = (label, d) => '-----BEGIN ' + label + '-----\n' + d.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END ' + label + '-----\n';
function unpem(text, label) {
  const m = String(text).match(new RegExp('-----BEGIN ' + label + '-----([\\s\\S]*?)-----END ' + label + '-----'));
  if (m) return Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  return null;
}
function newKey() { return crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }); }
const keyPem = k => k.export({ type: 'pkcs8', format: 'pem' });
const spkiOf = pub => pub.export({ type: 'spki', format: 'der' });
function localNames() {
  const s = new Set(['localhost', '127.0.0.1', os.hostname()]);
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' || a.family === 4) s.add(a.address);
  return [...s];
}
// CA in folder: ca.key / ca.crt (PEM) / ca.cer (DER, for double-click import on Windows). Created if missing.
function loadOrMakeCa(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const kf = path.join(dir, 'ca.key'), cf = path.join(dir, 'ca.crt');
  if (fs.existsSync(kf) && fs.existsSync(cf)) {
    const key = crypto.createPrivateKey(fs.readFileSync(kf)), cert = new crypto.X509Certificate(fs.readFileSync(cf));
    const cd = unpem(fs.readFileSync(cf, 'utf8'), 'CERTIFICATE');
    return { key, cert, subject: Buffer.from(subjectDer(cd)), spki: spkiOf(cert.publicKey), created: false };
  }
  const k = newKey(), spki = spkiOf(k.publicKey), subject = NAME([['2.5.4.10', 'BACnet Simulator lab'], ['2.5.4.3', name || ('BACnet-Sim lab CA ' + os.hostname())]]);
  const d = issueCert({ subject, spki, issuer: subject, issuerKey: k.privateKey, issuerSpki: spki, days: 3650, ca: true });
  fs.writeFileSync(kf, keyPem(k.privateKey), { mode: 0o600 });
  fs.writeFileSync(cf, pem('CERTIFICATE', d)); fs.writeFileSync(path.join(dir, 'ca.cer'), d);
  return { key: k.privateKey, cert: new crypto.X509Certificate(d), subject, spki, created: true };
}
function subjectDer(certDer) { const top = readDer(certDer), tbs = children(certDer, top)[0], k = children(certDer, tbs); const i = k[0].tag === 0xA0 ? 1 : 0; const s = k[i + 4]; return certDer.slice(s.hdr, s.end); }
// operational certificate with a fresh key: <name>.key, <name>.crt (PEM), <name>.cer (DER)
function makeOperational(dir, ca, name, cn, sans) {
  const k = newKey(), spki = spkiOf(k.publicKey);
  const d = issueCert({ subject: NAME([['2.5.4.10', 'BACnet Simulator lab'], ['2.5.4.3', cn]]), spki, issuer: ca.subject, issuerKey: ca.key, issuerSpki: ca.spki, days: 1825, ca: false, sans });
  fs.writeFileSync(path.join(dir, name + '.key'), keyPem(k.privateKey), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, name + '.crt'), pem('CERTIFICATE', d)); fs.writeFileSync(path.join(dir, name + '.cer'), d);
  return d;
}
// sign a PKCS#10 request (PEM or DER): keeps its subject and public key; checks its self-signature
function signCsr(csrBytes, ca, days) {
  const d = unpem(csrBytes.toString('latin1'), 'CERTIFICATE REQUEST') || unpem(csrBytes.toString('latin1'), 'NEW CERTIFICATE REQUEST') || csrBytes;
  let info, subject, spki, sigAlg, sig;
  try {
    const top = readDer(d), [ri, algN, sigN] = children(d, top), rk = children(d, ri);
    info = d.slice(ri.hdr, ri.end); subject = d.slice(rk[1].hdr, rk[1].end); spki = d.slice(rk[2].hdr, rk[2].end);
    sigAlg = d.slice(algN.hdr, algN.end); sig = d.slice(sigN.start + 1, sigN.end);
  } catch (e) { throw new Error('not a certificate signing request (PKCS#10): ' + e.message); }
  const pub = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  const algHex = sigAlg.toString('hex'), hash = /2a864886f70d01010d|2a8648ce3d040304/.test(algHex) ? 'sha512' : /2a864886f70d01010c/.test(algHex) || /2a8648ce3d040303/.test(algHex) ? 'sha384' : /2a864886f70d010105/.test(algHex) ? 'sha1' : 'sha256';
  if (!crypto.verify(hash, info, pub, sig)) throw new Error('the request\'s signature does not verify (file damaged?)');
  return issueCert({ subject, spki, issuer: ca.subject, issuerKey: ca.key, issuerSpki: ca.spki, days: days || 1825, ca: false });
}

module.exports = { FN, FN_NAME, ERR, CTRL, OPT, BCAST, HUB_PROTOCOL, ScError, decode, encode, result, Hub, randomVmac, parseVmac, parseUuid, vmacStr, uuidStr, hex,
  certs: { loadOrMakeCa, makeOperational, signCsr, localNames, pem, unpem, subjectDer } };
