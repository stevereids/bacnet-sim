// ============================================================================
// BACnet codec: BVLC / NPDU / APDU framing + ASN.1 application & context tags
// Pure JavaScript, no dependencies. Works as a Node module and inlined in a
// Node-RED function node (module.exports is guarded).
// ============================================================================
const B = (() => {
  // Error carrier. kind: 'error' (a=class,b=code) | 'reject' (a=reason) | 'abort' (a=reason)
  class Err extends Error {
    constructor(kind, a, b) { super(kind + ':' + a + (b !== undefined ? ':' + b : '')); this.kind = kind; this.a = a; this.b = b; }
  }

  const OT = { AI: 0, AO: 1, AV: 2, BI: 3, BO: 4, BV: 5, CAL: 6, DEV: 8, EE: 9, LP: 12, MSI: 13, MSO: 14, NC: 15, SCH: 17, MSV: 19, TL: 20, LSP: 21, LSZ: 22, ACC: 23, AD: 30, AP: 33,
    EL: 25, TLM: 27, SV: 29, BSV: 39, CSV: 40, DPV: 41, DV: 42, DTPV: 43, DTV: 44, IV: 45, LAV: 46, OSV: 47, PIV: 48, TPV: 49, TV: 50, NP: 56,
    SG: 60, TMR: 31, AVG: 18, PC: 24, LC: 28, CMD: 7, PRG: 16, GRP: 11, GG: 26 };
  const OTN = {}; for (const k in OT) OTN[OT[k]] = k;

  const PID = {
    'acked-transitions': 0, 'ack-required': 1, 'alarm-value': 6, 'alarm-values': 7, 'fault-values': 39, 'life-safety-alarm-values': 166, 'active-text': 4, 'notification-class': 17, 'deadband': 25, 'event-enable': 35, 'high-limit': 45, 'limit-enable': 52, 'low-limit': 59, 'notify-type': 72, 'priority': 86, 'recipient-list': 102, 'time-delay': 113, 'event-time-stamps': 130, 'application-software-version': 12, 'apdu-timeout': 11,
    'cov-increment': 22, 'daylight-savings-status': 24, 'description': 28, 'device-address-binding': 30,
    'event-state': 36, 'firmware-revision': 44, 'inactive-text': 46, 'local-date': 56, 'local-time': 57,
    'max-apdu-length-accepted': 62, 'model-name': 70, 'number-of-apdu-retries': 73, 'number-of-states': 74,
    'object-identifier': 75, 'object-list': 76, 'object-name': 77, 'object-type': 79, 'optional': 80,
    'out-of-service': 81, 'polarity': 84, 'present-value': 85, 'priority-array': 87,
    'protocol-object-types-supported': 96, 'protocol-services-supported': 97, 'protocol-version': 98,
    'reliability': 103, 'relinquish-default': 104, 'required': 105, 'resolution': 106,
    'segmentation-supported': 107, 'state-text': 110, 'status-flags': 111, 'system-status': 112,
    'units': 117, 'utc-offset': 119, 'vendor-identifier': 120, 'vendor-name': 121, 'protocol-revision': 139,
    'database-revision': 155, 'all': 8,
    'effective-period': 32, 'exception-schedule': 38, 'list-of-object-property-references': 54, 'priority-for-writing': 88, 'weekly-schedule': 123, 'schedule-default': 174,
    'buffer-size': 126, 'log-buffer': 131, 'log-device-object-property': 132, 'enable': 133, 'log-interval': 134, 'record-count': 141, 'start-time': 142, 'stop-time': 143, 'stop-when-full': 144, 'total-record-count': 145,
    'date-list': 23, 'event-type': 37, 'event-parameters': 83, 'object-property-reference': 78, 'output-units': 82, 'manipulated-variable-reference': 60, 'controlled-variable-reference': 19, 'controlled-variable-value': 21,
    'controlled-variable-units': 20, 'setpoint-reference': 109, 'setpoint': 108, 'action': 2, 'proportional-constant': 93, 'proportional-constant-units': 94, 'integral-constant': 49, 'integral-constant-units': 50,
    'derivative-constant': 26, 'derivative-constant-units': 27, 'bias': 14, 'maximum-output': 61, 'minimum-output': 68, 'update-interval': 118, 'tracking-value': 164, 'mode': 160, 'accepted-modes': 175, 'silenced': 163,
    'operation-expected': 161, 'zone-members': 165, 'maintenance-required': 158, 'scale': 187, 'prescale': 185, 'max-pres-value': 65, 'value-before-change': 190, 'value-set': 191, 'pulse-rate': 186, 'limit-monitoring-interval': 182,
    'door-extended-pulse-time': 227, 'door-members': 228, 'door-open-too-long-time': 229, 'door-pulse-time': 230, 'door-status': 231, 'door-unlock-delay-time': 232, 'lock-status': 233, 'secured-status': 235,
    'access-doors': 246, 'access-event': 247, 'access-event-credential': 249, 'access-event-time': 250, 'access-event-tag': 322, 'active-authentication-policy': 255, 'authentication-status': 260, 'authorization-mode': 261, 'number-of-authentication-policies': 289, 'logging-type': 197,
    'property-list': 371, 'current-command-priority': 431, 'bit-text': 343, 'node-type': 208, 'node-subtype': 207, 'subordinate-list': 211, 'subordinate-annotations': 210,
    'network-type': 427, 'protocol-level': 482, 'network-number': 425, 'network-number-quality': 426, 'changes-pending': 416, 'mac-address': 423, 'link-speed': 420, 'apdu-length': 399,
    'bacnet-ip-mode': 408, 'ip-address': 400, 'bacnet-ip-udp-port': 412, 'ip-subnet-mask': 411, 'ip-default-gateway': 401, 'ip-dns-server': 406, 'bbmd-accept-fd-registrations': 413, 'max-master': 64, 'max-info-frames': 63,
    'notification-threshold': 137, 'records-since-notification': 140, 'last-notify-record': 173,
    'present-stage': 493, 'stages': 494, 'stage-names': 495, 'target-references': 496, 'priority-for-writing': 88, 'timer-state': 398, 'timer-running': 397, 'update-time': 189,
    'last-state-change': 395, 'expiration-time': 270, 'initial-timeout': 394, 'default-timeout': 393, 'min-pres-value': 69, 'max-pres-value': 65, 'resolution': 106, 'state-change-values': 396,
    'list-of-object-property-references': 54, 'minimum-value': 136, 'minimum-value-timestamp': 150, 'average-value': 125, 'variance-value': 151, 'maximum-value': 135, 'maximum-value-timestamp': 149,
    'attempted-samples': 124, 'valid-samples': 146, 'object-property-reference': 78, 'window-interval': 147, 'window-samples': 148, 'input-reference': 181, 'scale-factor': 188, 'adjust-value': 176,
    'count': 177, 'count-change-time': 179, 'count-before-change': 178, 'cov-period': 180, 'requested-shed-level': 218, 'start-time': 142, 'shed-duration': 219, 'duty-window': 213, 'enable': 133,
    'expected-shed-level': 214, 'actual-shed-level': 212, 'shed-levels': 221, 'shed-level-descriptions': 220, 'full-duty-baseline': 215, 'state-description': 222, 'in-process': 47,
    'all-writes-successful': 9, 'action': 2, 'action-text': 3, 'program-state': 92, 'program-change': 90, 'reason-for-halt': 100, 'description-of-halt': 29, 'program-location': 91, 'instance-of': 48,
    'list-of-group-members': 53, 'group-members': 345, 'group-member-names': 346, 'member-status-flags': 347, 'requested-update-interval': 348, 'update-interval': 118
  };
  const PN = {}; for (const k in PID) PN[PID[k]] = k;

  // ---------------- Reader (tag-level decoder) ----------------
  class Reader {
    constructor(b, p = 0, end) { this.b = b; this.p = p; this.end = end === undefined ? b.length : end; }
    eof() { return this.p >= this.end; }
    tag() {
      if (this.p >= this.end) throw new Err('reject', 5); // missing-required-parameter
      const o = this.b[this.p++];
      let num = o >> 4; const ctx = !!(o & 8); const lvt = o & 7;
      if (num === 15) num = this.b[this.p++];
      if (ctx && lvt === 6) return { num, ctx: true, open: true, len: 0 };
      if (ctx && lvt === 7) return { num, ctx: true, close: true, len: 0 };
      let len = lvt;
      if (lvt === 5) {
        len = this.b[this.p++];
        if (len === 254) { len = this.b.readUInt16BE(this.p); this.p += 2; }
        else if (len === 255) { len = this.b.readUInt32BE(this.p); this.p += 4; }
      }
      if (!ctx && num === 1) return { num, ctx: false, len: 0, lvt }; // application boolean: value in LVT
      if (this.p + len > this.end) throw new Err('reject', 4); // invalid-tag
      return { num, ctx, len, lvt };
    }
    peekTag() {
      if (this.p >= this.end) return null;
      const s = this.p; try { return this.tag(); } finally { this.p = s; }
    }
    uint(n) { if (n === 0) return 0; if (n > 6) throw new Err('reject', 6); const v = this.b.readUIntBE(this.p, n); this.p += n; return v; }
    objid(t) { if (t.len !== 4) throw new Err('reject', 3); const v = this.b.readUInt32BE(this.p); this.p += 4; return { type: v >>> 22, inst: v & 0x3FFFFF }; }
    raw(n) { const s = this.b.slice(this.p, this.p + n); this.p += n; return s; }
    app() {
      const t = this.tag();
      if (t.ctx) throw new Err('reject', 4);
      const n = t.len, b = this.b;
      switch (t.num) {
        case 0: return { t: 'null' };
        case 1: return { t: 'boolean', v: t.lvt === 1 };
        case 2: return { t: 'unsigned', v: this.uint(n) };
        case 3: { const v = b.readIntBE(this.p, n); this.p += n; return { t: 'signed', v }; }
        case 4: { if (n !== 4) throw new Err('reject', 3); const v = b.readFloatBE(this.p); this.p += 4; return { t: 'real', v }; }
        case 5: { const v = b.readDoubleBE(this.p); this.p += 8; return { t: 'double', v }; }
        case 6: return { t: 'octets', v: this.raw(n) };
        case 7: { const enc = b[this.p]; const s = b.toString(enc === 0 ? 'utf8' : 'latin1', this.p + 1, this.p + n); this.p += n; return { t: 'string', v: s }; }
        case 8: return { t: 'bitstring', v: this.raw(n) };
        case 9: return { t: 'enumerated', v: this.uint(n) };
        case 10: return { t: 'date', v: this.raw(n) };
        case 11: return { t: 'time', v: this.raw(n) };
        case 12: return { t: 'objid', v: this.objid(t) };
        default: throw new Err('reject', 4);
      }
    }
  }

  // ---------------- Tag / primitive encoders ----------------
  function tagBuf(num, ctx, len) {
    const a = []; let o = ctx ? 8 : 0;
    o |= num < 15 ? num << 4 : 0xF0;
    o |= len < 5 ? len : 5;
    a.push(o);
    if (num >= 15) a.push(num);
    if (len >= 5) {
      if (len < 254) a.push(len);
      else if (len < 65536) a.push(254, len >> 8, len & 255);
      else { const b = Buffer.alloc(4); b.writeUInt32BE(len); a.push(255, ...b); }
    }
    return Buffer.from(a);
  }
  const uintBuf = v => {
    if (v <= 0xFF) return Buffer.from([v]);
    if (v <= 0xFFFF) { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; }
    if (v <= 0xFFFFFF) { const b = Buffer.alloc(3); b.writeUIntBE(v, 0, 3); return b; }
    const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b;
  };
  // c === undefined -> application tag `num`; otherwise context tag number c
  const wrap = (num, content, c) => Buffer.concat([tagBuf(c === undefined ? num : c, c !== undefined, content.length), content]);

  const enc = {
    null: () => Buffer.from([0x00]),
    bool: (v, c) => c === undefined ? tagBuf(1, false, v ? 1 : 0) : Buffer.concat([tagBuf(c, true, 1), Buffer.from([v ? 1 : 0])]),
    uint: (v, c) => wrap(2, uintBuf(v), c),
    int: (v, c) => { let n = 1; while (n < 4 && (v < -(2 ** (8 * n - 1)) || v >= 2 ** (8 * n - 1))) n++; const b = Buffer.alloc(n); b.writeIntBE(v, 0, n); return wrap(3, b, c); },
    real: (v, c) => { const b = Buffer.alloc(4); b.writeFloatBE(v); return wrap(4, b, c); },
    double: (v, c) => { const b = Buffer.alloc(8); b.writeDoubleBE(v); return wrap(5, b, c); },
    enum: (v, c) => wrap(9, uintBuf(v), c),
    str: (s, c) => wrap(7, Buffer.concat([Buffer.from([0]), Buffer.from(String(s), 'utf8')]), c),
    bits: (arr, c) => {
      const unused = (8 - arr.length % 8) % 8, bytes = Buffer.alloc(Math.ceil(arr.length / 8));
      arr.forEach((v, i) => { if (v) bytes[i >> 3] |= 0x80 >> (i & 7); });
      return wrap(8, Buffer.concat([Buffer.from([unused]), bytes]), c);
    },
    objId: (type, inst, c) => { const b = Buffer.alloc(4); b.writeUInt32BE(((type << 22) | (inst & 0x3FFFFF)) >>> 0); return wrap(12, b, c); },
    date: (d, c) => wrap(10, Buffer.from([d.getFullYear() - 1900, d.getMonth() + 1, d.getDate(), d.getDay() || 7]), c),
    time: (d, c) => wrap(11, Buffer.from([d.getHours(), d.getMinutes(), d.getSeconds(), Math.floor(d.getMilliseconds() / 10)]), c),
    octets: (b, c) => wrap(6, b, c),
    timeRaw: (a, c) => wrap(11, Buffer.from(a), c),                 // [hh,mm,ss,hundredths] (0xFF = unspecified)
    dateRaw: (a, c) => wrap(10, Buffer.from(a), c),
    open: n => Buffer.from([(n << 4) | 0x0E]),
    close: n => Buffer.from([(n << 4) | 0x0F])
  };

  // ---------------- BVLC + NPDU ----------------
  // opts: bcast (BVLC original-broadcast) | dnet/dadr (+hop) destination | snet/sadr source | expectReply | netMsg (network-layer message type; `apdu` arg then holds its data)
  function frame(apdu, o = {}) {
    const hasD = o.dnet !== undefined, hasS = o.snet !== undefined, h = [0x01, 0];
    let ctrl = 0;
    if (o.netMsg !== undefined) ctrl |= 0x80;
    if (hasD) ctrl |= 0x20;
    if (hasS) ctrl |= 0x08;
    if (o.expectReply) ctrl |= 0x04;
    h[1] = ctrl;
    if (hasD) { const da = o.dadr || Buffer.alloc(0); h.push(o.dnet >> 8, o.dnet & 255, da.length, ...da); }
    if (hasS) { const sa = o.sadr || Buffer.alloc(0); h.push(o.snet >> 8, o.snet & 255, sa.length, ...sa); }
    if (hasD) h.push(o.hop === undefined ? 255 : o.hop);
    if (o.netMsg !== undefined) h.push(o.netMsg);
    const body = Buffer.concat([Buffer.from(h), apdu]);
    const hdr = Buffer.from([0x81, o.bcast ? 0x0B : 0x0A, 0, 0]);
    hdr.writeUInt16BE(body.length + 4, 2);
    return Buffer.concat([hdr, body]);
  }

  function parseFrame(b) {
    if (b.length < 4 || b[0] !== 0x81) return null;
    const fn = b[1], len = b.readUInt16BE(2), end = Math.min(len, b.length); let p = 4; const f = { fn };
    if (fn !== 0x04 && fn !== 0x09 && fn !== 0x0A && fn !== 0x0B) return f; // BVLC management (FDR, FDT, Result...) handled by the engine
    if (b.length < 6) return null;
    if (fn === 0x04) { if (end < 10) return null; f.orig = { ip: `${b[4]}.${b[5]}.${b[6]}.${b[7]}`, port: b.readUInt16BE(8) }; p = 10; }
    else if (fn === 0x09) f.dist = true;           // Distribute-Broadcast-To-Network (from a foreign device)
    f.npduRaw = b.slice(p, end);
    f.bcast = fn === 0x0B || fn === 0x04 || fn === 0x09;
    if (b[p] !== 1) return null;
    const ctrl = b[p + 1]; p += 2; f.ctrl = ctrl;
    if (ctrl & 0x20) { f.dnet = b.readUInt16BE(p); const dl = b[p + 2]; f.dadr = b.slice(p + 3, p + 3 + dl); p += 3 + dl; }
    if (ctrl & 0x08) { f.snet = b.readUInt16BE(p); const sl = b[p + 2]; f.sadr = b.slice(p + 3, p + 3 + sl); p += 3 + sl; }
    if (ctrl & 0x20) f.hop = b[p++];
    if (ctrl & 0x80) { f.netmsg = true; f.nmType = b[p]; f.nmData = b.slice(p + 1, end); return f; }
    f.apdu = b.slice(p, end);
    return f;
  }

  const bvlc = (fn, payload) => { const h = Buffer.from([0x81, fn, 0, 0]); h.writeUInt16BE(payload.length + 4, 2); return Buffer.concat([h, payload]); };
  const bvlcResult = code => bvlc(0x00, Buffer.from([code >> 8, code & 255]));

  // ---------------- APDU ----------------
  const MAXAPDU = [50, 128, 206, 480, 1024, 1476];
  function parseApdu(a) {
    const type = a[0] >> 4, r = { type };
    switch (type) {
      case 0: {
        r.seg = !!(a[0] & 8); r.mor = !!(a[0] & 4); r.segAccepted = !!(a[0] & 2);
        r.maxApdu = MAXAPDU[a[1] & 15] || 1476; r.invoke = a[2];
        if (r.seg) { r.svc = a[5]; r.data = a.slice(6); } else { r.svc = a[3]; r.data = a.slice(4); }
        break;
      }
      case 1: r.svc = a[1]; r.data = a.slice(2); break;
      case 2: r.invoke = a[1]; r.svc = a[2]; break;
      case 3: r.invoke = a[1]; r.svc = a[2]; r.data = a.slice(3); break;
      case 5: r.invoke = a[1]; r.svc = a[2]; r.data = a.slice(3); break;
      case 6: case 7: r.invoke = a[1]; r.reason = a[2]; break;
    }
    return r;
  }
  const apdu = {
    iAm: (inst, maxApdu, seg, vendor) => Buffer.concat([Buffer.from([0x10, 0x00]), enc.objId(OT.DEV, inst), enc.uint(maxApdu), enc.enum(seg), enc.uint(vendor)]),
    whoIs: (lo, hi) => lo === undefined ? Buffer.from([0x10, 0x08]) : Buffer.concat([Buffer.from([0x10, 0x08]), enc.uint(lo, 0), enc.uint(hi, 1)]),
    simpleAck: (inv, svc) => Buffer.from([0x20, inv, svc]),
    complexAck: (inv, svc, data) => Buffer.concat([Buffer.from([0x30, inv, svc]), data]),
    error: (inv, svc, cls, code) => Buffer.concat([Buffer.from([0x50, inv, svc]), enc.enum(cls), enc.enum(code)]),
    reject: (inv, reason) => Buffer.from([0x60, inv, reason]),
    abort: (inv, reason) => Buffer.from([0x71, inv, reason]),            // bit0 = sent by server
    confirmedReq: (inv, svc, data) => Buffer.concat([Buffer.from([0x00, 0x05, inv, svc]), data]), // max APDU 1476, no segmentation
    unconfirmedReq: (svc, data) => Buffer.concat([Buffer.from([0x10, svc]), data])
  };

  const B_ = { Err, OT, OTN, PID, PN, Reader, enc, frame, parseFrame, parseApdu, apdu, tagBuf, bvlc, bvlcResult };
  return B_;
})();
if (typeof module !== 'undefined') module.exports = B;
