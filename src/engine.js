// ============================================================================
// BACnet/IP virtual-router simulator engine - Node-RED function node (3 outputs)
// One UDP port (IP side) <-> router <-> virtual BACnet network with one device per 1-byte MAC. Also a BBMD with a foreign device table.
//   out1: UDP datagrams  {payload:Buffer, ip, port}           -> udp out
//   out2: HTTP responses (admin API / UI)
//   out3: persistence    {payload:<json string>}              -> file node
// Inputs (msg.topic / shape):
//   UDP datagram   : Buffer payload + msg.ip/msg.port (from the udp in node)
//   'tick'         : 1 s inject - runs simulation, COV scan, retries, autosave
//   'load'         : persisted state JSON string from file-in
//   'load-default' : state file missing -> build default devices
//   'sc' / 'log'   : standalone only - BACnet/SC hub on/off, log entry from the host (SC NPDUs arrive as ip 'SC', port = VMAC hex)
//   HTTP           : msg.req / msg.res from http-in nodes
// (the codec `B` is prepended to this file by build-flow.js)
// ============================================================================
const E = B.enc, OT = B.OT, OTN = B.OTN, P = B.PID;
const PORT = __PORT__, MASTER = PORT;
const S = context.get('S') || (() => {
  const s = { devices: [], subs: [], pending: [], log: [], inv: 0, stats: { rx: 0, tx: 0, errors: 0 }, dirty: false, iAmMode: 'unicast', lastTick: Date.now(), tickN: 0 };
  context.set('S', s); return s;
})();
S.cfg = S.cfg || { network: __NETWORK__, localWhoIs: true };   // virtual BACnet network behind the router
S.bind = S.bind || {}; S.alarmQ = S.alarmQ || []; S.askAt = S.askAt || {};   // device bindings learned from I-Am; queued event notifications awaiting address resolution
S.revs = S.revs || {};                                        // highest Database_Revision given to each device instance (persisted)
S.fdt = S.fdt || []; S.fd = S.fd || { enabled: true, max: 32 };   // BBMD foreign device table (not persisted: clients re-register)
const out = [[], [], []];
const ORDER = ['AI', 'AO', 'AV', 'BI', 'BO', 'BV', 'MSI', 'MSO', 'MSV', 'NC', 'SCH', 'TL', 'CAL', 'EE', 'LP', 'LSP', 'LSZ', 'ACC', 'AD', 'AP', 'BSV', 'CSV', 'DPV', 'DV', 'DTPV', 'DTV', 'IV', 'LAV', 'OSV', 'PIV', 'TPV', 'TV', 'TLM', 'EL', 'SV', 'NP', 'SG', 'TMR', 'AVG', 'PC', 'LC', 'CMD', 'PRG', 'GRP', 'GG'];
const SVC = { 27: 'LifeSafetyOperation', 26: 'ReadRange', 0: 'AcknowledgeAlarm', 29: 'GetEventInformation', 5: 'SubscribeCOV', 12: 'ReadProperty', 14: 'ReadPropertyMultiple', 15: 'WriteProperty' };
const isAn = t => t === 'AI' || t === 'AO' || t === 'AV';
const isBin = t => t === 'BI' || t === 'BO' || t === 'BV';
const isMs = t => t === 'MSI' || t === 'MSO' || t === 'MSV';
const isInput = t => t === 'AI' || t === 'BI' || t === 'MSI';
const key = o => o.t + ':' + o.i;
const pvOf = o => { if (o.pa) { for (const v of o.pa) if (v !== null && v !== undefined) return v; return o.rd; } return o.value; };
const flagsOf = o => [!!(o.ev && o.ev.state), !!o.fault || !!(o.ev && o.ev.state === 1 && (o.t === 'LSP' || o.t === 'LSZ')), false, !!o.oos];   // in-alarm follows the intrinsic event state; a life safety fault value sets fault
const evState = o => (o.ev ? o.ev.state : 0);   // 0 normal, 1 fault, 2 offnormal, 3 high-limit, 4 low-limit, 5 life-safety-alarm
const XENC = { CAL: E.bool, EE: E.real, LP: E.real, LSP: E.enum, LSZ: E.enum, ACC: E.uint, AD: E.enum, SG: E.real, PC: E.real, TMR: E.uint, LC: E.enum, CMD: E.uint };
const encVal = (o, v) => VK[o.t] ? encV(o, v) : XENC[o.t] ? XENC[o.t](v) : isAn(o.t) ? E.real(v) : isBin(o.t) ? E.enum(v) : E.uint(v);

// ------------------------------------------------------------- logging / tx
function log(dir, svc, src, dst, info) {
  S.log.push({ ts: new Date().toISOString(), dir, svc, src, dst, info });
  if (S.log.length > 500) S.log.shift();
}
// BACnet/SC peers (standalone hub mode) use ip 'SC' and port = the node's VMAC as 12 hex digits ('FFFFFFFFFFFF' = SC broadcast);
// they are sent as {payload: NPDU, sc: vmac}. UDP broadcasts are copied to the SC network while the hub is running (S.scOn).
const SCB = 'FFFFFFFFFFFF';
function tx(label, buf, ip, port, svc, info) {
  if (ip === 'SC') out[0].push({ payload: buf.slice(4), sc: port });
  else {
    out[0].push({ payload: buf, ip, port });
    if (S.scOn && ip === '255.255.255.255') out[0].push({ payload: buf.slice(4), sc: SCB });
  }
  S.stats.tx++;
  log('TX', svc, label, ip + ':' + port, info || '');
}
const sendRaw = (_p, buf, ip, port, svc, info) => tx('bbmd:' + PORT, buf, ip, port, svc, info);
const send = (dev, buf, ip, port, svc, info) => tx(S.cfg.network + ':' + dev.mac, buf, ip, port, svc, info);
// NPDU routing options for anything a virtual device sends: SNET/SADR = its virtual address; DNET/DADR = peer behind another router (if any)
const rt = (dev, c) => Object.assign({ snet: S.cfg.network, sadr: Buffer.from([dev.mac]) }, c && c.snet !== undefined ? { dnet: c.snet, dadr: c.sadr } : {});
function reply(dev, c, apdu, svc, info) {
  if (apdu.length > Math.min(c.maxApdu, 1476)) { apdu = B.apdu.abort(c.invoke, 4); svc = 'Abort'; info = 'response exceeds APDU size; segmentation not supported'; }
  send(dev, B.frame(apdu, rt(dev, c)), c.ip, c.port, svc, info);
}

// ------------------------------------------------------------- object model
const devIdx = dev => { dev.objs.sort((a, b) => ORDER.indexOf(a.t) - ORDER.indexOf(b.t) || a.i - b.i); dev._idx = {}; for (const o of dev.objs) dev._idx[key(o)] = o; };
function findObj(dev, oid) {
  if (oid.type === 8) return (oid.inst === 4194303 || oid.inst === dev.inst) ? { t: 'DEV', i: dev.inst } : null;
  const t = OTN[oid.type]; return (t && dev._idx[t + ':' + oid.inst]) || null;
}
const REQ = {
  AI: [75, 77, 79, 85, 111, 36, 81, 117, 45, 59, 25, 52, 35, 72, 113, 17, 0, 130], AO: [75, 77, 79, 85, 111, 36, 81, 117, 87, 104], AV: [75, 77, 79, 85, 111, 36, 81, 117],
  BI: [75, 77, 79, 85, 111, 36, 81, 84, 6, 35, 72, 113, 17, 0, 130], BO: [75, 77, 79, 85, 111, 36, 81, 84, 87, 104], BV: [75, 77, 79, 85, 111, 36, 81],
  MSI: [75, 77, 79, 85, 111, 36, 81, 74], MSO: [75, 77, 79, 85, 111, 36, 81, 74, 87, 104], MSV: [75, 77, 79, 85, 111, 36, 81, 74],
  NC: [75, 77, 79, 17, 86, 1, 102],
  TL: [75, 77, 79, 133, 144, 126, 141, 145, 197, 111, 36, 137, 140, 173, 17, 35, 72, 0, 130],
  TLM: [75, 77, 79, 111, 36, 103, 133, 132, 197, 134, 144, 126, 141, 145],
  EL: [75, 77, 79, 111, 36, 103, 133, 144, 126, 141, 145], SCH: [75, 77, 79, 85, 32, 174, 54, 88, 111, 103, 81],
  DEV: [75, 77, 79, 112, 121, 120, 70, 44, 12, 98, 139, 97, 96, 76, 62, 107, 11, 73, 155, 30]
};
function propIds(o, which) {
  if (XO[o.t]) {
    const x = XREQ[o.t], req = x[0].concat([371]), opt = (o.t === 'NP' ? npOpt(o) : x[1]).filter(p => !(p === 185 && !o.pre) && !(p === 343 && !(o.bitText && o.bitText.length)));
    return which === 105 ? req : which === 80 ? opt : req.concat(opt);
  }
  const req = REQ[o.t].concat([371]); let opt = o.t === 'DEV' ? [28, 56, 57, 119, 24] : o.t === 'NC' ? [28] : o.t === 'TL' ? [28, 142, 143, 132, 134] : o.t === 'TLM' ? [28, 142, 143, 137, 140, 173, 17, 35, 72, 0, 130] : o.t === 'EL' ? [28, 142, 143, 137, 140, 173, 17, 35, 72, 0, 130] : o.t === 'SCH' ? [28, 123, 38] : [28, 103];
  if (isAn(o.t)) opt.push(22); if (o.t === 'AI') opt.push(106);
  if (o.t === 'BI' || o.t === 'BO' || o.t === 'BV') opt.push(4, 46);
  if (isMs(o.t)) opt.push(110);
  if (o.pa && !req.includes(87)) opt.push(87, 104);
  return which === 105 ? req : which === 80 ? opt : req.concat(opt);
}
const SERVICES = (() => { const a = Array(41).fill(false); [0, 1, 2, 5, 12, 14, 15, 26, 27, 28, 29, 34, 35, 39].forEach(i => a[i] = true); return a; })();
const OBJTYPES = (() => { const a = Array(64).fill(false); [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 33, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 56, 60].forEach(i => a[i] = true); return a; })();

function getProp(dev, o, pid) {
  const T = o.t;
  if (T === 'DEV') {
    const d = dev, now = new Date();
    switch (pid) {
      case 75: return { b: E.objId(8, d.inst) }; case 77: return { b: E.str(d.name) }; case 79: return { b: E.enum(8) };
      case 28: return { b: E.str(d.desc || '') }; case 112: return { b: E.enum(0) };
      case 121: return { b: E.str(d.vendorName) }; case 120: return { b: E.uint(d.vendorId) };
      case 70: return { b: E.str(d.model) }; case 44: return { b: E.str(d.fw) }; case 12: return { b: E.str(d.appVer) };
      case 98: return { b: E.uint(1) }; case 139: return { b: E.uint(14) };
      case 97: return { b: E.bits(SERVICES) }; case 96: return { b: E.bits(OBJTYPES) };
      case 76: return { a: [E.objId(8, d.inst)].concat(d.objs.map(x => E.objId(OT[x.t], x.i))) };
      case 62: return { b: E.uint(1476) }; case 107: return { b: E.enum(3) };   // no-segmentation
      case 11: return { b: E.uint(3000) }; case 73: return { b: E.uint(3) }; case 155: return { b: E.uint(d.dbRev || 1) };
      case 30: return { b: Buffer.alloc(0) }; // empty list
      case 56: return { b: E.date(now) }; case 57: return { b: E.time(now) };
      case 119: return { b: E.int(0) }; case 24: return { b: E.bool(false) };
    }
    throw new B.Err('error', 2, 32);
  }
  if (XO[T]) return xoProp(dev, o, pid);
  if (T === 'TL') return tlProp(dev, o, pid);
  if (T === 'TLM' || T === 'EL') return logProp(dev, o, pid);
  if (T === 'SCH') return schProp(dev, o, pid);
  if (T === 'NC') {
    switch (pid) {
      case 75: return { b: E.objId(15, o.i) }; case 77: return { b: E.str(o.name) }; case 79: return { b: E.enum(15) }; case 28: return { b: E.str(o.desc || '') };
      case 17: return { b: E.uint(o.nc) };
      case 86: return { a: o.prio.map(v => E.uint(v)) };
      case 1: return { b: E.bits(o.ack) };
      case 102: return { b: Buffer.concat(o.rcpt.map(encDest)) };
    }
    throw new B.Err('error', 2, 32);
  }
  switch (pid) {
    case 75: return { b: E.objId(OT[T], o.i) };
    case 77: return { b: E.str(o.name) };
    case 79: return { b: E.enum(OT[T]) };
    case 28: return { b: E.str(o.desc || '') };
    case 85: return { b: encVal(o, pvOf(o)) };
    case 111: return { b: E.bits(flagsOf(o)) };
    case 36: return { b: E.enum(evState(o)) };
    case 81: return { b: E.bool(!!o.oos) };
    case 103: return { b: E.enum(o.fault ? 7 : 0) };
    case 117: if (isAn(T)) return { b: E.enum(o.units === undefined ? 95 : o.units) }; break;
    case 22: if (isAn(T)) return { b: E.real(o.covInc || 0) }; break;
    case 106: if (T === 'AI') return { b: E.real(0.01) }; break;
    case 84: if (T === 'BI' || T === 'BO') return { b: E.enum(0) }; break;
    case 4: if (isBin(T)) return { b: E.str(o.activeText || 'Active') }; break;
    case 46: if (isBin(T)) return { b: E.str(o.inactiveText || 'Inactive') }; break;
    case 74: if (isMs(T)) return { b: E.uint(o.states) }; break;
    case 110: if (isMs(T)) return { a: (o.stateText || Array.from({ length: o.states }, (_, i) => 'State ' + (i + 1))).map(s => E.str(s)) }; break;
    case 87: if (o.pa) return { a: o.pa.map(v => v === null || v === undefined ? E.null() : encVal(o, v)) }; break;
    case 104: if (o.pa) return { b: encVal(o, o.rd) }; break;
    case 45: if (T === 'AI') return { b: E.real(o.hi) }; break;
    case 59: if (T === 'AI') return { b: E.real(o.lo) }; break;
    case 25: if (T === 'AI') return { b: E.real(o.db) }; break;
    case 52: if (T === 'AI') return { b: E.bits(o.limEn) }; break;
    case 6: if (T === 'BI') return { b: E.enum(o.av) }; break;
    case 35: if (o.ev) return { b: E.bits(o.evEn) }; break;
    case 72: if (o.ev) return { b: E.enum(o.notify) }; break;
    case 113: if (o.ev) return { b: E.uint(o.td) }; break;
    case 17: if (o.ev) return { b: E.uint(o.ncls) }; break;
    case 0: if (o.ev) return { b: E.bits(o.ev.ack) }; break;
    case 130: if (o.ev) return { a: o.ev.ts.map(tsChoice) }; break;
  }
  throw new B.Err('error', 2, 32);
}
function propRead(dev, o, pid, idx) {
  const r = pid === 371 ? { a: propIds(o, 8).filter(p => p !== 75 && p !== 77 && p !== 79 && p !== 371).map(p => E.enum(p)) } : getProp(dev, o, pid);   // Property_List
  if (r.a) {
    if (idx === undefined) return Buffer.concat(r.a);
    if (idx === 0) return E.uint(r.a.length);
    if (idx < 1 || idx > r.a.length) throw new B.Err('error', 2, 42);
    return r.a[idx - 1];
  }
  if (idx !== undefined) throw new B.Err('error', 2, 50);
  return r.b;
}
const ctxOid = (t, r) => { const x = r.tag(); if (!x.ctx || x.num !== t) throw new B.Err('reject', 4); return r.objid(x); };
const ctxUint = (n, r) => { const x = r.tag(); if (!x.ctx || x.num !== n) throw new B.Err('reject', 4); return r.uint(x.len); };
const optCtxUint = (n, r) => { const x = r.peekTag(); if (x && x.ctx && !x.open && !x.close && x.num === n) { r.tag(); return r.uint(x.len); } return undefined; };
const oname = (o, pid, idx) => (o.t === 'DEV' ? 'Device:' + o.i : key(o)) + ' ' + (B.PN[pid] || pid) + (idx !== undefined ? '[' + idx + ']' : '');

// ------------------------------------------------------------- services
function doRP(dev, c, a) {
  const r = new B.Reader(a.data);
  const oid = ctxOid(0, r), pid = ctxUint(1, r), idx = optCtxUint(2, r);
  const o = findObj(dev, oid); const nm = (OTN[oid.type] || oid.type) + ':' + oid.inst;
  if (!o) throw new B.Err('error', 1, 31);
  const v = propRead(dev, o, pid, idx);
  const data = Buffer.concat([E.objId(oid.type, oid.inst, 0), E.enum(pid, 1), idx !== undefined ? E.uint(idx, 2) : Buffer.alloc(0), E.open(3), v, E.close(3)]);
  return { apdu: B.apdu.complexAck(a.invoke, 12, data), info: oname(o, pid, idx) };
}

function doRPM(dev, c, a) {
  const r = new B.Reader(a.data), specs = [];
  while (!r.eof()) {
    const oid = ctxOid(0, r); let t = r.tag();
    if (!(t.ctx && t.open && t.num === 1)) throw new B.Err('reject', 4);
    const props = [];
    for (; ;) {
      t = r.tag();
      if (t.ctx && t.close && t.num === 1) break;
      if (!(t.ctx && t.num === 0)) throw new B.Err('reject', 4);
      const pid = r.uint(t.len); props.push({ pid, idx: optCtxUint(1, r) });
    }
    specs.push({ oid, props });
  }
  if (!specs.length) throw new B.Err('reject', 5);
  const parts = [], names = [];
  for (const sp of specs) {
    parts.push(E.objId(sp.oid.type, sp.oid.inst, 0), E.open(1));
    const o = findObj(dev, sp.oid);
    for (const pr of sp.props) {
      let ids = [pr.pid];
      if (o && (pr.pid === 8 || pr.pid === 105 || pr.pid === 80)) ids = propIds(o, pr.pid);
      for (const pid of ids) {
        const head = Buffer.concat([E.enum(pid, 2), pr.idx !== undefined ? E.uint(pr.idx, 3) : Buffer.alloc(0)]);
        try {
          if (!o) throw new B.Err('error', 1, 31);
          parts.push(head, E.open(4), propRead(dev, o, pid, pr.idx), E.close(4));
        } catch (e) {
          if (!(e instanceof B.Err) || e.kind !== 'error') throw e;
          parts.push(head, E.open(5), E.enum(e.a), E.enum(e.b), E.close(5));
        }
      }
    }
    parts.push(E.close(1));
    names.push((OTN[sp.oid.type] || sp.oid.type) + ':' + sp.oid.inst + '(' + sp.props.map(p => B.PN[p.pid] || p.pid).join(',') + ')');
  }
  return { apdu: B.apdu.complexAck(a.invoke, 14, Buffer.concat(parts)), info: names.join(' ') };
}

function convWrite(o, val) {
  const bad = () => new B.Err('error', 2, 9);
  if (isAn(o.t)) { if (val.t !== 'real') throw bad(); return val.v; }
  if (isBin(o.t)) { if (val.t !== 'enumerated') throw bad(); if (val.v > 1) throw new B.Err('error', 2, 37); return val.v; }
  if (val.t !== 'unsigned') throw bad(); if (val.v < 1 || val.v > o.states) throw new B.Err('error', 2, 37); return val.v;
}
function doWP(dev, c, a) {
  const r = new B.Reader(a.data);
  const oid = ctxOid(0, r), pid = ctxUint(1, r), idx = optCtxUint(2, r);
  let t = r.tag(); if (!(t.ctx && t.open && t.num === 3)) throw new B.Err('reject', 4);
  const vals = []; let dests = null, sp = null;
  if (pid === 123) sp = parseWeekly(r);
  else if (pid === 38 && idx !== 0) sp = parseExceptions(r);
  else if (pid === 54 || pid === 132 || pid === 78 || pid === 345) sp = parseRefs(r);
  else if (pid === 211 || pid === 496) sp = parseDevObjRefs(r);
  else if (pid === 218) sp = parseShedLevel(r);
  else if (pid === 23) sp = parseCal(r);
  else if (pid === 102) { dests = []; for (; ;) { const p = r.peekTag(); if (!p) throw new B.Err('reject', 4); if (p.ctx && p.close && p.num === 3) { r.tag(); break; } dests.push(readDest(r)); } }
  else for (; ;) { const p = r.peekTag(); if (!p) throw new B.Err('reject', 4); if (p.ctx && p.close && p.num === 3) { r.tag(); break; } vals.push(r.app()); }
  const prio = r.eof() ? undefined : optCtxUint(4, r);
  const o = findObj(dev, oid);
  if (!o) throw new B.Err('error', 1, 31);
  if (o.t === 'DEV') { getProp(dev, o, pid); throw new B.Err('error', 2, 40); }
  getProp(dev, o, pid); // unknown property -> unknown-property
  if (XO[o.t]) {
    xoWrite(dev, o, pid, idx, vals, sp, prio); S.dirty = true; afterChange(dev, o);
    return { apdu: B.apdu.simpleAck(a.invoke, 15), info: oname(o, pid, idx) + (vals.length === 1 && vals[0] ? ' = ' + (vals[0].t === 'null' ? 'NULL' : vals[0].v) : '') + (prio ? ' @' + prio : '') };
  }
  if (o.t === 'TL' || o.t === 'SCH' || o.t === 'TLM' || o.t === 'EL') {
    if (o.t === 'TLM' || o.t === 'EL') logWrite(dev, o, pid, idx, vals, sp); else tlSchWrite(dev, o, pid, idx, vals, sp);
    S.dirty = true; afterChange(dev, o);
    return { apdu: B.apdu.simpleAck(a.invoke, 15), info: oname(o, pid, idx) };
  }
  if (pid !== 102 && pid !== 86 && vals.length !== 1) throw new B.Err('error', 2, 37);
  const val = vals[0];
  switch (pid) {
    case 85: {
      if (o.pa) {
        const p = prio === undefined ? 16 : prio;
        if (p < 1 || p > 16) throw new B.Err('error', 2, 37);
        if (p === 6) throw new B.Err('error', 2, 40);           // priority 6 reserved (minimum on/off)
        o.pa[p - 1] = val.t === 'null' ? null : convWrite(o, val);
      } else {
        if (val.t === 'null') throw new B.Err('error', 2, 9);
        if (isInput(o.t) && !o.oos) throw new B.Err('error', 2, 40);
        o.value = convWrite(o, val);
      }
      break;
    }
    case 87: {
      if (!o.pa) throw new B.Err('error', 2, 40);
      if (idx === undefined || idx < 1 || idx > 16) throw new B.Err('error', 2, idx === undefined ? 40 : 42);
      o.pa[idx - 1] = val.t === 'null' ? null : convWrite(o, val); break;
    }
    case 104: if (!o.pa) throw new B.Err('error', 2, 40); o.rd = convWrite(o, val); break;
    case 81: if (val.t !== 'boolean') throw new B.Err('error', 2, 9); o.oos = val.v; break;
    case 22: if (!isAn(o.t)) throw new B.Err('error', 2, 40); if (val.t !== 'real') throw new B.Err('error', 2, 9); if (val.v < 0) throw new B.Err('error', 2, 37); o.covInc = val.v; break;
    case 28: if (val.t !== 'string') throw new B.Err('error', 2, 9); o.desc = val.v; break;
    case 45: case 59: case 25: if (o.t !== 'AI') throw new B.Err('error', 2, 40); if (val.t !== 'real') throw new B.Err('error', 2, 9); if (pid === 25 && val.v < 0) throw new B.Err('error', 2, 37); o[pid === 45 ? 'hi' : pid === 59 ? 'lo' : 'db'] = val.v; break;
    case 52: if (o.t !== 'AI') throw new B.Err('error', 2, 40); o.limEn = bitsOf(val, 2); break;
    case 6: if (o.t !== 'BI') throw new B.Err('error', 2, 40); if (val.t !== 'enumerated') throw new B.Err('error', 2, 9); if (val.v > 1) throw new B.Err('error', 2, 37); o.av = val.v; break;
    case 35: if (!o.ev) throw new B.Err('error', 2, 40); o.evEn = bitsOf(val, 3); break;
    case 72: if (!o.ev) throw new B.Err('error', 2, 40); if (val.t !== 'enumerated') throw new B.Err('error', 2, 9); if (val.v > 1) throw new B.Err('error', 2, 37); o.notify = val.v; break;
    case 113: if (!o.ev) throw new B.Err('error', 2, 40); if (val.t !== 'unsigned') throw new B.Err('error', 2, 9); o.td = val.v; break;
    case 17: if (!o.ev) throw new B.Err('error', 2, 40); if (val.t !== 'unsigned') throw new B.Err('error', 2, 9); if (val.v > 4194303) throw new B.Err('error', 2, 37); o.ncls = val.v; break;
    case 86: {
      if (o.t !== 'NC') throw new B.Err('error', 2, 40);
      const chk = v => { if (v.t !== 'unsigned') throw new B.Err('error', 2, 9); if (v.v > 255) throw new B.Err('error', 2, 37); return v.v; };
      if (idx === undefined) { if (vals.length !== 3) throw new B.Err('error', 2, 37); o.prio = vals.map(chk); }
      else { if (idx < 1 || idx > 3) throw new B.Err('error', 2, idx === 0 ? 40 : 42); if (vals.length !== 1) throw new B.Err('error', 2, 37); o.prio[idx - 1] = chk(vals[0]); }
      break;
    }
    case 1: if (o.t !== 'NC') throw new B.Err('error', 2, 40); o.ack = bitsOf(val, 3); break;
    case 102: if (o.t !== 'NC') throw new B.Err('error', 2, 40); o.rcpt = dests; break;
    default: throw new B.Err('error', 2, 40);
  }
  S.dirty = true; afterChange(dev, o);
  return { apdu: B.apdu.simpleAck(a.invoke, 15), info: oname(o, pid, idx) + ' = ' + (val ? (val.t === 'null' ? 'NULL' : val.t === 'bitstring' ? '[' + [...bitsOf(val, (val.v.length - 1) * 8 - val.v[0])].map(Number).join('') + ']' : val.v) : dests ? dests.length + ' destinations' : vals.map(v => v.v).join(',')) + (prio ? ' @' + prio : '') };
}

// ------------------------------------------------------------- intrinsic alarming + notification classes
const STATE_NAME = ['normal', 'fault', 'offnormal', 'high-limit', 'low-limit', 'life-safety-alarm'];
const bitsOf = (val, n) => {
  if (!val || val.t !== 'bitstring') throw new B.Err('error', 2, 9);
  const nb = (val.v.length - 1) * 8 - val.v[0]; if (nb !== n) throw new B.Err('error', 2, 37);
  return Array.from({ length: n }, (_, i) => !!(val.v[1 + (i >> 3)] & (0x80 >> (i & 7))));
};
function tsChoice(ms) {                                   // BACnetTimeStamp CHOICE datetime [2]; null = unspecified (0xFF wildcards)
  if (!ms) return Buffer.concat([E.open(2), E.dateRaw([255, 255, 255, 255]), E.timeRaw([255, 255, 255, 255]), E.close(2)]);
  const d = new Date(ms); return Buffer.concat([E.open(2), E.date(d), E.time(d), E.close(2)]);
}
function initAlarm(o) {                                   // defaults: every intrinsic alarm DISABLED (event-enable all false)
  if (o.t === 'AI') { o.hi ??= 100; o.lo ??= 0; o.db ??= 1; o.limEn ??= [true, true]; }
  if (o.t === 'BI') { o.av ??= 1; }
  if (o.t === 'AI' || o.t === 'BI') {
    o.evEn ??= [false, false, false]; o.notify ??= 0; o.td ??= 0; o.ncls ??= 1;
    o.ev ??= {}; o.ev.state ??= 0; o.ev.ack ??= [true, true, true]; o.ev.ts ??= [null, null, null]; o.ev.pend = null;
  }
}
function mkNC(i) {
  return { t: 'NC', i, nc: i, name: 'NotificationClass_' + i, desc: i === 1 ? 'Critical alarms (acknowledgement required)' : i === 2 ? 'Minor alarms and events (no acknowledgement)' : i === 3 ? 'Trend log buffer-ready notifications (no acknowledgement)' : 'Notification class ' + i,
    prio: i === 1 ? [100, 100, 200] : i === 2 || i === 3 ? [192, 192, 224] : [255, 255, 255], ack: i === 1 ? [true, true, false] : [false, false, false], rcpt: [] };
}
function ensureAlarmObjs(dev) {
  for (const o of dev.objs) { initAlarm(o); if (XO[o.t]) xoInit(o); if (o.t === 'TLM' || o.t === 'EL') initLog(o, dev); }
  if (!dev.noAutoNP && !dev.objs.some(x => x.t === 'NP')) dev.objs.push(mkXO('NP', 1));      // every device describes its network port
  // one trend log and one schedule per device, unless the user chose the number (device counts) or deleted them
  if (!dev.noAutoTL && !dev.objs.some(x => x.t === 'TL')) dev.objs.push(mkTL(1, dev));
  if (!dev.noAutoSCH && !dev.objs.some(x => x.t === 'SCH')) dev.objs.push(mkSCH(1));
  for (const i of [1, 2, 3]) if (!dev.objs.some(x => x.t === 'NC' && x.i === i)) dev.objs.push(mkNC(i));
  for (const o of dev.objs) if (o.t === 'TL') initTL(o);
}
const ncOf = (dev, o) => dev.objs.find(x => x.t === 'NC' && x.nc === o.ncls);

// BACnetDestination <-> internal {days[7], from[4], to[4], rcpt:{inst}|{net:0,mac:hex}, proc, conf, trans[3]}
function encDest(d) {
  const rc = d.rcpt.inst !== undefined ? E.objId(8, d.rcpt.inst, 0) : Buffer.concat([E.open(1), E.uint(d.rcpt.net || 0), E.octets(Buffer.from(d.rcpt.mac, 'hex')), E.close(1)]);
  return Buffer.concat([E.bits(d.days), E.timeRaw(d.from), E.timeRaw(d.to), rc, E.uint(d.proc), E.bool(d.conf), E.bits(d.trans)]);
}
function readDest(r) {
  const days = bitsOf(r.app(), 7), from = r.app(), to = r.app();
  if (from.t !== 'time' || to.t !== 'time') throw new B.Err('error', 2, 9);
  const t = r.tag(); let rc;
  if (t.ctx && !t.open && t.num === 0) { const x = r.objid(t); if (x.type !== 8) throw new B.Err('error', 2, 37); rc = { inst: x.inst }; }
  else if (t.ctx && t.open && t.num === 1) {
    const net = r.app(), mac = r.app(), cl = r.tag();
    if (net.t !== 'unsigned' || mac.t !== 'octets' || !(cl.close && cl.num === 1)) throw new B.Err('error', 2, 9);
    if (net.v !== 0 || mac.v.length !== 6) throw new B.Err('error', 2, 37);          // only local IP:port address recipients are supported
    rc = { net: 0, mac: mac.v.toString('hex') };
  } else throw new B.Err('reject', 4);
  const proc = r.app(), conf = r.app(), trans = bitsOf(r.app(), 3);
  if (proc.t !== 'unsigned' || conf.t !== 'boolean') throw new B.Err('error', 2, 9);
  return { days, from: [...from.v], to: [...to.v], rcpt: rc, proc: proc.v, conf: conf.v, trans };
}
const hms = (s, dflt) => { if (s === undefined) return dflt; const p = String(s).split(':').map(Number); if (p.length < 2 || p.some(isNaN)) throw new Error('bad time ' + s); return [p[0], p[1], p[2] || 0, 0]; };
function normDest(j) {                                    // JSON form -> internal
  const d = { days: j.days || Array(7).fill(true), from: hms(j.from, [0, 0, 0, 0]), to: hms(j.to, [23, 59, 59, 99]), proc: j.process === undefined ? 1 : Number(j.process), conf: j.confirmed !== false, trans: j.transitions || [true, true, true] };
  if (d.days.length !== 7 || d.trans.length !== 3) throw new Error('days needs 7 and transitions 3 booleans');
  if (j.device !== undefined) d.rcpt = { inst: Number(j.device) };
  else if (j.address) {
    const m = String(j.address).match(/^(\d+)\.(\d+)\.(\d+)\.(\d+):(\d+)$/); if (!m) throw new Error('address must be ip:port');
    const b = Buffer.alloc(6); for (let i = 0; i < 4; i++) b[i] = Number(m[i + 1]); b.writeUInt16BE(Number(m[5]), 4); d.rcpt = { net: 0, mac: b.toString('hex') };
  } else throw new Error('recipient needs "device" (instance) or "address" (ip:port)');
  return d;
}
const two = n => String(n === 255 ? 0 : n).padStart(2, '0');
function destJson(d) {
  const j = { process: d.proc, confirmed: d.conf, transitions: d.trans, days: d.days, from: [d.from[0], d.from[1], d.from[2]].map(two).join(':'), to: [d.to[0], d.to[1], d.to[2]].map(two).join(':') };
  if (d.rcpt.inst !== undefined) j.device = d.rcpt.inst; else { const b = Buffer.from(d.rcpt.mac, 'hex'); j.address = b.slice(0, 4).join('.') + ':' + b.readUInt16BE(4); }
  return j;
}
function applyAlarm(o, j) {                               // JSON config of intrinsic reporting parameters
  if (!o.ev) throw new Error(key(o) + ' does not support intrinsic reporting (AI, BI, LSP and LSZ only)');
  const lsList = (v, n) => { if (!isLS(o)) throw new Error(n + ': life safety points and zones only'); const a = Array.isArray(v) ? v : String(v).split(/[,;\s]+/).filter(Boolean); return [...new Set(a.map(x => { const k = typeof x === 'number' ? x : LS_STATE.indexOf(String(x).trim().toLowerCase().replace(/_/g, '-')) >= 0 ? LS_STATE.indexOf(String(x).trim().toLowerCase().replace(/_/g, '-')) : Number(x); if (!Number.isInteger(k) || k < 0 || k > 65535) throw new Error(n + ': "' + x + '" is not a life safety state (0-65535 or a name such as alarm, fault, pre-alarm)'); return k; }))]; };
  if (j.alarmValues !== undefined) o.alarmValues = lsList(j.alarmValues, 'alarmValues');
  if (j.lifeSafetyAlarmValues !== undefined) o.lsAlarmValues = lsList(j.lifeSafetyAlarmValues, 'lifeSafetyAlarmValues');
  if (j.faultValues !== undefined) o.faultValues = lsList(j.faultValues, 'faultValues');
  const num = (v, n) => { const x = Number(v); if (!isFinite(x)) throw new Error(n + ' must be a number'); return x; }, arr = (v, n, l) => { if (!Array.isArray(v) || v.length !== l) throw new Error(n + ' needs ' + l + ' booleans'); return v.map(Boolean); };
  if (j.highLimit !== undefined) { if (!isOOR(o)) throw new Error('highLimit: out-of-range objects only'); o.hi = num(j.highLimit, 'highLimit'); }
  if (j.lowLimit !== undefined) { if (!isOOR(o)) throw new Error('lowLimit: out-of-range objects only'); o.lo = num(j.lowLimit, 'lowLimit'); }
  if (j.deadband !== undefined) { if (!isOOR(o)) throw new Error('deadband: out-of-range objects only'); o.db = Math.max(0, num(j.deadband, 'deadband')); }
  if (j.limitEnable !== undefined) { if (!isOOR(o)) throw new Error('limitEnable: out-of-range objects only'); o.limEn = arr(j.limitEnable, 'limitEnable [low,high]', 2); }
  if (j.alarmValue !== undefined) { if (isLS(o)) throw new Error('alarmValue: use alarmValues for life safety objects'); if (isOOR(o)) throw new Error('alarmValue: change-of-state objects only'); o.av = num(j.alarmValue, 'alarmValue') ? 1 : 0; }
  if (j.eventEnable !== undefined) o.evEn = arr(j.eventEnable, 'eventEnable [toOffnormal,toFault,toNormal]', 3);
  if (j.enabled !== undefined) o.evEn = j.enabled ? [true, true, true] : [false, false, false];
  if (j.notifyType !== undefined) { const n = j.notifyType === 'alarm' || j.notifyType === 0 ? 0 : j.notifyType === 'event' || j.notifyType === 1 ? 1 : -1; if (n < 0) throw new Error('notifyType must be alarm|event'); o.notify = n; }
  if (j.timeDelay !== undefined) o.td = Math.max(0, Math.round(num(j.timeDelay, 'timeDelay')));
  if (j.notificationClass !== undefined) o.ncls = Math.round(num(j.notificationClass, 'notificationClass'));
}
function applyNC(o, j) {
  if (j.recipients !== undefined) { if (!Array.isArray(j.recipients)) throw new Error('recipients must be an array'); o.rcpt = j.recipients.map(normDest); }
  if (j.priority !== undefined) { if (!Array.isArray(j.priority) || j.priority.length !== 3 || j.priority.some(v => !(v >= 0 && v <= 255))) throw new Error('priority needs 3 values 0-255'); o.prio = j.priority.map(Number); }
  if (j.ackRequired !== undefined) { if (!Array.isArray(j.ackRequired) || j.ackRequired.length !== 3) throw new Error('ackRequired needs 3 booleans'); o.ack = j.ackRequired.map(Boolean); }
}
const LS_STATE = ['quiet', 'pre-alarm', 'alarm', 'fault', 'fault-pre-alarm', 'fault-alarm', 'not-ready', 'active', 'tamper', 'test-alarm', 'test-active', 'test-fault', 'test-fault-alarm', 'holdup', 'duress', 'tamper-alarm', 'abnormal', 'emergency-power', 'delayed', 'blocked', 'local-alarm', 'general-alarm', 'supervisory', 'test-supervisory'];
const alarmJson = o => ({ object: key(o), name: o.name, eventState: STATE_NAME[o.ev.state], enabled: o.evEn.some(Boolean), eventEnable: o.evEn, highLimit: o.hi, lowLimit: o.lo, deadband: o.db, limitEnable: o.limEn, alarmValue: o.av,
  alarmValues: o.alarmValues, lifeSafetyAlarmValues: o.lsAlarmValues, faultValues: o.faultValues,
  notifyType: o.notify ? 'event' : 'alarm', timeDelay: o.td, notificationClass: o.ncls, ackedTransitions: o.ev.ack, forced: !!o.alarm });

// --- detection (OUT_OF_RANGE for AI, CHANGE_OF_STATE for BI)
function evalAlarm(dev, o, now) {
  if (!o.ev) return;
  const ev = o.ev, on = o.evEn.some(Boolean), pv = pvOf(o), s = ev.state;
  let want;
  if (o.alarm) want = isLS(o) ? 5 : isOOR(o) ? 3 : 2;                         // manually forced
  else if (!on) want = 0;                                                           // intrinsic reporting disabled
  else if (isLS(o)) want = o.lsAlarmValues.includes(pv) ? 5 : o.alarmValues.includes(pv) ? 2 : o.faultValues.includes(pv) ? 1 : 0;   // CHANGE_OF_LIFE_SAFETY + FAULT_LIFE_SAFETY
  else if (isOOR(o)) {
    const lowEn = o.limEn[0], highEn = o.limEn[1];
    if (s === 0) want = highEn && pv > o.hi ? 3 : lowEn && pv < o.lo ? 4 : 0;
    else if (s === 3) want = !highEn ? 0 : lowEn && pv < o.lo ? 4 : pv < o.hi - o.db ? 0 : 3;
    else want = !lowEn ? 0 : highEn && pv > o.hi ? 3 : pv > o.lo + o.db ? 0 : 4;
  } else want = pv === o.av ? 2 : 0;
  if (want === s) {
    ev.pend = null;
    if (isLS(o) && s !== 0 && s !== 1 && on && ev.mode !== undefined && ev.mode !== o.mode) {   // mode changed while in alarm: offnormal -> offnormal again (with the new mode)
      ev.mode = o.mode; const nc = ncOf(dev, o); ev.ts[0] = now; ev.ack[0] = !(o.evEn[0] && nc && nc.ack[0]); S.dirty = true;
      log('SYS', 'EventState', key(o), '', STATE_NAME[s] + ' (mode changed to ' + o.mode + ')'); if (o.evEn[0]) raise(dev, o, s, s, 0, now, nc);
    }
    return;
  }
  if (!(o.alarm || !on || !o.td)) {                                                 // time delay: condition must persist
    if (!ev.pend || ev.pend.to !== want) ev.pend = { to: want, since: now };
    if (now - ev.pend.since < o.td * 1000) return;
  }
  ev.pend = null;
  const idx = transOf(want), nc = ncOf(dev, o), notify = on && o.evEn[idx];
  ev.state = want; if (isLS(o)) ev.mode = o.mode; ev.ts[idx] = now; ev.ack[idx] = !(notify && nc && nc.ack[idx]);
  S.dirty = true;
  log('SYS', 'EventState', key(o), '', STATE_NAME[s] + ' -> ' + STATE_NAME[want] + ' (PV ' + pv + ')' + (notify ? '' : ' [no notification: ' + (on ? 'transition disabled' : 'intrinsic reporting disabled') + ']'));
  if (notify) raise(dev, o, s, want, idx, now, nc);
}
const afterChange = (dev, o) => { evalAlarm(dev, o, Date.now()); covScan(dev, o); };

// --- ConfirmedEventNotification
function raise(dev, o, from, to, idx, now, nc, br) {
  if (!nc) { log('SYS', 'EventNotification', key(o), '', 'notification class ' + o.ncls + ' does not exist - nothing sent'); return; }
  const pv = pvOf(o), d0 = new Date(now), wd = (d0.getDay() + 6) % 7, sec = d0.getHours() * 3600 + d0.getMinutes() * 60 + d0.getSeconds();
  const ts = a => (a[0] === 255 ? 0 : a[0]) * 3600 + (a[1] === 255 ? 0 : a[1]) * 60 + (a[2] === 255 ? 0 : a[2]);
  let evType, vals, text;
  if (br) {
    evType = 10;                                                                      // BUFFER_READY
    vals = Buffer.concat([E.open(10), E.open(0), E.objId(OT[o.t], o.i, 0), E.enum(131, 1), E.objId(8, dev.inst, 3), E.close(0), E.uint(br.prev, 1), E.uint(br.cur, 2), E.close(10)]);
    text = key(o) + ' ' + o.name + ': buffer ready, ' + br.n + ' new records (sequence ' + (br.prev + 1) + ' to ' + br.cur + ')';
  } else if (isLS(o)) {
    evType = 8;                                                                       // CHANGE_OF_LIFE_SAFETY: new-state, new-mode, status-flags, operation-expected
    vals = Buffer.concat([E.open(8), E.enum(pv, 0), E.enum(o.mode, 1), E.bits(flagsOf(o), 2), E.enum(o.opExp || 0, 3), E.close(8)]);
  } else if (isOOR(o)) {
    evType = 5;                                                                       // OUT_OF_RANGE
    const lim = (to === 3 || (to === 0 && from === 3)) ? o.hi : o.lo;
    vals = Buffer.concat([E.open(5), E.real(pv, 0), E.bits(flagsOf(o), 1), E.real(o.db, 2), E.real(lim, 3), E.close(5)]);
  } else {
    evType = 1;                                                                       // CHANGE_OF_STATE
    vals = Buffer.concat([E.open(1), E.open(0), E.enum(pv, 1), E.close(0), E.bits(flagsOf(o), 1), E.close(1)]);
  }
  if (!text) text = key(o) + ' ' + o.name + ': ' + STATE_NAME[from] + ' to ' + STATE_NAME[to] + ' (value ' + pv + ')';
  const body = proc => Buffer.concat([E.uint(proc, 0), E.objId(8, dev.inst, 1), E.objId(OT[o.t], o.i, 2), E.open(3), tsChoice(now), E.close(3), E.uint(nc.nc, 4), E.uint(nc.prio[idx], 5), E.enum(evType, 6), E.str(text, 7),
    E.enum(o.notify, 8), E.bool(!!nc.ack[idx], 9), E.enum(from, 10), E.enum(to, 11), E.open(12), vals, E.close(12)]);
  if (o.t !== 'EL') elLog(dev, body(0), text);
  let n = 0;
  for (const d of nc.rcpt) {
    if (!d.trans[idx] || !d.days[wd] || sec < ts(d.from) || sec > ts(d.to) + 1) continue;
    n++; deliver(dev, d, body(d.proc), key(o));
  }
  log('SYS', 'EventNotification', key(o), 'class ' + nc.nc, (br ? 'buffer-ready' : STATE_NAME[from] + ' -> ' + STATE_NAME[to]) + ': ' + n + ' of ' + nc.rcpt.length + ' recipients selected');
}
function nextInv(ip, port) { for (let i = 0; i < 256; i++) { S.inv = (S.inv + 1) & 255; if (!S.pending.some(p => p.inv === S.inv && p.ip === ip && p.port === port)) break; } return S.inv; }
const addrOf = rc => { const b = Buffer.from(rc.mac, 'hex'); return { ip: b.slice(0, 4).join('.'), port: b.readUInt16BE(4) }; };
function deliver(dev, d, data, what) {
  if (d.rcpt.inst !== undefined && S.devices.some(x => x.inst === d.rcpt.inst)) { log('SYS', 'EventNotification', what, '', 'recipient device ' + d.rcpt.inst + ' is a simulated device - skipped'); return; }
  const it = { dev: dev.inst, d, data, what, since: Date.now(), asked: 0 };
  const b = d.rcpt.inst !== undefined ? S.bind[d.rcpt.inst] : addrOf(d.rcpt);
  if (b) return sendEvent(it, b);
  if (S.alarmQ.length >= 200) S.alarmQ.shift();
  S.alarmQ.push(it); askBinding(it);
}
function sendEvent(it, b) {
  const dev = S.devices.find(x => x.inst === it.dev); if (!dev) return;
  let inv, apdu;
  if (it.d.conf) { inv = nextInv(b.ip, b.port); apdu = B.apdu.confirmedReq(inv, 2, it.data); } else apdu = B.apdu.unconfirmedReq(3, it.data);
  const buf = B.frame(apdu, Object.assign({ expectReply: it.d.conf }, rt(dev, b)));
  send(dev, buf, b.ip, b.port, it.d.conf ? 'ConfirmedEventNotification' : 'UnconfirmedEventNotification', it.what + (it.d.rcpt.inst !== undefined ? ' -> device ' + it.d.rcpt.inst : '') + (it.d.conf ? ' invoke=' + inv : ''));
  if (it.d.conf) S.pending.push({ inv, buf, dev: dev.inst, ip: b.ip, port: b.port, tries: 0, next: Date.now() + 3000, svc: 'ConfirmedEventNotification' });
}
function askBinding(it) {                                 // find a device recipient: broadcast Who-Is and ask every foreign device directly
  const inst = it.d.rcpt.inst, now = Date.now(); if (inst === undefined || (S.askAt[inst] && now - S.askAt[inst] < 5000)) return;
  S.askAt[inst] = now; const apdu = B.apdu.whoIs(inst, inst);
  tx('bbmd:' + PORT, B.frame(apdu, { bcast: true, dnet: 0xFFFF }), '255.255.255.255', PORT, 'Who-Is', 'locating recipient device ' + inst);
  for (const e of S.fdt) tx('bbmd:' + PORT, B.frame(apdu), e.ip, e.port, 'Who-Is', 'locating recipient device ' + inst + ' (foreign device)');
}
function flushQueue() {
  const now = Date.now();
  S.alarmQ = S.alarmQ.filter(it => {
    const b = S.bind[it.d.rcpt.inst]; if (b) { sendEvent(it, b); return false; }
    if (now - it.since > 60000) { log('SYS', 'EventNotification', it.what, '', 'recipient device ' + it.d.rcpt.inst + ' never answered Who-Is - notification dropped'); return false; }
    askBinding(it); return true;
  });
}
function learnIAm(c, a) {
  try {
    const x = new B.Reader(a.data).app(); if (x.t !== 'objid' || x.v.type !== 8 || S.devices.some(d => d.inst === x.v.inst)) return;
    S.bind[x.v.inst] = { ip: c.ip, port: c.port, snet: c.snet, sadr: c.sadr }; if (S.alarmQ.length) flushQueue();
  } catch (e) { /* malformed I-Am */ }
}

// --- AcknowledgeAlarm / GetEventInformation
// transition index of an event state: 0 to-offnormal (offnormal, high-limit, low-limit, life-safety alarm...), 1 to-fault, 2 to-normal
const transOf = st => st === 0 ? 2 : st === 1 ? 1 : 0;
const TRANS_NAME = ['to-offnormal', 'to-fault', 'to-normal'];
function readTimeStamp(r) {                              // BACnetTimeStamp inside an already-read opening tag; returns ms (local time) or null
  const t = r.tag(); let ms = null;
  if (t.ctx && t.num === 2 && t.open) {
    const d = r.app(), tm = r.app(); const e = r.tag(); if (!e.close) throw new B.Err('reject', 4);
    if (d.t === 'date' && tm.t === 'time' && d.v[0] !== 255 && d.v[1] <= 12 && d.v[2] <= 31 && tm.v[0] !== 255) {
      const hs = tm.v[3] === 255 ? 0 : tm.v[3];
      ms = new Date(1900 + d.v[0], d.v[1] - 1, d.v[2], tm.v[0], tm.v[1] === 255 ? 0 : tm.v[1], tm.v[2] === 255 ? 0 : tm.v[2], hs * 10).getTime();
    }
  } else if (t.ctx) r.raw(t.len);                         // time [0] or sequence number [1]: not compared
  else throw new B.Err('reject', 4);
  const c = r.tag(); if (!c.close) throw new B.Err('reject', 4);
  return ms;
}
function doAckAlarm(dev, c, a) {
  // AcknowledgeAlarm-Request: acknowledgingProcessIdentifier [0], eventObjectIdentifier [1], eventStateAcknowledged [2],
  // timeStamp [3], acknowledgmentSource [4], timeOfAcknowledgment [5]
  const r = new B.Reader(a.data); ctxUint(0, r); const oid = ctxOid(1, r), st = ctxUint(2, r);
  const o = findObj(dev, oid); if (!o) throw new B.Err('error', 1, 31); if (!o.ev) throw new B.Err('error', 2, 37);
  let ts = null, source = '';
  let t = r.tag(); if (!(t.ctx && t.num === 3 && t.open)) throw new B.Err('reject', 5); ts = readTimeStamp(r);
  if (!r.eof()) { t = r.tag(); if (t.ctx && t.num === 4) { const v = r.raw(t.len); source = v.slice(1).toString(v[0] === 0 ? 'utf8' : 'latin1'); } }
  if (st > 5) throw new B.Err('error', 5, 73);                                     // not a state these objects can be in
  const idx = transOf(st), ev = o.ev, what = TRANS_NAME[idx] + ' (' + (STATE_NAME[st] || st) + ')';
  if (!ev.ack[idx]) {
    // the acknowledgement must be for the latest transition of that kind, not an older one
    if (ts !== null && ev.ts[idx] && ts < Math.floor(ev.ts[idx] / 1000) * 1000) throw new B.Err('error', 5, 14);   // services, invalid-time-stamp (whole seconds: clients may drop hundredths)
    ev.ack[idx] = true; S.dirty = true;
  } else if (transOf(ev.state) !== idx) throw new B.Err('error', 5, 73);                         // services, invalid-event-state
  // already acknowledged but still current: acknowledge again (no change) and repeat the acknowledgement notification
  return { apdu: B.apdu.simpleAck(a.invoke, 0), info: key(o) + ' acknowledged ' + what + (source ? ' by ' + source : ''),
    after: () => raiseAck(dev, o, st, idx, source) };                    // runs after the SimpleACK has been sent
}
// ACK_NOTIFICATION (135 clause 13.5 / 13.8): sent to every recipient of the acknowledged transition; time stamp = that transition's
// time stamp, toState = the acknowledged state; ackRequired, fromState and eventValues are left out
function raiseAck(dev, o, st, idx, source) {
  const nc = ncOf(dev, o); if (!nc) { log('SYS', 'EventNotification', key(o), '', 'notification class ' + o.ncls + ' does not exist - no acknowledgement notification'); return; }
  const now = new Date(), wd = (now.getDay() + 6) % 7, sec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  const ts = a => (a[0] === 255 ? 0 : a[0]) * 3600 + (a[1] === 255 ? 0 : a[1]) * 60 + (a[2] === 255 ? 0 : a[2]);
  const text = key(o) + ' ' + o.name + ': ' + (STATE_NAME[st] || st) + ' acknowledged' + (source ? ' by ' + source : '');
  const body = proc => Buffer.concat([E.uint(proc, 0), E.objId(8, dev.inst, 1), E.objId(OT[o.t], o.i, 2), E.open(3), tsChoice(o.ev.ts[idx]), E.close(3), E.uint(nc.nc, 4),
    E.uint(nc.prio[idx], 5), E.enum(evTypeOf(o), 6), E.str(text, 7), E.enum(2, 8), E.enum(st, 11)]);
  elLog(dev, body(0), text);
  let n = 0;
  for (const d of nc.rcpt) {
    if (!d.trans[idx] || !d.days[wd] || sec < ts(d.from) || sec > ts(d.to) + 1) continue;
    n++; deliver(dev, d, body(d.proc), key(o) + ' ack');
  }
  log('SYS', 'EventNotification', key(o), 'class ' + nc.nc, 'acknowledgement of ' + TRANS_NAME[idx] + ': ' + n + ' of ' + nc.rcpt.length + ' recipients selected');
}
function doGetEventInfo(dev, c, a) {
  const r = new B.Reader(a.data); let last = null;
  if (!r.eof()) { const t = r.tag(); if (t.ctx && t.num === 0) last = r.objid(t); }
  const items = dev.objs.filter(o => o.ev && (o.ev.state !== 0 || o.ev.ack.some(x => !x)));
  let start = 0; if (last) { const i = items.findIndex(o => OT[o.t] === last.type && o.i === last.inst); if (i >= 0) start = i + 1; }
  const parts = [E.open(0)]; let size = 0, more = false;
  for (const o of items.slice(start)) {
    const nc = ncOf(dev, o), pr = nc ? nc.prio : [255, 255, 255];
    const b = Buffer.concat([E.objId(OT[o.t], o.i, 0), E.enum(o.ev.state, 1), E.bits(o.ev.ack, 2), E.open(3), ...o.ev.ts.map(tsChoice), E.close(3), E.enum(o.notify, 4), E.bits(o.evEn, 5), E.open(6), ...pr.map(v => E.uint(v)), E.close(6)]);
    if (size + b.length > 900) { more = true; break; } parts.push(b); size += b.length;
  }
  parts.push(E.close(0), E.bool(more, 1));
  return { apdu: B.apdu.complexAck(a.invoke, 29, Buffer.concat(parts)), info: (items.length - start) + ' active/unacknowledged' };
}

// ------------------------------------------------------------- COV
function covValues(o) { return Buffer.concat([E.enum(85, 0), E.open(2), encVal(o, pvOf(o)), E.close(2), E.enum(111, 0), E.open(2), E.bits(flagsOf(o)), E.close(2)]); }
function covNotify(dev, o, sub) {
  const remain = sub.expires ? Math.max(1, Math.ceil((sub.expires - Date.now()) / 1000)) : 0;
  const data = Buffer.concat([E.uint(sub.proc, 0), E.objId(8, dev.inst, 1), E.objId(OT[o.t], o.i, 2), E.uint(remain, 3), E.open(4), covValues(o), E.close(4)]);
  let apdu, inv;
  if (sub.confirmed) { inv = nextInv(sub.ip, sub.port); apdu = B.apdu.confirmedReq(inv, 1, data); } else apdu = B.apdu.unconfirmedReq(2, data);
  const buf = B.frame(apdu, rt(dev, sub));
  send(dev, buf, sub.ip, sub.port, (sub.confirmed ? 'Confirmed' : 'Unconfirmed') + 'COVNotification', key(o) + ' PV=' + pvOf(o));
  sub.lastPv = pvOf(o); sub.lastFl = flagsOf(o).join();
  if (sub.confirmed) S.pending.push({ inv, buf, dev: dev.inst, ip: sub.ip, port: sub.port, tries: 0, next: Date.now() + 3000, sub });
}
function covScan(dev, o) {
  const k = key(o), pv = pvOf(o), fl = flagsOf(o).join();
  for (const s of S.subs) {
    if (s.dev !== dev.inst || s.obj !== k) continue;
    const chg = (isAn(o.t) || o.t === 'LP' || numV(o.t) || o.t === 'SG' || o.t === 'PC') ? (o.covInc > 0 ? Math.abs(pv - s.lastPv) >= o.covInc : pv !== s.lastPv) : JSON.stringify(pv) !== JSON.stringify(s.lastPv);
    if (chg || fl !== s.lastFl) covNotify(dev, o, s);
  }
}
function doSubCOV(dev, c, a) {
  const r = new B.Reader(a.data);
  const proc = ctxUint(0, r), oid = ctxOid(1, r);
  let confirmed, life;
  let x = r.peekTag(); if (x && x.ctx && x.num === 2 && !x.open) { r.tag(); confirmed = r.uint(x.len) !== 0; }
  life = optCtxUint(3, r);
  const o = findObj(dev, oid);
  if (!o) throw new B.Err('error', 1, 31);
  if (o.t === 'DEV' || o.t === 'NC' || o.t === 'EE') throw new B.Err('error', 5, 43);
  const k = key(o);
  S.subs = S.subs.filter(s => !(s.dev === dev.inst && s.obj === k && s.ip === c.ip && s.port === c.port && s.proc === proc));
  const ack = B.apdu.simpleAck(a.invoke, 5);
  if (confirmed === undefined && life === undefined)
    return { apdu: ack, info: k + ' cancel proc=' + proc };
  const sub = { dev: dev.inst, obj: k, ip: c.ip, port: c.port, snet: c.snet, sadr: c.sadr, proc, confirmed: !!confirmed, expires: life ? Date.now() + life * 1000 : 0, lastPv: undefined, lastFl: '' };
  S.subs.push(sub);
  return { apdu: ack, info: k + ' proc=' + proc + (sub.confirmed ? ' confirmed' : ' unconfirmed') + ' life=' + (life || 'indefinite'), after: () => covNotify(dev, o, sub) };
}

// ------------------------------------------------------------- UDP receive
function whoIs(c, a, only) {
  let lo = 0, hi = 4194303;
  if (a.data && a.data.length) {
    const r = new B.Reader(a.data); let t = r.tag();
    if (!(t.ctx && t.num === 0)) return; lo = r.uint(t.len);
    t = r.tag(); if (!(t.ctx && t.num === 1)) return; hi = r.uint(t.len);
  }
  log('RX', 'Who-Is', c.ip + ':' + c.port + (c.snet !== undefined ? ' (net ' + c.snet + ')' : ''), 'bbmd:' + PORT + (c.fd ? ' (foreign device)' : c.bcast ? ' (bcast)' : ''), (a.data.length ? lo + '-' + hi : 'global'));
  for (const d of only ? [only] : S.devices) {
    if (d.inst < lo || d.inst > hi) continue;
    const apdu = B.apdu.iAm(d.inst, 1476, 3, d.vendorId);
    if (S.iAmMode === 'broadcast' && !c.fd && !only)       // global broadcast I-Am with SNET/SADR = virtual address
      send(d, B.frame(apdu, { bcast: true, dnet: 0xFFFF, snet: S.cfg.network, sadr: Buffer.from([d.mac]) }), '255.255.255.255', PORT, 'I-Am', 'device ' + d.inst + ' (global broadcast)');
    else send(d, B.frame(apdu, rt(d, c)), c.ip, c.port, 'I-Am', 'device ' + d.inst);
  }
}
function ackIn(c, a) {
  const i = S.pending.findIndex(p => p.inv === a.invoke && p.ip === c.ip && p.port === c.port);
  const nm = { 2: 'SimpleACK', 5: 'Error', 6: 'Reject', 7: 'Abort' }[a.type];
  log('RX', nm, c.ip + ':' + c.port, 'bbmd:' + PORT, 'invoke=' + a.invoke);
  if (i >= 0) S.pending.splice(i, 1);
}
function confirmed(c, a, dev) {
  if (!dev) return;
  c.invoke = a.invoke; c.maxApdu = a.maxApdu;
  const name = SVC[a.svc] || 'Service' + a.svc, src = c.ip + ':' + c.port, dst = S.cfg.network + ':' + dev.mac;
  if (a.seg) { send(dev, B.frame(B.apdu.abort(a.invoke, 4), rt(dev, c)), c.ip, c.port, 'Abort', 'segmented request not supported'); return; }
  try {
    const fn = { 27: doLifeSafetyOp, 12: doRP, 14: doRPM, 15: doWP, 26: doReadRange, 5: doSubCOV, 0: doAckAlarm, 29: doGetEventInfo }[a.svc];
    if (!fn) throw new B.Err('reject', 9);
    const res = fn(dev, c, a);
    log('RX', name, src, dst, res.info);
    reply(dev, c, res.apdu, name + '-ACK', res.info);
    if (res.after) try { res.after(); } catch (e) { node.warn(e.stack || e.message); }   // the reply has gone: never send a second one
    if (a.svc === 15) dbCheck(dev, 'changed by WriteProperty from ' + src);
  } catch (e) {
    let apdu, kind;
    if (e instanceof B.Err) {
      kind = e.kind;
      apdu = e.kind === 'error' ? B.apdu.error(a.invoke, a.svc, e.a, e.b) : e.kind === 'reject' ? B.apdu.reject(a.invoke, e.a) : B.apdu.abort(a.invoke, e.a);
    } else if (e instanceof RangeError) { kind = 'reject'; apdu = B.apdu.reject(a.invoke, 4); }
    else { kind = 'error'; S.stats.errors++; node.warn(e.stack || e.message); apdu = B.apdu.error(a.invoke, a.svc, 0, 0); }
    log('RX', name, src, dst, 'FAILED ' + e.message);
    send(dev, B.frame(apdu, rt(dev, c)), c.ip, c.port, kind.charAt(0).toUpperCase() + kind.slice(1), e.message);
  }
}
// ------------------------------------------------------------- trend log (type 20), ReadRange (service 26) and schedule (type 17)
const TLTYPE = ['polled', 'cov', 'triggered'];
const WILD4 = [255, 255, 255, 255];
const dtEnc = ms => { if (!ms) return Buffer.concat([E.dateRaw(WILD4), E.timeRaw(WILD4)]); const d = new Date(ms); return Buffer.concat([E.date(d), E.time(d)]); };
function dtDec(dv, tv) {                                  // BACnetDateTime as two application values -> ms (null when the date is a wildcard)
  if (!dv || !tv || dv.t !== 'date' || tv.t !== 'time') throw new B.Err('error', 2, 9);
  const d = dv.v, t = tv.v; if (d[0] === 255) return null;
  return new Date(d[0] + 1900, (d[1] > 12 ? 1 : d[1]) - 1, d[2] > 31 ? 1 : d[2], t[0] === 255 ? 0 : t[0], t[1] === 255 ? 0 : t[1], t[2] === 255 ? 0 : t[2]).getTime();
}
const encRef = r => Buffer.concat([E.objId(r.type, r.inst, 0), E.enum(r.pid || 85, 1), r.idx !== undefined ? E.uint(r.idx, 2) : Buffer.alloc(0), r.dev !== undefined ? E.objId(8, r.dev, 3) : Buffer.alloc(0)]);

// ---- trend log
const tlDefaultSrc = dev => dev ? (['AI:1', 'AV:1', 'BI:1'].find(k => dev.objs.some(x => key(x) === k)) || (dev.objs.find(x => isAn(x.t) || isBin(x.t)) ? key(dev.objs.find(x => isAn(x.t) || isBin(x.t))) : '')) : '';
function mkTL(i, dev) {
  const src = tlDefaultSrc(dev);
  return initTL({ t: 'TL', i, name: 'TrendLog_' + i, desc: 'Trend log', en: true, src, ltype: 'polled', intv: 6000, size: 500, stopFull: false, start: null, stop: null, buf: [], total: 0 });
}
function initTL(o) {                                           // buffer-ready (intrinsic) reporting defaults: disabled, class 3 (also upgrades older state files)
  o.thr ??= 50; o.rsn ??= 0; o.lastN ??= 0; o.evEn ??= [false, false, false]; o.notify ??= 1; o.ncls ??= 3; o.ts ??= [null, null, null];
  return o;
}
function tlRec(src) { return { ts: Date.now(), k: isAn(src.t) ? 'real' : isBin(src.t) ? 'enum' : 'uint', v: pvOf(src), sf: flagsOf(src) }; }
function tlPush(o, rec) { o.buf.push(rec); o.total++; o.rsn++; while (o.buf.length > o.size) o.buf.shift(); S.dirty = true; }
function tlSetEnable(o, en) { en = !!en; if (en === o.en) return; o.en = en; tlPush(o, { ts: Date.now(), k: 'status', v: [!en, false, false] }); }   // log-status record: log-disabled
function tlClear(o) { o.buf = []; tlPush(o, { ts: Date.now(), k: 'status', v: [!o.en, true, false] }); }                                               // log-status record: buffer-purged
function tlNotify(dev, o, now) {                          // BUFFER_READY: Records_Since_Notification reached Notification_Threshold (0 = never)
  if (!o.thr || o.rsn < o.thr) return;
  const prev = o.lastN, cur = o.total, on = o.evEn[2], nc = ncOf(dev, o), n = o.rsn;
  o.lastN = cur; o.rsn = 0; S.dirty = true;
  if (!on) { log('SYS', 'EventState', key(o), '', 'buffer ready (' + n + ' new records) [no notification: to-normal reporting disabled]'); return; }
  o.ts[2] = now; log('SYS', 'EventState', key(o), '', 'buffer ready: ' + n + ' new records, sequence ' + (prev + 1) + '..' + cur);
  raise(dev, o, 0, 0, 2, now, nc, { prev, cur, n });
}
function tlTick(dev, o, now) {
  tlNotify(dev, o, now);
  if (!o.en) return;
  if (o.stopFull && o.buf.length >= o.size) { o.en = false; return; }
  if ((o.start && now < o.start) || (o.stop && now >= o.stop)) return;
  const src = o.src && dev._idx[o.src]; if (!src) return;
  if (o.ltype === 'cov') {
    const pv = pvOf(src), fl = flagsOf(src).join(), ci = isAn(src.t) ? (src.covInc || 0) : 0;
    if (o._lp === undefined || (ci > 0 ? Math.abs(pv - o._lp) >= ci : pv !== o._lp) || fl !== o._lf) { o._lp = pv; o._lf = fl; tlPush(o, tlRec(src)); }
  } else if (o.ltype === 'polled') {
    if (o._next === undefined || now >= o._next) { o._next = now + Math.max(1000, o.intv * 10); tlPush(o, tlRec(src)); }   // Log_Interval is in 1/100 s
  }
  if (o.stopFull && o.buf.length >= o.size) o.en = false;
}
function encRec(x) {                                      // BACnetLogRecord
  const d = new Date(x.ts), p = [E.open(0), E.date(d), E.time(d), E.close(0), E.open(1)];
  if (x.k === 'real') p.push(E.real(x.v, 2)); else if (x.k === 'enum') p.push(E.enum(x.v, 3)); else if (x.k === 'uint') p.push(E.uint(x.v, 4)); else if (x.k === 'status') p.push(E.bits(x.v, 0));
  p.push(E.close(1)); if (x.sf) p.push(E.bits(x.sf, 2));
  return Buffer.concat(p);
}
function tlProp(dev, o, pid) {
  switch (pid) {
    case 75: return { b: E.objId(20, o.i) }; case 77: return { b: E.str(o.name) }; case 79: return { b: E.enum(20) }; case 28: return { b: E.str(o.desc || '') };
    case 133: return { b: E.bool(!!o.en) }; case 144: return { b: E.bool(!!o.stopFull) }; case 126: return { b: E.uint(o.size) };
    case 141: return { b: E.uint(o.buf.length) }; case 145: return { b: E.uint(o.total) }; case 197: return { b: E.enum(TLTYPE.indexOf(o.ltype)) };
    case 111: return { b: E.bits([false, false, false, false]) }; case 36: return { b: E.enum(0) };
    case 142: return { b: dtEnc(o.start) }; case 143: return { b: dtEnc(o.stop) }; case 134: return { b: E.uint(o.intv) };
    case 132: { const s = o.src ? o.src.split(':') : null; return { b: encRef(s ? { type: OT[s[0]], inst: Number(s[1]) } : { type: 0, inst: 4194303 }) }; }
    case 137: return { b: E.uint(o.thr) }; case 140: return { b: E.uint(o.rsn) }; case 173: return { b: E.uint(o.lastN) };
    case 17: return { b: E.uint(o.ncls) }; case 35: return { b: E.bits(o.evEn) }; case 72: return { b: E.enum(o.notify) };
    case 0: return { b: E.bits([true, true, true]) }; case 130: return { a: o.ts.map(tsChoice) };
    case 131: throw new B.Err('error', 2, 27);            // Log_Buffer is only readable through ReadRange
  }
  throw new B.Err('error', 2, 32);
}
function doReadRange(dev, c, a) {
  const r = new B.Reader(a.data);
  const oid = ctxOid(0, r), pid = ctxUint(1, r), idx = optCtxUint(2, r);
  const o = findObj(dev, oid); if (!o) throw new B.Err('error', 1, 31);
  if (!isLog(o.t) || pid !== 131) { if (!(isLog(o.t) && pid !== 131)) getProp(dev, o, pid); throw new B.Err('error', 2, 22); }   // unknown property, or not a list
  const enc = o.t === 'TL' ? encRec : encRecM;
  if (idx !== undefined) throw new B.Err('error', 2, 50);
  let rg = null;
  if (!r.eof()) {
    const x = r.tag(); if (!(x.ctx && x.open)) throw new B.Err('reject', 4);
    if (x.num === 3 || x.num === 6) { const ref = r.app(), cnt = r.app(); if (ref.t !== 'unsigned' || cnt.t !== 'signed') throw new B.Err('reject', 4); rg = { kind: x.num === 3 ? 'pos' : 'seq', ref: ref.v, cnt: cnt.v }; }
    else if (x.num === 7) { const d = r.app(), tm = r.app(), cnt = r.app(); if (cnt.t !== 'signed') throw new B.Err('reject', 4); rg = { kind: 'time', ref: dtDec(d, tm), cnt: cnt.v }; }
    else throw new B.Err('reject', 4);
    const cl = r.tag(); if (!(cl.ctx && cl.close && cl.num === x.num)) throw new B.Err('reject', 4);
  }
  const n = o.buf.length, firstSeq = o.total - n + 1; let s = 0, e = n - 1, back = false;
  if (rg) {
    const cnt = rg.cnt;
    if (rg.kind === 'time') {
      const ref = rg.ref === null ? 0 : rg.ref;
      if (cnt >= 0) { s = o.buf.findIndex(x => x.ts > ref); if (s < 0) s = n; e = Math.min(n - 1, s + cnt - 1); }
      else { let l = -1; o.buf.forEach((x, i) => { if (x.ts < ref) l = i; }); e = l; s = Math.max(0, e + cnt + 1); back = true; }
    } else {
      const p = rg.kind === 'pos' ? rg.ref - 1 : rg.ref - firstSeq;
      if (cnt >= 0) { s = Math.max(0, p); e = Math.min(n - 1, p + cnt - 1); } else { e = Math.min(n - 1, p); s = Math.max(0, e + cnt + 1); back = true; }
    }
  }
  const budget = Math.min(a.maxApdu || 1476, 1476) - 40, items = []; let used = 0;
  if (!back) { for (let i = s; i <= e; i++) { const b = enc(o.buf[i]); if (used + b.length > budget) { e = i - 1; break; } items.push(b); used += b.length; } }
  else { for (let i = e; i >= s; i--) { const b = enc(o.buf[i]); if (used + b.length > budget) { s = i + 1; break; } items.unshift(b); used += b.length; } }
  const has = items.length > 0, more = back ? s > 0 : e < n - 1;
  const data = [E.objId(oid.type, oid.inst, 0), E.enum(131, 1), E.bits([has && s === 0, has && e === n - 1, more], 3), E.uint(items.length, 4), E.open(5), ...items, E.close(5)];
  if (has) data.push(E.uint(firstSeq + s, 6));
  return { apdu: B.apdu.complexAck(a.invoke, 26, Buffer.concat(data)), info: key(o) + ' Log_Buffer' + (rg ? ' ' + rg.kind + ' ref=' + (rg.kind === 'time' ? new Date(rg.ref || 0).toISOString().slice(11, 19) : rg.ref) + ' count=' + rg.cnt : '') + ' -> ' + items.length + ' of ' + n };
}

// ---- schedule
const encTV = v => v.t === 'real' ? E.real(v.v) : v.t === 'enumerated' ? E.enum(v.v) : v.t === 'unsigned' ? E.uint(v.v) : v.t === 'signed' ? E.int(v.v) : v.t === 'boolean' ? E.bool(v.v) : E.null();
function normTV(v) {                                      // decoded application value -> stored schedule value
  if (!v) throw new B.Err('error', 2, 9);
  if (v.t === 'null') return { t: 'null' };
  if (['real', 'enumerated', 'unsigned', 'signed', 'boolean'].includes(v.t)) return { t: v.t, v: v.v };
  if (v.t === 'double') return { t: 'real', v: v.v };
  throw new B.Err('error', 2, 9);
}
function mkSCH(i) {
  const wk = [[], [], [], [], [], [], []];
  for (let d = 0; d < 5; d++) wk[d] = [{ tm: [7, 0, 0, 0], v: { t: 'enumerated', v: 1 } }, { tm: [18, 0, 0, 0], v: { t: 'enumerated', v: 0 } }];
  return { t: 'SCH', i, name: 'Schedule_' + i, desc: 'Weekly schedule', oos: false, dflt: { t: 'enumerated', v: 0 }, wp: 15, eff: null, refs: [], wk, ex: [], value: 0 };
}
const encDay = day => Buffer.concat([E.open(0), ...day.flatMap(e => [E.timeRaw(e.tm), encTV(e.v)]), E.close(0)]);
function schProp(dev, o, pid) {
  switch (pid) {
    case 75: return { b: E.objId(17, o.i) }; case 77: return { b: E.str(o.name) }; case 79: return { b: E.enum(17) }; case 28: return { b: E.str(o.desc || '') };
    case 85: return { b: encTV(o._pv || o.dflt) };
    case 32: return { b: Buffer.concat(o.eff ? [E.dateRaw(o.eff.from), E.dateRaw(o.eff.to)] : [E.dateRaw(WILD4), E.dateRaw(WILD4)]) };
    case 123: return { a: o.wk.map(encDay) };
    case 38: return { a: (o.ex || []).map(encSE) };
    case 174: return { b: encTV(o.dflt) }; case 54: return { b: Buffer.concat(o.refs.map(encRef)) }; case 88: return { b: E.uint(o.wp) };
    case 111: return { b: E.bits([false, false, false, !!o.oos]) }; case 103: return { b: E.enum(0) }; case 81: return { b: E.bool(!!o.oos) };
  }
  throw new B.Err('error', 2, 32);
}
const dnum = (a, hi) => { const y = a[0] === 255 ? (hi ? 9999 : 0) : a[0] + 1900, m = a[1] > 12 ? (hi ? 12 : 1) : a[1], d = a[2] > 31 ? (hi ? 31 : 1) : a[2]; return y * 10000 + m * 100 + d; };
const tmSecs = tm => tm[0] * 3600 + (tm[1] === 255 ? 0 : tm[1]) * 60 + (tm[2] === 255 ? 0 : tm[2]);
function lastTV(list, secs) {                              // the time/value entry in force at secs (latest time at or before it), or null
  let pv = null, best = -1;
  for (const e of list || []) { if (e.tm[0] === 255) continue; const ts = tmSecs(e.tm); if (ts <= secs && ts >= best) { best = ts; pv = e.v; } }
  return pv;
}
function exMatch(dev, e, now) {                            // does this BACnetSpecialEvent's period include today?
  if (e.cal !== undefined) { const c = dev && dev._idx['CAL:' + e.cal]; return !!c && (c.entries || []).some(x => calMatch(x, now)); }
  return calMatch(e.per, now);
}
// Present value per 135 clause 12.24.4: the highest-priority (lowest number) exception that applies today and has a non-NULL value
// in force wins (equal priority: the earlier array element); a NULL relinquishes to lower priorities, then the weekly schedule, then the default.
function schEval(dev, o, now) {
  if (o.eff) { const n = now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate(); if (n < dnum(o.eff.from, false) || n > dnum(o.eff.to, true)) return { pv: o.dflt, src: 'default (outside the effective period)' }; }
  const secs = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  let win = null;
  (o.ex || []).forEach((e, i) => {
    if (!exMatch(dev, e, now)) return;
    const v = lastTV(e.tv, secs); if (!v || v.t === 'null') return;
    if (!win || e.prio < win.prio) win = { prio: e.prio, v, i };
  });
  if (win) return { pv: win.v, src: 'exception ' + (win.i + 1) + ' (priority ' + win.prio + ')' };
  const pv = lastTV(o.wk[(now.getDay() + 6) % 7], secs);
  return pv && pv.t !== 'null' ? { pv, src: 'weekly schedule' } : { pv: o.dflt, src: 'default' };
}
function schApply(dev, o, pv) {                           // write the present value to every referenced property of this device at Priority_For_Writing
  for (const ref of o.refs) {
    if ((ref.dev !== undefined && ref.dev !== dev.inst) || (ref.pid || 85) !== 85) continue;
    const t = OTN[ref.type] && dev._idx[OTN[ref.type] + ':' + ref.inst]; if (!t || t.t === 'NC' || t.t === 'TL' || t.t === 'SCH') continue;
    let val; const n = Number(pv.v);
    if (pv.t === 'null') val = null; else if (isAn(t.t)) val = n; else if (isBin(t.t)) val = n ? 1 : 0; else val = Math.min(t.states || 1, Math.max(1, Math.round(n)));
    if (t.pa) t.pa[o.wp - 1] = val;
    else if (val !== null && (!isInput(t.t) || t.oos)) { t.value = val; if (t.sim && t.sim.mode !== 'follow') t.sim = { mode: 'static' }; }
    else continue;
    afterChange(dev, t);
  }
}
function schTick(dev, o, nowMs) {
  if (o.oos) return;
  const r = schEval(dev, o, new Date(nowMs)), pv = r.pv, sig = JSON.stringify(pv); o._src = r.src;
  if (sig !== o._sig || o._force) { o._sig = sig; o._force = false; o._pv = pv; o.value = pv.t === 'null' ? 0 : Number(pv.v); schApply(dev, o, pv); }
}
function parseRefs(r) {                                   // list of BACnetDeviceObjectPropertyReference up to the closing [3]
  const refs = [];
  for (; ;) {
    const p = r.peekTag(); if (!p) throw new B.Err('reject', 4);
    if (p.ctx && p.close && p.num === 3) { r.tag(); return refs; }
    const oid = ctxOid(0, r), pid = ctxUint(1, r), idx = optCtxUint(2, r), ref = { type: oid.type, inst: oid.inst, pid };
    if (idx !== undefined) ref.idx = idx;
    const q = r.peekTag(); if (q && q.ctx && !q.open && !q.close && q.num === 3) { r.tag(); ref.dev = r.objid(q).inst; }
    refs.push(ref);
  }
}
function parseWeekly(r) {                                 // list of BACnetDailySchedule up to the closing [3]
  const days = [];
  for (; ;) {
    const p = r.peekTag(); if (!p) throw new B.Err('reject', 4);
    if (p.ctx && p.close && p.num === 3) { r.tag(); return days; }
    const op = r.tag(); if (!(op.ctx && op.open && op.num === 0)) throw new B.Err('reject', 4);
    const day = [];
    for (; ;) {
      const q = r.peekTag(); if (!q) throw new B.Err('reject', 4);
      if (q.ctx && q.close && q.num === 0) { r.tag(); break; }
      const tm = r.app(), v = r.app(); if (tm.t !== 'time') throw new B.Err('error', 2, 9);
      day.push({ tm: [...tm.v], v: normTV(v) });
    }
    days.push(day);
  }
}
// BACnetSpecialEvent ::= SEQUENCE { period CHOICE { calendarEntry [0] BACnetCalendarEntry, calendarReference [1] ObjectId },
//   listOfTimeValues [2] SEQUENCE OF BACnetTimeValue, eventPriority [3] Unsigned (1..16) }
// stored as { per: calendar entry } or { cal: calendar instance }, plus tv: [{tm, v}] and prio
function encSE(e) {
  const per = e.cal !== undefined ? E.objId(6, e.cal, 1) : Buffer.concat([E.open(0), encCal(e.per), E.close(0)]);
  return Buffer.concat([per, E.open(2), ...e.tv.flatMap(x => [E.timeRaw(x.tm), encTV(x.v)]), E.close(2), E.uint(e.prio, 3)]);
}
function parseExceptions(r) {                             // list of BACnetSpecialEvent up to the closing [3]
  const out = [];
  for (; ;) {
    const p = r.peekTag(); if (!p) throw new B.Err('reject', 4);
    if (p.ctx && p.close && p.num === 3) { r.tag(); return out; }
    const e = {}, t = r.tag();
    if (t.ctx && t.open && t.num === 0) {
      e.per = calEntry(r, r.tag());
      const cl = r.tag(); if (!(cl.ctx && cl.close && cl.num === 0)) throw new B.Err('reject', 4);
    } else if (t.ctx && !t.open && !t.close && t.num === 1) {
      const x = r.objid(t); if (x.type !== 6) throw new B.Err('error', 2, 37); e.cal = x.inst;
    } else throw new B.Err('reject', 4);
    const op = r.tag(); if (!(op.ctx && op.open && op.num === 2)) throw new B.Err('reject', 4);
    e.tv = [];
    for (; ;) {
      const q = r.peekTag(); if (!q) throw new B.Err('reject', 4);
      if (q.ctx && q.close && q.num === 2) { r.tag(); break; }
      const tm = r.app(), v = r.app(); if (tm.t !== 'time') throw new B.Err('error', 2, 9);
      e.tv.push({ tm: [...tm.v], v: normTV(v) });
    }
    e.prio = ctxUint(3, r); if (e.prio < 1 || e.prio > 16) throw new B.Err('error', 2, 37);
    e.tv = sortDay(e.tv); out.push(e);
  }
}
const sortDay = day => day.slice().sort((x, y) => (x.tm[0] * 3600 + x.tm[1] * 60 + x.tm[2]) - (y.tm[0] * 3600 + y.tm[1] * 60 + y.tm[2]));
function tlSchWrite(dev, o, pid, idx, vals, sp) {         // WriteProperty on TL / SCH objects
  const bad = c => new B.Err('error', 2, c), v = vals[0];
  const need = (t) => { if (!v || v.t !== t) throw bad(9); return v.v; };
  if (pid === 28) { o.desc = need('string'); return; }
  if (o.t === 'TL') {
    switch (pid) {
      case 133: tlSetEnable(o, need('boolean')); return;
      case 144: o.stopFull = need('boolean'); return;
      case 134: o.intv = need('unsigned'); return;
      case 126: { const n = need('unsigned'); if (n < 1 || n > 5000) throw bad(37); o.size = n; while (o.buf.length > n) o.buf.shift(); return; }
      case 141: if (need('unsigned') !== 0) throw bad(37); tlClear(o); return;
      case 137: { const n = need('unsigned'); if (n > 65535) throw bad(37); o.thr = n; return; }
      case 17: { const n = need('unsigned'); if (n > 4194303) throw bad(37); o.ncls = n; return; }
      case 35: o.evEn = bitsOf(v, 3); return;
      case 72: { const n = need('enumerated'); if (n > 1) throw bad(37); o.notify = n; return; }
      case 197: { const n = need('enumerated'); if (n > 2) throw bad(37); o.ltype = TLTYPE[n]; o._lp = undefined; o._next = undefined; return; }
      case 142: case 143: { if (vals.length !== 2) throw bad(37); o[pid === 142 ? 'start' : 'stop'] = dtDec(vals[0], vals[1]); return; }
    }
    throw bad(40);
  }
  switch (pid) {
    case 81: o.oos = need('boolean'); o._force = !o.oos; return;
    case 85: if (!o.oos) throw bad(40); o._pv = normTV(v); o.value = Number(o._pv.v) || 0; return;
    case 174: o.dflt = normTV(v); o._force = true; return;
    case 88: { const n = need('unsigned'); if (n < 1 || n > 16) throw bad(37); o.wp = n; o._force = true; return; }
    case 32: {
      if (vals.length !== 2 || vals[0].t !== 'date' || vals[1].t !== 'date') throw bad(9);
      const f = [...vals[0].v], t = [...vals[1].v], all = x => x.every(b => b === 255);
      o.eff = all(f) && all(t) ? null : { from: f, to: t }; o._force = true; return;
    }
    case 123: {
      if (idx === undefined) { if (sp.length !== 7) throw bad(37); o.wk = sp.map(sortDay); }
      else { if (idx < 1 || idx > 7) throw bad(idx === 0 ? 40 : 42); if (sp.length !== 1) throw bad(37); o.wk[idx - 1] = sortDay(sp[0]); }
      o._force = true; return;
    }
    case 54: o.refs = sp; o._force = true; return;
    case 38: {
      const ex = o.ex || (o.ex = []);
      if (idx === undefined) o.ex = sp;
      else if (idx === 0) { const n = need('unsigned'); if (n > 255) throw bad(37); while (ex.length > n) ex.pop(); while (ex.length < n) ex.push({ per: { k: 'date', d: [255, 255, 255, 255] }, tv: [], prio: 16 }); }
      else { if (idx > ex.length) throw bad(42); if (sp.length !== 1) throw bad(37); ex[idx - 1] = sp[0]; }
      o._force = true; return;
    }
  }
  throw bad(40);
}

// ------------------------------------------------------------- BBMD / foreign devices
const findFd = a => S.fdt.find(e => e.ip === a.ip && e.port === a.port);
const ipBytes = (ip, port) => Buffer.from([...ip.split('.').map(Number), port >> 8, port & 255]);
function fwdToFds(npdu, orig, exclude) {
  for (const e of S.fdt) {
    if (exclude && e.ip === exclude.ip && e.port === exclude.port) continue;
    sendRaw(MASTER, B.bvlc(0x04, Buffer.concat([ipBytes(orig.ip, orig.port), npdu])), e.ip, e.port, 'Forwarded-NPDU', 'to foreign device, origin ' + orig.ip + ':' + orig.port);
  }
}
function bvlcMgmt(msg, f) {
  const b = msg.payload, from = { ip: msg.ip, port: msg.port }, now = Date.now(), who = from.ip + ':' + from.port;
  const result = (code, info) => sendRaw(MASTER, B.bvlcResult(code), from.ip, from.port, 'BVLC-Result', '0x' + code.toString(16).padStart(4, '0') + ' ' + info);
  switch (f.fn) {
    case 0x05: {                                             // Register-Foreign-Device
      if (!S.fd.enabled || b.length < 6) return result(0x0030, 'registration refused (' + who + ')');
      const ttl = b.readUInt16BE(4); let e = findFd(from);
      if (!e) { if (S.fdt.length >= S.fd.max) return result(0x0030, 'foreign device table full'); e = { ip: from.ip, port: from.port }; S.fdt.push(e); }
      e.ttl = ttl; e.expires = now + (ttl + 30) * 1000;       // 30 s grace per Annex J
      log('RX', 'Register-Foreign-Device', who, 'local:' + MASTER, 'ttl=' + ttl + 's');
      result(0x0000, 'registered ' + who);
      return irtn({ ip: from.ip, port: from.port });          // announce the router to the new foreign device
    }
    case 0x06: {                                             // Read-Foreign-Device-Table
      log('RX', 'Read-FDT', who, 'local:' + MASTER, S.fdt.length + ' entries');
      const body = Buffer.concat(S.fdt.map(e => { const r = Buffer.alloc(4); r.writeUInt16BE(e.ttl); r.writeUInt16BE(Math.min(65535, Math.max(0, Math.ceil((e.expires - now) / 1000))), 2); return Buffer.concat([ipBytes(e.ip, e.port), r]); }));
      return sendRaw(MASTER, B.bvlc(0x07, body), from.ip, from.port, 'Read-FDT-Ack', S.fdt.length + ' entries');
    }
    case 0x08: {                                             // Delete-Foreign-Device-Table-Entry
      if (b.length < 10) return;
      const ip = `${b[4]}.${b[5]}.${b[6]}.${b[7]}`, port = b.readUInt16BE(8), n = S.fdt.length;
      S.fdt = S.fdt.filter(e => !(e.ip === ip && e.port === port));
      log('RX', 'Delete-FDT-Entry', who, 'local:' + MASTER, ip + ':' + port);
      return result(S.fdt.length < n ? 0x0000 : 0x0050, 'delete ' + ip + ':' + port);
    }
  }
}

// I-Am-Router-To-Network (network message 0x01): advertises the virtual network reachable through this router
function irtn(c) {
  tx('bbmd:' + PORT, B.frame(Buffer.from([S.cfg.network >> 8, S.cfg.network & 255]), { netMsg: 0x01 }), c.ip, c.port, 'I-Am-Router-To-Network', 'network ' + S.cfg.network);
}
function announceRouter() {
  tx('bbmd:' + PORT, B.frame(Buffer.from([S.cfg.network >> 8, S.cfg.network & 255]), { bcast: true, netMsg: 0x01 }), '255.255.255.255', PORT, 'I-Am-Router-To-Network', 'network ' + S.cfg.network + ' (broadcast)');
}

// ------------------------------------------------------------- UDP receive: BVLC -> router -> virtual device
function rx(msg) {
  S.stats.rx++;
  const sc = msg.ip === 'SC';                                // BACnet/SC: payload is a bare NPDU from node msg.port (VMAC hex), msg.bcast for SC broadcasts
  const f = B.parseFrame(sc ? B.bvlc(msg.bcast ? 0x0B : 0x0A, msg.payload) : msg.payload);
  if (!f) return;
  const from = { ip: msg.ip, port: msg.port }, net = S.cfg.network;
  if (!sc) {
    if (f.fn === 0x05 || f.fn === 0x06 || f.fn === 0x08) return bvlcMgmt(msg, f);
    if (f.fn === 0x09 && !findFd(from)) { sendRaw(PORT, B.bvlcResult(0x0060), from.ip, from.port, 'BVLC-Result', 'Distribute-Broadcast NAK: ' + from.ip + ':' + from.port + ' not registered'); return; }
    if (f.npduRaw) {                                         // BBMD behaviour: relay broadcasts to the foreign devices
      if (f.fn === 0x0B) fwdToFds(f.npduRaw, from, null);
      if (f.fn === 0x09) fwdToFds(f.npduRaw, from, from);
    }
  }
  if (f.snet === net) return;                                // claims to come from our own virtual network (e.g. our own broadcast looped back)
  const src = f.orig || from;
  const c = { ip: src.ip, port: src.port, snet: f.snet, sadr: f.sadr, bcast: f.bcast, fd: !!findFd(src) };
  if (f.fn === 0x09) { c.fd = true; c.bcast = true; }        // answer the foreign device directly (unicast)
  if (f.netmsg) {                                            // network-layer messages: only Who-Is-Router-To-Network is answered
    if (f.nmType === 0x00 && (f.nmData.length < 2 || f.nmData.readUInt16BE(0) === net)) { log('RX', 'Who-Is-Router-To-Network', c.ip + ':' + c.port, 'bbmd:' + PORT, f.nmData.length < 2 ? 'any' : 'network ' + net); irtn(c); }
    return;
  }
  if (!f.apdu || !f.apdu.length) return;
  let dst = 'local';                                         // where the sender addressed the message
  if (f.dnet !== undefined) {
    if (f.hop === 0) return;
    if (f.dnet === 0xFFFF) dst = 'global';
    else if (f.dnet === net) dst = f.dadr.length === 0 ? 'vbcast' : 'vdev';
    else return;                                             // some other network: not routable through us
  }
  const dev = dst === 'vdev' && f.dadr.length === 1 ? S.devices.find(d => d.mac === f.dadr[0]) : null;
  const a = B.parseApdu(f.apdu);
  switch (a.type) {
    case 0: confirmed(c, a, dev); break;                     // confirmed requests must be addressed to DNET + device MAC
    case 1: if (a.svc === 0) learnIAm(c, a); else if (a.svc === 8) { if (dst === 'vdev') { if (dev) whoIs(c, a, dev); } else if (dst !== 'local' || c.fd || S.cfg.localWhoIs) whoIs(c, a); } break;
    case 2: case 5: case 6: case 7: ackIn(c, a); break;
  }
}

// ------------------------------------------------------------- more object types
// Calendar (6), Event Enrollment (9), Loop (12), Life Safety Point (21), Life Safety Zone (22), Accumulator (23), Access Door (30), Access Point (33).
// Every type has a defaults function (XD); xoInit() fills in whatever a state file or an EDE import leaves out, so older files keep loading.
const XN = { CAL: 'Calendar', EE: 'EventEnrollment', LP: 'Loop', LSP: 'LifeSafetyPoint', LSZ: 'LifeSafetyZone', ACC: 'Accumulator', AD: 'AccessDoor', AP: 'AccessPoint',
  BSV: 'BitStringValue', CSV: 'CharacterStringValue', DPV: 'DatePatternValue', DV: 'DateValue', DTPV: 'DateTimePatternValue', DTV: 'DateTimeValue', IV: 'IntegerValue', LAV: 'LargeAnalogValue',
  OSV: 'OctetStringValue', PIV: 'PositiveIntegerValue', TPV: 'TimePatternValue', TV: 'TimeValue', SV: 'StructuredView', NP: 'NetworkPort',
  SG: 'Staging', TMR: 'Timer', AVG: 'Averaging', PC: 'PulseConverter', LC: 'LoadControl', CMD: 'Command', PRG: 'Program', GRP: 'Group', GG: 'GlobalGroup' };
const XO = { CAL: 1, EE: 1, LP: 1, LSP: 1, LSZ: 1, ACC: 1, AD: 1, AP: 1, BSV: 1, CSV: 1, DPV: 1, DV: 1, DTPV: 1, DTV: 1, IV: 1, LAV: 1, OSV: 1, PIV: 1, TPV: 1, TV: 1, SV: 1, NP: 1, SG: 1, TMR: 1, AVG: 1, PC: 1, LC: 1, CMD: 1, PRG: 1, GRP: 1, GG: 1 };
const noEv = () => ({ state: 0, ack: [true, true, true], ts: [null, null, null], pend: null });
// CHANGE_OF_LIFE_SAFETY intrinsic reporting of life safety points and zones (off until event-enable is set); values are BACnetLifeSafetyState numbers
const lsEv = () => ({ alarmValues: [], lsAlarmValues: [], faultValues: [], evEn: [false, false, false], notify: 0, td: 0, ncls: 1, ev: noEv(), alarm: false });
const isLS = o => o.t === 'LSP' || o.t === 'LSZ';
const XD = {
  CAL: () => ({ desc: 'Calendar', entries: [], value: false, oos: false, fault: false }),
  EE: () => ({ desc: 'Event enrollment', etype: 5, notify: 0, ncls: 1, ref: 'AI:1', hi: 100, lo: 0, db: 1, limEn: [true, true], av: 1, td: 0, evEn: [false, false, false], ev: noEv(), value: 0, oos: false, fault: false, alarm: false }),
  LP: () => ({ desc: 'PID loop', value: 0, units: 98, cv: 'AI:1', mv: 'AO:1', spRef: '', sp: 21, action: 1, kp: 2, ki: 0.05, kd: 0, bias: 0, maxOut: 100, minOut: 0, prio: 15, covInc: 1, intv: 1000, oos: false, fault: false }),
  LSP: () => ({ desc: 'Life safety point', value: 0, tracking: 0, mode: 1, accepted: [0, 1, 2], silenced: 0, opExp: 0, maint: 0, oos: false, fault: false, ...lsEv() }),
  LSZ: () => ({ desc: 'Life safety zone', value: 0, tracking: 0, mode: 1, accepted: [0, 1, 2], silenced: 0, opExp: 0, members: [], oos: false, fault: false, ...lsEv() }),
  ACC: () => ({ desc: 'Pulse accumulator', value: 0, units: 95, max: 65535, scale: { k: 'float', v: 1 }, rate: 0, lim: 60, vbc: 0, vset: 0, oos: false, fault: false }),
  AD: () => ({ desc: 'Access door', pa: Array(16).fill(null), rd: 0, doorStatus: 0, lockStatus: 0, secured: 0, lockFault: false, pulse: 30, ext: 100, delay: 0, tooLong: 300, members: [], oos: false, fault: false }),
  AP: () => ({ desc: 'Access point', authStatus: 1, policy: 0, nPolicies: 1, authMode: 0, evt: 0, tag: 0, evtTime: null, cred: '', doors: [], prio: 15, oos: false, fault: false }),
  SV: () => ({ desc: 'Structured view', nodeType: 8, nodeSubtype: '', subs: [], annots: [] }),
  NP: () => ({ desc: 'Network port', ntype: 'virtual', netnum: null, ip: '0.0.0.0', mask: '255.255.255.0', gw: '0.0.0.0', dns: [], udp: 47808, ipMode: 0, mac: '', maxMaster: 127, maxInfo: 1, speed: 0, oos: false, fault: false })
};
const VK_DESC = { BSV: 'Bit string value', CSV: 'Text value', DPV: 'Date pattern value', DV: 'Date value', DTPV: 'Date-time pattern value', DTV: 'Date-time value', IV: 'Integer value', LAV: 'Large analog value', OSV: 'Octet string value', PIV: 'Positive integer value', TPV: 'Time pattern value', TV: 'Time value' };
for (const t of Object.keys(VK_DESC))
  XD[t] = () => Object.assign({ desc: VK_DESC[t], pa: Array(16).fill(null), rd: vDefault(t), oos: false, fault: false }, numV(t) ? { units: 95, covInc: t === 'LAV' ? 1 : 1 } : {}, t === 'BSV' ? { bitText: [] } : {});
function xoInit(o) {
  const d = XD[o.t](); for (const k of Object.keys(d)) if (o[k] === undefined) o[k] = d[k];
  if (o.pvText !== undefined) { try { o.rd = vParse(o, o.pvText); } catch (e) { /* EDE default not understood: keep the built-in one */ } delete o.pvText; }
  if (o.name === undefined) o.name = XN[o.t] + '_' + o.i;
  if (o.t === 'CAL') xoTick(null, o, Date.now(), 0);
}
const mkXO = (t, i) => { const o = { t, i }; xoInit(o); return o; };
const evTypeOf = o => isLS(o) ? 8 : isOOR(o) ? 5 : 1;                         // CHANGE_OF_LIFE_SAFETY, OUT_OF_RANGE or CHANGE_OF_STATE
const isOOR = o => o.t === 'AI' || (o.t === 'EE' && o.etype === 5);         // out-of-range (limits) rather than change-of-state detection
const refOf = s => { const m = /^([A-Z]+):(\d+)$/.exec(String(s || '')); return m && OT[m[1]] !== undefined ? { type: OT[m[1]], inst: Number(m[2]) } : null; };
const encObjRef = (s, c) => { const r = refOf(s); return r ? E.objId(r.type, r.inst, c) : E.objId(0, 4194303, c); };   // BACnetDeviceObjectReference with only the object identifier [1]

// ---- calendar entries: {k:'date', d:[y-1900,m,d,dow]} | {k:'range', from:[4], to:[4]} | {k:'wnd', m, w, d}
const WILD = 255;
function dateMatch(p, d) {                                   // BACnetDate pattern (0xFF = any, month 13/14 = odd/even, day 32 = last, 33/34 = odd/even)
  const y = d.getFullYear() - 1900, m = d.getMonth() + 1, day = d.getDate(), dow = d.getDay() || 7, last = new Date(d.getFullYear(), m, 0).getDate();
  const ok = (v, x, odd, even, lastv) => v === WILD || v === x || (odd && v === odd && x % 2 === 1) || (even && v === even && x % 2 === 0) || (lastv && v === lastv && x === last);
  return (p[0] === WILD || p[0] === y) && ok(p[1], m, 13, 14) && ok(p[2], day, 33, 34, 32) && (p[3] === WILD || p[3] === dow);
}
function calMatch(e, d) {
  if (e.k === 'date') return dateMatch(e.d, d);
  if (e.k === 'range') {
    const key3 = (a, dflt) => (a[0] === WILD ? dflt[0] : a[0]) * 10000 + (a[1] === WILD || a[1] > 12 ? dflt[1] : a[1]) * 100 + (a[2] === WILD || a[2] > 31 ? dflt[2] : a[2]);
    const x = (d.getFullYear() - 1900) * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
    return x >= key3(e.from, [0, 1, 1]) && x <= key3(e.to, [255, 12, 31]);
  }
  const m = d.getMonth() + 1, day = d.getDate(), dow = d.getDay() || 7, last = new Date(d.getFullYear(), m, 0).getDate();
  if (!(e.m === WILD || e.m === m || (e.m === 13 && m % 2 === 1) || (e.m === 14 && m % 2 === 0))) return false;
  if (!(e.d === WILD || e.d === dow)) return false;
  if (e.w === WILD) return true;
  return e.w === 6 ? day > last - 7 : Math.ceil(day / 7) === e.w;
}
function encCal(e) {
  if (e.k === 'date') return E.dateRaw(e.d, 0);
  if (e.k === 'range') return Buffer.concat([E.open(1), E.dateRaw(e.from), E.dateRaw(e.to), E.close(1)]);
  return E.octets(Buffer.from([e.m, e.w, e.d]), 2);
}
function calEntry(r, t) {                                    // one BACnetCalendarEntry whose tag t has been read
  if (t.ctx && !t.open && t.num === 0 && t.len === 4) return { k: 'date', d: [...r.raw(4)] };
  if (t.ctx && t.open && t.num === 1) {
    const a = r.app(), b = r.app(), cl = r.tag();
    if (a.t !== 'date' || b.t !== 'date' || !(cl.close && cl.num === 1)) throw new B.Err('error', 2, 9);
    return { k: 'range', from: [...a.v], to: [...b.v] };
  }
  if (t.ctx && !t.open && t.num === 2 && t.len === 3) { const x = r.raw(3); return { k: 'wnd', m: x[0], w: x[1], d: x[2] }; }
  throw new B.Err('error', 2, 9);
}
function parseCal(r) {                                       // list of BACnetCalendarEntry up to the closing [3]
  const out = [];
  for (; ;) {
    const p = r.peekTag(); if (!p) throw new B.Err('reject', 4);
    if (p.ctx && p.close && p.num === 3) { r.tag(); return out; }
    out.push(calEntry(r, r.tag()));
  }
}
const pad2 = n => String(n).padStart(2, '0');
function dateParts(s) {                                      // 'YYYY-MM-DD' with '*' for any part -> BACnetDate bytes
  const m = /^(\*|\d{4})-(\*|\d{1,2})-(\*|\d{1,2})$/.exec(String(s).trim()); if (!m) throw new Error('bad date "' + s + '": use YYYY-MM-DD, with * for any part (for example *-12-25)');
  const y = m[1] === '*' ? WILD : Number(m[1]) - 1900, mo = m[2] === '*' ? WILD : Number(m[2]), d = m[3] === '*' ? WILD : Number(m[3]);
  if ((mo !== WILD && (mo < 1 || mo > 12)) || (d !== WILD && (d < 1 || d > 31))) throw new Error('bad date "' + s + '"');
  const dow = y === WILD || mo === WILD || d === WILD ? WILD : (new Date(y + 1900, mo - 1, d).getDay() || 7);
  return [y, mo, d, dow];
}
const dateText = a => (a[0] === WILD ? '*' : a[0] + 1900) + '-' + (a[1] === WILD ? '*' : pad2(a[1])) + '-' + (a[2] === WILD ? '*' : pad2(a[2]));
const ANY = v => v === WILD ? 'any' : v;
function calJson(o) {
  return o.entries.map(e => e.k === 'date' ? { date: dateText(e.d) } : e.k === 'range' ? { from: dateText(e.from), to: dateText(e.to) } : { month: e.m === WILD ? 'any' : e.m === 13 ? 'odd' : e.m === 14 ? 'even' : e.m, week: ANY(e.w), weekday: ANY(e.d) });
}
function calParse(list) {
  if (!Array.isArray(list)) throw new Error('dateList must be an array');
  const anyN = (v, lo, hi, what, extra) => { if (v === undefined || v === 'any' || v === '*') return WILD; if (extra && extra[v] !== undefined) return extra[v]; const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(what + ' must be ' + lo + '-' + hi + ' or "any"'); return n; };
  return list.map(x => {
    if (x.date !== undefined) return { k: 'date', d: dateParts(x.date) };
    if (x.from !== undefined || x.to !== undefined) return { k: 'range', from: dateParts(x.from === undefined ? '*-*-*' : x.from), to: dateParts(x.to === undefined ? '*-*-*' : x.to) };
    return { k: 'wnd', m: anyN(x.month, 1, 12, 'month', { odd: 13, even: 14 }), w: anyN(x.week, 1, 6, 'week'), d: anyN(x.weekday, 1, 7, 'weekday') };
  });
}

// ---- reading
const eeParams = o => o.etype === 5 ? Buffer.concat([E.open(5), E.uint(o.td, 0), E.real(o.lo, 1), E.real(o.hi, 2), E.real(o.db, 3), E.close(5)])
  : Buffer.concat([E.open(1), E.uint(o.td, 0), E.open(1), E.enum(o.av, 1), E.close(1), E.close(1)]);
const XREQ = {
  CAL: [[75, 77, 79, 85, 23], [28]],
  EE: [[75, 77, 79, 37, 72, 83, 78, 36, 35, 0, 17, 130, 111], [28, 103]],
  LP: [[75, 77, 79, 85, 111, 36, 81, 82, 60, 19, 21, 20, 109, 108, 2, 88, 22], [28, 103, 118, 93, 94, 49, 50, 26, 27, 14, 61, 68]],
  LSP: [[75, 77, 79, 85, 164, 111, 36, 81, 160, 175, 163, 161], [28, 103, 158, 113, 17, 7, 166, 39, 35, 0, 72, 130]],
  LSZ: [[75, 77, 79, 85, 164, 111, 36, 81, 160, 175, 163, 161, 165], [28, 103, 113, 17, 7, 166, 39, 35, 0, 72, 130]],
  ACC: [[75, 77, 79, 85, 111, 36, 81, 187, 117, 65], [28, 103, 182, 185, 186, 190, 191]],
  AD: [[75, 77, 79, 85, 111, 36, 81, 87, 104, 231, 233, 235, 228, 230, 227, 232, 229], [28, 103]],
  AP: [[75, 77, 79, 111, 36, 81, 260, 255, 289, 261, 247, 322, 250, 249, 246, 88], [28, 103]],
  SV: [[75, 77, 79, 208, 211], [28, 207, 210]],
  NP: [[75, 77, 79, 111, 103, 81, 427, 482, 425, 426, 416, 399, 420], []]
};
const xoEvState = o => (o.ev ? o.ev.state : 0);
function xoProp(dev, o, pid) {
  const T = o.t, bad = () => new B.Err('error', 2, 32);
  switch (pid) {
    case 75: return { b: E.objId(OT[T], o.i) }; case 77: return { b: E.str(o.name) }; case 79: return { b: E.enum(OT[T]) }; case 28: return { b: E.str(o.desc || '') };
    case 111: return { b: E.bits(flagsOf(o)) }; case 36: return { b: E.enum(xoEvState(o)) }; case 103: return { b: E.enum(o.fault ? 7 : isLS(o) && o.ev && o.ev.state === 1 ? 9 : 0) };   // 9 multi-state-fault (a fault value)
    case 81: if (T !== 'CAL' && T !== 'EE' && T !== 'SV' && T !== 'AVG' && T !== 'CMD' && T !== 'GRP') return { b: E.bool(!!o.oos) }; throw bad();
  }
  if (VK[T]) return valProp(o, pid);
  if (HV[T]) return hvProp(dev, o, pid);
  if (T === 'SV') return svProp(o, pid);
  if (T === 'NP') return npProp(dev, o, pid);
  switch (T) {
    case 'CAL':
      if (pid === 85) return { b: E.bool(!!o.value) };
      if (pid === 23) return { a: o.entries.map(encCal) };
      break;
    case 'EE':
      switch (pid) {
        case 37: return { b: E.enum(o.etype) }; case 72: return { b: E.enum(o.notify) }; case 83: return { b: eeParams(o) };
        case 78: { const r = refOf(o.ref) || { type: 0, inst: 4194303 }; return { b: encRef({ type: r.type, inst: r.inst, pid: 85 }) }; }
        case 35: return { b: E.bits(o.evEn) }; case 0: return { b: E.bits(o.ev.ack) }; case 17: return { b: E.uint(o.ncls) }; case 130: return { a: o.ev.ts.map(tsChoice) };
      }
      break;
    case 'LP': {
      const rf = s => { const r = refOf(s) || { type: 0, inst: 4194303 }; return encRef({ type: r.type, inst: r.inst, pid: 85 }); };
      switch (pid) {
        case 85: return { b: E.real(o.value) }; case 82: return { b: E.enum(o.units) }; case 60: return { b: rf(o.mv) }; case 19: return { b: rf(o.cv) };
        case 21: return { b: E.real(o._cvv === undefined ? 0 : o._cvv) };
        case 20: { const c = dev._idx[o.cv]; return { b: E.enum(c && c.units !== undefined ? c.units : 95) }; }
        case 109: return { b: o.spRef && refOf(o.spRef) ? Buffer.concat([E.open(0), rf(o.spRef), E.close(0)]) : Buffer.alloc(0) };
        case 108: return { b: E.real(o.sp) }; case 2: return { b: E.enum(o.action) }; case 88: return { b: E.uint(o.prio) }; case 22: return { b: E.real(o.covInc) };
        case 118: return { b: E.uint(Math.round(o.intv / 10)) }; case 93: return { b: E.real(o.kp) }; case 94: return { b: E.enum(95) };
        case 49: return { b: E.real(o.ki) }; case 50: return { b: E.enum(101) }; case 26: return { b: E.real(o.kd) }; case 27: return { b: E.enum(73) };
        case 14: return { b: E.real(o.bias) }; case 61: return { b: E.real(o.maxOut) }; case 68: return { b: E.real(o.minOut) };
      }
      break;
    }
    case 'LSP': case 'LSZ':
      switch (pid) {
        case 85: return { b: E.enum(o.value) }; case 164: return { b: E.enum(o.tracking) }; case 160: return { b: E.enum(o.mode) }; case 175: return { a: o.accepted.map(v => E.enum(v)) };
        case 163: return { b: E.enum(o.silenced) }; case 161: return { b: E.enum(o.opExp) };
        case 158: if (T === 'LSP') return { b: E.enum(o.maint) }; break;
        case 165: if (T === 'LSZ') return { a: o.members.map(s => encObjRef(s, 1)) }; break;
        case 7: return { a: o.alarmValues.map(v => E.enum(v)) }; case 166: return { a: o.lsAlarmValues.map(v => E.enum(v)) }; case 39: return { a: o.faultValues.map(v => E.enum(v)) };
        case 35: return { b: E.bits(o.evEn) }; case 0: return { b: E.bits(o.ev.ack) }; case 17: return { b: E.uint(o.ncls) }; case 72: return { b: E.enum(o.notify) };
        case 113: return { b: E.uint(o.td) }; case 130: return { a: o.ev.ts.map(tsChoice) };
      }
      break;
    case 'ACC':
      switch (pid) {
        case 85: return { b: E.uint(o.value) }; case 117: return { b: E.enum(o.units) }; case 65: return { b: E.uint(o.max) };
        case 187: return { b: o.scale.k === 'float' ? E.real(o.scale.v, 0) : E.int(o.scale.v, 1) };
        case 185: if (o.pre) return { b: Buffer.concat([E.uint(o.pre.m, 0), E.uint(o.pre.d, 1)]) }; break;
        case 186: return { b: E.uint(Math.round(o.rate * o.lim / 60)) }; case 182: return { b: E.uint(o.lim) };
        case 190: return { b: E.uint(o.vbc) }; case 191: return { b: E.uint(o.vset) };
      }
      break;
    case 'AD':
      switch (pid) {
        case 85: return { b: E.enum(pvOf(o)) }; case 87: return { a: o.pa.map(v => v === null || v === undefined ? E.null() : E.enum(v)) }; case 104: return { b: E.enum(o.rd) };
        case 231: return { b: E.enum(o.doorStatus) }; case 233: return { b: E.enum(o.lockStatus) }; case 235: return { b: E.enum(o.secured) };
        case 228: return { a: o.members.map(s => encObjRef(s, 1)) }; case 230: return { b: E.uint(o.pulse) }; case 227: return { b: E.uint(o.ext) };
        case 232: return { b: E.uint(o.delay) }; case 229: return { b: E.uint(o.tooLong) };
      }
      break;
    case 'AP':
      switch (pid) {
        case 260: return { b: E.enum(o.authStatus) }; case 255: return { b: E.uint(o.policy) }; case 289: return { b: E.uint(o.nPolicies) }; case 261: return { b: E.enum(o.authMode) };
        case 247: return { b: E.enum(o.evt) }; case 322: return { b: E.uint(o.tag) }; case 250: return { b: tsChoice(o.evtTime) };
        case 249: { const m = /^(\d+):(\d+)$/.exec(o.cred || ''); return { b: m ? E.objId(Number(m[1]), Number(m[2]), 1) : E.objId(32, 4194303, 1) }; }
        case 246: return { a: o.doors.map(s => encObjRef(s, 1)) }; case 88: return { b: E.uint(o.prio) };
      }
  }
  throw bad();
}

// ---- writing (WriteProperty)
function xoWrite(dev, o, pid, idx, vals, sp, prio) {
  const T = o.t, bad = c => new B.Err('error', 2, c), v = vals[0];
  const need = t => { if (!v || v.t !== t) throw bad(9); return v.v; };
  const en = max => { const x = need('enumerated'); if (x > max) throw bad(37); return x; };
  const un = (lo, hi) => { const x = need('unsigned'); if (x < lo || x > hi) throw bad(37); return x; };
  const re = () => need('real');
  if (pid === 23 && T === 'CAL') { o.entries = sp; xoTick(dev, o, Date.now(), 0); return; }
  if (T === 'SV' && (pid === 211 || pid === 210)) return svWrite(o, pid, idx, vals, sp);
  if (HV[T] && pid !== 28) return hvWrite(dev, o, pid, idx, vals, sp, prio);
  if (VK[T] && pid !== 28 && pid !== 81) return valWrite(o, pid, idx, vals, prio);
  if (vals.length !== 1) throw bad(37);
  if (pid === 28) { o.desc = need('string'); return; }
  if (pid === 81 && T !== 'CAL' && T !== 'EE' && T !== 'SV') { o.oos = need('boolean'); return; }
  if (T === 'SV') return svWrite(o, pid, idx, vals, sp);
  switch (T) {
    case 'EE': if (pid === 17) { o.ncls = un(0, 4194303); return; } if (pid === 35) { o.evEn = bitsOf(v, 3); return; } if (pid === 72) { o.notify = en(1); return; } break;
    case 'LP':
      switch (pid) {
        case 85: if (!o.oos) throw bad(40); o.value = re(); return; case 108: o.sp = re(); return; case 2: o.action = en(1); return; case 88: o.prio = un(1, 16); return;
        case 22: { const x = re(); if (x < 0) throw bad(37); o.covInc = x; return; } case 93: o.kp = re(); return; case 49: o.ki = re(); return; case 26: o.kd = re(); return;
        case 14: o.bias = re(); return; case 61: o.maxOut = re(); return; case 68: o.minOut = re(); return;
      }
      break;
    case 'LSP': case 'LSZ':
      if (pid === 85) { if (!o.oos) throw bad(40); o.value = en(65535); return; }        // 256-65535: vendor states (e.g. Siemens ISA states)
      if (pid === 160) { const x = en(65535); if (!o.accepted.includes(x)) throw bad(37); o.mode = x; return; }
      if (pid === 35) { o.evEn = bitsOf(v, 3); return; } if (pid === 17) { o.ncls = un(0, 4194303); return; } if (pid === 72) { o.notify = en(1); return; } if (pid === 113) { o.td = un(0, 4294967295); return; }
      break;
    case 'ACC': if (pid === 85) { if (!o.oos) throw bad(40); o.value = un(0, o.max); return; } if (pid === 65) { o.max = un(1, 4294967295); return; } break;
    case 'AD': {
      const conv = x => { if (x.t === 'null') return null; if (x.t !== 'enumerated') throw bad(9); if (x.v > 3) throw bad(37); return x.v; };
      if (pid === 85) { const p = prio === undefined ? 16 : prio; if (p < 1 || p > 16) throw bad(37); if (p === 6) throw bad(40); o.pa[p - 1] = conv(v); return; }
      if (pid === 87) { if (idx === undefined || idx < 1 || idx > 16) throw bad(idx === undefined ? 40 : 42); o.pa[idx - 1] = conv(v); return; }
      if (pid === 104) { o.rd = en(3); return; }
      if (pid === 230) { o.pulse = un(0, 4294967295); return; } if (pid === 227) { o.ext = un(0, 4294967295); return; } if (pid === 232) { o.delay = un(0, 4294967295); return; } if (pid === 229) { o.tooLong = un(0, 4294967295); return; }
      break;
    }
    case 'AP': if (pid === 261) { o.authMode = en(5); return; } if (pid === 88) { o.prio = un(1, 16); return; } break;
  }
  throw bad(40);
}

// ---- simulation (one call per object per second)
function xoTick(dev, o, now, dt) {
  if (HV[o.t]) return hvTick(dev, o, now);
  switch (o.t) {
    case 'CAL': { const d = new Date(now); o.value = o.entries.some(e => calMatch(e, d)); break; }
    case 'EE': {
      const t = dev && dev._idx[o.ref]; o.fault = !t || t.t === 'EE';
      if (!o.fault) { const x = pvOf(t); o.value = typeof x === 'number' ? x : Number(x) || 0; }
      break;
    }
    case 'LP': {
      const cv = dev._idx[o.cv]; if (!cv) { o._cvv = undefined; break; }
      const pv = pvOf(cv); o._cvv = typeof pv === 'number' ? pv : Number(pv) || 0;
      const sr = o.spRef && dev._idx[o.spRef]; if (sr) o.sp = Number(pvOf(sr)) || 0;
      if (o.oos || o.fault) break;
      if (o._last && now - o._last < Math.max(1000, o.intv)) break;
      const dts = o._last ? Math.min(30, (now - o._last) / 1000) : 1; o._last = now;
      const e = o.action ? o.sp - o._cvv : o._cvv - o.sp, de = o._e === undefined ? 0 : (e - o._e) / dts; o._e = e;
      const hi = Math.max(o.minOut, o.maxOut), lo = Math.min(o.minOut, o.maxOut);
      let integ = (o._i || 0) + o.ki * e * dts, out = o.bias + o.kp * e + integ + o.kd * de;
      if (out > hi) { out = hi; if (e > 0) integ = o._i || 0; } else if (out < lo) { out = lo; if (e < 0) integ = o._i || 0; }      // anti-windup: stop integrating into a limit
      o._i = integ; out = Math.round(out * 100) / 100;
      if (out !== o.value) { o.value = out; afterChange(dev, o); }
      const mv = dev._idx[o.mv];
      if (mv && mv.t !== 'LP' && !isInput(mv.t)) {
        if (mv.pa) { if (o.prio !== 6 && mv.pa[o.prio - 1] !== out) { mv.pa[o.prio - 1] = out; afterChange(dev, mv); } }
        else if (mv.value !== out) { mv.value = out; afterChange(dev, mv); }
      }
      break;
    }
    case 'LSP': case 'LSZ': if (!o.oos) o.tracking = o.value; break;
    case 'ACC':
      if (!o.oos && o.rate > 0 && dt > 0) { o._f = (o._f || 0) + o.rate / 60 * dt; const n = Math.floor(o._f); if (n > 0) { o._f -= n; o.vbc = o.value; o.value = (o.value + n) % (o.max + 1); } }
      break;
    case 'AD': {
      const pv = pvOf(o); if (pv !== o._pv) { o._pv = pv; o._t0 = now; }
      const el = now - (o._t0 || 0), dl = o.delay * 1000; let unl = false;
      if (pv === 1) unl = el >= dl; else if (pv === 2 || pv === 3) unl = el >= dl && el < dl + (pv === 2 ? o.pulse : o.ext) * 100;
      o.lockStatus = o.lockFault ? 2 : unl ? 1 : 0;
      o.secured = o.lockStatus === 0 && o.doorStatus === 0 ? 0 : o.lockStatus === 2 || o.doorStatus === 2 ? 2 : 1;
      break;
    }
  }
}

// ---- LifeSafetyOperation (confirmed service 27)
function doLifeSafetyOp(dev, c, a) {
  const r = new B.Reader(a.data); ctxUint(0, r); const t = r.tag(); if (!(t.ctx && t.num === 1)) throw new B.Err('reject', 4); r.raw(t.len);
  const req = ctxUint(2, r); let target = null;
  if (!r.eof()) { const oid = ctxOid(3, r); target = findObj(dev, oid); if (!target || (target.t !== 'LSP' && target.t !== 'LSZ')) throw new B.Err('error', 1, 31); }
  if (req > 9) throw new B.Err('error', 2, 37);
  const list = target ? [target] : dev.objs.filter(o => o.t === 'LSP' || o.t === 'LSZ');
  for (const o of list) {
    if (req === 1) o.silenced = 3; else if (req === 2) o.silenced = o.silenced === 2 || o.silenced === 3 ? 3 : 1; else if (req === 3) o.silenced = o.silenced === 1 || o.silenced === 3 ? 3 : 2;
    else if (req === 7) o.silenced = 0; else if (req === 8) o.silenced = o.silenced === 3 ? 2 : o.silenced === 1 ? 0 : o.silenced; else if (req === 9) o.silenced = o.silenced === 3 ? 1 : o.silenced === 2 ? 0 : o.silenced;
    else if (req >= 4 && req <= 6 && !o.oos) { o.value = 0; o.silenced = 0; o.opExp = 0; }
    afterChange(dev, o);
  }
  S.dirty = true;
  return { apdu: B.apdu.simpleAck(a.invoke, 27), info: 'request ' + ['none', 'silence', 'silence-audible', 'silence-visual', 'reset', 'reset-alarm', 'reset-fault', 'unsilence', 'unsilence-audible', 'unsilence-visual'][req] + ' on ' + list.length + ' object(s)' };
}

// ---- admin API helpers
const XF = {   // fields that xo-config may set, per type:  [kind, max or length]
  CAL: {},
  EE: { etype: ['set', [1, 5]], ref: ['ref'], hi: ['num'], lo: ['num'], db: ['num'], av: ['int', 1], td: ['int'], ncls: ['int'], notify: ['int', 1], evEn: ['bools', 3], limEn: ['bools', 2] },
  LP: { cv: ['ref'], mv: ['ref'], spRef: ['ref'], sp: ['num'], action: ['int', 1], kp: ['num'], ki: ['num'], kd: ['num'], bias: ['num'], maxOut: ['num'], minOut: ['num'], prio: ['int', 16], covInc: ['num'], intv: ['int'], units: ['int'], oos: ['bool'], fault: ['bool'], value: ['num'] },
  LSP: { value: ['int', 65535], mode: ['int', 65535], accepted: ['ints'], silenced: ['int', 3], opExp: ['int', 9], maint: ['int', 3], oos: ['bool'], fault: ['bool'] },
  LSZ: { value: ['int', 65535], mode: ['int', 65535], accepted: ['ints'], silenced: ['int', 3], opExp: ['int', 9], members: ['refs'], oos: ['bool'], fault: ['bool'] },
  ACC: { value: ['int'], max: ['int'], rate: ['num'], lim: ['int'], units: ['int'], vbc: ['int'], vset: ['int'], oos: ['bool'], fault: ['bool'] },
  AD: { rd: ['int', 3], doorStatus: ['int', 9], lockFault: ['bool'], pulse: ['int'], ext: ['int'], delay: ['int'], tooLong: ['int'], members: ['refs'], oos: ['bool'], fault: ['bool'] },
  AP: { authStatus: ['int', 6], policy: ['int'], nPolicies: ['int'], authMode: ['int', 5], prio: ['int', 16], doors: ['refs'], cred: ['cred'], oos: ['bool'], fault: ['bool'] }
};
function xoJson(o) {
  const j = JSON.parse(JSON.stringify(o, (k, v) => (k[0] === '_' ? undefined : v)));
  delete j.t; delete j.i; delete j.ev;
  if (o.t === 'CAL') { delete j.entries; j.dateList = calJson(o); }
  if (o.t === 'AD') { j.priorityArray = j.pa; delete j.pa; j.command = pvOf(o); }
  if (o.t === 'LP') j.controlledValue = o._cvv;
  if (o.ev) j.eventState = STATE_NAME[o.ev.state];
  if (VK[o.t]) {
    delete j.pa; delete j.rd; j.presentValue = vText(o, pvOf(o)); j.relinquishDefault = vText(o, o.rd);
    const p = o.pa.findIndex(v => v !== null && v !== undefined); j.activePriority = p < 0 ? null : p + 1;
    j.priorityArray = o.pa.map(v => vText(o, v));
    return { object: key(o), type: XN[o.t], fields: j, settable: ['name', 'desc', 'value', 'release', 'relinquishDefault', 'command', 'oos', 'fault'].concat(numV(o.t) ? ['units', 'covInc'] : [], o.t === 'BSV' ? ['bitText'] : []),
      format: { bits: '"10110000" (first bit first)', str: 'any text', date: VPAT[o.t] ? 'YYYY-MM-DD with * / odd / even / last, optional weekday ("*-*-* Mon")' : 'YYYY-MM-DD', time: VPAT[o.t] ? 'hh:mm:ss with * for any part' : 'hh:mm:ss',
        dt: VPAT[o.t] ? 'YYYY-MM-DD hh:mm:ss with * for any part' : 'YYYY-MM-DD hh:mm:ss', int: 'whole number', uint: 'whole number >= 0', double: 'number', oct: 'hex bytes, e.g. "0A1B2C"' }[VK[o.t]] };
  }
  if (HV[o.t]) return hvJson(dev0(o) || S.devices[0], o);
  if (o.t === 'SV') { j.nodeType = NODE_TYPES[o.nodeType] || o.nodeType; j.subordinates = o.subs.map((s0, i) => ({ object: s0, annotation: o.annots[i] || '' })); delete j.subs; delete j.annots; return { object: key(o), type: XN[o.t], fields: j, settable: ['name', 'desc', 'nodeType', 'nodeSubtype', 'subordinates'] }; }
  if (o.t === 'NP') {
    const f = { name: o.name, desc: o.desc, networkType: o.ntype, networkNumber: o.netnum === null ? S.cfg.network : o.netnum, macAddress: npMac(dev0(o), o).toString('hex'), linkSpeed: o.speed, oos: o.oos, fault: o.fault };
    if (o.ntype === 'ipv4') Object.assign(f, { ipAddress: o.ip, subnetMask: o.mask, gateway: o.gw, dnsServers: o.dns, udpPort: o.udp, ipMode: ['normal', 'foreign', 'bbmd'][o.ipMode] });
    if (o.ntype === 'mstp') Object.assign(f, { maxMaster: o.maxMaster, maxInfoFrames: o.maxInfo });
    return { object: key(o), type: XN[o.t], fields: f, settable: ['name', 'desc', 'networkType', 'networkNumber', 'linkSpeed', 'oos', 'fault', 'ipAddress', 'subnetMask', 'gateway', 'dnsServers', 'udpPort', 'ipMode', 'macAddress', 'maxMaster', 'maxInfoFrames'] };
  }
  return { object: key(o), type: XN[o.t], fields: j, settable: ['name', 'desc'].concat(Object.keys(XF[o.t]), o.t === 'CAL' ? ['dateList'] : [], o.t === 'AD' ? ['command', 'release'] : [], o.t === 'AP' ? ['accessEvent', 'credential'] : [], o.t === 'ACC' ? ['scale', 'prescale'] : []) };
}
function xoApply(dev, o, b) {
  const num = (v, n) => { const x = Number(v); if (v === '' || v === null || !isFinite(x)) throw new Error(n + ' must be a number'); return x; };
  if (HV[o.t]) return hvApply(dev, o, b);
  if (VK[o.t] || o.t === 'SV' || o.t === 'NP') return xoApply2(dev, o, b, num);
  if (isLS(o) && b.mode !== undefined) { const acc = b.accepted !== undefined ? b.accepted : o.accepted; if (Array.isArray(acc) && acc.length && !acc.includes(Number(b.mode))) throw new Error('mode ' + b.mode + ' is not one of the accepted modes ' + acc.join(', ')); }
  const spec = XF[o.t];
  for (const k of Object.keys(b)) {
    const v = b[k];
    if (k === 'name') { o.name = String(v); continue; } if (k === 'desc') { o.desc = String(v); continue; }
    if (k === 'dateList' && o.t === 'CAL') { o.entries = calParse(v); continue; }
    if (k === 'command' && o.t === 'AD') { const n = num(v, 'command'); if (!Number.isInteger(n) || n < 0 || n > 3) throw new Error('command must be 0 (lock), 1 (unlock), 2 (pulse unlock) or 3 (extended pulse unlock)'); o.pa[7] = n; continue; }
    if (k === 'release' && o.t === 'AD') { if (v) o.pa[7] = null; continue; }
    if (k === 'scale' && o.t === 'ACC') { if (!v || (v.type !== 'float' && v.type !== 'integer')) throw new Error('scale needs {type:"float"|"integer", value:n}'); o.scale = { k: v.type === 'float' ? 'float' : 'int', v: num(v.value, 'scale value') }; continue; }
    if (k === 'prescale' && o.t === 'ACC') { o.pre = v === null ? null : { m: Math.max(1, Math.round(num(v.multiplier, 'multiplier'))), d: Math.max(1, Math.round(num(v.moduloDivide, 'moduloDivide'))) }; continue; }
    if (k === 'accessEvent' && o.t === 'AP') { const n = num(v, 'accessEvent'); if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error('accessEvent is a BACnetAccessEvent number (1 = granted, 128 = denied unknown credential ...)'); o.evt = n; o.tag++; o.evtTime = Date.now(); continue; }
    if (k === 'credential' && o.t === 'AP') { if (v !== '' && !/^\d+:\d+$/.test(String(v))) throw new Error('credential is "objectType:instance", for example "32:7"'); o.cred = String(v); continue; }
    const f = spec[k]; if (!f) throw new Error('"' + k + '" cannot be set on ' + XN[o.t] + ' (settable: ' + ['name', 'desc'].concat(Object.keys(spec)).join(', ') + ')');
    const refOk = s => { if (s !== '' && !refOf(s)) throw new Error(k + ' needs an object such as "AI:1"' + (k === 'spRef' ? ' or ""' : '')); return String(s); };
    switch (f[0]) {
      case 'num': o[k] = num(v, k); if (k === 'covInc' && o[k] < 0) throw new Error('covInc must be >= 0'); break;
      case 'int': { const n = num(v, k); if (!Number.isInteger(n) || n < (k === 'prio' ? 1 : 0) || (f[1] !== undefined && n > f[1])) throw new Error(k + ' must be a whole number ' + (k === 'prio' ? 1 : 0) + '-' + (f[1] === undefined ? 'large' : f[1])); o[k] = n; break; }
      case 'set': { const n = num(v, k); if (!f[1].includes(n)) throw new Error(k + ' must be ' + f[1].join(' or ') + ' (1 = change of state, 5 = out of range)'); o[k] = n; break; }
      case 'bool': o[k] = !!v; break;
      case 'ref': o[k] = refOk(v); break;
      case 'bools': if (!Array.isArray(v) || v.length !== f[1]) throw new Error(k + ' needs ' + f[1] + ' booleans'); o[k] = v.map(Boolean); break;
      case 'ints': if (!Array.isArray(v) || !v.every(x => Number.isInteger(x) && x >= 0 && x <= 65535)) throw new Error(k + ' must be an array of numbers 0-65535'); o[k] = v.slice(); if (k === 'accepted' && !o.accepted.includes(o.mode) && o.accepted.length) o.mode = o.accepted[0]; break;
      case 'refs': if (!Array.isArray(v)) throw new Error(k + ' must be an array of objects such as "LSP:1"'); o[k] = v.map(refOk); break;
      case 'cred': if (v !== '' && !/^\d+:\d+$/.test(String(v))) throw new Error('cred is "type:instance"'); o[k] = String(v); break;
    }
  }
  if (o.t === 'LP') o._i = 0;                                                // retuning restarts the integrator
}

// ------------------------------------------------------------- value objects (types 39-50), Structured View (29), Network Port (56)
// Value objects are commandable (16-level priority array). Stored values: bits = [bool], str = string, date/time = 4 bytes (255 = any),
// dt = 8 bytes (date then time), int/uint/double = number, oct = hex string.
const VK = { BSV: 'bits', CSV: 'str', DPV: 'date', DV: 'date', DTPV: 'dt', DTV: 'dt', IV: 'int', LAV: 'double', OSV: 'oct', PIV: 'uint', TPV: 'time', TV: 'time' };
const VPAT = { DPV: 1, DTPV: 1, TPV: 1 };                                   // pattern objects: wildcards allowed
const numV = t => t === 'IV' || t === 'PIV' || t === 'LAV';
for (const t of Object.keys(VK)) XREQ[t] = [[75, 77, 79, 85, 111, 87, 104].concat(numV(t) ? [117] : []), [28, 36, 103, 81, 431].concat(numV(t) ? [22] : [], t === 'BSV' ? [343] : [], t === 'DTV' || t === 'DTPV' ? [344] : [])];
function encV(o, v) {
  switch (VK[o.t]) {
    case 'bits': return E.bits(v); case 'str': return E.str(v); case 'date': return E.dateRaw(v); case 'time': return E.timeRaw(v);
    case 'dt': return Buffer.concat([E.dateRaw(v.slice(0, 4)), E.timeRaw(v.slice(4, 8))]);
    case 'int': return E.int(v); case 'uint': return E.uint(v); case 'double': return E.double(v); case 'oct': return E.octets(Buffer.from(v, 'hex'));
  }
  return E.null();
}
function vDefault(t) {
  const n = new Date(), d = [n.getFullYear() - 1900, n.getMonth() + 1, n.getDate(), n.getDay() || 7], tm = [n.getHours(), n.getMinutes(), 0, 0];
  switch (t) {
    case 'BSV': return Array(8).fill(false); case 'CSV': return ''; case 'OSV': return '';
    case 'DPV': return [255, 255, 255, 255]; case 'DV': return d; case 'DTPV': return [255, 255, 255, 255, 255, 255, 255, 255]; case 'DTV': return d.concat(tm);
    case 'TPV': return [255, 255, 255, 255]; case 'TV': return tm;
  }
  return 0;
}
function vCheck(o, v, toErr) {                               // range checks; non-pattern dates/times may not hold wildcards
  const k = VK[o.t], bad = m => toErr ? new Error(m) : new B.Err('error', 2, 37), pat = !!VPAT[o.t];
  if (k === 'date' || k === 'dt') {
    const d = v.slice(0, 4);
    if (d.length !== 4) throw bad('a date needs 4 parts');
    if (pat ? (d[1] !== 255 && (d[1] < 1 || d[1] > 14)) || (d[2] !== 255 && (d[2] < 1 || d[2] > 34)) || (d[3] !== 255 && (d[3] < 1 || d[3] > 7))
      : d[0] === 255 || d[1] < 1 || d[1] > 12 || d[2] < 1 || d[2] > 31 || (d[3] !== 255 && (d[3] < 1 || d[3] > 7))) throw bad(XN[o.t] + ' ' + (pat ? 'date pattern is out of range' : 'needs a full date (wildcards only in the pattern value objects)'));
  }
  if (k === 'time' || k === 'dt') {
    const t = k === 'dt' ? v.slice(4) : v;
    if (t.length !== 4) throw bad('a time needs 4 parts');
    const okp = (x, max) => (pat && x === 255) || (x >= 0 && x <= max);
    if (!okp(t[0], 23) || !okp(t[1], 59) || !okp(t[2], 59) || !(t[3] === 255 || t[3] <= 99)) throw bad(XN[o.t] + ' ' + (pat ? 'time pattern is out of range' : 'needs a full time (wildcards only in the pattern value objects)'));
  }
  if (k === 'int' && (!Number.isInteger(v) || v < -2147483648 || v > 2147483647)) throw bad('integer value out of range');
  if (k === 'uint' && (!Number.isInteger(v) || v < 0 || v > 4294967295)) throw bad('positive integer value out of range (0..4294967295)');
  if (k === 'double' && typeof v !== 'number') throw bad('value must be a number');
  if (k === 'str' && String(v).length > 1024) throw bad('text longer than 1024 characters');
  if (k === 'oct' && (!/^([0-9a-f]{2})*$/.test(v) || v.length > 2048)) throw bad('octet string must be hex, at most 1024 bytes');
  return v;
}
function vFromWire(o, vals) {                                // WriteProperty value(s) -> stored value, or null to relinquish
  const bad = c => new B.Err('error', 2, c), k = VK[o.t];
  if (vals.length === 1 && vals[0].t === 'null') return null;
  if (k === 'dt') { if (vals.length !== 2 || vals[0].t !== 'date' || vals[1].t !== 'time') throw bad(9); return vCheck(o, [...vals[0].v, ...vals[1].v]); }
  if (vals.length !== 1) throw bad(37);
  const x = vals[0], want = { bits: 'bitstring', str: 'string', date: 'date', time: 'time', int: 'signed', uint: 'unsigned', double: 'double', oct: 'octets' }[k];
  if (x.t !== want && !(k === 'int' && x.t === 'unsigned' && x.v <= 2147483647)) throw bad(9);
  const v = k === 'bits' ? bitsOf(x, (x.v.length - 1) * 8 - x.v[0]) : k === 'date' || k === 'time' ? [...x.v] : k === 'oct' ? x.v.toString('hex') : x.v;
  return vCheck(o, v);
}
const WDN = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const dPat = d => (d[0] === 255 ? '*' : d[0] + 1900) + '-' + (d[1] === 255 ? '*' : d[1] === 13 ? 'odd' : d[1] === 14 ? 'even' : two(d[1])) + '-' + (d[2] === 255 ? '*' : d[2] === 32 ? 'last' : d[2] === 33 ? 'odd' : d[2] === 34 ? 'even' : two(d[2]));
const tPat = t => [t[0], t[1], t[2]].map(x => x === 255 ? '*' : two(x)).join(':') + (t[3] && t[3] !== 255 ? '.' + two(t[3]) : '');
function vText(o, v) {                                       // stored value -> text for the web page / API
  if (v === null || v === undefined) return null;
  switch (VK[o.t]) {
    case 'bits': return v.map(b => (b ? '1' : '0')).join('');
    case 'date': return dPat(v) + (VPAT[o.t] && v[3] !== 255 ? ' ' + WDN[v[3]] : '');
    case 'time': return tPat(v);
    case 'dt': return dPat(v) + (VPAT[o.t] && v[3] !== 255 ? ' ' + WDN[v[3]] : '') + ' ' + tPat(v.slice(4));
  }
  return v;
}
function vParse(o, s) {                                      // text / JSON from the API -> stored value (throws Error with a hint)
  const k = VK[o.t], txt = String(s).trim();
  const date = str => {
    const m = /^(\*|\d{4})-(\*|\d{1,2}|odd|even)-(\*|\d{1,2}|last|odd|even)(?:\s+(\*|mon|tue|wed|thu|fri|sat|sun))?$/i.exec(str);
    if (!m) throw new Error('bad date "' + str + '": use YYYY-MM-DD' + (VPAT[o.t] ? ', with * for any part, odd/even months or days, "last" day, and an optional weekday (for example *-*-* Mon)' : ''));
    const y = m[1] === '*' ? 255 : Number(m[1]) - 1900, mo = m[2] === '*' ? 255 : /odd/i.test(m[2]) ? 13 : /even/i.test(m[2]) ? 14 : Number(m[2]);
    const d = m[3] === '*' ? 255 : /last/i.test(m[3]) ? 32 : /odd/i.test(m[3]) ? 33 : /even/i.test(m[3]) ? 34 : Number(m[3]);
    let dow = m[4] && m[4] !== '*' ? WDN.findIndex(w => w.toLowerCase() === m[4].toLowerCase()) : 255;
    if (dow === 255 && y !== 255 && mo <= 12 && d <= 31) dow = new Date(y + 1900, mo - 1, d).getDay() || 7;
    return [y, mo, d, dow];
  };
  const time = str => {
    const m = /^(\*|\d{1,2}):(\*|\d{1,2})(?::(\*|\d{1,2})(?:\.(\*|\d{1,2}))?)?$/.exec(str);
    if (!m) throw new Error('bad time "' + str + '": use hh:mm or hh:mm:ss' + (VPAT[o.t] ? ', with * for any part' : ''));
    const f = (x, dflt) => x === undefined ? dflt : x === '*' ? 255 : Number(x);
    return [f(m[1]), f(m[2]), f(m[3], 0), f(m[4], 0)];
  };
  let v;
  switch (k) {
    case 'bits': v = Array.isArray(s) ? s.map(Boolean) : /^[01]+$/.test(txt.replace(/\s/g, '')) ? [...txt.replace(/\s/g, '')].map(c => c === '1') : null;
      if (!v || !v.length || v.length > 256) throw new Error('bit string: give 1 to 256 bits as "10110000" or [true,false,...]'); break;
    case 'str': v = String(s); break;
    case 'oct': v = txt.replace(/[\s:.-]/g, '').toLowerCase(); if (!/^([0-9a-f]{2})*$/.test(v)) throw new Error('octet string: give hex bytes such as "0A1B2C" or "0a:1b:2c"'); break;
    case 'date': v = date(txt); break;
    case 'time': v = time(txt); break;
    case 'dt': { const m = /^(\S+(?:\s+(?:\*|mon|tue|wed|thu|fri|sat|sun))?)[\sT]+(\S+)$/i.exec(txt); if (!m) throw new Error('bad date-time "' + txt + '": use YYYY-MM-DD hh:mm:ss'); v = date(m[1]).concat(time(m[2])); break; }
    default: { v = Number(s); if (s === '' || s === null || typeof s === 'boolean' || !isFinite(v)) throw new Error(XN[o.t] + ' value must be a number'); }
  }
  return vCheck(o, v, true);
}
function valProp(o, pid) {
  switch (pid) {
    case 85: return { b: encV(o, pvOf(o)) };
    case 87: return { a: o.pa.map(v => (v === null || v === undefined ? E.null() : encV(o, v))) };
    case 104: return { b: encV(o, o.rd) };
    case 431: { const p = o.pa.findIndex(v => v !== null && v !== undefined); return { b: p < 0 ? E.null() : E.uint(p + 1) }; }
    case 117: if (numV(o.t)) return { b: E.enum(o.units) }; break;
    case 22: if (numV(o.t)) return { b: o.t === 'LAV' ? E.double(o.covInc) : E.uint(Math.round(o.covInc)) }; break;
    case 343: if (o.t === 'BSV' && o.bitText && o.bitText.length) return { a: o.bitText.map(x => E.str(x)) }; break;
    case 344: if (o.t === 'DTV' || o.t === 'DTPV') return { b: E.bool(false) }; break;                 // Is_UTC: local time
  }
  throw new B.Err('error', 2, 32);
}
function valWrite(o, pid, idx, vals, prio) {
  const bad = c => new B.Err('error', 2, c);
  switch (pid) {
    case 85: { const p = prio === undefined ? 16 : prio; if (p < 1 || p > 16) throw bad(37); o.pa[p - 1] = vFromWire(o, vals); return; }
    case 87: if (idx === undefined || idx < 1 || idx > 16) throw bad(idx === undefined ? 40 : 42); o.pa[idx - 1] = vFromWire(o, vals); return;
    case 104: { const v = vFromWire(o, vals); if (v === null) throw bad(9); o.rd = v; return; }
    case 22: if (numV(o.t)) { const x = vals[0]; if (vals.length !== 1 || !x || (o.t === 'LAV' ? x.t !== 'double' : x.t !== 'unsigned')) throw bad(9); if (x.v < 0) throw bad(37); o.covInc = x.v; return; } break;
  }
  throw bad(40);
}

// ---- Structured View: Subordinate_List entries are "AI:1" (this device) or "1002/AI:1" (another device)
const NODE_TYPES = ['unknown', 'system', 'network', 'device', 'organizational', 'area', 'equipment', 'point', 'collection', 'property', 'functional', 'other', 'subsystem', 'building', 'floor', 'section', 'module', 'tree', 'member', 'protocol', 'room', 'zone'];
const subRef = s => { const m = /^(?:(\d+)\/)?([A-Z]+):(\d+)$/.exec(String(s || '').trim()); return m && OT[m[2]] !== undefined ? { dev: m[1] === undefined ? undefined : Number(m[1]), type: OT[m[2]], inst: Number(m[3]) } : null; };
const encSub = s => { const r = subRef(s) || { type: 0, inst: 4194303 }; return Buffer.concat([r.dev !== undefined ? E.objId(8, r.dev, 0) : Buffer.alloc(0), E.objId(r.type, r.inst, 1)]); };
function parseDevObjRefs(r) {                               // list of BACnetDeviceObjectReference up to the closing [3]
  const out = [];
  for (; ;) {
    const p = r.peekTag(); if (!p) throw new B.Err('reject', 4);
    if (p.ctx && p.close && p.num === 3) { r.tag(); return out; }
    let t = r.tag(), devI;
    if (t.ctx && t.num === 0) { devI = r.objid(t).inst; t = r.tag(); }
    if (!(t.ctx && t.num === 1)) throw new B.Err('reject', 4);
    const oid = r.objid(t), tn = OTN[oid.type];
    if (!tn) throw new B.Err('error', 2, 37);
    out.push((devI !== undefined ? devI + '/' : '') + tn + ':' + oid.inst);
  }
}
function svProp(o, pid) {
  switch (pid) {
    case 208: return { b: E.enum(o.nodeType) }; case 207: return { b: E.str(o.nodeSubtype || '') };
    case 211: return { a: o.subs.map(encSub) };
    case 210: return { a: o.subs.map((_, i) => E.str(o.annots[i] || '')) };
  }
  throw new B.Err('error', 2, 32);
}
function svWrite(o, pid, idx, vals, sp) {
  const bad = c => new B.Err('error', 2, c), v = vals[0];
  switch (pid) {
    case 208: if (!v || v.t !== 'enumerated') throw bad(9); if (v.v >= NODE_TYPES.length) throw bad(37); o.nodeType = v.v; return;
    case 207: if (!v || v.t !== 'string') throw bad(9); o.nodeSubtype = v.v; return;
    case 211:
      if (idx === undefined) { o.subs = sp; o.annots = o.annots.slice(0, sp.length); return; }
      if (idx === 0) throw bad(40);
      if (idx > o.subs.length) throw bad(42); if (sp.length !== 1) throw bad(37); o.subs[idx - 1] = sp[0]; return;
    case 210:
      if (idx === undefined) { if (vals.some(x => x.t !== 'string')) throw bad(9); if (vals.length !== o.subs.length) throw bad(37); o.annots = vals.map(x => x.v); return; }
      if (idx < 1 || idx > o.subs.length) throw bad(42); if (!v || v.t !== 'string') throw bad(9); o.annots[idx - 1] = v.v; return;
  }
  throw bad(40);
}
const SV_GROUPS = [['AI', 'Analog inputs'], ['AO', 'Analog outputs'], ['AV', 'Analog values'], ['BI', 'Binary inputs'], ['BO', 'Binary outputs'], ['BV', 'Binary values'],
  ['MSI', 'Multi-state inputs'], ['MSO', 'Multi-state outputs'], ['MSV', 'Multi-state values'], ['VAL', 'Value objects'], ['SCH', 'Schedules and calendars'], ['TL', 'Trend and event logs'], ['XO', 'Other objects']];
function svBuild(dev, replace) {                            // a root view for the device with one collection per kind of object
  if (replace) dev.objs = dev.objs.filter(o => o.t !== 'SV');
  else if (dev.objs.some(o => o.t === 'SV')) throw new Error('device ' + dev.inst + ' already has structured views - use replace:true to rebuild them');
  const grp = o => isAn(o.t) || isBin(o.t) || isMs(o.t) ? o.t : VK[o.t] ? 'VAL' : o.t === 'SCH' || o.t === 'CAL' ? 'SCH' : o.t === 'TL' || o.t === 'TLM' || o.t === 'EL' ? 'TL' : o.t === 'NC' || o.t === 'NP' ? null : 'XO';
  let n = 1; const root = mkXO('SV', n++), made = [root];
  root.name = dev.name; root.desc = 'Device ' + dev.inst; root.nodeType = 3;
  for (const [g, label] of SV_GROUPS) {
    const members = dev.objs.filter(o => grp(o) === g); if (!members.length) continue;
    const sv = mkXO('SV', n++); sv.name = dev.name + '.' + label; sv.desc = label; sv.nodeType = 8;
    sv.subs = members.map(key); sv.annots = members.map(o => o.desc || o.name);
    root.subs.push(key(sv)); root.annots.push(label); made.push(sv);
  }
  dev.objs.push(...made); devIdx(dev); S.dirty = true;
  return made.map(key);
}

// ---- Network Port: describes the device's port. 'virtual' = the simulator's virtual network (true); 'ipv4' / 'mstp' / 'ethernet'
//      present the port as a real controller would, from the settings given (the simulator still answers through its router)
const NP_TYPES = { ethernet: 0, mstp: 2, ipv4: 5, virtual: 7 };
const ipOct = s => { const p = String(s || '0.0.0.0').split('.').map(Number); return Buffer.from(p.length === 4 && p.every(x => x >= 0 && x <= 255) ? p : [0, 0, 0, 0]); };
function npMac(dev, o) {
  if (o.ntype === 'ipv4') return Buffer.concat([ipOct(o.ip), Buffer.from([o.udp >> 8, o.udp & 255])]);
  if (o.ntype === 'ethernet') return Buffer.from((o.mac || '000000000000').padEnd(12, '0').slice(0, 12), 'hex');
  return Buffer.from([dev ? dev.mac : 0]);
}
function npProp(dev, o, pid) {
  const ip = o.ntype === 'ipv4', ms = o.ntype === 'mstp';
  switch (pid) {
    case 427: return { b: E.enum(NP_TYPES[o.ntype]) }; case 482: return { b: E.enum(2) };
    case 425: return { b: E.uint(o.netnum === null || o.netnum === undefined ? S.cfg.network : o.netnum) }; case 426: return { b: E.enum(3) };
    case 416: return { b: E.bool(false) }; case 399: return { b: E.uint(ms ? 480 : 1476) };
    case 420: return { b: E.real(o.speed || (ip ? 100000000 : ms ? 76800 : o.ntype === 'ethernet' ? 100000000 : 0)) };
    case 423: return { b: E.octets(npMac(dev, o)) };
  }
  if (ip) switch (pid) {
    case 408: return { b: E.enum(o.ipMode) }; case 400: return { b: E.octets(ipOct(o.ip)) }; case 412: return { b: E.uint(o.udp) };
    case 411: return { b: E.octets(ipOct(o.mask)) }; case 401: return { b: E.octets(ipOct(o.gw)) }; case 406: return { a: o.dns.map(d => E.octets(ipOct(d))) };
    case 413: if (o.ipMode === 2) return { b: E.bool(true) }; break;
  }
  if (ms) switch (pid) { case 64: return { b: E.uint(o.maxMaster) }; case 63: return { b: E.uint(o.maxInfo) }; }
  throw new B.Err('error', 2, 32);
}
const npOpt = o => [28, 423].concat(o.ntype === 'ipv4' ? [408, 400, 412, 411, 401, 406].concat(o.ipMode === 2 ? [413] : []) : o.ntype === 'mstp' ? [64, 63] : []);

// ------------------------------------------------------------- Trend Log Multiple (27) and Event Log (25)
const isLog = t => t === 'TL' || t === 'TLM' || t === 'EL';
function initLog(o, dev) {                                  // fills in defaults (new objects, EDE imports, older state files)
  const d = { name: (o.t === 'TLM' ? 'TrendLogMultiple_' : 'EventLog_') + o.i, desc: o.t === 'TLM' ? 'Trend log multiple' : 'Event log', en: true, size: o.t === 'TLM' ? 500 : 200, stopFull: false, start: null, stop: null, buf: [], total: 0 };
  if (o.t === 'TLM') { d.srcs = tlmDefaultSrcs(dev); d.ltype = 'polled'; d.intv = 6000; }
  for (const k of Object.keys(d)) if (o[k] === undefined) o[k] = d[k];
  return initTL(o);
}
function tlmDefaultSrcs(dev) { return dev ? dev.objs.filter(x => isAn(x.t) || isBin(x.t) || isMs(x.t)).slice(0, 4).map(key) : []; }
const mkTLM = (i, dev) => initLog({ t: 'TLM', i }, dev);
const mkEL = i => initLog({ t: 'EL', i });
function logVal(src) {                                      // one value of a BACnetLogMultipleRecord, or a failure when the point is missing
  if (!src) return { k: 'fail' };
  const v = pvOf(src);
  return { k: isAn(src.t) || src.t === 'LP' ? 'real' : isBin(src.t) ? 'enum' : VK[src.t] === 'int' ? 'int' : typeof v === 'number' && Number.isInteger(v) && v >= 0 ? 'uint' : typeof v === 'number' ? 'real' : 'fail', v };
}
function tlmTick(dev, o, now) {
  tlNotify(dev, o, now);
  if (!o.en) return;
  if (o.stopFull && o.buf.length >= o.size) { o.en = false; return; }
  if ((o.start && now < o.start) || (o.stop && now >= o.stop)) return;
  if (o.ltype === 'polled' && (o._next === undefined || now >= o._next)) { o._next = now + Math.max(1000, o.intv * 10); tlPush(o, { ts: now, k: 'multi', v: o.srcs.map(s => logVal(dev._idx[s])) }); }
  if (o.stopFull && o.buf.length >= o.size) o.en = false;
}
function elTick(dev, o, now) { tlNotify(dev, o, now); if (o.en && o.stopFull && o.buf.length >= o.size) o.en = false; }
function elLog(dev, body, text) {                           // every event notification the device generates goes into its event logs
  const now = Date.now();
  for (const o of dev.objs) {
    if (o.t !== 'EL' || !o.en || (o.start && now < o.start) || (o.stop && now >= o.stop)) continue;
    if (o.stopFull && o.buf.length >= o.size) { o.en = false; continue; }
    tlPush(o, { ts: now, k: 'notif', b: body.toString('hex'), txt: text });
  }
}
function encLogVal(x) {
  switch (x.k) {
    case 'real': return E.real(x.v, 1); case 'enum': return E.enum(x.v, 2); case 'uint': return E.uint(x.v, 3); case 'int': return E.int(x.v, 4);
  }
  return Buffer.concat([E.open(7), E.enum(2), E.enum(31), E.close(7)]);                // failure: object / unknown-object
}
function encRecM(x) {                                       // BACnetLogMultipleRecord / BACnetEventLogRecord
  const d = new Date(x.ts), p = [E.open(0), E.date(d), E.time(d), E.close(0), E.open(1)];
  if (x.k === 'status') p.push(E.bits(x.v, 0));
  else if (x.k === 'multi') p.push(E.open(1), ...x.v.map(encLogVal), E.close(1));
  else if (x.k === 'notif') p.push(E.open(1), Buffer.from(x.b, 'hex'), E.close(1));
  p.push(E.close(1));
  return Buffer.concat(p);
}
function logProp(dev, o, pid) {
  if (pid === 132 && o.t === 'TLM') return { a: o.srcs.map(s => { const r = refOf(s) || { type: 0, inst: 4194303 }; return encRef({ type: r.type, inst: r.inst, pid: 85 }); }) };
  if ((pid === 132 || pid === 197 || pid === 134) && o.t === 'EL') throw new B.Err('error', 2, 32);
  if (pid === 103) return { b: E.enum(0) };
  const r = tlProp(dev, o, pid);
  if (pid === 75) return { b: E.objId(OT[o.t], o.i) }; if (pid === 79) return { b: E.enum(OT[o.t]) };
  return r;
}
function logWrite(dev, o, pid, idx, vals, sp) {
  const bad = c => new B.Err('error', 2, c);
  if (o.t === 'TLM' && pid === 132) {
    const conv = r => { const t = OTN[r.type]; if (!t || r.pid !== 85 || r.dev !== undefined && r.dev !== dev.inst) throw bad(37); return t + ':' + r.inst; };
    if (idx === undefined) o.srcs = sp.map(conv); else { if (idx < 1 || idx > o.srcs.length || sp.length !== 1) throw bad(idx === 0 ? 40 : 42); o.srcs[idx - 1] = conv(sp[0]); }
    tlClear(o); return;                                     // the record layout changed: old records no longer match
  }
  if (o.t === 'TLM' && pid === 197) { const v = vals[0]; if (!v || v.t !== 'enumerated') throw bad(9); if (v.v !== 0) throw bad(37); return; }   // polled only
  if (o.t === 'EL' && (pid === 134 || pid === 197)) throw bad(32);
  const t = o.t; o.t = 'TL'; try { tlSchWrite(dev, o, pid, idx, vals, sp); } finally { o.t = t; }
}

function xoApply2(dev, o, b, num) {                       // value objects, Structured View, Network Port
  const int = (v, n, lo, hi) => { const x = num(v, n); if (!Number.isInteger(x) || x < lo || x > hi) throw new Error(n + ' must be a whole number ' + lo + '-' + hi); return x; };
  for (const k of Object.keys(b)) {
    const v = b[k];
    if (k === 'name') { o.name = String(v); continue; } if (k === 'desc') { o.desc = String(v); continue; }
    if (k === 'oos' || k === 'fault') { o[k] = !!v; continue; }
    if (VK[o.t]) {
      switch (k) {
        case 'value': o.pa[7] = vParse(o, v); continue;                                     // priority 8, like the override of other objects
        case 'release': if (v) o.pa[7] = null; continue;
        case 'relinquishDefault': o.rd = vParse(o, v); continue;
        case 'command': {
          const list = Array.isArray(v) ? v : [v];
          for (const c of list) { if (!c || typeof c !== 'object') throw new Error('command needs {priority: 1-16, value: ... | null}'); const p = int(c.priority, 'priority', 1, 16); o.pa[p - 1] = c.value === null || c.value === undefined ? null : vParse(o, c.value); }
          continue;
        }
        case 'units': if (numV(o.t)) { o.units = int(v, 'units', 0, 65535); continue; } break;
        case 'covInc': if (numV(o.t)) { const x = num(v, 'covInc'); if (x < 0) throw new Error('covInc must be >= 0'); o.covInc = o.t === 'LAV' ? x : Math.round(x); continue; } break;
        case 'bitText': if (o.t === 'BSV') { if (!Array.isArray(v)) throw new Error('bitText is an array of texts, one per bit'); o.bitText = v.map(String); continue; } break;
      }
    } else if (o.t === 'SV') {
      switch (k) {
        case 'nodeType': { const n = typeof v === 'number' ? v : NODE_TYPES.indexOf(String(v).toLowerCase()); if (!(n >= 0 && n < NODE_TYPES.length)) throw new Error('nodeType is one of ' + NODE_TYPES.join(', ')); o.nodeType = n; continue; }
        case 'nodeSubtype': o.nodeSubtype = String(v); continue;
        case 'subordinates': {
          if (!Array.isArray(v)) throw new Error('subordinates is an array of "AI:1" / "1002/AI:1" or {object, annotation}');
          const subs = [], ann = [];
          for (const x of v) { const ob = typeof x === 'string' ? x : x && x.object; if (!subRef(ob)) throw new Error('bad subordinate "' + ob + '": use "AI:1" (this device) or "1002/AI:1" (device 1002)'); subs.push(String(ob).trim()); ann.push(typeof x === 'object' && x.annotation ? String(x.annotation) : ''); }
          o.subs = subs; o.annots = ann; continue;
        }
      }
    } else {
      const ipOk = x => { if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(x)) || String(x).split('.').some(n => Number(n) > 255)) throw new Error('"' + x + '" is not an IPv4 address'); return String(x); };
      switch (k) {
        case 'networkType': if (NP_TYPES[v] === undefined) throw new Error('networkType is one of ' + Object.keys(NP_TYPES).join(', ')); o.ntype = v; continue;
        case 'networkNumber': o.netnum = v === null || v === '' ? null : int(v, 'networkNumber', 0, 65534); continue;
        case 'linkSpeed': o.speed = num(v, 'linkSpeed'); continue;
        case 'ipAddress': o.ip = ipOk(v); continue; case 'subnetMask': o.mask = ipOk(v); continue; case 'gateway': o.gw = ipOk(v); continue;
        case 'dnsServers': if (!Array.isArray(v)) throw new Error('dnsServers is an array of addresses'); o.dns = v.map(ipOk); continue;
        case 'udpPort': o.udp = int(v, 'udpPort', 1, 65535); continue;
        case 'ipMode': { const n = typeof v === 'number' ? v : ['normal', 'foreign', 'bbmd'].indexOf(String(v)); if (!(n >= 0 && n <= 2)) throw new Error('ipMode is normal, foreign or bbmd'); o.ipMode = n; continue; }
        case 'macAddress': { const h = String(v).replace(/[\s:.-]/g, '').toLowerCase(); if (!/^[0-9a-f]{12}$/.test(h)) throw new Error('macAddress is 6 hex bytes, e.g. 00:1a:2b:3c:4d:5e'); o.mac = h; continue; }
        case 'maxMaster': o.maxMaster = int(v, 'maxMaster', 1, 127); continue; case 'maxInfoFrames': o.maxInfo = int(v, 'maxInfoFrames', 1, 255); continue;
      }
    }
    throw new Error('"' + k + '" cannot be set on ' + XN[o.t] + ' (settable: ' + xoJson(o).settable.join(', ') + ')');
  }
}
const dev0 = o => S.devices.find(d => d.objs.includes(o));
// ------------------------------------------------------------- HVAC plant control objects: Staging (60), Timer (31), Averaging (18),
// Pulse Converter (24), Load Control (28), Command (7), Program (16), Group (11), Global Group (26)
// The "glue": these objects command other objects' Present_Value (at their Priority_For_Writing), so simulated inputs and outputs can be
// tied together inside the simulator. A target is "BO:1" (this device) or "1002/BO:1" (another simulated device).
const HV = { SG: 1, TMR: 1, AVG: 1, PC: 1, LC: 1, CMD: 1, PRG: 1, GRP: 1, GG: 1 };
const glueObj = (dev, k) => { const m = /^(?:(\d+)\/)?([A-Z]+:\d+)$/.exec(String(k || '').trim()); if (!m) return null; const d = m[1] === undefined ? dev : S.devices.find(x => x.inst === Number(m[1])); return d && d._idx[m[2]] ? { d, o: d._idx[m[2]] } : null; };
function glueVal(o, v) {                                    // value for o's Present_Value, or undefined when it cannot take it
  if (v === null) return null;
  if (isBin(o.t)) return v === true || v === 'active' || Number(v) >= 1 ? 1 : 0;
  if (isMs(o.t)) { const x = Math.round(Number(v)); return x >= 1 && x <= o.states ? x : undefined; }
  if (VK[o.t]) { try { return numV(o.t) ? vCheck(o, o.t === 'LAV' ? Number(v) : Math.round(Number(v)), true) : vParse(o, v); } catch (e) { return undefined; } }
  if (isAn(o.t) || o.t === 'SG' || o.t === 'LP') { const x = typeof v === 'boolean' ? (v ? 1 : 0) : Number(v); return isFinite(x) ? x : undefined; }
  return undefined;
}
function cmdWrite(dev, k, v, prio) {                        // command another object; null releases the priority. true = done
  const g = glueObj(dev, k); if (!g) return false;
  const { d, o } = g, x = glueVal(o, v); if (x === undefined) return false;
  if (o.pa) { if (prio === 6 && isBin(o.t)) return false; if (o.pa[prio - 1] === x) return true; o.pa[prio - 1] = x; }
  else { if (x === null) return true; if (isInput(o.t) && !o.oos) return false; if (o.value === x) return true; o.value = x; }
  S.dirty = true; afterChange(d, o); return true;
}
const glueRead = (dev, k) => { const g = glueObj(dev, k); if (!g) return undefined; const v = pvOf(g.o); return typeof v === 'number' ? v : typeof v === 'boolean' ? (v ? 1 : 0) : undefined; };
const dtText = ms => ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ') : null;
const dtParse = (v, n) => { if (v === null || v === '' || v === undefined) return null; if (v === 'now') return Date.now(); const t = Date.parse(String(v).replace(' ', 'T')); if (isNaN(t)) throw new Error(n + ' must be a date-time such as 2026-12-24 17:00, or "now"'); return t; };
const keyRef = k => { const m = /^(?:(\d+)\/)?([A-Z]+):(\d+)$/.exec(String(k || '')); return m && OT[m[2]] !== undefined ? { dev: m[1] === undefined ? undefined : Number(m[1]), type: OT[m[2]], inst: Number(m[3]) } : null; };
const refKey = r => (r.dev !== undefined ? r.dev + '/' : '') + (OTN[r.type] || r.type) + ':' + r.inst;
const encKeyRef = (k, pid) => { const r = keyRef(k) || { type: 0, inst: 4194303 }; return encRef({ type: r.type, inst: r.inst, pid: pid || 85, dev: r.dev }); };
const glueCheck = (dev, list, what) => { for (const k of list) if (!glueObj(dev, k)) throw new Error(what + ' "' + k + '" does not exist (use "BO:1", or "1002/BO:1" for another device)'); return list.map(String); };
const TMR_TR = ['idleToRunning', 'runningToIdle', 'runningToRunning', 'runningToExpired', 'forcedToExpired', 'expiredToIdle', 'expiredToRunning'];
const SHED = ['inactive', 'request-pending', 'compliant', 'non-compliant'];
const PRG_STATE = ['idle', 'loading', 'running', 'waiting', 'halted', 'unloading'], PRG_CHANGE = ['ready', 'load', 'run', 'halt', 'restart', 'unload'];
const pidOf = p => typeof p === 'number' ? p : /^\d+$/.test(String(p)) ? Number(p) : B.PID[String(p).replace(/_/g, '-').replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()];

const HV_DEF = {
  SG: () => ({ desc: 'Staging', pa: Array(16).fill(null), rd: 0, units: 98, min: 0, max: 100, prio: 10, stage: 0, targets: [], stageNames: ['Stage 1', 'Stage 2', 'Stage 3'],
    stages: [{ limit: 20, values: [true, false, false], db: 5 }, { limit: 50, values: [true, true, false], db: 5 }, { limit: 80, values: [true, true, true], db: 5 }], oos: false, fault: false }),
  TMR: () => ({ desc: 'Timer', state: 0, exp: null, upd: null, last: 0, initial: 0, dflt: 60000, min: 1000, max: 86400000, res: 1000, prio: 10, targets: [],
    scv: [1, 0, null, 0, 0, null, 1], oos: false, fault: false }),
  AVG: () => ({ desc: 'Averaging', src: '', win: 900, n: 15, samples: [], attempted: 0, minTs: null, maxTs: null }),
  PC: () => ({ desc: 'Pulse converter', input: '', value: 0, units: 18, scale: 1, adjust: 0, count: 0, upd: null, cct: null, cbc: 0, covInc: 1, covPeriod: 0, oos: false, fault: false }),
  LC: () => ({ desc: 'Load control', state: 0, req: { type: 0, v: 100 }, start: null, dur: 60, duty: 15, enable: true, actual: { type: 0, v: 100 }, levels: [1, 2, 3],
    levelDesc: ['Light shed', 'Medium shed', 'Heavy shed'], baseline: 100, stateDesc: '', target: '', prio: 9, nonCompliant: false, oos: false, fault: false }),
  CMD: () => ({ desc: 'Command', value: 0, inProcess: false, allOk: true, actions: [] }),
  PRG: () => ({ desc: 'Program', state: 0, change: 0, reason: 0, haltText: '', location: 'main', instanceOf: 'Simulated HVAC sequence', runTarget: '', prio: 10, oos: false, fault: false }),
  GRP: () => ({ desc: 'Group', members: [] }),
  GG: () => ({ desc: 'Global group', members: [], names: [], upd: 0, reqUpd: 0, oos: false, fault: false })
};
const HV_REQ = {
  SG: [[75, 77, 79, 85, 493, 494, 111, 36, 103, 81, 117, 496, 88, 69, 65, 87, 104], [28, 495]],
  TMR: [[75, 77, 79, 85, 111, 398, 397], [28, 103, 81, 189, 395, 270, 394, 393, 69, 65, 106, 396, 54, 88]],
  AVG: [[75, 77, 79, 136, 125, 135, 124, 146, 78, 147, 148], [28, 150, 151, 149]],
  PC: [[75, 77, 79, 85, 111, 36, 81, 117, 188, 176, 177, 189, 179, 178], [28, 103, 181, 22, 180]],
  LC: [[75, 77, 79, 85, 111, 36, 218, 142, 219, 213, 133, 214, 212, 221, 220], [28, 103, 215, 222]],
  CMD: [[75, 77, 79, 85, 47, 9, 2], [28, 3]],
  PRG: [[75, 77, 79, 92, 90, 111, 81], [28, 100, 29, 91, 48, 103]],
  GRP: [[75, 77, 79, 53, 85], [28]],
  GG: [[75, 77, 79, 345, 85, 111, 36, 347, 81], [28, 346, 118, 348, 103]]
};
for (const t of ['SG', 'TMR', 'AVG', 'PC', 'LC', 'CMD', 'PRG', 'GRP', 'GG']) { XD[t] = () => HV_DEF[t](); XREQ[t] = HV_REQ[t]; }
const shedEnc = l => l.type === 2 ? E.real(l.v, 2) : E.uint(l.v, l.type);                 // BACnetShedLevel CHOICE
const shedDefault = t => ({ type: t, v: t === 0 ? 100 : 0 });
const isShedDefault = l => l.type === 0 ? l.v === 100 : l.v === 0;
const shedText = l => l.type === 0 ? l.v + ' %' : l.type === 1 ? 'level ' + l.v : l.v + ' (amount)';

function hvProp(dev, o, pid) {
  const bad = () => new B.Err('error', 2, 32);
  switch (o.t) {
    case 'SG': switch (pid) {
      case 85: return { b: E.real(pvOf(o)) }; case 87: return { a: o.pa.map(v => v === null ? E.null() : E.real(v)) }; case 104: return { b: E.real(o.rd) };
      case 493: return { b: E.uint(o.stage) }; case 494: return { a: o.stages.map(s0 => Buffer.concat([E.real(s0.limit), E.bits(s0.values), E.real(s0.db)])) };
      case 495: return { a: o.stages.map((_, i) => E.str(o.stageNames[i] || '')) }; case 496: return { a: o.targets.map(encSub) };
      case 117: return { b: E.enum(o.units) }; case 88: return { b: E.uint(o.prio) }; case 69: return { b: E.real(o.min) }; case 65: return { b: E.real(o.max) };
    } break;
    case 'TMR': switch (pid) {
      case 85: return { b: E.uint(o.state === 1 ? Math.max(0, o.exp - Date.now()) : 0) }; case 398: return { b: E.enum(o.state) }; case 397: return { b: E.bool(o.state === 1) };
      case 189: return { b: dtEnc(o.upd) }; case 395: return { b: E.enum(o.last) }; case 270: return { b: dtEnc(o.state === 1 ? o.exp : null) };
      case 394: return { b: E.uint(o.initial) }; case 393: return { b: E.uint(o.dflt) }; case 69: return { b: E.uint(o.min) }; case 65: return { b: E.uint(o.max) }; case 106: return { b: E.uint(o.res) };
      case 396: return { a: o.scv.map(v => v === null ? Buffer.from([0x08]) : encGlue(dev, o.targets[0], v)) };      // no-value = [0] NULL
      case 54: return { a: o.targets.map(k => encKeyRef(k)) }; case 88: return { b: E.uint(o.prio) };
    } break;
    case 'AVG': { const st = avgStats(o); switch (pid) {
      case 136: return { b: E.real(st.min) }; case 125: return { b: E.real(st.avg) }; case 135: return { b: E.real(st.max) }; case 151: return { b: E.real(st.vari) };
      case 150: return { b: dtEnc(o.minTs) }; case 149: return { b: dtEnc(o.maxTs) }; case 124: return { b: E.uint(o.attempted) }; case 146: return { b: E.uint(st.valid) };
      case 78: return { b: encKeyRef(o.src) }; case 147: return { b: E.uint(o.win) }; case 148: return { b: E.uint(o.n) };
    } break; }
    case 'PC': switch (pid) {
      case 85: return { b: E.real(o.value) }; case 117: return { b: E.enum(o.units) }; case 188: return { b: E.real(o.scale) }; case 176: return { b: E.real(o.adjust) };
      case 177: return { b: E.uint(o.count) }; case 189: return { b: dtEnc(o.upd) }; case 179: return { b: dtEnc(o.cct) }; case 178: return { b: E.uint(o.cbc) };
      case 181: { const r = keyRef(o.input) || { type: 23, inst: 4194303 }; return { b: Buffer.concat([E.objId(r.type, r.inst, 0), E.enum(85, 1)]) }; }
      case 22: return { b: E.real(o.covInc) }; case 180: return { b: E.uint(o.covPeriod) };
    } break;
    case 'LC': switch (pid) {
      case 85: return { b: E.enum(o.state) }; case 218: return { b: shedEnc(o.req) }; case 142: return { b: dtEnc(o.start) }; case 219: return { b: E.uint(o.dur) };
      case 213: return { b: E.uint(o.duty) }; case 133: return { b: E.bool(o.enable) }; case 214: return { b: shedEnc(o.state === 0 ? shedDefault(o.req.type) : o.req) }; case 212: return { b: shedEnc(o.actual) };
      case 221: return { a: o.levels.map(x => E.uint(x)) }; case 220: return { a: o.levels.map((_, i) => E.str(o.levelDesc[i] || '')) }; case 215: return { b: E.real(o.baseline) }; case 222: return { b: E.str(o.stateDesc || SHED[o.state]) };
    } break;
    case 'CMD': switch (pid) {
      case 85: return { b: E.uint(o.value) }; case 47: return { b: E.bool(o.inProcess) }; case 9: return { b: E.bool(o.allOk) };
      case 2: return { a: o.actions.map(a0 => Buffer.concat([E.open(0), ...a0.cmds.map(c0 => encActionCmd(dev, c0)), E.close(0)])) };
      case 3: return { a: o.actions.map(a0 => E.str(a0.text || '')) };
    } break;
    case 'PRG': switch (pid) {
      case 92: return { b: E.enum(o.state) }; case 90: return { b: E.enum(o.change) }; case 100: return { b: E.enum(o.reason) }; case 29: return { b: E.str(o.haltText) };
      case 91: return { b: E.str(o.location) }; case 48: return { b: E.str(o.instanceOf) };
    } break;
    case 'GRP': switch (pid) {
      case 53: return { b: Buffer.concat(o.members.map(m => Buffer.concat([E.objId(...objIdOf(m.object), 0), E.open(1), ...m.props.map(p => E.enum(p, 0)), E.close(1)]))) };
      case 85: return { b: Buffer.concat(o.members.map(m => {                     // a list of ReadAccessResult, as in ReadPropertyMultiple
        const g = glueObj(dev, m.object), parts = [E.objId(...objIdOf(m.object), 0), E.open(1)];
        for (const p of m.props) {
          parts.push(E.enum(p, 2));
          try { if (!g || g.d !== dev) throw new B.Err('error', 1, 31); parts.push(E.open(4), propRead(dev, g.o, p), E.close(4)); }
          catch (e) { if (!(e instanceof B.Err) || e.kind !== 'error') throw e; parts.push(E.open(5), E.enum(e.a), E.enum(e.b), E.close(5)); }
        }
        parts.push(E.close(1)); return Buffer.concat(parts);
      })) };
    } break;
    case 'GG': switch (pid) {
      case 345: return { a: o.members.map(m => encKeyRef(m.object, m.prop)) }; case 346: return { a: o.members.map((_, i) => E.str(o.names[i] || '')) };
      case 85: return { a: o.members.map(m => {                                   // BACnetPropertyAccessResult
        const r = keyRef(m.object) || { type: 0, inst: 4194303 }, g = glueObj(dev, m.object);
        const head = [E.objId(r.type, r.inst, 0), E.enum(m.prop, 1), r.dev !== undefined ? E.objId(8, r.dev, 3) : Buffer.alloc(0)];
        try { if (!g) throw new B.Err('error', 1, 31); return Buffer.concat([...head, E.open(4), propRead(g.d, g.o, m.prop), E.close(4)]); }
        catch (e) { if (!(e instanceof B.Err) || e.kind !== 'error') throw e; return Buffer.concat([...head, E.open(5), E.enum(e.a), E.enum(e.b), E.close(5)]); }
      }) };
      case 347: return { b: E.bits(ggFlags(dev, o)) }; case 118: return { b: E.uint(o.upd) }; case 348: return { b: E.uint(o.reqUpd) };
    } break;
  }
  throw bad();
}
const objIdOf = k => { const r = keyRef(k) || { type: 0, inst: 4194303 }; return [r.type, r.inst]; };
function encGlue(dev, k, v) {                               // a value encoded for the kind of object it is written to
  const g = glueObj(dev, k), o = g && g.o;
  if (typeof v === 'boolean') return E.bool(v);
  if (o && isBin(o.t)) return E.enum(Number(v) ? 1 : 0);
  if (o && isMs(o.t)) return E.uint(Math.max(1, Math.round(Number(v))));
  if (o && VK[o.t]) { const x = glueVal(o, v); return x === undefined || x === null ? E.null() : encV(o, x); }
  return typeof v === 'string' ? E.str(v) : E.real(Number(v));
}
function encActionCmd(dev, c) {                             // BACnetActionCommand
  const r = keyRef(c.object) || { type: 0, inst: 4194303 };
  return Buffer.concat([r.dev !== undefined ? E.objId(8, r.dev, 0) : Buffer.alloc(0), E.objId(r.type, r.inst, 1), E.enum(c.prop || 85, 2), E.open(4),
    c.value === null ? E.null() : c.prop === 81 ? E.bool(!!c.value) : encGlue(dev, c.object, c.value), E.close(4), c.prio ? E.uint(c.prio, 5) : Buffer.alloc(0),
    c.delay ? E.uint(c.delay, 6) : Buffer.alloc(0), E.bool(!!c.quit, 7), E.bool(c.ok !== false, 8)]);
}
function avgStats(o) {
  const v = o.samples.filter(x => x !== null), n = v.length;
  if (!n) return { min: Infinity, max: -Infinity, avg: NaN, vari: NaN, valid: 0 };
  const avg = v.reduce((a0, b0) => a0 + b0, 0) / n;
  return { min: Math.min(...v), max: Math.max(...v), avg, vari: v.reduce((a0, b0) => a0 + (b0 - avg) * (b0 - avg), 0) / n, valid: n };
}
function ggFlags(dev, o) {
  const f = [false, false, false, !!o.oos];
  for (const m of o.members) { const g = glueObj(dev, m.object); if (!g) { f[1] = true; continue; } flagsOf(g.o).forEach((x, i) => { if (x) f[i] = true; }); }
  return f;
}
function tmrGo(dev, o, to, tr, ms) {                        // timer state change, with its State_Change_Values written to the targets
  const now = Date.now();
  if (to === 1) { o.initial = ms; o.exp = now + ms; }
  o.state = to; o.last = tr; o.upd = now; S.dirty = true;
  const v = o.scv[tr - 1];
  if (v !== null && v !== undefined) for (const k of o.targets) cmdWrite(dev, k, v, o.prio);
  log('SYS', 'Timer', key(o), '', TMR_TR[tr - 1] + (to === 1 ? ', ' + Math.round(ms / 1000) + ' s' : '') + (v !== null && v !== undefined && o.targets.length ? ' -> ' + o.targets.join(', ') + ' = ' + v : ''));
}
function tmrStart(dev, o, ms) {
  if (!(ms >= o.min && ms <= o.max)) throw new B.Err('error', 2, 37);
  tmrGo(dev, o, 1, o.state === 0 ? 1 : o.state === 1 ? 3 : 7, ms);
}
function sgStage(o) {                                       // highest stage whose limit is reached; a stage is left only below limit - deadband
  const pv = pvOf(o); let st = 0;
  for (let i = 0; i < o.stages.length; i++) {
    const s0 = o.stages[i];
    if (pv >= s0.limit || (o.stage === i + 1 && pv > s0.limit - s0.db) || (o.stage > i + 1 && pv > s0.limit - s0.db)) st = i + 1;
  }
  return st;
}
function sgApply(dev, o) {
  const vals = o.stage ? o.stages[o.stage - 1].values : [];
  o.targets.forEach((k, j) => { cmdWrite(dev, k, vals[j] ? 1 : 0, o.prio); });
}
function cmdRun(dev, o, n) {                                // start action list n; commands run in order, waiting for each post-delay
  o.value = n; o.allOk = true; S.dirty = true;
  if (n === 0 || !o.actions[n - 1]) { o.inProcess = false; return; }
  o.actions[n - 1].cmds.forEach(c => { c.ok = true; });
  o.inProcess = true; o._run = { n, i: 0, at: 0 };
  log('SYS', 'Command', key(o), '', 'action ' + n + (o.actions[n - 1].text ? ' "' + o.actions[n - 1].text + '"' : '') + ' started');
  cmdStep(dev, o, Date.now());
}
function cmdStep(dev, o, now) {
  const r = o._run; if (!r) return;
  const list = o.actions[r.n - 1] ? o.actions[r.n - 1].cmds : [];
  while (r.i < list.length && now >= r.at) {
    const c = list[r.i++];
    let ok;
    if ((c.prop || 85) === 85) ok = cmdWrite(dev, c.object, c.value, c.prio || 16);
    else if (c.prop === 81) { const g = glueObj(dev, c.object); ok = !!g; if (g) { g.o.oos = !!c.value; afterChange(g.d, g.o); } }
    else ok = false;
    c.ok = ok; if (!ok) o.allOk = false;
    if (!ok && c.quit) { r.i = list.length; break; }
    if (c.delay) r.at = now + c.delay * 1000;
  }
  if (r.i >= list.length && now >= r.at) { o.inProcess = false; o._run = null; S.dirty = true; log('SYS', 'Command', key(o), '', 'action ' + r.n + ' done' + (o.allOk ? '' : ' - some writes failed')); }
}
function lcTick(dev, o, now) {
  const was = o.state;
  if (!o.enable || isShedDefault(o.req)) o.state = 0;
  else if (o.start && now < o.start) o.state = 1;
  else {
    const from = o.start || o._reqAt || now;
    if (o.dur > 0 && now >= from + o.dur * 60000) { o.req = shedDefault(o.req.type); o.start = null; o.state = 0; log('SYS', 'Load control', key(o), '', 'shed duration over: inactive'); }
    else o.state = o.nonCompliant ? 3 : 2;
  }
  o.actual = o.state === 2 ? Object.assign({}, o.req) : shedDefault(o.req.type);
  if (o.target) {                                           // simulator extension: hold the target at the shed limit while compliant
    const lim = o.state === 2 ? (o.req.type === 0 ? o.baseline * o.req.v / 100 : o.req.type === 2 ? o.baseline - o.req.v : o.baseline * (1 - (o.levels.indexOf(o.req.v) + 1) / (o.levels.length + 1))) : null;
    cmdWrite(dev, o.target, lim === null ? null : Math.round(lim * 100) / 100, o.prio);
  }
  if (was !== o.state) { S.dirty = true; afterChange(dev, o); log('SYS', 'Load control', key(o), '', SHED[was] + ' -> ' + SHED[o.state] + (o.state === 2 ? ' (' + shedText(o.req) + ')' : '')); }
}
function hvTick(dev, o, now) {
  switch (o.t) {
    case 'SG': { const st = sgStage(o); if (st !== o.stage || o._force) { o._force = false; const was = o.stage; o.stage = st; sgApply(dev, o); S.dirty = true; afterChange(dev, o); if (was !== st) log('SYS', 'Staging', key(o), '', 'stage ' + was + ' -> ' + st); } break; }
    case 'TMR': { if (o.state === 1 && now >= o.exp) tmrGo(dev, o, 2, 4); const rem = o.state === 1 ? Math.max(0, Math.ceil((o.exp - now) / 1000) * 1000) : 0; if (rem !== o.value) { o.value = rem; afterChange(dev, o); } break; }
    case 'AVG': {
      const per = Math.max(1, o.win / Math.max(1, o.n)) * 1000;
      if (o._next === undefined || now >= o._next) {
        o._next = now + per; o.attempted++;
        const v = glueRead(dev, o.src); o.samples.push(v === undefined ? null : v); while (o.samples.length > o.n) o.samples.shift();
        const st = avgStats(o);
        if (v !== undefined) { if (v <= st.min) o.minTs = now; if (v >= st.max) o.maxTs = now; }
      }
      break;
    }
    case 'PC': {
      const g = glueObj(dev, o.input); o.fault = !g;
      if (g && !o.oos) {
        const v = pvOf(g.o), x = typeof v === 'number' ? v : 0;
        if (o._last === undefined) o._last = x;
        let dp = 0;
        if (isBin(g.o.t)) dp = (o._last === 0 && x === 1) ? 1 : 0;                         // a binary input counts rising edges
        else if (g.o.t === 'ACC') dp = x >= o._last ? x - o._last : x + g.o.max + 1 - o._last; // the accumulator wraps at Max_Pres_Value
        else dp = Math.max(0, x - o._last);
        o._last = x;
        if (dp > 0) { o.count += dp; o.value = Math.round((o.value + dp * o.scale) * 1e6) / 1e6; o.upd = now; S.dirty = true; afterChange(dev, o); }
      }
      break;
    }
    case 'LC': lcTick(dev, o, now); o.value = o.state; break;
    case 'CMD': cmdStep(dev, o, now); break;
    case 'PRG': {
      if (o._pend && now >= o._pend.at) { o.state = o._pend.to; o._pend = null; S.dirty = true; afterChange(dev, o); }
      if (o.runTarget) cmdWrite(dev, o.runTarget, o.state === 2 ? 1 : 0, o.prio);
      break;
    }
  }
}
function hvWrite(dev, o, pid, idx, vals, sp, prio) {
  const bad = c => new B.Err('error', 2, c), v = vals[0];
  const need = t => { if (!v || v.t !== t || vals.length !== 1) throw bad(9); return v.v; };
  if (pid === 81 && o.t !== 'AVG' && o.t !== 'CMD' && o.t !== 'GRP') { o.oos = need('boolean'); return; }
  switch (o.t) {
    case 'SG':
      if (pid === 85 || pid === 87) { const p = pid === 87 ? idx : prio === undefined ? 16 : prio; if (!(p >= 1 && p <= 16)) throw bad(pid === 87 ? 42 : 37); if (v && v.t === 'null') o.pa[p - 1] = null; else { const x = need('real'); if (x < o.min || x > o.max) throw bad(37); o.pa[p - 1] = x; } return; }
      if (pid === 104) { const x = need('real'); if (x < o.min || x > o.max) throw bad(37); o.rd = x; return; }
      if (pid === 88) { const x = need('unsigned'); if (x < 1 || x > 16) throw bad(37); sgApplyNull(dev, o); o.prio = x; o._force = true; return; }
      if (pid === 496) { if (idx !== undefined) throw bad(40); sgApplyNull(dev, o); o.targets = sp; o._force = true; return; }
      if (pid === 495) { if (vals.some(x => x.t !== 'string')) throw bad(9); if (idx === undefined) o.stageNames = vals.map(x => x.v); else { if (idx < 1 || idx > o.stages.length) throw bad(42); o.stageNames[idx - 1] = v.v; } return; }
      break;
    case 'TMR':
      if (pid === 85) { const x = need('unsigned'); if (x === 0) { if (o.state === 1) tmrGo(dev, o, 2, 5); return; } tmrStart(dev, o, x); return; }
      if (pid === 397) { const x = need('boolean'); if (x && o.state !== 1) tmrStart(dev, o, o.dflt); else if (!x && o.state !== 0) tmrGo(dev, o, 0, o.state === 1 ? 2 : 6); return; }
      if (pid === 393) { const x = need('unsigned'); if (x < o.min || x > o.max) throw bad(37); o.dflt = x; return; }
      if (pid === 88) { const x = need('unsigned'); if (x < 1 || x > 16) throw bad(37); o.prio = x; return; }
      if (pid === 54) { if (idx !== undefined) throw bad(40); o.targets = sp.map(refKey); return; }
      break;
    case 'AVG':
      if (pid === 124) { if (need('unsigned') !== 0) throw bad(37); o.samples = []; o.attempted = 0; o.minTs = o.maxTs = null; o._next = undefined; return; }
      if (pid === 147 || pid === 148) { const x = need('unsigned'); if (x < 1 || (pid === 148 && x > 1000)) throw bad(37); if (pid === 147) o.win = x; else o.n = x; o.samples = []; o.attempted = 0; o._next = undefined; return; }
      if (pid === 78) { if (!sp || sp.length !== 1 || sp[0].pid !== 85) throw bad(37); o.src = refKey(sp[0]); o.samples = []; o.attempted = 0; o._next = undefined; return; }
      break;
    case 'PC':
      if (pid === 176) { const x = need('real'); o.cbc = o.count; o.cct = Date.now(); o.adjust = x; o.value = Math.round((o.value + x) * 1e6) / 1e6; return; }
      if (pid === 85) { if (!o.oos) throw bad(40); o.value = need('real'); return; }
      if (pid === 188) { o.scale = need('real'); return; }
      if (pid === 22) { const x = need('real'); if (x < 0) throw bad(37); o.covInc = x; return; }
      if (pid === 180) { o.covPeriod = need('unsigned'); return; }
      break;
    case 'LC':
      if (pid === 218) { if (!sp) throw bad(9); if ((sp.type === 0 && sp.v > 100) || (sp.type === 1 && !o.levels.includes(sp.v) && sp.v !== 0)) throw bad(37); o.req = sp; o._reqAt = Date.now(); return; }
      if (pid === 142) { if (vals.length !== 2 || vals[0].t !== 'date' || vals[1].t !== 'time') throw bad(9); const d0 = vals[0].v, t0 = vals[1].v;
        o.start = d0[0] === 255 ? null : new Date(1900 + d0[0], d0[1] - 1, d0[2], t0[0] === 255 ? 0 : t0[0], t0[1] === 255 ? 0 : t0[1], t0[2] === 255 ? 0 : t0[2]).getTime(); return; }
      if (pid === 219) { o.dur = need('unsigned'); return; } if (pid === 213) { o.duty = need('unsigned'); return; }
      if (pid === 133) { o.enable = need('boolean'); return; } if (pid === 215) { o.baseline = need('real'); return; }
      break;
    case 'CMD':
      if (pid === 85) { const x = need('unsigned'); if (o.inProcess) throw new B.Err('error', 2, 82); if (x > o.actions.length) throw bad(37); cmdRun(dev, o, x); return; }
      break;
    case 'PRG':
      if (pid === 90) { const x = need('enumerated'); if (x > 5) throw bad(37); prgChange(dev, o, x); return; }
      break;
    case 'GG':
      if (pid === 345) { if (idx !== undefined) throw bad(40); o.members = sp.map(r => ({ object: refKey(r), prop: r.pid })); o.names = o.names.slice(0, o.members.length); return; }
      if (pid === 346) { if (vals.some(x => x.t !== 'string')) throw bad(9); if (idx === undefined) { if (vals.length !== o.members.length) throw bad(37); o.names = vals.map(x => x.v); } else { if (idx < 1 || idx > o.members.length) throw bad(42); o.names[idx - 1] = v.v; } return; }
      if (pid === 348) { o.reqUpd = need('unsigned'); return; }
      break;
  }
  throw bad(40);
}
const sgApplyNull = (dev, o) => o.targets.forEach(k => cmdWrite(dev, k, null, o.prio));    // release the old targets / priority
function prgChange(dev, o, x) {
  const now = Date.now(), st = o.state;
  const go = (to, via) => { if (via !== undefined) { o.state = via; o._pend = { to, at: now + 1000 }; } else { o.state = to; o._pend = null; } };
  switch (x) {
    case 0: break;
    case 1: if (st !== 0 && st !== 4) throw new B.Err('error', 2, 37); go(0, 1); break;          // load
    case 2: if (st === 2) break; if (st === 1 || st === 5) throw new B.Err('error', 2, 37); go(2); o.reason = 0; o.haltText = ''; break;   // run
    case 3: if (st !== 2 && st !== 3) throw new B.Err('error', 2, 37); go(4); o.reason = 0; o.haltText = 'halted by request'; break;    // halt
    case 4: go(2, 1); o.reason = 0; o.haltText = ''; break;                                     // restart
    case 5: go(0, 5); break;                                                                    // unload
  }
  o.change = 0; S.dirty = true;
  log('SYS', 'Program', key(o), '', PRG_CHANGE[x] + ': ' + PRG_STATE[st] + ' -> ' + PRG_STATE[o._pend ? o._pend.to : o.state]);
}
function parseShedLevel(r) {                                // BACnetShedLevel inside [3]
  const t = r.tag(); if (!t.ctx || t.num > 2) throw new B.Err('error', 2, 9);
  const v = t.num === 2 ? r.raw(4).readFloatBE(0) : r.uint(t.len); const c = r.tag(); if (!(c.ctx && c.close && c.num === 3)) throw new B.Err('reject', 4);
  return { type: t.num, v: t.num === 2 ? Math.round(v * 1e6) / 1e6 : v };
}
function hvJson(dev, o) {
  const f = { name: o.name, desc: o.desc };
  switch (o.t) {
    case 'SG': Object.assign(f, { presentValue: pvOf(o), presentStage: o.stage, stageName: o.stage ? o.stageNames[o.stage - 1] || '' : 'off', relinquishDefault: o.rd, priorityArray: o.pa,
      stages: o.stages.map((s0, i) => ({ name: o.stageNames[i] || '', limit: s0.limit, deadband: s0.db, values: s0.values.map(b0 => (b0 ? '1' : '0')).join('') })),
      targets: o.targets, priority: o.prio, units: o.units, min: o.min, max: o.max, oos: o.oos, fault: o.fault }); break;
    case 'TMR': { const sc = {}; TMR_TR.forEach((n, i) => { sc[n] = o.scv[i]; });
      Object.assign(f, { state: ['idle', 'running', 'expired'][o.state], remaining: o.state === 1 ? Math.round(Math.max(0, o.exp - Date.now()) / 1000) : 0, defaultTimeout: o.dflt / 1000, initialTimeout: o.initial / 1000,
        expires: dtText(o.state === 1 ? o.exp : null), lastTransition: o.last ? TMR_TR[o.last - 1] : 'none', targets: o.targets, stateChangeValues: sc, priority: o.prio, minimum: o.min / 1000, maximum: o.max / 1000, oos: o.oos, fault: o.fault }); break; }
    case 'AVG': { const st = avgStats(o); Object.assign(f, { source: o.src, windowInterval: o.win, windowSamples: o.n, minimum: st.valid ? st.min : null, average: st.valid ? Math.round(st.avg * 1000) / 1000 : null, maximum: st.valid ? st.max : null,
      variance: st.valid ? Math.round(st.vari * 1000) / 1000 : null, validSamples: st.valid, attemptedSamples: o.attempted, minimumAt: dtText(o.minTs), maximumAt: dtText(o.maxTs) }); break; }
    case 'PC': Object.assign(f, { presentValue: o.value, count: o.count, input: o.input, scaleFactor: o.scale, units: o.units, adjustValue: o.adjust, countBeforeChange: o.cbc, countChangeTime: dtText(o.cct), updateTime: dtText(o.upd), covInc: o.covInc, covPeriod: o.covPeriod, oos: o.oos, fault: o.fault }); break;
    case 'LC': { const sl = l => ({ [['percent', 'level', 'amount'][l.type]]: l.v });
      Object.assign(f, { state: SHED[o.state], requestedShedLevel: sl(o.req), actualShedLevel: sl(o.actual), startTime: dtText(o.start), shedDuration: o.dur, dutyWindow: o.duty, enable: o.enable,
        shedLevels: o.levels, shedLevelDescriptions: o.levelDesc, fullDutyBaseline: o.baseline, stateDescription: o.stateDesc, target: o.target, priority: o.prio, nonCompliant: o.nonCompliant }); break; }
    case 'CMD': Object.assign(f, { presentValue: o.value, inProcess: o.inProcess, allWritesSuccessful: o.allOk,
      actions: o.actions.map(a0 => ({ text: a0.text || '', commands: a0.cmds.map(c0 => Object.assign({ object: c0.object, value: c0.value }, c0.prop && c0.prop !== 85 ? { property: c0.prop } : {}, c0.prio ? { priority: c0.prio } : {}, c0.delay ? { postDelay: c0.delay } : {}, c0.quit ? { quitOnFailure: true } : {}, c0.ok === false ? { writeSuccessful: false } : {})) })) }); break;
    case 'PRG': Object.assign(f, { state: PRG_STATE[o.state], reasonForHalt: ['normal', 'load-failed', 'internal', 'program', 'other'][o.reason] || o.reason, descriptionOfHalt: o.haltText, location: o.location, instanceOf: o.instanceOf, runTarget: o.runTarget, priority: o.prio, oos: o.oos, fault: o.fault }); break;
    case 'GRP': Object.assign(f, { members: o.members.map(m => ({ object: m.object, properties: m.props.map(p => B.PN[p] || p) })),
      values: o.members.map(m => { const g = glueObj(dev, m.object); const r0 = {}; for (const p of m.props) { try { r0[B.PN[p] || p] = g && g.d === dev ? jsonProp(dev, g.o, p) : 'unknown-object'; } catch (e) { r0[B.PN[p] || p] = 'error'; } } return { object: m.object, values: r0 }; }) }); break;
    case 'GG': Object.assign(f, { members: o.members.map((m, i) => ({ object: m.object, property: B.PN[m.prop] || m.prop, name: o.names[i] || '', value: (() => { const g = glueObj(dev, m.object); try { return g ? jsonProp(g.d, g.o, m.prop) : 'unknown-object'; } catch (e) { return 'error'; } })() })),
      memberStatusFlags: ['in-alarm', 'fault', 'overridden', 'out-of-service'].filter((_, i) => ggFlags(dev, o)[i]), requestedUpdateInterval: o.reqUpd, oos: o.oos, fault: o.fault }); break;
  }
  const settable = { SG: ['value', 'release', 'relinquishDefault', 'command', 'stages', 'targets', 'priority', 'units', 'min', 'max'], TMR: ['start', 'stop', 'expire', 'defaultTimeout', 'targets', 'stateChangeValues', 'priority', 'minimum', 'maximum'],
    AVG: ['source', 'windowInterval', 'windowSamples', 'reset'], PC: ['input', 'scaleFactor', 'units', 'adjust', 'covInc', 'covPeriod', 'value'], LC: ['requestedShedLevel', 'startTime', 'shedDuration', 'dutyWindow', 'enable', 'shedLevels', 'shedLevelDescriptions', 'fullDutyBaseline', 'stateDescription', 'target', 'priority', 'nonCompliant'],
    CMD: ['actions', 'run'], PRG: ['programChange', 'location', 'instanceOf', 'runTarget', 'priority'], GRP: ['members'], GG: ['members', 'requestedUpdateInterval'] }[o.t];
  return { object: key(o), type: XN[o.t], fields: f, settable: ['name', 'desc'].concat(settable, ['SG', 'TMR', 'PC', 'LC', 'PRG', 'GG'].includes(o.t) ? ['oos', 'fault'] : []) };
}
function jsonProp(dev, o, p) {                              // a member's property for the API: present values as numbers/text, the rest as stored
  if (p === 85) { const v = pvOf(o); return VK[o.t] ? vText(o, v) : v; } if (p === 77) return o.name; if (p === 28) return o.desc || ''; if (p === 117) return o.units;
  if (p === 111) return ['in-alarm', 'fault', 'overridden', 'out-of-service'].filter((_, i) => flagsOf(o)[i]); if (p === 36) return STATE_NAME[o.ev ? o.ev.state : 0];
  propRead(dev, o, p); return '(read over BACnet)';
}
function hvApply(dev, o, b) {
  const num = (v, n) => { const x = Number(v); if (v === '' || v === null || typeof v === 'boolean' || !isFinite(x)) throw new Error(n + ' must be a number'); return x; };
  const int = (v, n, lo, hi) => { const x = num(v, n); if (!Number.isInteger(x) || x < lo || x > hi) throw new Error(n + ' must be a whole number ' + lo + '-' + hi); return x; };
  const arr = (v, n) => { if (!Array.isArray(v)) throw new Error(n + ' must be a list'); return v; };
  for (const k of Object.keys(b)) {
    const v = b[k];
    if (k === 'name') { o.name = String(v); continue; } if (k === 'desc') { o.desc = String(v); continue; }
    if ((k === 'oos' || k === 'fault') && o.oos !== undefined) { o[k] = !!v; continue; }
    switch (o.t + '.' + k) {
      case 'SG.value': o.pa[7] = num(v, 'value'); continue; case 'SG.release': if (v) o.pa[7] = null; continue; case 'SG.relinquishDefault': o.rd = num(v, k); continue;
      case 'SG.command': for (const c of [].concat(v)) { const p = int(c.priority, 'priority', 1, 16); o.pa[p - 1] = c.value === null || c.value === undefined ? null : num(c.value, 'value'); } continue;
      case 'SG.stages': { const st = arr(v, k).map((s0, i) => { const vals = Array.isArray(s0.values) ? s0.values.map(Boolean) : /^[01]+$/.test(String(s0.values)) ? [...String(s0.values)].map(c => c === '1') : null;
        if (!vals) throw new Error('stage ' + (i + 1) + ': values is "101" (one digit per target) or [true,false,true]'); return { limit: num(s0.limit, 'stage limit'), db: s0.deadband === undefined ? 0 : num(s0.deadband, 'deadband'), values: vals }; });
        if (!st.length) throw new Error('give at least one stage'); for (let i = 1; i < st.length; i++) if (st[i].limit <= st[i - 1].limit) throw new Error('stage limits must go up');
        o.stages = st; o.stageNames = st.map((s0, i) => (v[i].name !== undefined ? String(v[i].name) : o.stageNames[i] || 'Stage ' + (i + 1))); o.stage = 0; o._force = true; continue; }
      case 'SG.targets': sgApplyNull(dev, o); o.targets = glueCheck(dev, arr(v, k), 'target'); o._force = true; continue;
      case 'SG.priority': sgApplyNull(dev, o); o.prio = int(v, k, 1, 16); o._force = true; continue;
      case 'SG.units': o.units = int(v, k, 0, 65535); continue; case 'SG.min': o.min = num(v, k); continue; case 'SG.max': o.max = num(v, k); continue;
      case 'TMR.start': tmrStart(dev, o, v === true ? o.dflt : Math.round(num(v, 'start (seconds)') * 1000)); continue;
      case 'TMR.stop': if (v && o.state !== 0) tmrGo(dev, o, 0, o.state === 1 ? 2 : 6); continue;
      case 'TMR.expire': if (v && o.state === 1) tmrGo(dev, o, 2, 5); continue;
      case 'TMR.defaultTimeout': o.dflt = Math.round(num(v, k) * 1000); continue; case 'TMR.minimum': o.min = Math.round(num(v, k) * 1000); continue; case 'TMR.maximum': o.max = Math.round(num(v, k) * 1000); continue;
      case 'TMR.targets': o.targets = glueCheck(dev, arr(v, k), 'target'); continue; case 'TMR.priority': o.prio = int(v, k, 1, 16); continue;
      case 'TMR.stateChangeValues': for (const n of Object.keys(v)) { const i = TMR_TR.indexOf(n); if (i < 0) throw new Error('stateChangeValues keys are ' + TMR_TR.join(', ')); o.scv[i] = v[n] === undefined ? null : v[n]; } continue;
      case 'AVG.source': if (v && !glueObj(dev, v)) throw new Error('source ' + v + ' does not exist'); o.src = String(v); o.samples = []; o.attempted = 0; o._next = undefined; continue;
      case 'AVG.windowInterval': o.win = int(v, k, 1, 31536000); o.samples = []; o.attempted = 0; o._next = undefined; continue;
      case 'AVG.windowSamples': o.n = int(v, k, 1, 1000); o.samples = []; o.attempted = 0; o._next = undefined; continue;
      case 'AVG.reset': if (v) { o.samples = []; o.attempted = 0; o.minTs = o.maxTs = null; o._next = undefined; } continue;
      case 'PC.input': if (v && !glueObj(dev, v)) throw new Error('input ' + v + ' does not exist'); o.input = String(v); o._last = undefined; continue;
      case 'PC.scaleFactor': o.scale = num(v, k); continue; case 'PC.units': o.units = int(v, k, 0, 65535); continue; case 'PC.covInc': o.covInc = num(v, k); continue; case 'PC.covPeriod': o.covPeriod = int(v, k, 0, 86400); continue;
      case 'PC.adjust': { const x = num(v, k); o.cbc = o.count; o.cct = Date.now(); o.adjust = x; o.value = Math.round((o.value + x) * 1e6) / 1e6; continue; }
      case 'PC.value': o.value = num(v, k); continue;
      case 'LC.requestedShedLevel': { const t = ['percent', 'level', 'amount'].findIndex(n => v && v[n] !== undefined); if (t < 0) throw new Error('requestedShedLevel is {"percent": 80}, {"level": 2} or {"amount": 25.5}');
        const x = t === 2 ? num(v.amount, 'amount') : int(v[['percent', 'level'][t]], ['percent', 'level'][t], 0, t === 0 ? 100 : 4294967295); o.req = { type: t, v: x }; o._reqAt = Date.now(); continue; }
      case 'LC.startTime': o.start = dtParse(v, k); continue; case 'LC.shedDuration': o.dur = int(v, k, 0, 525600); continue; case 'LC.dutyWindow': o.duty = int(v, k, 0, 1440); continue;
      case 'LC.enable': o.enable = !!v; continue; case 'LC.shedLevels': o.levels = arr(v, k).map(x => int(x, 'shed level', 0, 4294967295)); continue;
      case 'LC.shedLevelDescriptions': o.levelDesc = arr(v, k).map(String); continue; case 'LC.fullDutyBaseline': o.baseline = num(v, k); continue; case 'LC.stateDescription': o.stateDesc = String(v); continue;
      case 'LC.target': if (o.target) cmdWrite(dev, o.target, null, o.prio); if (v && !glueObj(dev, v)) throw new Error('target ' + v + ' does not exist'); o.target = String(v || ''); continue;
      case 'LC.priority': if (o.target) cmdWrite(dev, o.target, null, o.prio); o.prio = int(v, k, 1, 16); continue; case 'LC.nonCompliant': o.nonCompliant = !!v; continue;
      case 'CMD.actions': o.actions = arr(v, k).map((a0, i) => ({ text: String(a0.text || ''), cmds: arr(a0.commands || [], 'action ' + (i + 1) + ' commands').map(c => {
        if (!glueObj(dev, c.object)) throw new Error('action ' + (i + 1) + ': object ' + c.object + ' does not exist');
        const prop = c.property === undefined ? 85 : pidOf(c.property); if (prop !== 85 && prop !== 81) throw new Error('a command writes present-value (85) or out-of-service (81)');
        return { object: String(c.object), prop, value: c.value === undefined ? null : c.value, prio: c.priority === undefined ? 0 : int(c.priority, 'priority', 1, 16), delay: c.postDelay === undefined ? 0 : int(c.postDelay, 'postDelay', 0, 86400), quit: !!c.quitOnFailure };
      }) })); continue;
      case 'CMD.run': { const x = int(v, k, 0, o.actions.length); if (o.inProcess) throw new Error('an action is still running'); cmdRun(dev, o, x); continue; }
      case 'PRG.programChange': { const x = typeof v === 'number' ? v : PRG_CHANGE.indexOf(String(v)); if (!(x >= 0 && x <= 5)) throw new Error('programChange is one of ' + PRG_CHANGE.join(', '));
        try { prgChange(dev, o, x); } catch (e) { throw new Error('cannot ' + PRG_CHANGE[x] + ' a program that is ' + PRG_STATE[o.state]); } continue; }
      case 'PRG.location': o.location = String(v); continue; case 'PRG.instanceOf': o.instanceOf = String(v); continue;
      case 'PRG.runTarget': if (o.runTarget) cmdWrite(dev, o.runTarget, null, o.prio); if (v && !glueObj(dev, v)) throw new Error('runTarget ' + v + ' does not exist'); o.runTarget = String(v || ''); continue;
      case 'PRG.priority': if (o.runTarget) cmdWrite(dev, o.runTarget, null, o.prio); o.prio = int(v, k, 1, 16); continue;
      case 'GRP.members': o.members = arr(v, k).map(m => { const ob = typeof m === 'string' ? m : m.object; if (!/^[A-Z]+:\d+$/.test(String(ob)) || !dev._idx[ob]) throw new Error('group member ' + ob + ' is not an object of this device');
        const ps = (typeof m === 'string' ? [85] : m.properties || [85]).map(p => { const x = pidOf(p); if (x === undefined) throw new Error('unknown property ' + p); return x; }); return { object: String(ob), props: ps }; }); continue;
      case 'GG.members': { const ms = arr(v, k).map(m => { const ob = typeof m === 'string' ? m : m.object; if (!keyRef(ob)) throw new Error('bad member ' + ob + ': use "AI:1" or "1002/AI:1"');
        const p = typeof m === 'string' ? 85 : pidOf(m.property || 85); if (p === undefined) throw new Error('unknown property ' + m.property); return { object: String(ob), prop: p, name: typeof m === 'object' && m.name ? String(m.name) : '' }; });
        o.members = ms.map(m => ({ object: m.object, prop: m.prop })); o.names = ms.map(m => m.name); continue; }
      case 'GG.requestedUpdateInterval': o.reqUpd = int(v, k, 0, 86400); continue;
    }
    throw new Error('"' + k + '" cannot be set on ' + XN[o.t] + ' (settable: ' + hvJson(dev, o).settable.join(', ') + ')');
  }
}

// ------------------------------------------------------------- device builder
const COUNTS = { analogInputs: 'AI', analogOutputs: 'AO', analogValues: 'AV', binaryInputs: 'BI', binaryOutputs: 'BO', binaryValues: 'BV', multiStateInputs: 'MSI', multiStateOutputs: 'MSO', multiStateValues: 'MSV', trendLogs: 'TL', schedules: 'SCH' };
const TYPEKEY = { calendar: 'CAL', eventEnrollment: 'EE', loop: 'LP', lifeSafetyPoint: 'LSP', lifeSafetyZone: 'LSZ', accumulator: 'ACC', accessDoor: 'AD', accessPoint: 'AP', notificationClass: 'NC', trendLog: 'TL', schedule: 'SCH', analogInput: 'AI', analogOutput: 'AO', analogValue: 'AV', binaryInput: 'BI', binaryOutput: 'BO', binaryValue: 'BV', multiStateInput: 'MSI', multiStateOutput: 'MSO', multiStateValue: 'MSV', staging: 'SG', timer: 'TMR', averaging: 'AVG', pulseConverter: 'PC', loadControl: 'LC', command: 'CMD', program: 'PRG', group: 'GRP', globalGroup: 'GG',
  bitStringValue: 'BSV', characterStringValue: 'CSV', datePatternValue: 'DPV', dateValue: 'DV', dateTimePatternValue: 'DTPV', dateTimeValue: 'DTV', integerValue: 'IV', largeAnalogValue: 'LAV',
  octetStringValue: 'OSV', positiveIntegerValue: 'PIV', timePatternValue: 'TPV', timeValue: 'TV', structuredView: 'SV', networkPort: 'NP', trendLogMultiple: 'TLM', eventLog: 'EL' };
function mkObj(t, i, simulate) {
  if (XO[t]) return mkXO(t, i);
  if (t === 'NC') return mkNC(i);
  if (t === 'TL') return mkTL(i, null);
  if (t === 'TLM') return mkTLM(i, null);
  if (t === 'EL') return mkEL(i);
  if (t === 'SCH') return mkSCH(i);
  const o = { t, i, name: t + '_' + i, desc: 'Simulated ' + t + ' ' + i, oos: false, fault: false, alarm: false };
  if (isAn(t)) { o.units = 62; o.covInc = 0.5; o.value = 21; }
  if (isBin(t)) { o.value = 0; }
  if (isMs(t)) { o.states = 3; o.stateText = ['Off', 'Low', 'High']; o.value = 1; }
  if (t === 'AO') { o.units = 98; o.covInc = 1; o.pa = Array(16).fill(null); o.rd = 0; }
  if (t === 'BO') { o.pa = Array(16).fill(null); o.rd = 0; }
  if (t === 'MSO') { o.pa = Array(16).fill(null); o.rd = 1; }
  if (simulate) {
    if (t === 'AI') o.sim = { mode: 'sine', min: 15, max: 30, period: 600 + 37 * (i % 17), phase: i };
    if (t === 'BI') o.sim = { mode: 'toggle', period: 20 + 3 * (i % 11) };
    if (t === 'MSI') o.sim = { mode: 'random', period: 30 };
  }
  initAlarm(o);
  return o;
}
function presets(dev) {
  const Pz = (k, patch) => { const o = dev._idx[k]; if (o) Object.assign(o, patch); };
  Pz('AI:1', { name: 'AHU_SupplyAirTemp', desc: 'Supply air temperature', sim: { mode: 'sine', min: 18, max: 22, period: 900 } });
  Pz('AI:2', { name: 'Room_Temp', desc: 'Room temperature', sim: { mode: 'sine', min: 20, max: 25, period: 1800, phase: 1 } });
  Pz('AI:3', { name: 'Room_RH', desc: 'Room relative humidity', units: 29, covInc: 1, sim: { mode: 'sine', min: 40, max: 60, period: 1200, phase: 2 } });
  Pz('AI:4', { name: 'HeatingValve_Feedback', units: 98, covInc: 1, sim: { mode: 'follow', source: 'AO:1', lag: 8 } });
  Pz('AI:5', { name: 'SupplyFan_Amps', units: 3, sim: { mode: 'follow', source: 'BO:1', gain: 6.2, lag: 4 } });
  Pz('AO:1', { name: 'HeatingValve_Cmd', desc: 'Heating valve command' });
  Pz('BO:1', { name: 'SupplyFan_Cmd', desc: 'Supply fan start/stop', activeText: 'Run', inactiveText: 'Stop' });
  Pz('BI:1', { name: 'SupplyFan_Status', activeText: 'Running', inactiveText: 'Stopped', sim: { mode: 'follow', source: 'BO:1', delay: 3 } });
  Pz('BI:2', { name: 'SupplyFan_Fault', activeText: 'Fault', inactiveText: 'Normal', sim: { mode: 'static' } });
}
// ------------------------------------------------------------- Database_Revision (135 clause 12.11.35): goes up whenever an object is created
// or deleted, or any Object_Name or Object_Identifier changes. Checked from a signature of the device's objects after every change, so
// every path (API, BACnet writes, EDE import, sim page) counts once. Never goes back, even for a device deleted and created again.
function dbSig(d) {
  const s = d.inst + '\u0001' + d.name + '\u0001' + d.objs.map(o => key(o) + '\u0002' + o.name).join('\u0001');
  let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16) + ':' + d.objs.length;
}
function dbSet(d, v, why) {
  const old = d.dbRev || 1; d.dbRev = v; S.revs[d.inst] = v; S.dirty = true;
  if (old !== v) log('SYS', 'Database_Revision', 'DEV:' + d.inst, '', old + ' -> ' + v + ' (' + why + ')');
}
function dbCheck(d, why) {
  const sig = dbSig(d);
  if (d.dbSig === undefined) { d.dbSig = sig; S.dirty = true; return; }                     // first look (new device or older state file)
  if (sig !== d.dbSig) { d.dbSig = sig; dbSet(d, (d.dbRev || 1) + 1, why || 'objects or names changed'); }
}
const dbCheckAll = why => { for (const d of S.devices) dbCheck(d, why); };
function buildDevice(cfg) {
  const dev = cfg.objs ? cfg : {
    inst: cfg.deviceInstance, name: cfg.deviceName || 'SimDevice-' + cfg.deviceInstance, desc: cfg.description || 'BACnet simulator device',
    vendorId: cfg.vendorId === undefined ? 999 : cfg.vendorId, vendorName: cfg.vendorName || 'Node-RED BACnet Simulator',
    model: cfg.modelName || 'NR-BACSIM-1', fw: cfg.firmwareRevision || '1.0.0', appVer: cfg.applicationSoftwareVersion || '1.0.0',
    dbRev: cfg.databaseRevision || 1, mac: cfg.mac, objs: []
  };
  if (!Number.isInteger(dev.inst) || dev.inst < 0 || dev.inst > 4194302) throw new Error('deviceInstance must be 0..4194302');
  if (S.devices.some(d => d.inst === dev.inst)) throw new Error('duplicate deviceInstance ' + dev.inst);
  if (!Number.isInteger(dev.mac) || dev.mac < 1 || dev.mac > 254 || S.devices.some(d => d.mac === dev.mac)) {   // 1-byte virtual MAC (255 = broadcast)
    dev.mac = undefined; for (let m = 1; m <= 254; m++) if (!S.devices.some(d => d.mac === m)) { dev.mac = m; break; }
  }
  if (!dev.mac) throw new Error('virtual network full: max 254 devices');
  if (!cfg.objs) {
    const sim = cfg.simulate !== false, cnt = cfg.objects || {};
    for (const k in COUNTS) for (let i = 1; i <= (cnt[k] || 0); i++) dev.objs.push(mkObj(COUNTS[k], i, sim));
    if (cnt.trendLogs !== undefined) dev.noAutoTL = true;               // the user chose how many (0 = none)
    if (cnt.schedules !== undefined) dev.noAutoSCH = true;
    const tls = dev.objs.filter(o => o.t === 'TL'), srcs = dev.objs.filter(o => isAn(o.t) || isBin(o.t));
    tls.forEach((o, n) => { if (!o.src && srcs.length) o.src = key(srcs[n % srcs.length]); });   // trend logs record different points
    devIdx(dev); if (sim) presets(dev);
    for (const d of cfg.objectList || []) {            // explicit objects override/extend
      const t = TYPEKEY[d.type] || d.type; if (!OT[t] && OT[t] !== 0) throw new Error('unsupported object type ' + d.type);
      const o = Object.assign(mkObj(t, d.instance, false), d.props || {}, { name: d.name || t + '_' + d.instance });
      ['desc', 'units', 'value', 'covInc', 'states', 'stateText', 'sim', 'rd', 'prio', 'ack'].forEach(f => { if (d[f] !== undefined) o[f] = d[f]; });
      if (d.alarm) applyAlarm(o, d.alarm); if (t === 'NC') applyNC(o, d);
      dev.objs = dev.objs.filter(x => key(x) !== key(o)); dev.objs.push(o);
    }
  }
  ensureAlarmObjs(dev);   // two notification classes per device; alarm defaults for AI/BI (also upgrades older state files)
  devIdx(dev);
  if (!cfg.objs && cfg.structuredView) svBuild(dev, true);
  const prev = S.revs[dev.inst] || 0;
  if (prev >= (dev.dbRev || 1) && !(cfg.objs && cfg.dbSig && cfg.dbRev === prev)) {   // created again (EDE replace, delete + add): carry on counting
    dev.dbRev = prev + 1; delete dev.dbSig; log('SYS', 'Database_Revision', 'DEV:' + dev.inst, '', 'device created again: revision continues at ' + dev.dbRev);
  }
  S.revs[dev.inst] = Math.max(prev, dev.dbRev || 1); dbCheck(dev);
  S.devices.push(dev); S.dirty = true; return dev;
}
function defaultConfig() {
  return [
    { deviceInstance: 1001, deviceName: 'AHU-1 Simulator', objects: { analogInputs: 50, analogOutputs: 20, analogValues: 100, binaryInputs: 50, binaryOutputs: 20, binaryValues: 100 } },
    { deviceInstance: 1002, deviceName: 'VAV-Controller Simulator', objects: { analogInputs: 10, analogOutputs: 5, analogValues: 10, binaryInputs: 10, binaryOutputs: 5, binaryValues: 10, multiStateInputs: 3, multiStateValues: 3 } },
    { deviceInstance: 1003, deviceName: 'Boiler Simulator', objects: { analogInputs: 8, analogOutputs: 2, binaryInputs: 6, binaryOutputs: 2 } }
  ];
}
function load(msg) {
  S.devices = []; S.subs = []; S.pending = [];
  let loaded = false;
  if (msg.topic === 'load') {
    try {
      const j = JSON.parse(String(msg.payload));
      if (j.revs && typeof j.revs === 'object') S.revs = j.revs;
      for (const d of j.devices || []) buildDevice(d);
      if (j.iAmMode) S.iAmMode = j.iAmMode; if (j.cfg) Object.assign(S.cfg, j.cfg); loaded = Array.isArray(j.devices);
    } catch (e) { node.warn('state file unreadable, using defaults: ' + e.message); S.devices = []; }
  }
  if (!loaded) for (const c of defaultConfig()) buildDevice(c);
  S.dirty = true;
  log('SYS', 'Load', '', '', S.devices.length + ' devices on virtual network ' + S.cfg.network + ', UDP port ' + PORT);
}

// ------------------------------------------------------------- simulation tick
function simStep(dev, o, t, dt) {
  const s = o.sim; if (!s || o.pa || o.oos) return;
  const an = isAn(o.t), bn = isBin(o.t); let v = o.value;
  switch (s.mode) {
    case 'ramp': { const lo = s.min ?? 0, hi = s.max ?? 100; s.dir = s.dir || 1; v += s.dir * (s.rate ?? 1) * dt; if (v >= hi) { v = hi; s.dir = -1; } if (v <= lo) { v = lo; s.dir = 1; } break; }
    case 'random':
      if (an) { const lo = s.min ?? 0, hi = s.max ?? 100, st = s.step ?? (hi - lo) * 0.05; v = Math.min(hi, Math.max(lo, v + (Math.random() * 2 - 1) * st)); }
      else if (t >= (s._next || 0)) { s._next = t + (s.period || 30); v = bn ? (Math.random() < 0.5 ? 0 : 1) : 1 + Math.floor(Math.random() * o.states); }
      break;
    case 'sine': { const lo = s.min ?? 0, hi = s.max ?? 100; v = (lo + hi) / 2 + (hi - lo) / 2 * Math.sin(2 * Math.PI * t / (s.period || 600) + (s.phase || 0)); if (s.noise) v += (Math.random() - 0.5) * s.noise; break; }
    case 'toggle': if (t >= (s._next || 0)) { if (s._next) v = 1 - v; s._next = t + (s.period || 30); } break;
    case 'follow': {
      const src = dev._idx[s.source]; if (!src) break; const sv = pvOf(src);
      if (an) { const tg = sv * (s.gain ?? 1) + (s.offset ?? 0); v += (tg - v) * (1 - Math.exp(-dt / (s.lag || 5))); }
      else { if (sv !== s._p) { s._p = sv; s._since = t; } if (t - (s._since || 0) >= (s.delay || 0)) v = bn && s.invert ? 1 - sv : sv; }
      break;
    }
    default: return;
  }
  o.value = an ? Math.round(v * 100) / 100 : v;
}
function tick() {
  const nowMs = Date.now(), t = nowMs / 1000, dt = Math.min(5, Math.max(0.1, (nowMs - S.lastTick) / 1000)); S.lastTick = nowMs; S.tickN++;
  for (const d of S.devices) for (const o of d.objs) { if (XO[o.t]) xoTick(d, o, nowMs, dt); simStep(d, o, t, dt); evalAlarm(d, o, nowMs); if (o.t === 'TL') tlTick(d, o, nowMs); else if (o.t === 'SCH') schTick(d, o, nowMs); else if (o.t === 'TLM') tlmTick(d, o, nowMs); else if (o.t === 'EL') elTick(d, o, nowMs); }
  if (S.alarmQ.length) flushQueue();
  S.subs = S.subs.filter(s => !s.expires || s.expires > nowMs);
  S.fdt = S.fdt.filter(e => { if (e.expires > nowMs) return true; log('SYS', 'FDT', '', e.ip + ':' + e.port, 'foreign device registration expired'); return false; });
  const seen = new Set();
  for (const s of S.subs) {
    const k = s.dev + '/' + s.obj; if (seen.has(k)) continue; seen.add(k);
    const d = S.devices.find(x => x.inst === s.dev), o = d && d._idx[s.obj]; if (o) covScan(d, o);
  }
  for (const p of S.pending.slice()) {
    if (p.next > nowMs) continue;
    if (p.tries >= 3) { S.pending.splice(S.pending.indexOf(p), 1); log('SYS', 'COV', '', p.ip + ':' + p.port, 'confirmed notification invoke=' + p.inv + ' unacknowledged, dropped'); continue; }
    p.tries++; p.next = nowMs + 3000; const d = S.devices.find(x => x.inst === p.dev); if (d) send(d, p.buf, p.ip, p.port, (p.svc || 'ConfirmedCOVNotification') + '(retry)', 'invoke=' + p.inv);
  }
  if (S.iAmMode === 'broadcast' && S.tickN % 300 === 1) announceRouter();
  if (S.tickN % 5 === 0) dbCheckAll();
  if (S.dirty && S.tickN % 30 === 0) save();
}
function save() {
  S.dirty = false;
  out[2].push({ payload: JSON.stringify({ version: 3, iAmMode: S.iAmMode, cfg: S.cfg, revs: S.revs, devices: S.devices }, (k, v) => k[0] === '_' ? undefined : v, 1) });
}


// ------------------------------------------------------------- restart and EDE import
// restartSim() behaves like stopping and starting the program: the state is written, everything runtime (COV subscriptions, unacknowledged
// notifications, learned device addresses, simulation counters) is dropped and the devices are rebuilt from the saved form.
// The BBMD foreign device table is kept, so remote clients stay registered.
function restartSim(why) {
  const snap = JSON.parse(JSON.stringify({ iAmMode: S.iAmMode, cfg: S.cfg, devices: S.devices }, (k, v) => (k[0] === '_' ? undefined : v)));
  S.subs = []; S.pending = []; S.alarmQ = []; S.bind = {}; S.askAt = {}; S.devices = [];
  for (const d of snap.devices) buildDevice(d);
  S.tickN = 0; S.lastTick = Date.now(); S.dirty = true; save();
  log('SYS', 'Restart', '', '', (why || 'restart') + ': ' + S.devices.length + ' devices on virtual network ' + S.cfg.network + ', COV subscriptions cleared');
}
const UPD_FIELDS = ['units', 'states', 'stateText', 'activeText', 'inactiveText', 'hi', 'lo', 'maxOut', 'minOut', 'prio', 'ack', 'accepted', 'alarmValues', 'lsAlarmValues', 'faultValues', 'members', 'nodeType', 'nodeSubtype', 'subs', 'annots'];
function mergeDevice(old, neu, opt, rep) {
  let changed = false;
  if (neu.name && neu.name !== old.name) { old.name = neu.name; changed = true; }
  if (neu.desc && neu.desc !== 'BACnet simulator device' && neu.desc !== old.desc) { old.desc = neu.desc; changed = true; }
  const seen = new Set();
  for (const n of neu.objs) {
    const k = key(n), o = old._idx[k]; seen.add(k);
    if (!o) { old.objs.push(n); rep.added++; changed = true; continue; }
    if (n._gen) { rep.unchanged++; continue; }                        // NC/SCH/TL the converter invented: never overwrite the real ones
    const x = n._x || {}; let hit = false;
    const set = (f, v) => { if (JSON.stringify(o[f]) !== JSON.stringify(v)) { o[f] = v; hit = true; } };
    if (n.name && n.name !== o.name) set('name', n.name);
    if (x.desc && n.desc !== o.desc) set('desc', n.desc);
    for (const f of UPD_FIELDS) if (x[f]) set(f, n[f]);
    if (x.sim && o.sim && n.sim) { for (const f of ['min', 'max']) if (n.sim[f] !== undefined && o.sim[f] !== n.sim[f]) { o.sim[f] = n.sim[f]; hit = true; } }
    if (opt.updateValues && x.value) {
      if (o.pa) { if (o.rd !== n.rd) { o.rd = n.rd; hit = true; } } else set('value', n.value);
    }
    if (hit) { rep.updated++; changed = true; } else rep.unchanged++;
  }
  if (opt.removeMissing) {
    const keep = old.objs.filter(o => seen.has(key(o)) || o.t === 'NC' || o.t === 'SCH' || o.t === 'TL' || o.t === 'NP');
    rep.removed += old.objs.length - keep.length; if (keep.length !== old.objs.length) { old.objs = keep; changed = true; }
  }
  for (const o of old.objs) { initAlarm(o); if (XO[o.t]) xoInit(o); if (o.t === 'TLM' || o.t === 'EL') initLog(o, old); }
  devIdx(old);
  if (changed && !opt.dry) { S.subs = S.subs.filter(s => s.dev !== old.inst || old._idx[s.obj]); }
  return changed;
}
function edeImport(b) {
  if (typeof EDE === 'undefined') throw new Error('this build has no EDE converter');
  const files = (Array.isArray(b.files) ? b.files : []).filter(f => f && typeof f.text === 'string');
  if (!files.length) throw new Error('no files were uploaded');
  const mode = b.mode || 'update'; if (!['replace', 'add', 'update'].includes(mode)) throw new Error('mode must be replace, add or update');
  const opt = { sim: b.sim === 'static' ? 'static' : 'default', network: S.cfg.network, iAm: S.iAmMode, noMac: mode !== 'replace', vendorId: 999, macs: {} };
  const res = EDE.build(files, opt);
  const rep = { mode, dryRun: !!b.dryRun, files: res.info, warnings: res.warnings, devices: [], restarted: false };
  const plan = [];
  for (const d of res.state.devices) {
    const old = mode === 'replace' ? null : S.devices.find(x => x.inst === d.inst);
    const e = { inst: d.inst, name: d.name, objects: d.objs.filter(o => !o._gen).length, action: old ? (mode === 'add' ? 'skipped (already exists)' : 'updated') : 'new' };
    if (old && mode === 'update') {            // dry run on a copy so the report is the same for Preview and Import
      const cp = JSON.parse(JSON.stringify(old, (k, v) => (k[0] === '_' ? undefined : v))); devIdx(cp);
      const r = { added: 0, updated: 0, removed: 0, unchanged: 0 };
      const nd = JSON.parse(JSON.stringify(d));
      mergeDevice(cp, nd, { removeMissing: !!b.removeMissing, updateValues: !!b.updateValues, dry: true }, r); Object.assign(e, r);
    } else if (!old) e.added = d.objs.length;
    plan.push({ d, old, e }); rep.devices.push(e);
  }
  if (mode === 'replace') rep.removedDevices = S.devices.length;
  else if (b.removeMissingDevices) rep.removedDevices = S.devices.filter(x => !res.state.devices.some(d => d.inst === x.inst)).length;
  if (b.dryRun) return rep;
  if (mode === 'replace') { S.devices = []; S.subs = []; S.pending = []; S.alarmQ = []; }
  else if (b.removeMissingDevices) { const keep = new Set(res.state.devices.map(d => d.inst)); S.devices = S.devices.filter(x => keep.has(x.inst)); S.subs = S.subs.filter(s => keep.has(s.dev)); }
  for (const p of plan) {
    if (p.old && mode === 'update') { const r = { added: 0, updated: 0, removed: 0, unchanged: 0 }; mergeDevice(S.devices.find(x => x.inst === p.d.inst), p.d, { removeMissing: !!b.removeMissing, updateValues: !!b.updateValues }, r); }
    else if (!p.old) { if (mode !== 'replace') p.d.mac = undefined; buildDevice(p.d); }
  }
  S.dirty = true;
  if (b.restart !== false) { restartSim('EDE import (' + mode + ')'); rep.restarted = true; }
  log('SYS', 'EDE import', '', '', mode + ': ' + rep.devices.map(e => e.inst + ' ' + e.action).join(', '));
  return rep;
}

// ------------------------------------------------------------- admin API
const summary = o => ({ ev: o.ev ? o.ev.state : undefined, ae: o.ev ? o.evEn.some(Boolean) : undefined, k: key(o), name: o.name, units: o.units, value: isLog(o.t) ? o.buf.length : VK[o.t] ? vText(o, pvOf(o)) : o.t === 'SV' ? o.subs.length : o.t === 'NP' ? o.ntype : o.t === 'TMR' ? ['idle', 'running', 'expired'][o.state] + (o.state === 1 ? ' ' + Math.round((o.exp - Date.now()) / 1000) + ' s' : '') : o.t === 'LC' ? SHED[o.state] : o.t === 'PRG' ? PRG_STATE[o.state] : o.t === 'SG' ? pvOf(o) + ' (stage ' + o.stage + ')' : o.t === 'AVG' ? (avgStats(o).valid ? Math.round(avgStats(o).avg * 100) / 100 : null) : o.t === 'GRP' || o.t === 'GG' ? o.members.length + ' members' : pvOf(o), oos: !!o.oos, fault: !!o.fault, alarm: !!o.alarm, commandable: !!o.pa, sim: isLog(o.t) ? (o.en ? (o.t === 'EL' ? 'events' : o.ltype) : 'disabled') : o.t === 'SCH' ? 'schedule' : o.sim ? o.sim.mode : XO[o.t] ? 'object' : 'none', covInc: o.covInc });
// --- trend log / schedule admin helpers
const tvJson = v => v.t === 'null' ? { type: 'null', value: null } : { type: v.t, value: v.v };
const tmStr = tm => [tm[0], tm[1], tm[2]].map(two).join(':');
const dateStr = a => a[0] === 255 ? null : (a[0] + 1900) + '-' + two(a[1]) + '-' + two(a[2]);
function schJson(o) {
  return { object: key(o), name: o.name, outOfService: !!o.oos, presentValue: tvJson(o._pv || o.dflt), default: tvJson(o.dflt), priority: o.wp,
    effective: o.eff ? { from: dateStr(o.eff.from), to: dateStr(o.eff.to) } : null,
    targets: o.refs.map(r => ({ object: (OTN[r.type] || r.type) + ':' + r.inst, device: r.dev })),
    weekly: o.wk.map(d => d.map(e => ({ time: tmStr(e.tm), type: e.v.t, value: e.v.t === 'null' ? null : e.v.v }))),
    exceptions: (o.ex || []).map(e => Object.assign(e.cal !== undefined ? { calendar: 'CAL:' + e.cal } : calJson({ entries: [e.per] })[0],
      { priority: e.prio, times: e.tv.map(x => ({ time: tmStr(x.tm), type: x.v.t, value: x.v.t === 'null' ? null : x.v.v })) })),
    source: o.oos ? 'out of service' : o._src || null };
}
function applySch(o, b) {
  const num = x => { const n = Number(x); if (!isFinite(n)) throw new Error('value must be a number'); return n; };
  const mkv = (x, vt) => {
    if (x !== null && typeof x === 'object') { vt = x.type || vt; x = x.value; }
    if (x === null || x === undefined || vt === 'null') return { t: 'null' };
    if (vt === 'boolean') return { t: 'boolean', v: !!x };
    if (vt === 'real') return { t: 'real', v: num(x) };
    if (['enumerated', 'unsigned', 'signed'].includes(vt)) { const n = Math.round(num(x)); if (vt !== 'signed' && n < 0) throw new Error(vt + ' value must be >= 0'); return { t: vt, v: n }; }
    throw new Error('valueType must be real|enumerated|unsigned|signed|boolean');
  };
  const vt = b.valueType || (o.dflt.t === 'null' ? 'real' : o.dflt.t);
  if (b.name) o.name = String(b.name);
  if (b.valueType && b.default === undefined && o.dflt.t !== 'null') o.dflt = mkv(o.dflt.v, vt);
  if (b.default !== undefined) o.dflt = mkv(b.default, vt);
  if (b.weekly !== undefined) {
    let w = b.weekly;
    if (!Array.isArray(w)) w = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map(n => (w[n] || []));
    if (w.length !== 7) throw new Error('weekly needs 7 days, Monday first');
    o.wk = w.map(day => {
      if (!Array.isArray(day)) throw new Error('each weekly day must be an array of {time,value}');
      return sortDay(day.map(e => {
        if (e.time === undefined) throw new Error('each entry needs a time such as "07:00"');
        const tm = hms(e.time); if (tm[0] > 23 || tm[1] > 59 || tm[2] > 59 || tm.some(x => x < 0)) throw new Error('bad time ' + e.time);
        return { tm, v: mkv(e.value, e.type || vt) };
      }));
    });
  }
  if (b.exceptions !== undefined) {
    if (!Array.isArray(b.exceptions)) throw new Error('exceptions must be an array');
    const tv = (list, n) => { if (!Array.isArray(list)) throw new Error('exception ' + n + ' needs times: [{time, value}]'); return sortDay(list.map(e => {
      if (e.time === undefined) throw new Error('each exception time needs a time such as "07:00"');
      const tm = hms(e.time); if (tm[0] > 23 || tm[1] > 59 || tm[2] > 59 || tm.some(x => x < 0)) throw new Error('bad time ' + e.time);
      return { tm, v: mkv(e.value, e.type || vt) }; })); };
    o.ex = b.exceptions.map((x, k) => {
      const n = k + 1, e = { prio: x.priority === undefined ? 16 : Number(x.priority), tv: tv(x.times, n) };
      if (!Number.isInteger(e.prio) || e.prio < 1 || e.prio > 16) throw new Error('exception ' + n + ': priority must be 1..16');
      if (x.calendar !== undefined) {
        const m = String(x.calendar).match(/^(?:CAL:)?(\d+)$/); if (!m) throw new Error('exception ' + n + ': calendar must be like "CAL:1"'); e.cal = Number(m[1]);
      } else if (['date', 'from', 'to', 'month', 'week', 'weekday'].some(f => x[f] !== undefined)) {
        try { e.per = calParse([x])[0]; } catch (err) { throw new Error('exception ' + n + ': ' + err.message); }
      } else throw new Error('exception ' + n + ' needs a date, a from/to range, a month/week/weekday, or a calendar');
      return e;
    });
  }
  if (b.effective !== undefined) {
    if (b.effective === null) o.eff = null;
    else {
      const d = s => { if (s === null || s === undefined || s === '') return [255, 255, 255, 255]; const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})$/); if (!m) throw new Error('effective dates must be YYYY-MM-DD'); return [Number(m[1]) - 1900, Number(m[2]), Number(m[3]), new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getDay() || 7]; };
      const f = d(b.effective.from), t = d(b.effective.to); o.eff = f[0] === 255 && t[0] === 255 ? null : { from: f, to: t };
    }
  }
  if (b.targets !== undefined) {
    if (!Array.isArray(b.targets)) throw new Error('targets must be an array of {object:"BO:1"}');
    o.refs = b.targets.map(x => {
      const m = String(x.object).match(/^([A-Z]+):(\d+)$/); if (!m || OT[m[1]] === undefined || m[1] === 'DEV') throw new Error('bad target object ' + x.object);
      const r = { type: OT[m[1]], inst: Number(m[2]), pid: 85 }; if (x.device !== undefined) r.dev = Number(x.device); return r;
    });
  }
  if (b.priority !== undefined) { const n = Number(b.priority); if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error('priority must be 1..16'); o.wp = n; }
  if (b.oos !== undefined) o.oos = !!b.oos;
  o._force = true;
}
function tlJson(o, count) {
  const first = o.total - o.buf.length + 1, n = Math.max(0, Math.min(Number(count) || 50, o.buf.length));
  return { object: key(o), type: o.t === 'TL' ? 'TrendLog' : o.t === 'TLM' ? 'TrendLogMultiple' : 'EventLog', name: o.name, enabled: !!o.en, source: o.t === 'TLM' ? o.srcs.join(', ') : o.t === 'EL' ? undefined : o.src, sources: o.t === 'TLM' ? o.srcs : undefined,
    loggingType: o.t === 'EL' ? undefined : o.ltype, interval: o.t === 'EL' ? undefined : o.intv / 100, bufferSize: o.size, stopWhenFull: !!o.stopFull,
    start: o.start ? new Date(o.start).toISOString() : null, stop: o.stop ? new Date(o.stop).toISOString() : null, recordCount: o.buf.length, totalRecordCount: o.total,
    notification: { threshold: o.thr, recordsSinceNotification: o.rsn, lastNotifiedRecord: o.lastN, class: o.ncls, enabled: o.evEn.some(Boolean), eventEnable: o.evEn, notifyType: o.notify ? 'event' : 'alarm' },
    records: o.buf.slice(o.buf.length - n).reverse().map((x, i) => ({ seq: first + o.buf.length - 1 - i, time: new Date(x.ts).toISOString(), kind: x.k, value: x.k === 'status' ? ['log-disabled', 'buffer-purged', 'log-interrupted'].filter((_, j) => x.v[j]) : x.k === 'multi' ? x.v.map(y => y.k === 'fail' ? 'failure' : y.v) : x.k === 'notif' ? x.txt : x.v, statusFlags: x.sf ? x.sf.map(Number).join('') : undefined })) };
}
function applyTL(dev, o, b) {
  const ts = x => { if (x === null || x === '') return null; const t = Date.parse(x); if (isNaN(t)) throw new Error('bad date/time ' + x); return t; };
  if (b.name) o.name = String(b.name);
  if (o.t === 'EL' && (b.source !== undefined || b.loggingType !== undefined || b.interval !== undefined)) { delete b.source; delete b.loggingType; delete b.interval; }
  if (o.t === 'TLM' && (b.sources !== undefined || b.source !== undefined)) {
    const list = Array.isArray(b.sources) ? b.sources : String(b.sources !== undefined ? b.sources : b.source).split(/[\s,;]+/).filter(Boolean);
    for (const k of list) { const x = dev._idx[k]; if (!x) throw new Error('unknown source object ' + k); if (!(isAn(x.t) || isBin(x.t) || isMs(x.t) || numV(x.t) || x.t === 'LP' || x.t === 'ACC')) throw new Error(k + ' cannot be logged (use analog, binary, multi-state, integer or loop objects)'); }
    if (JSON.stringify(list) !== JSON.stringify(o.srcs)) { o.srcs = list; tlClear(o); }
    delete b.source; delete b.sources;
  }
  if (o.t === 'TLM' && b.loggingType !== undefined && b.loggingType !== 'polled') throw new Error('a trend log multiple is polled only');
  if (b.source !== undefined) {
    if (b.source !== '') { const s = dev._idx[b.source]; if (!s) throw new Error('unknown source object ' + b.source); if (['NC', 'TL', 'SCH'].includes(s.t)) throw new Error('source must be an AI/AO/AV/BI/BO/BV/MSI/MSO/MSV object'); }
    o.src = b.source; o._lp = undefined;
  }
  if (b.loggingType !== undefined) { if (!['polled', 'cov'].includes(b.loggingType)) throw new Error('loggingType must be polled|cov'); o.ltype = b.loggingType; o._lp = undefined; o._next = undefined; }
  if (b.interval !== undefined) { const s = Number(b.interval); if (!(s >= 0)) throw new Error('interval is seconds >= 0'); o.intv = Math.round(s * 100); o._next = undefined; }
  if (b.bufferSize !== undefined) { const n = Number(b.bufferSize); if (!Number.isInteger(n) || n < 1 || n > 5000) throw new Error('bufferSize must be 1..5000'); o.size = n; while (o.buf.length > n) o.buf.shift(); }
  if (b.stopWhenFull !== undefined) o.stopFull = !!b.stopWhenFull;
  if (b.start !== undefined) o.start = ts(b.start);
  if (b.stop !== undefined) o.stop = ts(b.stop);
  if (b.notificationThreshold !== undefined) { const n = Number(b.notificationThreshold); if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error('notificationThreshold must be 0..65535 (0 = off)'); o.thr = n; }
  if (b.notificationClass !== undefined) { const n = Number(b.notificationClass); if (!Number.isInteger(n) || n < 0 || n > 4194303) throw new Error('notificationClass must be a whole number'); o.ncls = n; }
  if (b.eventEnable !== undefined) { if (!Array.isArray(b.eventEnable) || b.eventEnable.length !== 3) throw new Error('eventEnable needs 3 booleans [toOffnormal,toFault,toNormal]'); o.evEn = b.eventEnable.map(Boolean); }
  if (b.notificationEnabled !== undefined) o.evEn = b.notificationEnabled ? [true, true, true] : [false, false, false];
  if (b.notifyType !== undefined) { if (b.notifyType !== 'alarm' && b.notifyType !== 'event') throw new Error('notifyType must be alarm|event'); o.notify = b.notifyType === 'event' ? 1 : 0; }
  if (b.enable !== undefined) tlSetEnable(o, b.enable);
  if (b.clear) tlClear(o);
}
const logOf = (d, k, i) => { if (!k) return objOf(d, 'TL', i); const o = d._idx[k]; if (!o || !isLog(o.t)) throw new Error('no trend log, trend log multiple or event log ' + k + ' in device ' + d.inst); return o; };
const objOf = (d, t, i) => { const o = d._idx[t + ':' + (i === undefined ? 1 : Number(i))]; if (!o) throw new Error('no ' + t + ' object ' + (i === undefined ? 1 : i) + ' in device ' + d.inst); return o; };
// one object's settings as the JSON its POST request accepts (the simulation page edits these)
const SET_ACTIONS = ['release', 'command', 'start', 'stop', 'expire', 'reset', 'run', 'adjust', 'programChange', 'clear'];
function settingsJson(d, k) {
  const o = d._idx[k]; if (!o) throw new Error('unknown object ' + k + ' in device ' + d.inst);
  const base = { deviceInstance: d.inst, object: k }, out = { object: k, type: ({ TL: 'TrendLog', TLM: 'TrendLogMultiple', EL: 'EventLog', SCH: 'Schedule', NC: 'NotificationClass' })[o.t] || XN[o.t] || o.t, name: o.name, sections: [] };
  if (o.t === 'TL' || o.t === 'TLM' || o.t === 'EL') {
    const t = tlJson(o, 0), v = { name: o.name };
    if (o.t === 'TL') v.source = t.source; if (o.t === 'TLM') v.sources = t.sources;
    if (o.t === 'TL') v.loggingType = t.loggingType; if (o.t !== 'EL') v.interval = t.interval;
    Object.assign(v, { bufferSize: t.bufferSize, stopWhenFull: t.stopWhenFull, enable: t.enabled, start: t.start, stop: t.stop, notificationThreshold: t.notification.threshold,
      notificationClass: t.notification.class, eventEnable: t.notification.eventEnable, notifyType: t.notification.notifyType });
    out.sections.push({ title: 'Log settings', cmd: 'trend-config', base, values: v, actions: ['clear'] });
  } else if (o.t === 'SCH') {
    const j = schJson(o), dt = j.default && j.default.type !== 'null' ? j.default.type : null;
    out.sections.push({ title: 'Schedule settings', cmd: 'schedule-config', base: { deviceInstance: d.inst, instance: o.i }, actions: [], values: {
      name: o.name, valueType: dt || ((j.weekly.flat().find(e => e.type !== 'null') || {}).type) || 'real', default: dt ? j.default.value : null,
      weekly: j.weekly.map(day => day.map(e => ({ time: e.time, value: e.value }))),
      exceptions: j.exceptions.map(e => Object.assign({}, e, { times: e.times.map(x => ({ time: x.time, value: x.value })) })),
      targets: j.targets.map(t => t.device !== undefined && t.device !== null ? { object: t.object, device: t.device } : { object: t.object }), priority: j.priority, effective: j.effective, oos: j.outOfService } });
  } else if (o.t === 'NC') {
    out.sections.push({ title: 'Notification class settings', cmd: 'nc-config', base: { deviceInstance: d.inst, instance: o.i }, actions: [], values: { name: o.name, priority: o.prio, ackRequired: o.ack, recipients: o.rcpt.map(destJson) } });
  } else if (XO[o.t]) {
    const x = xoJson(o), v = {}, acts = [];
    for (const f of x.settable) {
      if (SET_ACTIONS.includes(f)) { acts.push(f); continue; }
      let val = x.fields[f];
      if (f === 'value') val = x.fields.priorityArray ? x.fields.priorityArray[7] : x.fields.value !== undefined ? x.fields.value : x.fields.presentValue;
      if (val === undefined) continue; v[f] = val;
    }
    if (o.t === 'ACC') { v.scale = { type: o.scale && o.scale.k === 'float' ? 'float' : 'integer', value: o.scale ? o.scale.v : 1 }; v.prescale = o.pre ? { multiplier: o.pre.m, moduloDivide: o.pre.d } : null; }
    out.sections.push({ title: 'Settings', cmd: 'xo-config', base, wrap: 'set', values: v, actions: acts, format: x.format, commandable: !!x.fields.priorityArray });
  } else throw new Error(k + ': no JSON settings (the basic point types are set with the controls above)');
  if (o.ev && isLS(o)) { const a = alarmJson(o); out.sections.push({ title: 'Alarm reporting (CHANGE_OF_LIFE_SAFETY)', cmd: 'alarm-config', base, actions: [], values: { alarmValues: a.alarmValues, lifeSafetyAlarmValues: a.lifeSafetyAlarmValues, faultValues: a.faultValues, eventEnable: a.eventEnable, notifyType: a.notifyType, timeDelay: a.timeDelay, notificationClass: a.notificationClass } }); }
  return out;
}
function pointConfig(d, b) {                                 // identity and presentation of AI..MSV objects (and name/description of any object)
  const o = d._idx[b.object]; if (!o) throw new Error('unknown object ' + b.object + ' in device ' + d.inst);
  const pt = isAn(o.t) || isBin(o.t) || isMs(o.t), num = (v, n) => { const x = Number(v); if (v === '' || v === null || typeof v === 'boolean' || !isFinite(x)) throw new Error(n + ' must be a number'); return x; };
  const only = (f, ok, what) => { if (!ok) throw new Error(f + ' applies to ' + what + ' objects only, not ' + o.t); };
  if (b.name !== undefined) { const n = String(b.name).trim(); if (!n) throw new Error('name cannot be empty'); if (d.objs.some(x => x !== o && x.name === n)) throw new Error('name "' + n + '" is already used by ' + key(d.objs.find(x => x !== o && x.name === n)) + ' (BACnet object names must be unique in a device)'); o.name = n; }
  if (b.desc !== undefined) o.desc = String(b.desc);
  if (b.units !== undefined) { only('units', isAn(o.t), 'analog'); const u = num(b.units, 'units'); if (!Number.isInteger(u) || u < 0 || u > 65535) throw new Error('units must be a BACnet engineering units number 0-65535'); o.units = u; }
  if (b.covInc !== undefined) { only('covInc', isAn(o.t), 'analog'); const c = num(b.covInc, 'covInc'); if (c < 0) throw new Error('covInc must be >= 0'); o.covInc = c; }
  if (b.activeText !== undefined) { only('activeText', isBin(o.t), 'binary'); o.activeText = String(b.activeText); }
  if (b.inactiveText !== undefined) { only('inactiveText', isBin(o.t), 'binary'); o.inactiveText = String(b.inactiveText); }
  if (b.stateText !== undefined || b.states !== undefined) {
    only('stateText', isMs(o.t), 'multi-state');
    let txt = b.stateText === undefined ? o.stateText : Array.isArray(b.stateText) ? b.stateText.map(String) : String(b.stateText).split(',').map(s => s.trim());
    let n = b.states === undefined ? (b.stateText !== undefined ? txt.length : o.states) : num(b.states, 'states');
    if (!Number.isInteger(n) || n < 1 || n > 255) throw new Error('states must be 1-255');
    txt = (txt || []).slice(0, n); while (txt.length < n) txt.push('State ' + (txt.length + 1));
    o.states = n; o.stateText = txt;
    if (o.pa) o.pa = o.pa.map(v => v === null || v === undefined ? v : Math.min(n, v));
    if (!o.pa && o.value > n) o.value = n; if (o.rd > n) o.rd = n;
  }
  if (b.relinquishDefault !== undefined) {
    if (!o.pa || !pt) throw new Error('relinquishDefault applies to commandable AO/BO/MSO objects only');
    const v = num(b.relinquishDefault, 'relinquishDefault');
    if (isBin(o.t) && v !== 0 && v !== 1) throw new Error('relinquishDefault of a binary object is 0 or 1'); if (isMs(o.t) && (!Number.isInteger(v) || v < 1 || v > o.states)) throw new Error('relinquishDefault must be a state 1-' + o.states);
    o.rd = v;
  }
  S.dirty = true; afterChange(d, o); return { ok: true, object: key(o), name: o.name };
}
function deviceConfig(d, b) {                                // Device object identity properties
  const map = { deviceName: 'name', description: 'desc', vendorName: 'vendorName', modelName: 'model', firmwareRevision: 'fw', applicationSoftwareVersion: 'appVer' };
  for (const k of Object.keys(map)) if (b[k] !== undefined) { const v = String(b[k]); if (k === 'deviceName' && !v.trim()) throw new Error('deviceName cannot be empty'); if (k === 'deviceName' && S.devices.some(x => x !== d && x.name === v)) throw new Error('device name "' + v + '" is already used by device ' + S.devices.find(x => x !== d && x.name === v).inst); d[map[k]] = v; }
  if (b.vendorId !== undefined) { const v = Number(b.vendorId); if (!Number.isInteger(v) || v < 0 || v > 65535) throw new Error('vendorId must be 0-65535'); d.vendorId = v; }
  S.dirty = true; return { ok: true, device: d.inst, name: d.name };
}
function api(msg) {
  const cmd = msg.req.params.cmd, m = msg.req.method, b = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
  const q = msg.req.query || {};
  const dev = i => { const d = S.devices.find(x => x.inst === Number(i)); if (!d) throw new Error('unknown device ' + i); return d; };
  let res;
  try {
    if (m === 'GET') {
      if (cmd === 'state') res = { stats: S.stats, subs: S.subs.length, fd: { enabled: S.fd.enabled, count: S.fdt.length, max: S.fd.max }, iAmMode: S.iAmMode, port: PORT, network: S.cfg.network, localWhoIs: S.cfg.localWhoIs, devices: S.devices.map(d => ({ inst: d.inst, name: d.name, mac: d.mac, objects: d.objs.length, dbRev: d.dbRev || 1 })) };
      else if (cmd === 'fdt') res = S.fdt.map(e => ({ address: e.ip + ':' + e.port, ttl: e.ttl, remaining: Math.max(0, Math.round((e.expires - Date.now()) / 1000)) }));
      else if (cmd === 'alarm') { const o = dev(q.device)._idx[q.object]; if (!o || !o.ev) throw new Error('no intrinsic reporting object ' + q.object); res = alarmJson(o); }
      else if (cmd === 'nc') res = dev(q.device).objs.filter(o => o.t === 'NC').map(o => ({ instance: o.i, class: o.nc, name: o.name, description: o.desc, priority: o.prio, ackRequired: o.ack, recipients: o.rcpt.map(destJson) }));
      else if (cmd === 'bindings') res = Object.keys(S.bind).map(k => ({ device: Number(k), address: S.bind[k].ip + ':' + S.bind[k].port, network: S.bind[k].snet }));
      else if (cmd === 'trend') res = tlJson(logOf(dev(q.device), q.object, q.instance), q.count);
      else if (cmd === 'schedule') res = schJson(objOf(dev(q.device), 'SCH', q.instance));
      else if (cmd === 'settings') res = settingsJson(dev(q.device), q.object);
      else if (cmd === 'xo') { const o = dev(q.device)._idx[q.object]; if (!o || !XO[o.t]) throw new Error('no such object of the additional types: ' + q.object); res = xoJson(o); }
      else if (cmd === 'objects') res = dev(q.device).objs.map(summary);
      else if (cmd === 'log') res = S.log.slice(-200).reverse();
      else if (cmd === 'config') res = { devices: S.devices };
      else throw new Error('unknown GET ' + cmd);
    } else {
      if (cmd === 'db-revision') {
        const d = dev(b.deviceInstance), old = d.dbRev || 1;
        const v = b.increment ? old + 1 : Number(b.value);
        if (!Number.isInteger(v) || v < 0 || v > 4294967295) throw new Error('value must be a whole number 0-4294967295 (or send "increment": true)');
        dbCheck(d); dbSet(d, v, 'set by hand on the web page / API'); res = { ok: true, device: d.inst, databaseRevision: v, previous: old };
      }
      else if (cmd === 'device') { const d = buildDevice(b); res = { ok: true, network: S.cfg.network, mac: d.mac }; }
      else if (cmd === 'device-delete') { const d = dev(b.deviceInstance); S.devices = S.devices.filter(x => x !== d); S.subs = S.subs.filter(s => s.dev !== d.inst); S.dirty = true; res = { ok: true }; }
      else if (cmd === 'device-clone') { const d = dev(b.deviceInstance); const cp = JSON.parse(JSON.stringify(d, (k, v) => k[0] === '_' ? undefined : v)); cp.inst = b.newInstance; cp.name = b.name || d.name + ' (copy)'; cp.mac = undefined; buildDevice(cp); res = { ok: true }; }
      else if (cmd === 'config') { S.devices = []; S.subs = []; (b.devices || []).forEach(buildDevice); res = { ok: true, devices: S.devices.length }; }
      else if (cmd === 'fd-config') { if (b.enabled !== undefined) { S.fd.enabled = !!b.enabled; if (!S.fd.enabled) S.fdt = []; } if (b.max) S.fd.max = Number(b.max); res = { ok: true, fd: S.fd }; }
      else if (cmd === 'network') {
        if (b.network !== undefined) { const n = Number(b.network); if (!Number.isInteger(n) || n < 1 || n > 65534) throw new Error('network must be 1..65534'); S.cfg.network = n; S.subs = []; S.pending = []; }
        if (b.localWhoIs !== undefined) S.cfg.localWhoIs = !!b.localWhoIs;
        S.dirty = true; res = { ok: true, cfg: S.cfg };
      }
      else if (cmd === 'mode') { if (!['unicast', 'broadcast'].includes(b.iAmMode)) throw new Error('iAmMode must be unicast|broadcast'); S.iAmMode = b.iAmMode; S.dirty = true; res = { ok: true }; }
      else if (cmd === 'object-add') {
        const d = dev(b.deviceInstance); const t = TYPEKEY[b.type] || b.type; if (!ORDER.includes(t)) throw new Error('bad type');
        if (b.instance === undefined || b.instance === null || b.instance === '') { b.instance = 1; while (d._idx[t + ':' + b.instance]) b.instance++; }   // next free instance
        b.instance = Number(b.instance); if (!Number.isInteger(b.instance) || b.instance < 0 || b.instance > 4194302) throw new Error('instance must be 0..4194302');
        if (d._idx[t + ':' + b.instance]) throw new Error('object exists');
        const o = t === 'TL' ? mkTL(b.instance, d) : t === 'TLM' ? mkTLM(b.instance, d) : mkObj(t, b.instance, false); Object.assign(o, b.props || {}); if (b.name) o.name = b.name; if (b.sim) o.sim = b.sim; if (b.value !== undefined) o.value = b.value;
        d.objs.push(o); devIdx(d); S.dirty = true; res = { ok: true, object: key(o) };
      }
      else if (cmd === 'object-delete') { const d = dev(b.deviceInstance); if (!d._idx[b.object]) throw new Error('no object ' + b.object + ' in device ' + d.inst); if (/^TL:/.test(b.object)) d.noAutoTL = true; if (/^SCH:/.test(b.object)) d.noAutoSCH = true; if (/^NP:/.test(b.object)) d.noAutoNP = true; if (b.object === 'DEV:' + d.inst || /^DEVICE:/i.test(b.object)) throw new Error('the Device object cannot be deleted'); d.objs = d.objs.filter(o => key(o) !== b.object); S.subs = S.subs.filter(s => !(s.dev === d.inst && s.obj === b.object)); devIdx(d); S.dirty = true; res = { ok: true }; }
      else if (cmd === 'alarm-config') {
        const d = dev(b.deviceInstance), o = d._idx[b.object]; if (!o) throw new Error('unknown object ' + b.object);
        applyAlarm(o, b); S.dirty = true; evalAlarm(d, o, Date.now()); res = { ok: true, alarm: alarmJson(o) };
      }
      else if (cmd === 'nc-config') {
        const d = dev(b.deviceInstance), o = d._idx['NC:' + b.instance]; if (!o) throw new Error('unknown notification class ' + b.instance);
        applyNC(o, b); if (b.name) o.name = String(b.name); S.dirty = true; res = { ok: true, class: o.nc, recipients: o.rcpt.map(destJson), priority: o.prio, ackRequired: o.ack };
      }
      else if (cmd === 'trend-config') { const d = dev(b.deviceInstance), o = logOf(d, b.object, b.instance); applyTL(d, o, b); S.dirty = true; res = { ok: true, trend: tlJson(o, 0) }; }
      else if (cmd === 'sv-build') { const d = dev(b.deviceInstance); res = { ok: true, created: svBuild(d, !!b.replace) }; }
      else if (cmd === 'schedule-config') { const d = dev(b.deviceInstance), o = objOf(d, 'SCH', b.instance); applySch(o, b); S.dirty = true; schTick(d, o, Date.now()); res = { ok: true, schedule: schJson(o) }; }
      else if (cmd === 'xo-config') { const d = dev(b.deviceInstance), o = d._idx[b.object]; if (!o || !XO[o.t]) throw new Error('no such object of the additional types: ' + b.object); xoApply(d, o, b.set || {}); S.dirty = true; afterChange(d, o); res = Object.assign({ ok: true }, xoJson(o)); }
      else if (cmd === 'restart') { restartSim('restart requested'); res = { ok: true, devices: S.devices.length }; }
      else if (cmd === 'clear-devices') { S.devices = []; S.subs = []; S.pending = []; S.alarmQ = []; S.dirty = true; if (b.restart !== false) restartSim('devices cleared'); res = { ok: true, devices: 0 }; }
      else if (cmd === 'ede-import') res = Object.assign({ ok: true }, edeImport(b));
      else if (cmd === 'override') {
        const d = dev(b.deviceInstance), o = d._idx[b.object]; if (!o) throw new Error('unknown object ' + b.object); if (o.t === 'NC') throw new Error('use nc-config for notification classes'); if (o.t === 'TL') throw new Error('use trend-config for trend logs'); if (o.t === 'SCH') throw new Error('use schedule-config for schedules');
        if (b.value !== undefined) { if (o.pa) o.pa[7] = Number(b.value); else { o.value = isAn(o.t) ? Number(b.value) : Math.round(Number(b.value)); if (o.sim && o.sim.mode !== 'follow') o.sim = { mode: 'static' }; } }
        if (b.release && o.pa) o.pa[7] = null;
        ['oos', 'fault', 'alarm'].forEach(f => { if (b[f] !== undefined) o[f] = !!b[f]; });
        if (b.covInc !== undefined) o.covInc = Number(b.covInc);
        if (b.sim) o.sim = b.sim;
        S.dirty = true; afterChange(d, o); res = { ok: true, value: pvOf(o), eventState: STATE_NAME[evState(o)] };
      }
      else if (cmd === 'point-config') res = pointConfig(dev(b.deviceInstance), b);
      else if (cmd === 'device-config') res = deviceConfig(dev(b.deviceInstance), b);
      else throw new Error('unknown POST ' + cmd);
    }
    msg.payload = res; msg.statusCode = 200;
  } catch (e) { msg.payload = { error: e.message }; msg.statusCode = 400; }
  if (msg.req.method !== 'GET') try { dbCheckAll('changed through the web page / API'); } catch (e) { /* never break the API answer */ }
  msg.headers = { 'content-type': 'application/json' };
  out[1].push(msg);
}

// ------------------------------------------------------------- dispatch
try {
  if (msg.req && msg.res) api(msg);
  else if (msg.topic === 'tick') tick();
  else if (msg.topic === 'save') save();                       // host asks for a snapshot of the state (Excel import works on a copy)
  else if (msg.topic === 'load' || msg.topic === 'load-default') load(msg);
  else if (msg.topic === 'sc') S.scOn = !!msg.enabled;       // standalone host: BACnet/SC hub running
  else if (msg.topic === 'log') log(msg.dir || 'SYS', msg.svc, msg.src || '', msg.dst || '', msg.info || '');
  else if (Buffer.isBuffer(msg.payload) && msg.ip) rx(msg);
} catch (e) { S.stats.errors++; node.warn(e.stack || e.message); }
node.status({ fill: 'green', shape: 'dot', text: 'dev:' + S.devices.length + ' rx:' + S.stats.rx + ' tx:' + S.stats.tx + ' cov:' + S.subs.length });
return out;
