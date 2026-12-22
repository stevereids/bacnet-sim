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
const crypto = require('crypto'), tls = require('tls'), net = require('net'), { Duplex } = require('stream'), fs = require('fs'), path = require('path'), os = require('os');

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

// ------------------------------------------------------------------ WebSocket (RFC 6455): server side, or client side with client = true
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'; // RFC 6455 section 1.3
class WsConn {
  constructor(socket, maxMsg, initial, client) {
    this.client = !!client; this.socket = socket; this.max = maxMsg; this.buf = initial && initial.length ? Buffer.from(initial) : Buffer.alloc(0); this.frag = null; this.closed = false;
    this.onmessage = null; this.onclose = null;
    socket.on('data', d => { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; this.parseSafe(); });
    socket.on('close', () => this.gone());
    socket.on('error', () => this.gone());
  }
  parseSafe() { try { this.parse(); } catch (e) { this.close(1002, e.message); } }
  gone() { if (this.closed === 'done') return; this.closed = 'done'; clearTimeout(this.killer); if (this.onclose) this.onclose(); }
  parse() {
    while (this.closed !== 'done' && this.buf.length >= 2) {
      const b = this.buf, fin = !!(b[0] & 0x80), op = b[0] & 0x0F, masked = !!(b[1] & 0x80); let len = b[1] & 0x7F, p = 2;
      if (b[0] & 0x70) throw new Error('reserved bits set');
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); p = 4; }
      else if (len === 127) { if (b.length < 10) return; const hi = b.readUInt32BE(2); if (hi) throw new Error('frame too large'); len = b.readUInt32BE(6); p = 10; }
      if (masked === this.client) throw new Error(this.client ? 'server frames must not be masked' : 'client frames must be masked');
      if (len > this.max) { this.close(1009, 'message too big'); return; }
      const mk = masked ? 4 : 0;
      if (b.length < p + mk + len) return;
      const mask = masked ? b.slice(p, p + 4) : null, data = Buffer.alloc(len); p += mk;
      if (mask) { for (let i = 0; i < len; i++) data[i] = b[p + i] ^ mask[i & 3]; } else b.copy(data, 0, p, p + len);
      this.buf = b.slice(p + len);
      if (op >= 8) {                                                   // control frames
        if (op === 8) { const code = data.length >= 2 ? data.readUInt16BE(0) : 1000; this.closeCode = code; this.closeReason = data.slice(2).toString('utf8'); this.close(code === 1005 || code === 1006 ? 1000 : code); return; }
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
    const n = data.length, M = this.client ? 0x80 : 0; let h;
    if (n < 126) h = Buffer.from([0x80 | op, M | n]);
    else if (n < 65536) { h = Buffer.from([0x80 | op, M | 126, 0, 0]); h.writeUInt16BE(n, 2); }
    else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = M | 127; h.writeUInt32BE(n, 6); }
    if (this.client) {                                                 // client frames are masked (RFC 6455 5.3)
      const mask = crypto.randomBytes(4), d = Buffer.alloc(n); for (let i = 0; i < n; i++) d[i] = data[i] ^ mask[i & 3];
      this.socket.write(Buffer.concat([h, mask, d]));
    } else this.socket.write(Buffer.concat([h, data]));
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

// ------------------------------------------------------------------ TLS handshake diagnostics
const TLS_VER = { 0x0304: 'TLS 1.3', 0x0303: 'TLS 1.2', 0x0302: 'TLS 1.1', 0x0301: 'TLS 1.0' };
const ALERTS = { 0: 'close_notify', 10: 'unexpected_message', 20: 'bad_record_mac', 40: 'handshake_failure', 42: 'bad_certificate', 43: 'unsupported_certificate', 44: 'certificate_revoked', 45: 'certificate_expired', 46: 'certificate_unknown', 47: 'illegal_parameter', 48: 'unknown_ca', 49: 'access_denied', 50: 'decode_error', 51: 'decrypt_error', 70: 'protocol_version', 71: 'insufficient_security', 80: 'internal_error', 90: 'user_canceled', 109: 'missing_extension', 112: 'unrecognized_name', 116: 'certificate_required', 120: 'no_application_protocol' };
// follows the TLS records a client sends: counts them by type, keeps its ClientHello and any plaintext alert
function watchTls(info, d) {
  let b = info.pend ? Buffer.concat([info.pend, d]) : d; info.pend = null;
  while (b.length) {
    if (info.skip) { const n = Math.min(info.skip, b.length); info.skip -= n; b = b.slice(n); continue; }
    if (b.length < 5) { info.pend = b; return; }
    const type = b[0], len = b.readUInt16BE(3);
    if (![20, 21, 22, 23].includes(type) || b[1] !== 3) { info.notTls = b.slice(0, 24).toString('latin1').replace(/[^\x20-\x7e]/g, '.'); info.done = true; return; }
    if ((type === 22 && !info.hello) || type === 21) {                 // need the whole record
      if (b.length < 5 + len) { if (b.length > 20000) { info.done = true; return; } info.pend = b; return; }
      const body = b.slice(5, 5 + len);
      if (type === 22) info.hello = parseClientHello(body) || { bad: true };
      else if (len >= 2 && !info.alert) info.alert = { level: body[0], code: body[1], name: ALERTS[body[1]] || 'alert ' + body[1] };
      info.recs[type] = (info.recs[type] || 0) + 1; b = b.slice(5 + len); continue;
    }
    info.recs[type] = (info.recs[type] || 0) + 1; info.skip = len; b = b.slice(5);
  }
}
function parseClientHello(h) {
  try {
    if (h[0] !== 1) return null;
    let p = 4 + 2 + 32; p += 1 + h[p]; p += 2 + h.readUInt16BE(p); p += 1 + h[p];
    const end = p + 2 + h.readUInt16BE(p); p += 2;
    const r = { versions: [TLS_VER[h.readUInt16BE(4)] || 'unknown'], sni: null, sigalgs: [] };
    while (p + 4 <= end) {
      const type = h.readUInt16BE(p), len = h.readUInt16BE(p + 2), e = h.slice(p + 4, p + 4 + len); p += 4 + len;
      if (type === 0 && len > 5 && e[2] === 0) r.sni = e.slice(5, 5 + e.readUInt16BE(3)).toString('ascii');
      else if (type === 43) { r.versions = []; for (let i = 1; i + 1 < e.length; i += 2) { const v = TLS_VER[e.readUInt16BE(i)]; if (v) r.versions.push(v); } }
      else if (type === 13) for (let i = 2; i + 1 < e.length; i += 2) r.sigalgs.push(e.readUInt16BE(i));
    }
    return r;
  } catch (e) { return null; }
}
const offered = h => !h || h.bad ? null : [h.versions.join('/'), h.sni ? 'server name "' + h.sni + '"' : 'no server name (SNI)'].join(', ');
// CRL distribution point URIs of a certificate (extension 2.5.29.31; Node's X509Certificate does not expose them)
function crlUris(raw) {
  const oid = Buffer.from([0x06, 0x03, 0x55, 0x1D, 0x1F]), i = raw.indexOf(oid), out = [];
  if (i < 0) return out;
  try {
    let p = i + oid.length; let n = readDer(raw, p); if (n.tag === 0x01) { p = n.end; n = readDer(raw, p); }   // skip 'critical'
    for (let q = n.start; q < n.end - 2; q++) if (raw[q] === 0x86) { const t = readDer(raw, q); if (t.end <= n.end) { const s = raw.slice(t.start, t.end).toString('latin1'); if (/^(ldap|https?|file):/i.test(s)) { out.push(s); q = t.end - 1; } } }
  } catch (e) { /* malformed: ignore */ }
  return out;
}
function certInfo(x) {
  const names = [];
  for (const part of String(x.subjectAltName || '').split(/,\s*/)) { const m = part.match(/^(DNS|IP Address):(.+)$/); if (m) names.push(m[2].trim()); }
  const cn = (x.subject.match(/(?:^|\n)CN=([^\n]+)/) || [])[1] || '';
  return { subject: cn, issuer: (x.issuer.match(/(?:^|\n)CN=([^\n]+)/) || [])[1] || x.issuer, names: names.length ? names : (cn ? [cn] : []), validFrom: new Date(x.validFrom).toISOString(), validTo: new Date(x.validTo).toISOString(), keyType: x.publicKey.asymmetricKeyType, crl: crlUris(x.raw), aia: x.infoAccess ? String(x.infoAccess).split('\n').filter(Boolean) : [] };
}
function nameMatches(names, host) {
  host = String(host).toLowerCase();
  return names.some(n => { n = n.toLowerCase(); return n === host || (n.startsWith('*.') && host.endsWith(n.slice(1)) && host.split('.').length === n.split('.').length); });
}
// -> [what happened, what to check]
function explainHandshake(info, cert) {
  const h = info.hello, err = info.tlsError, how = info.closedBy === 'FIN' ? 'closed' : info.closedBy ? 'reset (' + info.closedBy + ')' : 'closed';
  if (info.timedOut) return ['TLS handshake not completed within 15 s', 'the node stopped responding part way through the handshake - check the node\'s log'];
  if (!info.bytes) return ['TCP connection ' + how + ' without sending anything', 'not a TLS client: a port scan or health check, or a node waiting for the server to speak first'];
  if (info.notTls) return ['the client did not start TLS (it sent "' + info.notTls + '")', /^(GET|POST|HEAD|OPTIONS) /.test(info.notTls) ? 'it is using ws:// or http:// - BACnet/SC needs wss://' : 'not a TLS client'];
  if (h && !h.bad && !h.versions.includes('TLS 1.3')) return ['the node offered only ' + h.versions.join('/') + '; BACnet/SC requires TLS 1.3', 'enable TLS 1.3 on the node (on Windows, TLS 1.3 needs Windows Server 2022 / Windows 11 or later, or a BACnet stack with its own TLS library)'];
  const errAlert = err && String(err.code || '').match(/ALERT_([A-Z_]+)$/);   // TLS 1.3 alerts are encrypted: OpenSSL reports them as the error
  const alertName = info.alert ? info.alert.name : errAlert ? errAlert[1].toLowerCase() : null;
  if (alertName) {
    const a = alertName, hints = {
      unknown_ca: 'the node does not trust the CA that issued the hub certificate - install that CA (and any intermediate CA) in the node\'s trust store',
      bad_certificate: 'the node rejected the hub certificate', certificate_unknown: 'the node rejected the hub certificate (untrusted issuer, wrong name, or missing key usage)',
      certificate_expired: 'the hub certificate has expired or the node\'s clock is wrong', certificate_revoked: 'the hub certificate has been revoked',
      handshake_failure: 'no TLS parameters in common (signature algorithm or cipher)', protocol_version: 'TLS version mismatch - BACnet/SC needs TLS 1.3',
      unrecognized_name: 'the node used a host name the hub does not recognise', decrypt_error: 'a signature failed - often the node cannot use its own private key' };
    return ['the node aborted the TLS handshake with alert "' + a + '"', hints[a] || null];
  }
  if (err && !/socket hang up|ECONNRESET/i.test(err.message + err.code)) {
    const m = String(err.message).replace(/^.*SSL routines:[^:]*:/, '').replace(/:\.\.\/.*$/, '').replace(/:$/, '').trim();
    return ['TLS handshake failed: ' + m + (err.code ? ' (' + err.code + ')' : ''), /no suitable signature|no shared/i.test(m) ? 'the node and the hub have no signature algorithm / cipher in common' : null];
  }
  if (!info.recs[23]) {
    // the node read the hub's certificate and walked away without an alert
    const nameHint = h && h.sni && cert && !nameMatches(cert.names, h.sni)
      ? 'the node connects to "' + h.sni + '" but the hub certificate is only for ' + cert.names.join(', ') + ' - use one of those names in the node\'s wss:// URI, or issue the hub certificate for "' + h.sni + '"' : null;
    const expired = cert && (Date.parse(cert.validTo) < Date.now() || Date.parse(cert.validFrom) > Date.now()) ? 'the hub certificate is not valid now (' + cert.validFrom.slice(0, 10) + ' to ' + cert.validTo.slice(0, 10) + ')' : null;
    return ['the node ' + how + ' the connection after receiving the hub certificate, without saying why',
      nameHint || expired || 'the node most likely does not accept the hub certificate (issued by "' + (cert ? cert.issuer : '?') + '"): check that this CA, and any intermediate CA, is trusted on the node, that the name in its wss:// URI is in the certificate, and that it can reach the CA\'s revocation list (CRL) if it checks revocation'];
  }
  return ['the node ' + how + ' the connection after sending its certificate, before the handshake completed',
    'the node probably could not sign with its own private key (on Windows the key must be readable by the account the BACnet driver runs as, and must support RSA-PSS for TLS 1.3 - keys from a legacy CryptoAPI provider do not), or it rejected the hub certificate late - check the node\'s log'];
}
function certHint(code, peer) {
  const issuer = peer && peer.issuer ? (peer.issuer.CN || Object.values(peer.issuer).join(',')) : '?';
  if (/UNABLE_TO_GET_ISSUER|UNABLE_TO_VERIFY_LEAF|SELF_SIGNED|ISSUER_CERT/.test(code || '')) return 'its issuer "' + issuer + '" is not in caFile - add that CA certificate (and, with a two-tier PKI, the root and the issuing CA) to scHub.caFile';
  if (/EXPIRED|NOT_YET_VALID/.test(code || '')) return 'the node certificate is outside its validity period (or a clock is wrong)';
  if (/PURPOSE/.test(code || '')) return 'the node certificate is not allowed for client authentication - use a template with the Client Authentication key usage';
  return null;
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
  fail(addr, why, c, hint, offered, request, response) {
    this.failures.push({ time: new Date().toISOString(), address: addr, vmac: c && c.vmac ? vmacStr(c.vmac) : null, uuid: c && c.uuid ? uuidStr(c.uuid) : null, error: why, hint: hint || null, offered: offered || (c && c.offered) || null,
      request: request || (c && c.request) || null, response: response || (c && c.response) || null });
    if (this.failures.length > 20) this.failures.shift();
    const req = request || (c && c.request), res = response || (c && c.response);
    this.log('SC-Connection', addr, 'refused: ' + why + (hint ? ' - ' + hint : '') + (offered ? ' [node offered: ' + offered + ']' : '') +
      (req ? '\n    node request:\n      ' + req.split('\r\n').join('\n      ') + (res ? '\n    hub response:\n      ' + res.split('\r\n').join('\n      ') : '') : ''));
  }
  start() {
    let ctx;
    try {
      ctx = tls.createSecureContext(Object.assign(this.o.pfx ? { pfx: this.o.pfx } : { cert: this.o.cert, key: this.o.key },
        { passphrase: this.o.passphrase || undefined, ca: this.o.ca, minVersion: 'TLSv1.3' }));
    } catch (e) { return Promise.reject(new Error('TLS setup failed: ' + e.message)); }
    this.ctx = ctx;
    try { this.cert = certInfo(new crypto.X509Certificate(ctx.context.getCertificate())); } catch (e) { this.cert = null; }
    return new Promise((resolve, reject) => {
      const srv = this.srv = net.createServer(raw => this.accept(raw));
      srv.once('error', reject);
      srv.listen(this.o.port, this.o.bind, () => { srv.removeListener('error', reject); srv.on('error', e => this.log('SC-Hub', '', 'server error: ' + e.message)); resolve(); });
    });
  }
  stop() {
    for (const c of this.conns) this.disconnect(c, 'hub stopping');
    for (const r of this.raws || []) r.destroy();
    return new Promise(r => { if (!this.srv) return r(); this.srv.close(() => r()); setTimeout(r, 1500); });
  }
  // Every TCP connection: the client's TLS records are watched on their way into the TLS layer, so a refused or abandoned
  // handshake can be explained (what the node offered, how far it got, how it closed).
  accept(raw) {
    const addr = (raw.remoteAddress || '?').replace(/^::ffff:/, '') + ':' + raw.remotePort;
    const info = { bytes: 0, recs: {}, hello: null, alert: null, notTls: null, pend: null, skip: 0, closedBy: null, tlsError: null, secure: false, done: false };
    (this.raws = this.raws || new Set()).add(raw);
    raw.setNoDelay(true);
    const pipe = new Duplex({ read() {}, write(chunk, enc, cb) { raw.write(chunk, cb); }, final(cb) { raw.end(); cb(); }, destroy(err, cb) { raw.destroy(); cb(err); } });
    raw.on('data', d => { info.bytes += d.length; if (!info.done) watchTls(info, d); pipe.push(d); });
    raw.on('end', () => { info.closedBy = info.closedBy || 'FIN'; pipe.push(null); });
    raw.on('error', e => { info.closedBy = e.code || e.message; });
    let t;
    raw.on('close', () => { this.raws.delete(raw); clearTimeout(hsTimer); pipe.destroy(); if (!info.secure && !info.reported) report(); });
    const report = () => {
      info.reported = true;
      const off = offered(info.hello), [why, hint] = explainHandshake(info, this.cert);
      this.fail(addr, why, null, hint, off);
    };
    try { t = new tls.TLSSocket(pipe, { isServer: true, secureContext: this.ctx, requestCert: true, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'], enableTrace: !!this.o.traceTls }); }
    catch (e) { this.fail(addr, 'TLS setup failed: ' + e.message); raw.destroy(); return; }
    if (this.o.keyLog) t.on('keylog', line => { try { fs.appendFileSync(this.o.keyLog, line); } catch (e) {} });
    t.on('error', e => { info.tlsError = info.tlsError || e; });
    const hsTimer = setTimeout(() => { if (!info.secure) { info.timedOut = true; raw.destroy(); } }, 15000);
    t.on('secure', () => {
      info.secure = true; info.done = true; info.pend = null; clearTimeout(hsTimer);
      const peer = t.getPeerCertificate(), subject = peer && peer.subject ? (peer.subject.CN || Object.values(peer.subject).join(',')) : '';
      if (this.o.verifyPeers) {
        let ve = null; try { ve = t._handle && t._handle.verifyError ? t._handle.verifyError() : null; } catch (e) { ve = e; }
        if (!peer || !peer.subject) { this.fail(addr, 'the node sent no certificate', null, 'BACnet/SC needs a client certificate: select the operational certificate in the node\'s BACnet/SC port settings (or set scHub.verifyPeers false to test without one)', offered(info.hello)); return t.destroy(); }
        if (ve) { this.fail(addr, 'node certificate "' + subject + '" rejected: ' + (ve.code || ve.message), null, certHint(ve.code, peer), offered(info.hello)); return t.destroy(); }
      }
      this.httpUpgrade(t, addr, subject, offered(info.hello));
    });
  }
  // HTTP/1.1 WebSocket upgrade over the TLS connection (RFC 6455 4.2)
  httpUpgrade(socket, addr, subject, off) {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { socket.removeListener('close', onClose); this.fail(addr, 'TLS connection made, but no WebSocket upgrade request followed', null, 'the node connected and then sent nothing - check that its URI is wss://host:port (not https://) and its log'); socket.destroy(); }, 10000);
    const onClose = () => { clearTimeout(timer); this.fail(addr, 'TLS connection made, then closed by the node before any WebSocket request', null, 'the node accepted the hub\'s certificate but gave up afterwards - see the node\'s own log; if the node checks certificate revocation, make sure it can reach the CRL', off); };
    const onData = d => {
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) { if (buf.length > 8192) { clearTimeout(timer); socket.removeListener('close', onClose); this.fail(addr, 'oversized HTTP request'); socket.destroy(); } return; }
      clearTimeout(timer); socket.removeListener('data', onData); socket.removeListener('close', onClose);
      const lines = buf.slice(0, i).toString('latin1').split('\r\n'), headers = {};
      for (const l of lines.slice(1)) { const k = l.indexOf(':'); if (k > 0) headers[l.slice(0, k).trim().toLowerCase()] = l.slice(k + 1).trim(); }
      this.upgrade({ method: lines[0].split(' ')[0], headers, text: buf.slice(0, i).toString('latin1').slice(0, 2000) }, socket, buf.slice(i + 4), addr, subject, off);
    };
    socket.on('data', onData); socket.once('close', onClose);
  }
  upgrade(req, socket, rest, addr, subject, off) {
    const bad = (code, why, hint) => { const r = 'HTTP/1.1 ' + code + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'; this.fail(addr, why, null, hint, off, req.text, r.trim()); socket.end(r); };
    const protos = String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim());
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !req.headers['sec-websocket-key']) return bad('426 Upgrade Required\r\nUpgrade: websocket', 'not a WebSocket upgrade (' + req.method + ' request)', 'a web browser or https:// client? BACnet/SC nodes connect with wss://');
    if (String(req.headers['sec-websocket-version']) !== '13') return bad('426 Upgrade Required\r\nSec-WebSocket-Version: 13', 'WebSocket version ' + req.headers['sec-websocket-version']);
    if (!protos.includes(HUB_PROTOCOL)) return bad('400 Bad Request', protos.includes(DC_PROTOCOL) ? 'direct connections are not supported (this is a hub)' : 'missing sub-protocol ' + HUB_PROTOCOL, protos.includes(DC_PROTOCOL) ? 'set this address as the node\'s primary hub URI, not as a direct-connect URI' : null);
    if (this.conns.size >= this.o.maxConnections) return bad('503 Service Unavailable', 'connection limit ' + this.o.maxConnections + ' reached');
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
    // byte-for-byte the answer of libwebsockets, which most BACnet/SC stacks use ("Upgrade: WebSocket"): some nodes compare it exactly
    const response = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: ' + (this.o.upgradeToken || 'WebSocket') + '\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\nSec-WebSocket-Protocol: ' + HUB_PROTOCOL + '\r\n\r\n';
    socket.write(response);
    const c = { ws: new WsConn(socket, this.o.maxBvlc + 64, rest), addr, subject, offered: off, request: req.text, response: response.trim(), upgradedAt: Date.now(), state: 'awaiting', vmac: null, uuid: null, since: null, rx: 0, tx: 0, maxNpdu: 1497, maxBvlc: 1600 };
    this.conns.add(c);
    c.ws.onmessage = b => this.onMessage(c, b);
    c.ws.onclose = () => this.gone(c);
    this.arm(c, this.o.connectWait * 1000, 'no Connect-Request');
    if (rest.length) c.ws.parseSafe();
  }
  arm(c, ms, why) { clearTimeout(c.timer); c.timer = setTimeout(() => { if (c.state === 'awaiting') { c.state = 'closing'; this.fail(c.addr, why, c, 'the WebSocket was opened but the node never sent its BACnet/SC Connect-Request'); } else this.log('SC-Connection', this.who(c), 'closed: ' + why); c.ws.close(1000, why); }, ms); }
  who(c) { return (c.vmac ? vmacStr(c.vmac) : '?') + ' ' + c.addr; }
  gone(c) {
    clearTimeout(c.timer); if (!this.conns.delete(c)) return;
    if (c.state === 'awaiting') {                                     // upgraded, but the node left before Connect-Request
      const t = Date.now() - c.upgradedAt;
      this.fail(c.addr, 'the node closed the connection ' + t + ' ms after the hub accepted its WebSocket upgrade, without sending a Connect-Request', c,
        (t < 1000 ? 'an immediate close means the node rejected the connection at this point: either the hub\'s WebSocket answer (HTTP 101, shown with this entry) or, often on Windows, a revocation check of the hub certificate that the node could not complete (is its CRL location reachable from the node?). ' : '') +
        'Run "bacnet-sim --sc-test wss://..." on the node\'s PC with the same certificates to see whether a test node can connect, and check the node\'s own log');
    }
    if (c.state === 'connected') this.log('SC-Disconnect', this.who(c), 'node disconnected' + (c.subject ? ' (' + c.subject + ')' : ''));
  }
  sendTo(c, buf) { if (c.ws.closed) return; c.tx++; c.ws.send(buf); }
  connected() { return [...this.conns].filter(c => c.state === 'connected'); }
  byVmac(v) { return this.connected().find(c => c.vmac.equals(v)); }
  disconnect(c, why) { if (c.state === 'connected') { c.state = 'disconnecting'; this.sendTo(c, encode(FN.DISCONNECT_REQ, this.nextId())); this.arm(c, 3000, why); } else { c.state = 'closing'; c.ws.close(1000, why); } }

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
      since: new Date(this.started).toISOString(), stats: this.stats, certificate: this.cert, traceTls: !!this.o.traceTls, keyLog: this.o.keyLog || '',
      nodes: this.connected().map(c => ({ vmac: vmacStr(c.vmac), uuid: uuidStr(c.uuid), address: c.addr, certificate: c.subject, since: c.since, rx: c.rx, tx: c.tx, maxNpdu: c.maxNpdu })),
      recentFailures: this.failures.slice().reverse()
    };
  }
}
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };

// ------------------------------------------------------------------ BACnet/SC node (hub connector, AB.5.2): the simulator joins an external hub
// opts: { primary, failover (wss:// URIs), cert + key | pfx, passphrase, ca, verifyHub, vmac:Buffer, uuid:Buffer, fixedVmac, heartbeat (s),
//         reconnect (s, first delay; doubles up to reconnectMax), reconnectMax (s), connectWait (s), keyLog, maxBvlc, maxNpdu }
// cb:   { npdu(fromVmacHex, npdu, isBroadcast), log(dir, svc, src, dst, info), vmacChanged(Buffer) }
const TLS_HINTS = {
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'the CA that issued the hub certificate is not in caFile', UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'the CA that issued the hub certificate is not in caFile',
  SELF_SIGNED_CERT_IN_CHAIN: 'the hub certificate chains to a CA that is not in caFile', DEPTH_ZERO_SELF_SIGNED_CERT: 'the hub uses a self-signed certificate that is not in caFile',
  CERT_HAS_EXPIRED: 'the hub certificate has expired', CERT_NOT_YET_VALID: 'the hub certificate is not valid yet (check the clocks)',
  ERR_TLS_CERT_ALTNAME_INVALID: 'the host name in the hub URI is not in the hub certificate - use a name from the certificate',
  ECONNREFUSED: 'nothing is listening on that port (hub not running, wrong port, or a firewall rejects it)', ENOTFOUND: 'the host name cannot be resolved (DNS)',
  ETIMEDOUT: 'no answer from the hub (address, routing or firewall)', EHOSTUNREACH: 'the hub address is unreachable', ECONNRESET: 'the hub dropped the connection - often it rejected this node\'s certificate (check the hub\'s CA list)'
};
class Node {
  constructor(opts, cb) {
    this.o = Object.assign({ verifyHub: true, heartbeat: 60, reconnect: 10, reconnectMax: 300, connectWait: 10, maxBvlc: 1600, maxNpdu: 1497 }, opts);
    this.cb = cb || {}; this.id = 0; this.state = 'stopped'; this.which = 0; this.delay = this.o.reconnect; this.tries = 0;
    this.stats = { connects: 0, rx: 0, tx: 0, dropped: 0 }; this.events = []; this.hub = null; this.since = null; this.lastError = null;
    try { this.ctx = tls.createSecureContext({ cert: this.o.cert, key: this.o.key, pfx: this.o.pfx, passphrase: this.o.passphrase || undefined, ca: this.o.ca }); }
    catch (e) { throw new Error('node certificate: ' + e.message); }
    try { this.cert = certInfo(new crypto.X509Certificate(this.ctx.context.getCertificate())); } catch (e) { this.cert = null; }
    this.urls = [this.o.primary, this.o.failover].filter(Boolean).map(u => { const x = new URL(u); if (x.protocol !== 'wss:') throw new Error('hub URI must start with wss:// (' + u + ')'); return x; });
    if (!this.urls.length) throw new Error('no hub URI');
  }
  nextId() { this.id = (this.id + 1) & 0xFFFF; return this.id; }
  log(svc, info) { if (this.cb.log) this.cb.log('SYS', svc, this.url ? this.url.host : '', '', info); }
  event(text, ok) { this.events.push({ time: new Date().toISOString(), hub: this.url ? this.url.href : '', text, ok: ok !== false }); if (this.events.length > 30) this.events.shift(); }
  start() { this.stopped = false; this.connect(); }
  stop() {
    this.stopped = true; clearTimeout(this.retry); clearTimeout(this.wait); clearInterval(this.beat);
    if (this.ws && this.state === 'connected') { try { this.ws.send(encode(FN.DISCONNECT_REQ, this.nextId())); } catch (e) { /* gone */ } }
    const s = this.sock; this.state = 'stopped';
    if (s) setTimeout(() => { try { s.destroy(); } catch (e) { /* gone */ } }, 300);
  }
  fail(why, hint) {
    const text = why + (hint ? ' - ' + hint : '');
    this.lastError = { time: new Date().toISOString(), hub: this.url ? this.url.href : '', text };
    this.event(text, false); this.log('SC-Connection', 'cannot connect to hub ' + (this.url ? this.url.href : '') + ': ' + text);
    this.drop();
  }
  drop() {                                                             // close this attempt / connection and schedule the next one
    clearTimeout(this.wait); clearInterval(this.beat);
    const s = this.sock; this.sock = null; this.ws = null; this.hub = null;
    if (s) { s.removeAllListeners('close'); s.on('error', () => {}); try { s.destroy(); } catch (e) { /* gone */ } }
    if (this.stopped) { this.state = 'stopped'; return; }
    if (this.state === 'connected') { this.delay = this.o.reconnect; this.which = 0; }           // lost a working connection: retry the primary hub first
    else if (this.urls.length > 1 && this.which === 0) { this.which = 1; this.state = 'waiting'; this.nextTry = Date.now() + 1000; this.retry = setTimeout(() => this.connect(), 1000); return; }   // primary failed: try the failover hub at once
    else this.which = 0;
    const wait = this.delay; this.delay = Math.min(this.delay * 2, this.o.reconnectMax);   // back off while the hubs cannot be reached
    this.state = 'waiting'; this.nextTry = Date.now() + wait * 1000;
    this.retry = setTimeout(() => this.connect(), wait * 1000);
  }
  connect() {
    if (this.stopped) return;
    const u = this.url = this.urls[this.which] || this.urls[0], host = u.hostname.replace(/^\[|\]$/g, ''), port = Number(u.port) || 443;
    this.state = 'connecting'; this.tries++; this.connectStarted = Date.now();
    const s = this.sock = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, secureContext: this.ctx, minVersion: 'TLSv1.3', ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: this.o.verifyHub !== false, checkServerIdentity: this.o.verifyHub === false ? () => undefined : tls.checkServerIdentity });
    if (this.o.keyLog) s.on('keylog', line => { try { fs.appendFileSync(this.o.keyLog, line); } catch (e) { /* ignore */ } });
    this.wait = setTimeout(() => this.fail('no answer within ' + this.o.connectWait + ' s', this.state === 'connecting' ? 'TLS handshake or WebSocket upgrade did not finish' : null), this.o.connectWait * 1000);
    s.on('error', e => { if (this.sock === s) this.fail((e.code ? e.code + ': ' : '') + e.message, TLS_HINTS[e.code] || TLS_HINTS[e.reason]); });
    s.on('close', () => { if (this.sock === s) this.fail(this.state === 'connected' ? 'the hub closed the connection' : 'the hub closed the connection during ' + (this.upgrading ? 'the WebSocket upgrade' : 'the TLS handshake'), this.upgrading ? null : TLS_HINTS.ECONNRESET); });
    s.once('secureConnect', () => {
      const peer = s.getPeerCertificate(); this.hubCert = peer && peer.subject ? (peer.subject.CN || Object.values(peer.subject).join(',')) : '';
      this.upgrading = true; const key = crypto.randomBytes(16).toString('base64');
      s.write('GET ' + (u.pathname || '/') + ' HTTP/1.1\r\nHost: ' + u.host + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: ' + HUB_PROTOCOL + '\r\n\r\n');
      let buf = Buffer.alloc(0);
      const onData = d => {
        buf = Buffer.concat([buf, d]); const i = buf.indexOf('\r\n\r\n'); if (i < 0) { if (buf.length > 8192) this.fail('HTTP answer too long'); return; }
        s.removeListener('data', onData); this.upgrading = false;
        const lines = buf.slice(0, i).toString('latin1').split('\r\n'), h = {}; for (const l of lines.slice(1)) { const k = l.indexOf(':'); if (k > 0) h[l.slice(0, k).trim().toLowerCase()] = l.slice(k + 1).trim(); }
        const bad = !/^HTTP\/1\.1 101/.test(lines[0]) ? 'the hub answered "' + lines[0] + '" instead of 101' : !/\bwebsocket\b/i.test(h.upgrade || '') || !/\bupgrade\b/i.test(h.connection || '') ? 'the hub\'s answer is not a WebSocket upgrade'
          : h['sec-websocket-accept'] !== crypto.createHash('sha1').update(key + WS_GUID).digest('base64') ? 'wrong Sec-WebSocket-Accept from the hub' : h['sec-websocket-protocol'] !== HUB_PROTOCOL ? 'the hub did not accept the sub-protocol ' + HUB_PROTOCOL : null;
        if (bad) return this.fail(bad, /^HTTP\/1\.1 (4|5)/.test(lines[0]) ? 'is the URI a BACnet/SC hub (path, port)?' : null);
        this.ws = new WsConn(s, this.o.maxBvlc + 64, buf.slice(i + 4), true);
        this.ws.onmessage = msg => this.message(msg);
        this.ws.onclose = () => { if (this.sock === s) this.fail(this.state === 'connected' ? 'the hub closed the WebSocket' + (this.ws && this.ws.closeCode ? ' (' + this.ws.closeCode + (this.ws.closeReason ? ' ' + this.ws.closeReason : '') + ')' : '') : 'the hub closed the WebSocket before Connect-Accept'); };
        this.state = 'connect-request'; this.connectId = this.nextId();
        this.ws.send(encode(FN.CONNECT_REQ, this.connectId, { payload: Buffer.concat([this.o.vmac, this.o.uuid, u16(this.o.maxBvlc), u16(this.o.maxNpdu)]) }));
      };
      s.on('data', onData);
    });
  }
  message(buf) {
    let m; try { m = decode(buf); } catch (e) { if (this.ws) { const m0 = buf.length >= 4 ? { fn: buf[0], id: buf.readUInt16BE(2), dest: null } : null; if (m0 && needsResult(m0)) this.ws.send(result(m0.fn, m0.id, { code: e.code || ERR.HEADER_ENCODING_ERROR })); } return; }
    if (!m) return;
    this.lastRx = Date.now(); this.stats.rx++;
    if (this.state === 'connect-request') {
      if (m.fn === FN.CONNECT_ACCEPT && m.id === this.connectId && m.payload.length >= 26) {
        clearTimeout(this.wait); this.state = 'connected'; this.stats.connects++; this.since = new Date().toISOString(); this.delay = this.o.reconnect;
        this.hub = { vmac: m.payload.slice(0, 6), uuid: m.payload.slice(6, 22), maxBvlc: m.payload.readUInt16BE(22), maxNpdu: m.payload.readUInt16BE(24), which: this.which ? 'failover' : 'primary' };
        this.event('connected to the ' + this.hub.which + ' hub, hub VMAC ' + vmacStr(this.hub.vmac) + (this.hubCert ? ', certificate ' + this.hubCert : ''));
        this.log('SC-Connect', 'connected to ' + this.hub.which + ' hub ' + this.url.href + ' as VMAC ' + vmacStr(this.o.vmac) + ' (hub VMAC ' + vmacStr(this.hub.vmac) + ', UUID ' + uuidStr(this.hub.uuid) + ')');
        this.lastTx = Date.now();
        this.beat = setInterval(() => this.tick(), 1000);
        return;
      }
      if (m.fn === FN.RESULT && m.payload.length >= 7 && m.payload[0] === FN.CONNECT_REQ && m.payload[1] === 1) {
        const code = m.payload.readUInt16BE(5), name = Object.keys(ERR).find(k => ERR[k] === code) || 'error ' + code;
        if (code === ERR.NODE_DUPLICATE_VMAC && !this.o.fixedVmac) {               // AB.6.2: a random VMAC is chosen again
          const old = this.o.vmac; this.o.vmac = randomVmac(); if (this.cb.vmacChanged) this.cb.vmacChanged(this.o.vmac);
          this.event('VMAC ' + vmacStr(old) + ' is used by another node on the hub - changed to ' + vmacStr(this.o.vmac), false);
          this.delay = 1; return this.fail('duplicate VMAC', 'retrying with a new random VMAC');
        }
        return this.fail('the hub refused Connect-Request: ' + name + (m.payload.length > 7 ? ' "' + m.payload.slice(7).toString('utf8') + '"' : ''), code === ERR.NODE_DUPLICATE_VMAC ? 'scNode.vmac is used by another node - choose another or leave it empty' : null);
      }
      return;                                                          // anything else before Connect-Accept is ignored
    }
    if (this.state !== 'connected') return;
    const reply = b => this.send(b);
    const nak = (code, marker) => { if (needsResult(m)) reply(result(m.fn, m.id, { dest: m.orig || undefined, code, marker })); };
    const must = (m.destOpts && m.destOpts.list.find(x => x.must)) || (m.dataOpts && m.dataOpts.list.find(x => x.must && x.type !== OPT.SECURE_PATH));
    if (must && [FN.NPDU, FN.ADDR_RES, FN.ADVERT_SOL].includes(m.fn)) return nak(ERR.HEADER_NOT_UNDERSTOOD, must.marker);
    switch (m.fn) {
      case FN.NPDU: if (this.cb.npdu && m.payload.length) this.cb.npdu(m.orig ? hex(m.orig) : hex(this.hub.vmac), m.payload, !!(m.dest && m.dest.equals(BCAST))); return;
      case FN.HEARTBEAT_REQ: reply(encode(FN.HEARTBEAT_ACK, m.id)); return;
      case FN.HEARTBEAT_ACK: return;
      case FN.DISCONNECT_REQ: reply(encode(FN.DISCONNECT_ACK, m.id)); this.event('the hub asked this node to disconnect', false); this.log('SC-Disconnect', 'hub sent Disconnect-Request'); setTimeout(() => { if (this.state === 'connected') this.fail('disconnected by the hub'); }, 200); return;
      case FN.ADDR_RES: if (m.orig && !(m.dest && m.dest.equals(BCAST))) reply(encode(FN.ADDR_RES_ACK, m.id, { dest: m.orig, payload: Buffer.alloc(0) })); return;   // no direct-connect URIs
      case FN.ADVERT_SOL: if (m.orig && !(m.dest && m.dest.equals(BCAST))) reply(encode(FN.ADVERT, m.id, { dest: m.orig, payload: Buffer.concat([Buffer.from([this.which ? 2 : 1, 0]), u16(this.o.maxBvlc), u16(this.o.maxNpdu)]) })); return;
      case FN.PROPRIETARY: return nak(ERR.BVLC_PROPRIETARY_FUNCTION_UNKNOWN);
      case FN.CONNECT_REQ: case FN.CONNECT_ACCEPT: case FN.DISCONNECT_ACK: case FN.RESULT: case FN.ADDR_RES_ACK: case FN.ADVERT: return;
      default: return nak(ERR.BVLC_FUNCTION_UNKNOWN);
    }
  }
  tick() {                                                             // heartbeat (AB.6.3): send one when idle; drop the connection when the hub has gone quiet
    const now = Date.now();
    if (now - this.lastRx > (2 * this.o.heartbeat + 10) * 1000) return this.fail('no traffic from the hub for ' + Math.round((now - this.lastRx) / 1000) + ' s (heartbeat timeout)');
    if (now - this.lastTx >= this.o.heartbeat * 1000 && now - (this.hbSent || 0) >= this.o.heartbeat * 1000) { this.hbSent = now; this.send(encode(FN.HEARTBEAT_REQ, this.nextId())); }
  }
  send(buf) { if (!this.ws || this.state !== 'connected') return false; this.ws.send(buf); this.lastTx = Date.now(); this.stats.tx++; return true; }
  // the simulator sending an NPDU: vmacHex of the destination node, or FFFFFFFFFFFF for a broadcast (the hub fills in our VMAC as origin)
  sendNpdu(vmacHex, npdu) {
    if (this.state !== 'connected' || npdu.length > this.hub.maxNpdu) { this.stats.dropped++; return false; }
    return this.send(encode(FN.NPDU, this.nextId(), { dest: Buffer.from(vmacHex, 'hex'), payload: npdu }));
  }
  status() {
    return {
      enabled: true, mode: 'node', state: this.state, vmac: vmacStr(this.o.vmac), uuid: uuidStr(this.o.uuid), verifyHub: this.o.verifyHub !== false, heartbeat: this.o.heartbeat,
      primaryHub: this.urls[0].href, failoverHub: this.urls[1] ? this.urls[1].href : '', hub: this.url ? this.url.href : '',
      connected: this.state === 'connected' ? { hub: this.hub.which, since: this.since, hubVmac: vmacStr(this.hub.vmac), hubUuid: uuidStr(this.hub.uuid), hubCertificate: this.hubCert, maxNpdu: this.hub.maxNpdu } : null,
      nextAttempt: this.state === 'waiting' && this.nextTry ? new Date(this.nextTry).toISOString() : null, attempts: this.tries,
      stats: this.stats, certificate: this.cert, keyLog: this.o.keyLog || '', lastError: this.lastError, events: this.events.slice().reverse()
    };
  }
}

// ------------------------------------------------------------------ BACnet/SC node test client (bacnet-sim --sc-test wss://hub:port ...)
// Connects to a hub as a node, step by step, and reports everything it sees: DNS, TCP, TLS (hub certificate chain, trust,
// host name), the WebSocket upgrade (exact request and response), Connect-Request, heartbeat, Who-Is / I-Am and ReadProperty.
// o: { url, pfx | cert + key, passphrase, ca, insecure, read, timeout }  B: BACnet codec  out(line)
async function testClient(o, B, out) {
  const dns = require('dns').promises, url = require('url');
  const lines = [], results = [];
  const say = s => { lines.push(s); out(s); };
  const step = (name, ok, detail) => { results.push({ name, ok }); say((ok === true ? '[ OK ] ' : ok === false ? '[FAIL] ' : '[WARN] ') + name + (detail ? ' - ' + detail : '')); };
  const indent = s => String(s).split('\n').map(l => '         ' + l).join('\n');
  const T = o.timeout || 5000, t0 = Date.now(), ms = () => (Date.now() - t0) + ' ms';
  const finish = code => {
    say(''); say('Summary: ' + results.filter(r => r.ok === true).length + ' passed, ' + results.filter(r => r.ok === false).length + ' failed, ' + results.filter(r => r.ok === null).length + ' warnings');
    return { code, report: lines.join('\n') + '\n' };
  };
  say('BACnet/SC node test client - ' + new Date().toISOString() + ' - ' + os.hostname());
  say('Hub URI: ' + o.url); say('');
  let u;
  try { u = new url.URL(o.url); } catch (e) { step('Hub URI', false, 'not a valid URI, use wss://host:port'); return finish(2); }
  if (u.protocol !== 'wss:') { step('Hub URI', false, 'BACnet/SC needs wss:// (got ' + u.protocol + '//)'); return finish(2); }
  const host = u.hostname.replace(/^\[|\]$/g, ''), port = Number(u.port || 443), isIp = net.isIP(host) !== 0;
  // ---- client certificate and trusted CA
  let ctx;
  try {
    ctx = tls.createSecureContext(Object.assign(o.pfx ? { pfx: o.pfx } : { cert: o.cert, key: o.key }, { passphrase: o.passphrase || undefined, ca: o.ca, minVersion: 'TLSv1.3' }));
    const mine = new crypto.X509Certificate(ctx.context.getCertificate()), ci = certInfo(mine);
    step('Node certificate loaded', true, '"' + ci.subject + '" issued by "' + ci.issuer + '", valid ' + ci.validFrom.slice(0, 10) + ' to ' + ci.validTo.slice(0, 10) + ', ' + ci.keyType + (mine.keyUsage && mine.keyUsage.length ? ', usage ' + mine.keyUsage.map(ekuName).join('/') : ''));
    o.mineCrl = ci.crl; if (ci.crl.length) say('         revocation list (CRL) of this certificate: ' + ci.crl.join(' , '));
    if (mine.keyUsage && mine.keyUsage.length && !mine.keyUsage.includes('1.3.6.1.5.5.7.3.2')) step('Node certificate usage', null, 'no Client Authentication in its extended key usage - a strict hub will refuse it');
    if (Date.parse(ci.validTo) < Date.now() || Date.parse(ci.validFrom) > Date.now()) step('Node certificate validity', false, 'not valid now');
  } catch (e) {
    step('Node certificate loaded', false, /mac verify/i.test(e.message) ? 'wrong password for the .pfx' : /unsupported/i.test(e.message) ? 'the .pfx uses old RC2 encryption - export it again with AES256-SHA256' : e.message);
    return finish(2);
  }
  if (o.ca) { const cas = String(o.ca).match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || []; for (const c of cas) { try { const x = certInfo(new crypto.X509Certificate(c)); say('         trusts CA "' + x.subject + '" (valid to ' + x.validTo.slice(0, 10) + ')'); } catch (e) { /* skip */ } } }
  // ---- DNS
  let addrs = [host];
  if (o.ip) { addrs = [o.ip]; step('DNS lookup skipped', null, 'connecting to ' + o.ip + ' as asked (--sc-ip), using "' + host + '" for the server name and certificate checks'); }
  else if (!isIp) {
    try { addrs = (await dns.lookup(host, { all: true })).map(a => a.address); step('DNS lookup', true, host + ' -> ' + addrs.join(', ')); }
    catch (e) { step('DNS lookup', false, host + ': ' + e.code); return finish(1); }
  } else step('Host is an IP address', null, 'no server name (SNI) is sent and the hub certificate must contain IP ' + host + ' for a strict host-name check');
  // ---- TCP
  let tcp = null, addr = null;
  for (const a of addrs) {                                              // like a real client: try each address in turn
    tcp = await new Promise(res => {
      const s = net.connect({ host: a, port }); const tm = setTimeout(() => { s.destroy(); res({ err: 'timed out after ' + T + ' ms' }); }, T);
      s.once('connect', () => { clearTimeout(tm); res({ s }); }); s.once('error', e => { clearTimeout(tm); res({ err: e.code || e.message }); });
    });
    addr = a;
    if (!tcp.err) break;
    step('TCP connect to ' + (net.isIPv6(a) ? '[' + a + ']' : a) + ':' + port, addrs.length > 1 && a !== addrs[addrs.length - 1] ? null : false, tcp.err + (tcp.err === 'ECONNREFUSED' ? ' - nothing listening: is the hub running and is the port right?' : ' - firewall / security group?'));
  }
  if (tcp.err) return finish(1);
  step('TCP connect to ' + (net.isIPv6(addr) ? '[' + addr + ']' : addr) + ':' + port, true, ms());
  // ---- TLS
  const tl = await new Promise(res => {
    const s = tls.connect({ socket: tcp.s, servername: isIp ? undefined : host, secureContext: ctx, minVersion: 'TLSv1.3', ALPNProtocols: ['http/1.1'], rejectUnauthorized: false, checkServerIdentity: () => undefined });
    if (o.keyLog) s.on('keylog', line => { try { fs.appendFileSync(o.keyLog, line); } catch (e) {} });
    const tm = setTimeout(() => { s.destroy(); res({ err: 'handshake timed out after ' + T + ' ms' }); }, T);
    s.once('secureConnect', () => { clearTimeout(tm); res({ s }); });
    s.once('error', e => { clearTimeout(tm); res({ err: (e.code ? e.code + ': ' : '') + e.message }); });
    s.once('close', () => { clearTimeout(tm); res({ err: 'the hub closed the connection during the handshake' }); });
  });
  if (tl.err) { step('TLS 1.3 handshake', false, tl.err + (/ALERT_CERTIFICATE_REQUIRED|alert certificate required/i.test(tl.err) ? ' - the hub wants a client certificate' : /UNKNOWN_CA|BAD_CERTIFICATE|CERTIFICATE_UNKNOWN/i.test(tl.err) ? ' - the hub does not trust this node certificate (its CA is not in the hub\'s caFile)' : /PROTOCOL_VERSION|unsupported protocol/i.test(tl.err) ? ' - the hub does not speak TLS 1.3' : '')); return finish(1); }
  const s = tl.s, cipher = s.getCipher();
  step('TLS handshake', true, s.getProtocol() + ', ' + cipher.name + (s.alpnProtocol ? ', ALPN ' + s.alpnProtocol : ', no ALPN selected') + ', ' + ms());
  const sent = s.getCertificate();
  step('Node certificate sent to the hub', sent && Object.keys(sent).length ? true : null, sent && sent.subject ? '"' + (sent.subject.CN || '') + '"' : 'no client certificate was sent');
  // hub certificate chain
  say('         hub certificate chain:');
  let c = s.getPeerCertificate(true), depth = 0; const seen = new Set();
  while (c && c.raw && !seen.has(c.fingerprint256)) {
    seen.add(c.fingerprint256);
    const x = new crypto.X509Certificate(c.raw), ci = certInfo(x);
    if (o.saveDir) { try { require('fs').writeFileSync(path.join(o.saveDir, 'sc-test-hub-cert-' + depth + '.cer'), c.raw); } catch (e) { /* ignore */ } }
    if (depth === 0 && ci.crl.length) {
      say('         hub certificate revocation list (CRL): ' + ci.crl.join(' , '));
      if (o.mineCrl && o.mineCrl.length && ci.crl.join() !== o.mineCrl.join()) step('Revocation list locations differ', null, 'the hub certificate\'s CRL is published at a different place from this node\'s own certificate - a node that checks revocation (as many Windows BACnet/SC drivers do) will drop the connection if it cannot fetch ' + ci.crl[0] + '. On Windows check with: certutil -urlfetch -verify sc-test-hub-cert-0.cer');
    }
    say('         ' + depth + ': "' + ci.subject + '" issued by "' + ci.issuer + '", ' + ci.validFrom.slice(0, 10) + ' to ' + ci.validTo.slice(0, 10) + ', ' + ci.keyType + (depth === 0 ? ', names: ' + ci.names.join(', ') + (x.keyUsage ? ', usage ' + x.keyUsage.map(ekuName).join('/') : '') : '') + ', SHA-256 ' + c.fingerprint256.slice(0, 23) + '...');
    if (c.issuerCertificate === c) break; c = c.issuerCertificate; depth++;
  }
  const leaf = s.getPeerCertificate();
  const trusted = s.authorized;
  step('Hub certificate trusted', trusted ? true : false, trusted ? 'chains to the CA file given' : (s.authorizationError || 'not trusted') + ' - the CA that issued the hub certificate is not in the --sc-ca file' + (/UNABLE_TO_GET_ISSUER|LOCALLY/.test(s.authorizationError || '') ? ' (with a two-tier PKI include the issuing CA too)' : ''));
  const idErr = tls.checkServerIdentity(host, leaf);
  step('Hub certificate matches "' + host + '"', idErr ? false : true, idErr ? idErr.reason + ' - a node that checks host names will drop the connection here; use a name from the certificate in the URI' : null);
  if ((!trusted || idErr) && !o.insecure) { say('         stopping here like a strict node would (add --sc-insecure to carry on anyway)'); s.destroy(); return finish(1); }
  // ---- WebSocket upgrade
  const rd = { buf: Buffer.alloc(0), waiters: [], closed: false };
  s.on('data', d => { rd.buf = Buffer.concat([rd.buf, d]); rd.waiters.splice(0).forEach(f => f()); });
  s.on('close', () => { rd.closed = true; rd.waiters.splice(0).forEach(f => f()); });
  s.on('error', () => {});
  const waitData = (pred, ms2) => new Promise(res => {
    let done = false; const end = r => { done = true; clearTimeout(tm); res(r); };
    const tm = setTimeout(() => end(null), ms2);
    const chk = () => { if (done) return; const r = pred(); if (r !== undefined) end(r); else if (rd.closed) end(null); else rd.waiters.push(chk); };
    chk();
  });
  const key = crypto.randomBytes(16).toString('base64');
  const req = 'GET ' + (u.pathname || '/') + ' HTTP/1.1\r\nHost: ' + u.host + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: ' + HUB_PROTOCOL + '\r\n\r\n';
  s.write(req);
  const resp = await waitData(() => { const i = rd.buf.indexOf('\r\n\r\n'); if (i < 0) return undefined; const h = rd.buf.slice(0, i).toString('latin1'); rd.buf = rd.buf.slice(i + 4); return h; }, T);
  say('         request sent:\n' + indent(req.trim())); 
  if (!resp) { step('WebSocket upgrade', false, rd.closed ? 'the hub closed the connection without answering' : 'no answer within ' + T + ' ms'); s.destroy(); return finish(1); }
  say('         response received:\n' + indent(resp));
  const rl = resp.split('\r\n'), rh = {}; for (const l of rl.slice(1)) { const k = l.indexOf(':'); if (k > 0) rh[l.slice(0, k).trim().toLowerCase()] = l.slice(k + 1).trim(); }
  const problems = [];
  if (!/^HTTP\/1\.1 101/.test(rl[0])) problems.push('status is "' + rl[0] + '", expected 101');
  if (!/\bwebsocket\b/i.test(rh.upgrade || '')) problems.push('Upgrade header is not "websocket"');
  if (!/\bupgrade\b/i.test(rh.connection || '')) problems.push('Connection header has no "Upgrade"');
  if (rh['sec-websocket-accept'] !== crypto.createHash('sha1').update(key + WS_GUID).digest('base64')) problems.push('Sec-WebSocket-Accept is wrong');
  if (rh['sec-websocket-protocol'] !== HUB_PROTOCOL) problems.push('Sec-WebSocket-Protocol is "' + (rh['sec-websocket-protocol'] || '') + '", expected ' + HUB_PROTOCOL);
  step('WebSocket upgrade (' + HUB_PROTOCOL + ')', problems.length ? false : true, problems.length ? problems.join('; ') : rl[0].replace(/^HTTP\/1\.1 /, ''));
  if (problems.length) { s.destroy(); return finish(1); }
  // ---- WebSocket frames (client side: masked out, unmasked in)
  const wsSend = data => { const m = crypto.randomBytes(4), n = data.length; let h; if (n < 126) h = Buffer.from([0x82, 0x80 | n]); else { h = Buffer.from([0x82, 0x80 | 126, 0, 0]); h.writeUInt16BE(n, 2); } const p = Buffer.from(data); for (let i = 0; i < n; i++) p[i] ^= m[i & 3]; s.write(Buffer.concat([h, m, p])); };
  const inbox = [];
  const pump = () => { for (;;) { const b = rd.buf; if (b.length < 2) return; let len = b[1] & 0x7F, p = 2; if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); p = 4; } else if (len === 127) { if (b.length < 10) return; len = b.readUInt32BE(6); p = 10; } if (b.length < p + len) return; const op = b[0] & 0x0F, data = b.slice(p, p + len); rd.buf = b.slice(p + len); if (op === 2) { try { inbox.push(decode(data)); } catch (e) { inbox.push({ bad: e.message }); } } else if (op === 8) { inbox.push({ wsClose: data.length >= 2 ? data.readUInt16BE(0) : 1005, reason: data.slice(2).toString() }); } else if (op === 9) { const m = crypto.randomBytes(4); s.write(Buffer.concat([Buffer.from([0x8A, 0x80 | data.length]), m, Buffer.from(data.map((x, i) => x ^ m[i & 3]))])); } } };
  const next = (pred, ms2) => waitData(() => { pump(); const i = inbox.findIndex(pred); return i >= 0 ? inbox.splice(i, 1)[0] : undefined; }, ms2);
  const nakText = m => { const p = m.payload; if (!p || p.length < 7 || p[1] !== 1) return 'NAK'; const code = p.readUInt16BE(5), name = Object.keys(ERR).find(k => ERR[k] === code) || 'error ' + code; return 'NAK ' + name + (p.length > 7 ? ' "' + p.slice(7).toString('utf8') + '"' : ''); };
  // ---- Connect
  const vmac = o.vmac || randomVmac(), uuid = o.uuid || parseUuid(crypto.randomUUID());
  let id = 1;
  wsSend(encode(FN.CONNECT_REQ, id, { payload: Buffer.concat([vmac, uuid, u16(1600), u16(1497)]) }));
  let m = await next(x => x.wsClose !== undefined || x.id === id, T);
  if (!m) { step('BACnet/SC Connect-Request', false, rd.closed ? 'the hub closed the connection' : 'no answer within ' + T + ' ms'); s.destroy(); return finish(1); }
  if (m.wsClose !== undefined) { step('BACnet/SC Connect-Request', false, 'the hub closed the WebSocket (' + m.wsClose + ' ' + m.reason + ')'); s.destroy(); return finish(1); }
  if (m.fn !== FN.CONNECT_ACCEPT) { step('BACnet/SC Connect-Request', false, 'the hub answered ' + (m.fn === FN.RESULT ? nakText(m) : FN_NAME[m.fn] || 'function ' + m.fn)); s.destroy(); return finish(1); }
  const hubVmac = m.payload.slice(0, 6);
  step('BACnet/SC Connect-Accept', true, 'our VMAC ' + vmacStr(vmac) + ', hub VMAC ' + vmacStr(hubVmac) + ', hub UUID ' + uuidStr(m.payload.slice(6, 22)) + ', hub max BVLC ' + m.payload.readUInt16BE(22) + ' / NPDU ' + m.payload.readUInt16BE(24));
  // ---- Heartbeat
  id++; const hb0 = Date.now(); wsSend(encode(FN.HEARTBEAT_REQ, id));
  m = await next(x => x.id === id && x.fn === FN.HEARTBEAT_ACK, T);
  step('Heartbeat', m ? true : false, m ? (Date.now() - hb0) + ' ms round trip' : 'no Heartbeat-ACK');
  // ---- Who-Is
  id++; wsSend(encode(FN.NPDU, id, { dest: BCAST, payload: B.frame(B.apdu.whoIs(), { dnet: 0xFFFF, hop: 255 }).slice(4) }));
  const devs = []; const until = Date.now() + 3000;
  while (Date.now() < until) {
    m = await next(x => x.fn === FN.NPDU, until - Date.now()); if (!m) break;
    try {
      const f = B.parseFrame(B.bvlc(m.dest ? 0x0B : 0x0A, m.payload)); if (!f || !f.apdu) continue;
      const a = B.parseApdu(f.apdu); if (a.type !== 1 || a.svc !== 0) continue;
      const r = new B.Reader(a.data), oid = r.objid(r.tag());
      devs.push({ inst: oid.inst, vmac: m.orig, snet: f.snet, sadr: f.sadr });
    } catch (e) { /* not an I-Am */ }
  }
  step('Who-Is (global broadcast)', devs.length ? true : null, devs.length ? devs.length + ' I-Am received' : 'no I-Am within 3 s');
  for (const d of devs.slice(0, 50)) say('         device ' + d.inst + ' from VMAC ' + vmacStr(d.vmac) + (d.snet !== undefined && d.snet !== null ? ' via network ' + d.snet + ' MAC ' + hex(d.sadr) : ''));
  // ---- ReadProperty Object_Name
  if (o.read !== false && devs.length) {
    let okN = 0, inv = 0; const E = B.enc;
    for (const d of devs.slice(0, 10)) {
      inv = (inv + 1) & 255; id++;
      const ap = B.apdu.confirmedReq(inv, 12, Buffer.concat([E.objId(8, d.inst, 0), E.enum(77, 1)]));
      const route = d.snet !== undefined && d.snet !== null ? { dnet: d.snet, dadr: d.sadr, hop: 255, expectReply: true } : { expectReply: true };
      wsSend(encode(FN.NPDU, id, { dest: d.vmac, payload: B.frame(ap, route).slice(4) }));
      m = await next(x => { if (x.fn !== FN.NPDU) return false; try { const f = B.parseFrame(B.bvlc(0x0A, x.payload)); const a = f.apdu && B.parseApdu(f.apdu); return a && a.invoke === inv && a.type >= 2; } catch (e) { return false; } }, T);
      let name = null;
      if (m) { try { const a = B.parseApdu(B.parseFrame(B.bvlc(0x0A, m.payload)).apdu); if (a.type === 3) { const r = new B.Reader(a.data); r.tag(); r.raw(4); r.tag(); r.raw(1); const op = r.tag(); if (op.open) name = r.app().v; } else name = { 5: 'Error', 6: 'Reject', 7: 'Abort' }[a.type]; } catch (e) { name = 'undecodable answer'; } }
      if (name && !/^(Error|Reject|Abort|undecodable)/.test(name)) okN++;
      say('         device ' + d.inst + ' Object_Name: ' + (name ? JSON.stringify(name) : 'no answer'));
    }
    step('ReadProperty Object_Name', okN ? true : false, okN + ' of ' + Math.min(10, devs.length) + ' answered');
  }
  // ---- Disconnect
  id++; wsSend(encode(FN.DISCONNECT_REQ, id));
  m = await next(x => x.id === id && x.fn === FN.DISCONNECT_ACK, T);
  step('Disconnect', m ? true : null, m ? 'Disconnect-ACK received' : 'no Disconnect-ACK');
  s.end(); setTimeout(() => s.destroy(), 500);
  return finish(results.some(r => r.ok === false) ? 1 : 0);
}
const EKU = { '1.3.6.1.5.5.7.3.1': 'serverAuth', '1.3.6.1.5.5.7.3.2': 'clientAuth' };
const ekuName = o => EKU[o] || o;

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

module.exports = { testClient, watchTls, explainHandshake, FN, FN_NAME, ERR, CTRL, OPT, BCAST, HUB_PROTOCOL, ScError, decode, encode, result, Hub, Node, randomVmac, parseVmac, parseUuid, vmacStr, uuidStr, hex,
  certs: { loadOrMakeCa, makeOperational, signCsr, localNames, pem, unpem, subjectDer } };
