// ============================================================================
// BACnet EDE file -> simulator state. Pure JavaScript, no dependencies, no file access.
// Used by the web import page (inside the engine), the Node-RED flow and tools/ede-to-state.js.
// ============================================================================
const EDE = (() => {
// ---------------------------------------------------------------------------------------------- csv
function splitLine(line, delim) {                          // one csv line, with "quoted ""fields"""
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === delim) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur); return out.map(x => x.trim());
}
const splitText = t => String(t).replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
const guessDelim = line => { const sc = (line.match(/;/g) || []).length, cm = (line.match(/,/g) || []).length; return sc > cm ? ';' : ','; };

const COLS = { keyname: 0, device: 1, name: 2, type: 3, inst: 4, desc: 5, pvdef: 6, min: 7, max: 8, settable: 9, cov: 10, hi: 11, lo: 12, state: 13, unit: 14, vendor: 15 };
const LABELS = {                                           // normalised header label -> column role
  keyname: 'keyname', deviceobjinstance: 'device', deviceobjectinstance: 'device', objectname: 'name', objecttype: 'type', objectinstance: 'inst',
  description: 'desc', presentvaluedefault: 'pvdef', minpresentvalue: 'min', maxpresentvalue: 'max', settable: 'settable', supportscov: 'cov',
  hilimit: 'hi', highlimit: 'hi', lowlimit: 'lo', statetextreference: 'state', unitcode: 'unit', vendorspecificaddress: 'vendor'
};
const tkey = k => (/^\d+$/.test(k.trim()) ? Number(k) : k.trim().toLowerCase());
function addTableRow(map, f) {                             // code,text,text,...
  f = f.slice(); while (f.length > 1 && f[f.length - 1] === '') f.pop();
  if (f.length >= 1 && f[0].trim() !== '') map.set(tkey(f[0]), f.slice(1));
}
const EDE_HEADER_KEYS = /^(PROJECT_NAME|VERSION_OF_REFERENCEFILE|TIMESTAMP_OF_LAST_CHANGE|AUTHOR_OF_LAST_CHANGE|VERSION_OF_LAYOUT)$/i;
function parse(text, warn) {
  warn = warn || (() => { });
  const lines = splitText(text); let cols = Object.assign({}, COLS); const rows = [];
  let delim = guessDelim(lines.filter(l => l.trim() && l.trim()[0] !== '#').slice(0, 20).join('\n'));   // whole-file guess (semicolon in many European exports); the "# keyname" line confirms it
  const embedded = { state: new Map(), unit: new Map() }; let section = null;   // single-file EDE: texts tables inside the same file
  const isObjRow = f => { const t = f[cols.type] === undefined ? '' : f[cols.type].trim(); return /^\d+$/.test(t) || TYPE_NAMES[t.toLowerCase()] !== undefined; };
  // Some exports (e.g. Siemens Desigo) leave line breaks inside a description unquoted, so one row is split over several lines.
  // A row with fewer fields than the header, followed by a line that is neither a row, a comment nor a texts-table line, is joined to it.
  const hdr = lines.find(l => /^\s*#\s*keyname/i.test(l)), H = hdr ? splitLine(hdr.replace(/^\s*#\s*/, ''), guessDelim(hdr)).length : 0;
  const looksRow = l => { const f = splitLine(l, delim); return f.length >= 5 && /^\d+$/.test(f[1].trim()) && /^\d+$/.test(f[4].trim()); };
  const joined = [];
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i]; const start = i;
    if (H && l.trim() && l.trim()[0] !== '#' && looksRow(l))
      while (i + 1 < lines.length && (splitLine(l, delim).length < H || (l.match(/"/g) || []).length % 2)) {
        const nx = lines[i + 1], nt = nx.trim();
        if (!nt || nt[0] === '#' || looksRow(nx) || /^\d+$/.test(splitLine(nx, delim)[0].trim())) break;
        l += ((l.match(/"/g) || []).length % 2 ? '\n' : ' ') + nx; i++;
      }
    if (i > start) warn('line ' + (start + 1) + ': a field ran over ' + (i - start + 1) + ' lines (unquoted line break) - joined into one row');
    joined.push([l, start]);
  }
  joined.forEach(([raw, n]) => {
    if (!raw.trim()) return;
    if (raw.trim()[0] === '#') {
      const body = raw.replace(/^\s*#\s*/, '');
      if (/^keyname/i.test(body)) {                        // the column header line
        delim = guessDelim(body); const map = {};
        splitLine(body, delim).forEach((lab, i) => { const r = LABELS[lab.toLowerCase().replace(/[^a-z]/g, '')]; if (r && map[r] === undefined) map[r] = i; });
        if (['device', 'name', 'type', 'inst'].every(k => map[k] !== undefined)) cols = Object.assign({}, COLS, map);
        else warn('column header line not recognised, using the standard EDE column order');
      } else if (/state\s*-?\s*text/i.test(body)) section = 'state';
      else if (/unit/i.test(body)) section = 'unit';
      return;
    }
    const f = splitLine(raw, delim);
    if (EDE_HEADER_KEYS.test(f[0].trim())) return;          // PROJECT_NAME, VERSION_OF_LAYOUT ... file header lines
    if (!isObjRow(f) && (/^\d+$/.test(f[0].trim()) || (section && f.length >= 2 && f[0].trim() !== '' && !/^\d+$/.test((f[cols.inst] || '').trim())))) {   // a texts-table row inside the EDE file
      const g = splitLine(raw, guessDelim(raw)); const texts = g.slice(1).filter(x => x !== '');
      const which = section || (texts.length >= 2 ? 'state' : 'unit');
      addTableRow(embedded[which], g); return;
    }
    const get = k => (f[cols[k]] === undefined ? '' : f[cols[k]]);
    rows.push({ line: n + 1, key: get('keyname'), dev: get('device'), name: get('name'), type: get('type'), inst: get('inst'), desc: get('desc'), pvdef: get('pvdef'),
      min: get('min'), max: get('max'), hi: get('hi'), lo: get('lo'), state: get('state'), unit: get('unit'), decimalComma: delim === ';' });
  });
  rows.embedded = embedded; return rows;
}
function parseTable(text) {                                // "#" comment lines, then  code,text,text,...  (comma or semicolon)
  const t = new Map();
  for (const raw of splitText(text)) {
    if (!raw.trim() || raw.trim()[0] === '#') continue;
    const f = splitLine(raw, guessDelim(raw)); if (!/^\d+$/.test(f[0].trim())) continue;
    addTableRow(t, f);
  }
  return t;
}

// Engineering units given as text (single-file EDE exports): BACnet unit names and common symbols -> unit code.
const UNIT_NAMES = {
  0: 'square-meters m2', 1: 'square-feet ft2', 2: 'milliamperes mA', 3: 'amperes A amps', 4: 'ohms Ohm', 5: 'volts V', 6: 'kilovolts kV', 7: 'megavolts MV', 8: 'volt-amperes VA',
  9: 'kilovolt-amperes kVA', 10: 'megavolt-amperes MVA', 11: 'volt-amperes-reactive VAr', 12: 'kilovolt-amperes-reactive kVAr', 13: 'megavolt-amperes-reactive MVAr',
  14: 'degrees-phase', 15: 'power-factor', 16: 'joules J', 17: 'kilojoules kJ', 18: 'watt-hours Wh', 19: 'kilowatt-hours kWh', 20: 'btus Btu', 21: 'therms',
  27: 'hertz Hz', 28: 'grams-of-water-per-kilogram-dry-air g/kg', 29: 'percent-relative-humidity %RH %rh RH', 30: 'millimeters mm', 31: 'meters m', 32: 'inches in', 33: 'feet ft',
  34: 'watts-per-square-foot W/ft2', 35: 'watts-per-square-meter W/m2', 36: 'lumens lm', 37: 'luxes lux lx', 38: 'foot-candles fc', 39: 'kilograms kg', 40: 'pounds-mass lb',
  41: 'tons', 42: 'kilograms-per-second kg/s', 43: 'kilograms-per-minute kg/min', 44: 'kilograms-per-hour kg/h', 45: 'pounds-mass-per-minute lb/min', 46: 'pounds-mass-per-hour lb/h',
  47: 'watts W', 48: 'kilowatts kW', 49: 'megawatts MW', 50: 'btus-per-hour Btu/h', 51: 'horsepower hp', 52: 'tons-refrigeration', 53: 'pascals Pa', 54: 'kilopascals kPa', 55: 'bars bar',
  56: 'pounds-force-per-square-inch psi', 57: 'centimeters-of-water cmH2O', 58: 'inches-of-water inH2O', 59: 'millimeters-of-mercury mmHg', 60: 'centimeters-of-mercury cmHg',
  61: 'inches-of-mercury inHg', 62: 'degrees-celsius degC celsius C', 63: 'degrees-kelvin kelvin K', 64: 'degrees-fahrenheit degF fahrenheit F', 65: 'degree-days-celsius', 66: 'degree-days-fahrenheit',
  67: 'years yr', 68: 'months mo', 69: 'weeks wk', 70: 'days d', 71: 'hours h hr', 72: 'minutes min', 73: 'seconds s sec', 74: 'meters-per-second m/s', 75: 'kilometers-per-hour km/h',
  76: 'feet-per-second ft/s', 77: 'feet-per-minute ft/min', 78: 'miles-per-hour mph', 79: 'cubic-feet ft3', 80: 'cubic-meters m3', 81: 'imperial-gallons', 82: 'liters litres l L',
  83: 'us-gallons gal', 84: 'cubic-feet-per-minute cfm ft3/min', 85: 'cubic-meters-per-second m3/s', 86: 'imperial-gallons-per-minute', 87: 'liters-per-second l/s L/s',
  88: 'liters-per-minute l/min L/min', 89: 'us-gallons-per-minute gpm', 90: 'degrees-angular deg', 95: 'no-units none', 96: 'parts-per-million ppm', 97: 'parts-per-billion ppb',
  98: 'percent %', 99: 'percent-per-second %/s', 100: 'per-minute /min', 101: 'per-second /s', 102: 'psi-per-degree-fahrenheit', 103: 'radians rad', 104: 'revolutions-per-minute rpm rev/min',
  118: 'centimeters cm', 119: 'pounds-mass-per-second lb/s', 120: 'delta-degrees-fahrenheit', 121: 'delta-degrees-kelvin', 122: 'kilohms kOhm', 123: 'megohms MOhm', 124: 'millivolts mV',
  125: 'kilojoules-per-kilogram kJ/kg', 126: 'megajoules MJ', 127: 'joules-per-degree-kelvin', 128: 'joules-per-kilogram-degree-kelvin', 129: 'kilohertz kHz', 130: 'megahertz MHz',
  131: 'per-hour /h', 132: 'milliwatts mW', 133: 'hectopascals hPa', 134: 'millibars mbar', 135: 'cubic-meters-per-hour m3/h', 136: 'liters-per-hour l/h L/h'
};
const unitNorm = s => s.toLowerCase().replace(/[°º]/g, 'deg').replace(/²/g, '2').replace(/³/g, '3').replace(/[\s_\-.]/g, '');
const UNIT_BY_NAME = new Map(); const UNIT_BY_CASE = new Map();
for (const code of Object.keys(UNIT_NAMES)) for (const nm of UNIT_NAMES[code].split(' ')) { UNIT_BY_CASE.set(nm, Number(code)); if (!UNIT_BY_NAME.has(unitNorm(nm))) UNIT_BY_NAME.set(unitNorm(nm), Number(code)); }
for (const [k, v] of [['degc', 62], ['degreescelsius', 62], ['degf', 64], ['degreesfahrenheit', 64], ['degrees', 90]]) UNIT_BY_NAME.set(k, v);
function unitFromText(text, unitTable) {                   // -> unit code or null
  const t = text.trim(); if (t === '') return null;
  if (unitTable) for (const [code, v] of unitTable) if (typeof code === 'number' && v.length && v[0].trim().toLowerCase() === t.toLowerCase() && t !== '') return code;   // symbols of the file's own unit table
  if (UNIT_BY_CASE.has(t)) return UNIT_BY_CASE.get(t);
  const n = unitNorm(t); return UNIT_BY_NAME.has(n) ? UNIT_BY_NAME.get(n) : null;
}
function inlineTexts(s) {                                  // "Off;On", "Stopped|Running", "0=Off,1=On" -> ['Off','On'] (null when it is not a list)
  const sep = /[;|]/.test(s) ? /\s*[;|]\s*/ : s.includes(',') ? /\s*,\s*/ : s.includes('/') ? /\s*\/\s*/ : null;
  if (!sep) return null;
  const parts = s.split(sep).map(x => x.trim().replace(/^\d+\s*[=:]\s*/, '')).filter(x => x !== '');
  return parts.length >= 2 ? parts : null;
}

// ---------------------------------------------------------------------------------------------- simulator defaults
// These mirror the object defaults of the simulator engine (mkObj, initAlarm, mkNC, mkTL, mkSCH).
const TYPES = { 0: 'AI', 1: 'AO', 2: 'AV', 3: 'BI', 4: 'BO', 5: 'BV', 6: 'CAL', 8: 'DEV', 9: 'EE', 12: 'LP', 13: 'MSI', 14: 'MSO', 15: 'NC', 17: 'SCH', 19: 'MSV', 20: 'TL', 21: 'LSP', 22: 'LSZ', 23: 'ACC', 30: 'AD', 33: 'AP',
  25: 'EL', 27: 'TLM', 29: 'SV', 39: 'BSV', 40: 'CSV', 41: 'DPV', 42: 'DV', 43: 'DTPV', 44: 'DTV', 45: 'IV', 46: 'LAV', 47: 'OSV', 48: 'PIV', 49: 'TPV', 50: 'TV', 56: 'NP',
  7: 'CMD', 11: 'GRP', 16: 'PRG', 18: 'AVG', 24: 'PC', 26: 'GG', 28: 'LC', 31: 'TMR', 60: 'SG' };
const XT = { CAL: 1, EE: 1, LP: 1, LSP: 1, LSZ: 1, ACC: 1, AD: 1, AP: 1, BSV: 1, CSV: 1, DPV: 1, DV: 1, DTPV: 1, DTV: 1, IV: 1, LAV: 1, OSV: 1, PIV: 1, TPV: 1, TV: 1, SV: 1, NP: 1, TLM: 1, EL: 1, CMD: 1, GRP: 1, PRG: 1, AVG: 1, PC: 1, GG: 1, LC: 1, TMR: 1, SG: 1 };
const VT = { BSV: 1, CSV: 1, DPV: 1, DV: 1, DTPV: 1, DTV: 1, IV: 1, LAV: 1, OSV: 1, PIV: 1, TPV: 1, TV: 1 };   // the engine fills in the details of these (xoInit)
const TYPE_NAMES = { 'analog-input': 0, 'analog-output': 1, 'analog-value': 2, 'binary-input': 3, 'binary-output': 4, 'binary-value': 5, device: 8, 'multi-state-input': 13, 'multi-state-output': 14,
  'notification-class': 15, schedule: 17, 'multi-state-value': 19, 'trend-log': 20, calendar: 6, 'event-enrollment': 9, loop: 12, 'life-safety-point': 21, 'life-safety-zone': 22, accumulator: 23, 'access-door': 30, 'access-point': 33,
  'event-log': 25, 'trend-log-multiple': 27, 'structured-view': 29, 'bitstring-value': 39, 'characterstring-value': 40, 'datepattern-value': 41, 'date-value': 42, 'datetimepattern-value': 43, 'datetime-value': 44,
  'integer-value': 45, 'large-analog-value': 46, 'octetstring-value': 47, 'positive-integer-value': 48, 'timepattern-value': 49, 'time-value': 50, 'network-port': 56,
  'command': 7, 'group': 11, 'program': 16, 'averaging': 18, 'pulse-converter': 24, 'global-group': 26, 'load-control': 28, 'timer': 31, 'staging': 60 };
const ORDER = ['AI', 'AO', 'AV', 'BI', 'BO', 'BV', 'MSI', 'MSO', 'MSV', 'NC', 'SCH', 'TL', 'CAL', 'EE', 'LP', 'LSP', 'LSZ', 'ACC', 'AD', 'AP', 'BSV', 'CSV', 'DPV', 'DV', 'DTPV', 'DTV', 'IV', 'LAV', 'OSV', 'PIV', 'TPV', 'TV', 'TLM', 'EL', 'SV', 'NP', 'SG', 'TMR', 'AVG', 'PC', 'LC', 'CMD', 'PRG', 'GRP', 'GG'];
const isAn = t => t === 'AI' || t === 'AO' || t === 'AV', isBin = t => t === 'BI' || t === 'BO' || t === 'BV', isMs = t => t === 'MSI' || t === 'MSO' || t === 'MSV';
const NAMES = { AI: 'analog input', AO: 'analog output', AV: 'analog value', BI: 'binary input', BO: 'binary output', BV: 'binary value', MSI: 'multi-state input', MSO: 'multi-state output', MSV: 'multi-state value' };

function baseObject(t, i, simulate) {
  const o = { t, i, name: t + '_' + i, desc: 'Simulated ' + t + ' ' + i, oos: false, fault: false, alarm: false };
  if (isAn(t)) { o.units = 62; o.covInc = 0.5; o.value = 21; }
  if (isBin(t)) o.value = 0;
  if (isMs(t)) { o.states = 3; o.stateText = ['Off', 'Low', 'High']; o.value = 1; }
  if (t === 'AO') { o.units = 98; o.covInc = 1; o.pa = Array(16).fill(null); o.rd = 0; }
  if (t === 'BO') { o.pa = Array(16).fill(null); o.rd = 0; }
  if (t === 'MSO') { o.pa = Array(16).fill(null); o.rd = 1; }
  if (simulate) {
    if (t === 'AI') o.sim = { mode: 'sine', min: 15, max: 30, period: 600 + 37 * (i % 17), phase: i };
    if (t === 'BI') o.sim = { mode: 'toggle', period: 20 + 3 * (i % 11) };
    if (t === 'MSI') o.sim = { mode: 'random', period: 30 };
  }
  return o;
}
function alarmDefaults(o) {                                // every intrinsic alarm disabled
  if (o.t === 'AI') { o.hi ??= 100; o.lo ??= 0; o.db ??= 1; o.limEn ??= [true, true]; }
  if (o.t === 'BI') o.av ??= 1;
  if (o.t === 'AI' || o.t === 'BI') { o.evEn = [false, false, false]; o.notify = 0; o.td = 0; o.ncls = 1; o.ev = { state: 0, ack: [true, true, true], ts: [null, null, null], pend: null }; }
}
function mkNC(i) {
  return { t: 'NC', i, nc: i, name: 'NotificationClass_' + i, desc: i === 1 ? 'Critical alarms (acknowledgement required)' : i === 2 ? 'Minor alarms and events (no acknowledgement)' : i === 3 ? 'Trend log buffer-ready notifications (no acknowledgement)' : 'Notification class ' + i,
    prio: i === 1 ? [100, 100, 200] : i === 2 || i === 3 ? [192, 192, 224] : [255, 255, 255], ack: i === 1 ? [true, true, false] : [false, false, false], rcpt: [] };
}
function mkTL(i, src) {
  return { t: 'TL', i, name: 'TrendLog_' + i, desc: 'Trend log', en: true, src, ltype: 'polled', intv: 6000, size: 500, stopFull: false, start: null, stop: null, buf: [], total: 0,
    thr: 50, rsn: 0, lastN: 0, evEn: [false, false, false], notify: 1, ncls: 3, ts: [null, null, null] };
}
function mkSCH(i) {
  const wk = [[], [], [], [], [], [], []];
  for (let d = 0; d < 5; d++) wk[d] = [{ tm: [7, 0, 0, 0], v: { t: 'enumerated', v: 1 } }, { tm: [18, 0, 0, 0], v: { t: 'enumerated', v: 0 } }];
  return { t: 'SCH', i, name: 'Schedule_' + i, desc: 'Weekly schedule', oos: false, dflt: { t: 'enumerated', v: 0 }, wp: 15, eff: null, refs: [], wk, value: 0 };
}

// ---------------------------------------------------------------------------------------------- conversion
function convert(rows, stateTexts, unitTexts, opt, warn) {
  opt = Object.assign({ sim: 'default', macs: {}, vendorId: 999, iAm: 'unicast', network: 1000, noMac: false }, opt); warn = warn || (() => { });
  stateTexts = stateTexts || new Map(); unitTexts = unitTexts || new Map();
  const num = (s, decimalComma) => { if (s === '') return null; const n = Number(decimalComma ? s.replace(',', '.') : s); return Number.isFinite(n) ? n : null; };
  const devices = new Map(), skipped = {};
  const getDev = inst => { if (!devices.has(inst)) devices.set(inst, { inst, name: 'Device ' + inst, desc: 'BACnet simulator device', objs: new Map() }); return devices.get(inst); };
  const unknownUnits = new Set(), missingStates = new Set(), badUnits = new Set(), badStates = new Set();

  for (const r of rows) {
    const where = 'line ' + r.line + (r.key ? ' (' + r.key + ')' : '');
    const dev = num(r.dev), ty = /^\d+$/.test(r.type) ? Number(r.type) : TYPE_NAMES[r.type.toLowerCase()], inst = num(r.inst);
    if (dev === null || !Number.isInteger(dev) || dev < 0 || dev > 4194302) { warn(where + ': bad device instance "' + r.dev + '" - row skipped'); continue; }
    if (ty === undefined || inst === null || !Number.isInteger(inst) || inst < 0 || inst > 4194302) { warn(where + ': bad object type/instance "' + r.type + '"/"' + r.inst + '" - row skipped'); continue; }
    const d = getDev(dev), t = TYPES[ty];
    if (t === 'DEV') { if (r.name) d.name = r.name; if (r.desc) d.desc = r.desc; if (inst !== dev) warn(where + ': device row instance ' + inst + ' differs from device instance ' + dev); continue; }
    if (!t) { skipped[ty] = (skipped[ty] || 0) + 1; continue; }
    const k = t + ':' + inst; if (d.objs.has(k)) warn(where + ': duplicate ' + k + ' in device ' + dev + ' - the later row wins');
    const dc = r.decimalComma;

    if (t === 'NC') { const o = mkNC(inst); if (r.name) o.name = r.name; if (r.desc) o.desc = r.desc; o._x = { desc: !!r.desc }; d.objs.set(k, o); continue; }
    if (t === 'TL') { const o = mkTL(inst, ''); if (r.name) o.name = r.name; if (r.desc) o.desc = r.desc; o._x = { desc: !!r.desc }; d.objs.set(k, o); continue; }
    if (t === 'SCH') { const o = mkSCH(inst); if (r.name) o.name = r.name; if (r.desc) o.desc = r.desc; o._x = { desc: !!r.desc }; d.objs.set(k, o); continue; }
    if (XT[t]) {                                                 // calendar, event enrollment, loop, life safety, accumulator, door, access point
      const o = { t, i: inst, name: r.name || t + '_' + inst, desc: r.desc || '' }; o._x = { desc: !!r.desc };
      if (VT[t]) {                                               // value objects: the engine reads the default as text (pvText)
        if (r.pvdef !== '') { o.pvText = r.pvdef; o._x.value = true; }
        if ((t === 'IV' || t === 'PIV' || t === 'LAV') && r.unit !== '') { const u = num(r.unit); if (u !== null && Number.isInteger(u) && u >= 0) o.units = u; else { const c = unitFromText(r.unit, unitTexts); if (c !== null) o.units = c; else badUnits.add(r.unit); } }
      }
      if (t === 'LP' || t === 'ACC') {
        if (r.unit !== '') { const u = num(r.unit); if (u !== null && Number.isInteger(u) && u >= 0) o.units = u; else { const c = unitFromText(r.unit, unitTexts); if (c !== null) o.units = c; else badUnits.add(r.unit); } if (o.units !== undefined) o._x.units = true; }
        const pv = num(r.pvdef, r.decimalComma); if (pv !== null) { o.value = t === 'ACC' ? Math.max(0, Math.round(pv)) : pv; o._x.value = true; }
      }
      if (t === 'LP') { const h = num(r.max, r.decimalComma), l = num(r.min, r.decimalComma); if (h !== null) { o.maxOut = h; o._x.maxOut = true; } if (l !== null) { o.minOut = l; o._x.minOut = true; } }
      d.objs.set(k, o); continue;
    }

    const o = baseObject(t, inst, opt.sim === 'default');
    if (r.name) o.name = r.name; if (r.desc) o.desc = r.desc; else if (r.name) o.desc = '';
    const X = o._x = { desc: !!r.desc };
    if (isAn(t)) {
      if (r.unit !== '') {
        const u = num(r.unit);
        if (u !== null && Number.isInteger(u) && u >= 0) { o.units = u; X.units = true; if (unitTexts && unitTexts.size && !unitTexts.has(u)) unknownUnits.add(u); }
        else {
          const c = unitFromText(r.unit, unitTexts);       // single-file EDE: the unit is given as text
          if (c !== null) { o.units = c; X.units = true; } else { badUnits.add(r.unit); }
        }
      }
      const pv = num(r.pvdef, dc); if (pv !== null) { o.value = pv; X.value = true; if (t === 'AO') o.rd = pv; }
      const mn = num(r.min, dc), mx = num(r.max, dc);
      if (o.sim && (mn !== null || mx !== null)) {
        const lo = mn !== null ? mn : Math.min(o.sim.min, mx), hi = mx !== null ? mx : Math.max(o.sim.max, mn);
        if (lo >= hi) warn(where + ': min-present-value ' + lo + ' is not below max-present-value ' + hi + ' - simulation range kept'); else { o.sim.min = lo; o.sim.max = hi; X.sim = true; }
      }
      if (t === 'AI') { const h = num(r.hi, dc), l = num(r.lo, dc); if (h !== null) { o.hi = h; X.hi = true; } if (l !== null) { o.lo = l; X.lo = true; } if (o.lo >= o.hi) warn(where + ': low-limit ' + o.lo + ' is not below hi-limit ' + o.hi); }
    }
    if (isBin(t) || isMs(t)) {
      let texts = null;
      if (r.state !== '') {
        const ref = num(r.state), key = ref !== null && Number.isInteger(ref) && /^\d+$/.test(r.state.trim()) ? ref : r.state.trim().toLowerCase();
        if (stateTexts && stateTexts.has(key)) texts = stateTexts.get(key);
        else if (typeof key === 'number') missingStates.add(key);
        else { texts = inlineTexts(r.state); if (!texts) badStates.add(r.state); }   // single-file EDE: the texts are written in the column itself
      }
      if (isBin(t)) {
        if (texts) {
          if (texts.length < 2) warn(where + ': state text reference ' + r.state + ' has fewer than 2 texts - ignored');
          else {
            if (texts.length > 2) warn(where + ': state text reference ' + r.state + ' has ' + texts.length + ' texts for a binary object - only the first two are used');
            X.activeText = X.inactiveText = true;
            if (texts[1] !== 'Active') o.activeText = texts[1];
            if (texts[0] !== 'Inactive') o.inactiveText = texts[0];
          }
        }
        const pv = r.pvdef.toLowerCase(); if (pv !== '') {
          const b = ['1', 'active', 'true', 'on'].includes(pv) ? 1 : ['0', 'inactive', 'false', 'off'].includes(pv) ? 0 : null;
          if (b === null) warn(where + ': present-value-default "' + r.pvdef + '" is not 0/1/active/inactive - ignored'); else { o.value = b; X.value = true; if (t === 'BO') o.rd = b; }
        }
      } else {
        if (texts) { if (texts.length < 1) warn(where + ': empty state text list'); else { o.states = texts.length; o.stateText = texts.slice(); X.states = X.stateText = true; } }
        const pv = num(r.pvdef); if (pv !== null) { if (Number.isInteger(pv) && pv >= 1 && pv <= o.states) { o.value = pv; X.value = true; if (t === 'MSO') o.rd = pv; } else warn(where + ': present-value-default "' + r.pvdef + '" is outside 1.. ' + o.states + ' - ignored'); }
        if (o.value > o.states) o.value = 1;
      }
    }
    alarmDefaults(o);
    d.objs.set(k, o);
  }
  if (badUnits.size) warn('unit(s) not recognised, default units kept: ' + [...badUnits].map(x => '"' + x + '"').join(', '));
  if (badStates.size) warn('state text reference(s) not recognised, default texts used: ' + [...badStates].map(x => '"' + x + '"').join(', '));
  if (unknownUnits.size) warn('unit code(s) ' + [...unknownUnits].sort((a, b) => a - b).join(', ') + ' are not in the unit texts (they are kept as numbers)');
  if (missingStates.size) warn('state text reference(s) ' + [...missingStates].sort((a, b) => a - b).join(', ') + ' are not defined (no state texts file or embedded table has them) - default texts used');
  for (const ty of Object.keys(skipped)) { const nm = opt.typeNames && opt.typeNames.get(Number(ty)); warn(skipped[ty] + ' object(s) of type ' + ty + (nm ? ' (' + nm + ')' : '') + ' are not supported by the simulator and were skipped'); }

  // devices -> state file
  const list = [...devices.values()]; if (!list.length) throw new Error('no devices found in the EDE file');
  if (list.length > 254) throw new Error(list.length + ' devices: a virtual network holds at most 254');
  const used = new Set();
  for (const d of list) if (opt.macs[d.inst] !== undefined && !opt.noMac) { if (used.has(opt.macs[d.inst])) throw new Error('virtual MAC ' + opt.macs[d.inst] + ' is given to two devices'); used.add(opt.macs[d.inst]); }
  for (const inst of Object.keys(opt.macs)) if (!devices.has(Number(inst))) warn('--mac names device ' + inst + ', which is not in the EDE file');
  let next = 1;
  const out = list.map(d => {
    let mac = opt.macs[d.inst]; if (mac === undefined && !opt.noMac) { while (used.has(next)) next++; mac = next; used.add(mac); }
    const objs = [...d.objs.values()];
    const has = (t, i) => objs.some(o => o.t === t && o.i === i);
    const gen = o => { o._gen = true; return o; };
    for (const i of [1, 2, 3]) if (!has('NC', i)) objs.push(gen(mkNC(i)));        // the simulator always has these, add them when the EDE file lacks them
    if (!objs.some(o => o.t === 'SCH')) objs.push(gen(mkSCH(1)));
    const pts = objs.filter(o => ['AI', 'AO', 'AV', 'BI', 'BO', 'BV', 'MSI', 'MSO', 'MSV'].includes(o.t)).sort((a, b) => ORDER.indexOf(a.t) - ORDER.indexOf(b.t) || a.i - b.i);
    const src = ['AI:1', 'AV:1', 'BI:1'].find(k => objs.some(o => o.t + ':' + o.i === k)) || (pts[0] ? pts[0].t + ':' + pts[0].i : '');
    if (!objs.some(o => o.t === 'TL')) objs.push(gen(mkTL(1, src)));
    else for (const o of objs) if (o.t === 'TL' && !o.src) {   // EDE trend logs have no source: a name like "<point name>_TL" logs that point, one with the same description as a point logs it,
      const base = String(o.name || '').replace(/[\s._-]*(TL|TrendLog|Trend|Log)$/i, '');   // else TL n logs AI:n (else AV:n, BI:n), else the first point
      const isPt = x => ['AI', 'AO', 'AV', 'BI', 'BO', 'BV', 'MSI', 'MSO', 'MSV'].includes(x.t);
      const byName = base && base !== o.name && objs.find(x => isPt(x) && x.name === base);
      const dsc = o._x && o._x.desc && o.desc ? [o.desc, o.desc.replace(/[\s._-]*(TL|TrendLog|Trend|Log)$/i, '')] : [];
      const byDesc = !byName && dsc.length && (pts.find(x => x.desc === dsc[0]) || (dsc[1] && dsc[1] !== dsc[0] && pts.find(x => x.desc === dsc[1])));   // Siemens Desigo: the trend log's description is its point's description
      const hit = byName || byDesc;
      o.src = hit ? hit.t + ':' + hit.i : ['AI', 'AV', 'BI'].map(t => t + ':' + o.i).find(k => objs.some(x => x.t + ':' + x.i === k)) || src;
    }
    objs.sort((a, b) => ORDER.indexOf(a.t) - ORDER.indexOf(b.t) || a.i - b.i);
    return { inst: d.inst, name: d.name, desc: d.desc, vendorId: opt.vendorId, vendorName: 'Node-RED BACnet Simulator', model: 'NR-BACSIM-1', fw: '1.0.0', appVer: '1.0.0', dbRev: 1, mac, objs };
  });
  return { version: 3, iAmMode: opt.iAm, cfg: { network: opt.network, localWhoIs: true }, devices: out };
}

// ---------------------------------------------------------------------------------------------- Siemens SiB-X (FS20 / Cerberus PRO fire panels)
// The SiB-X export of the FXS2002 engineering tool lists every BACnet object of each panel with its type, instance and
// Object_Name, plus notification classes, multi-state texts, life safety alarm/fault values and accepted modes, and the
// Structured View trees. One ObjectContainer = one panel = one BACnet device.
const isSibx = text => /<SBTDocument\b/.test(String(text).slice(0, 4000));
function xmlTree(text) {                                   // small tag tree of attribute-style XML: {n, a, c}; text content is not kept
  const ent = s => s.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-fA-F]+|#\d+);/g, (m, x) => x === 'lt' ? '<' : x === 'gt' ? '>' : x === 'quot' ? '"' : x === 'apos' ? "'" : x === 'amp' ? '&' : x[1] === 'x' ? String.fromCodePoint(parseInt(x.slice(2), 16)) : String.fromCodePoint(Number(x.slice(1))));
  const src = String(text).replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').replace(/<!DOCTYPE[^>]*>/gi, '');
  const root = { n: '#root', a: {}, c: [] }, stack = [root];
  const re = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g; let m;
  while ((m = re.exec(src))) {
    const name = m[2].replace(/^.*:/, '');
    if (m[1]) { while (stack.length > 1 && stack.pop().n !== name) { /* tolerate unclosed tags */ } continue; }
    const a = {}; const ar = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g; let x; while ((x = ar.exec(m[3]))) a[x[1].replace(/^.*:/, '')] = ent(x[2] !== undefined ? x[2] : x[3]);
    const node = { n: name, a, c: [] }; stack[stack.length - 1].c.push(node); if (!m[4]) stack.push(node);
  }
  return root;
}
const kid = (e, n) => e && e.c.find(x => x.n === n), kids = (e, n) => e ? e.c.filter(x => x.n === n) : [];
function* walk(e, n, stopAt) { for (const x of e.c) { if (x.n === n) yield x; if (!(stopAt && stopAt.includes(x.n))) yield* walk(x, n, stopAt); } }
const refId = t => { const m = /#ID='([^']*)'/.exec(t || ''); return m ? m[1] : null; };
const SIEMENS_LS = { 256: 'isa-system-fault', 267: 'isa-non-default-mode', 269: 'isa-activated', 274: 'isa-activated-indication', 276: 'isa-deactivated', 285: 'isa-walktest' };

function sibxConvert(text, opt, warn) {
  opt = Object.assign({ macs: {}, iAm: 'unicast', network: 1000, noMac: false }, opt); warn = warn || (() => { });
  const doc = kid(xmlTree(text), 'SBTDocument'); if (!doc) throw new Error('not a SiB-X file (no SBTDocument element)');
  const di = kid(doc, 'DocumentInfo'), docVer = di && di.a.Version || '', lm = di && kid(di, 'LastModified'), tool = lm && lm.a.Tool || '';
  let mdVer = ''; for (const cat of walk(doc, 'Category')) if (cat.a.Type === 'MetaDataVersion') { const v = kid(cat, 'Value'); if (v) { mdVer = v.a.Value; break; } }
  const params = eo => { const p = {}; const pf = kid(eo, 'ParameterFeature'); for (const e of kids(pf, 'EOParameter')) { const vals = []; for (const x of walk(e, 'Value')) vals.push(x.a.Value); p[e.a.Name] = vals; } return p; };
  const eotOf = eo => { const sf = kid(eo, 'StandardFeature'), r = sf && kid(sf, 'EOTypeRef'); return (refId(r && r.a.Target) || '').replace(/^EOT_FI_/, '').replace(/Elem$/, ''); };
  const numList = v => [...new Set((v || []).map(Number).filter(x => Number.isInteger(x) && x >= 0 && x <= 65535))];
  const devices = [], skipped = {}, used = new Set();
  const containers = [...walk(doc, 'ObjectContainer')];
  const allClients = [];                                   // BACnet clients (Desigo CC, PX ...) are set up site-wide, in the global configuration
  for (const eo of walk(doc, 'EngineeringObject')) {
    if (!/^BACnetClient$/.test(eotOf(eo))) continue; const p = params(eo), id = Number((p.clientDeviceId || [])[0]);
    if (Number.isInteger(id) && id > 0 && id < 4194303 && !allClients.some(c => c.inst === id)) allClients.push({ inst: id, text: (p.customerText || [])[0] || '' });
  }
  for (const oc of containers) {
    const eos = [...walk(oc, 'EngineeringObject')], byId = new Map(), bac = new Map();
    for (const eo of eos) {
      byId.set(eo.a.ID, eo);
      const bf = kid(eo, 'EOBACnetFeature'); if (!bf) continue;
      const oi = kid(bf, 'ObjectIdentifier'), ty = Number(kid(oi, 'ObjectType') && kid(oi, 'ObjectType').a.Value), inst = Number(kid(oi, 'InstanceNumber') && kid(oi, 'InstanceNumber').a.Value);
      const on = kid(bf, 'ObjectName'); if (!Number.isInteger(ty) || !Number.isInteger(inst)) { warn(eo.a.ID + ': object identifier missing - skipped'); continue; }
      bac.set(eo.a.ID, { eo, ty, inst, name: on ? on.a.Value : '', eot: eotOf(eo), p: params(eo) });
    }
    const devEo = [...bac.values()].find(b => b.ty === 8);
    if (!devEo) { if (bac.size) warn('container ' + oc.a.ID + ': ' + bac.size + ' BACnet objects but no Device object - skipped'); continue; }
    if (devices.some(d => d.inst === devEo.inst)) { warn('device ' + devEo.inst + ' appears twice (container ' + oc.a.ID + ') - the second is skipped'); continue; }
    const panel = [...bac.values()].find(b => /^Panel\w/.test(b.eot));
    const model = panel && /^Panel(\w+)$/.exec(panel.eot) ? /^Panel(\w+)$/.exec(panel.eot)[1].toUpperCase().replace(/^FC0+(?=\d)/, 'FC') : 'FS20';   // PanelFc0722 -> FC722
    const txt = b => (b && b.p.customerText && b.p.customerText[0]) || '';
    const d = { inst: devEo.inst, name: devEo.name || 'FS20 panel ' + devEo.inst, desc: txt(panel) || txt(devEo) || 'Siemens ' + model + ' fire panel', objs: new Map(),
      vendorId: 7, vendorName: 'Siemens Schweiz AG', model, fw: docVer || '1.0.0', appVer: mdVer || docVer || '1.0.0', noAutoTL: true, noAutoSCH: true, noAutoNP: true };
    // recipients: the BACnet clients the panel is set up to report to (for example Desigo CC)
    const clients = allClients;
    const rcpt = clients.map(c => ({ days: Array(7).fill(true), from: [0, 0, 0, 0], to: [23, 59, 59, 99], proc: 0, conf: true, trans: [true, true, true], rcpt: { inst: c.inst } }));
    if (clients.length) warn('device ' + d.inst + ': notifications go to the BACnet client(s) set up for the site: ' + clients.map(c => 'device ' + c.inst + (c.text ? ' (' + c.text + ')' : '')).join(', '));
    // notification classes first: life safety objects are given one by category
    const ncs = [];
    for (const b of bac.values()) if (b.ty === 15) {
      const pr = (b.p.bacnetPriority || []).map(Number), ak = (b.p.ackRequired || []).map(v => v === 'true' || v === '1');
      const o = { t: 'NC', i: b.inst, nc: b.inst, name: b.name, desc: txt(b), prio: pr.length === 3 && pr.every(x => x >= 0 && x <= 255) ? pr : [100, 100, 200], ack: ak.length === 3 ? ak : [true, true, false], rcpt: rcpt.map(r => JSON.parse(JSON.stringify(r))) };
      o._x = { desc: true, prio: true, ack: true }; ncs.push(o); d.objs.set('NC:' + b.inst, o);
    }
    const CAT = [[/^(VerificationIntervention)/, 'ic'], [/^(VerificationAlarm)/, 'avc'], [/^BACnetClient/, 'bacnet client'], [/^BACnetDevice/, 'bacnet device'], [/^(ControlGroup|CauseGroup|EffectGroup)/, 'control group'],
      [/^Control/, 'control'], [/^Zone/, 'zone'], [/^Section/, 'section'], [/^(Area|SubArea)/, 'area'], [/^ChannelLogSensor/, 'sensor'], [/^ChannelLog/, 'channels (log'], [/^ChannelPhys/, 'channels (phys'],
      [/^Panel/, 'station'], [/^(Module|Submodule|PowerSupply|Firmware)/, 'module'], [/^Line/, 'line'], [/^Device/, 'device'], [/^Network/, 'network'], [/^(Buzzer|Pmi|ConfigPmi|ConfigVisualizer|Visualizer|Config)/, 'system'], [/^Damper/, 'damper']];
    const ncFor = eot => {
      const c = CAT.find(([re]) => re.test(eot)); if (!c) return null;
      const hits = ncs.filter(n => n.desc.toLowerCase().startsWith(c[1])).sort((a, b) => a.desc.length - b.desc.length);
      return hits[0] || null;
    };
    const ncUse = new Map(), lowest = ncs.slice().sort((a, b) => a.i - b.i)[0];
    // the objects
    for (const b of bac.values()) {
      const t = TYPES[b.ty]; if (b.ty === 8 || b.ty === 15) continue;
      if (!t || !['MSV', 'MSI', 'MSO', 'BV', 'BI', 'BO', 'AV', 'AI', 'AO', 'PIV', 'LSP', 'LSZ', 'SV'].includes(t)) { const k = b.ty + (b.eot ? ' (' + b.eot + ')' : ''); skipped[k] = (skipped[k] || 0) + 1; continue; }
      const k = t + ':' + b.inst; if (d.objs.has(k)) { warn('device ' + d.inst + ': ' + k + ' appears twice - the later one wins'); }
      let o;
      if (t === 'LSP' || t === 'LSZ') {
        const acc = numList(b.p.Accepted_Modes), av = numList(b.p.Alarm_Values), lav = numList(b.p.Life_Safety_Alarm_Values), fv = numList(b.p.Fault_Values);
        const nc = ncFor(b.eot) || lowest;
        if (nc) ncUse.set(nc.i, (ncUse.get(nc.i) || 0) + 1);
        o = { t, i: b.inst, name: b.name, desc: txt(b), value: 0, tracking: 0, mode: acc.includes(1) || !acc.length ? 1 : acc[0], accepted: acc, silenced: 0, opExp: 0,
          alarmValues: av, lsAlarmValues: lav, faultValues: fv, evEn: av.length || lav.length || fv.length ? [true, true, true] : [false, false, false], notify: 0, td: 0, ncls: nc ? nc.i : 1, _eo: b.eo.a.ID };
        if (t === 'LSZ') o.members = [];
        o._x = { desc: true, accepted: true, alarmValues: true, lsAlarmValues: true, faultValues: true };
      } else if (t === 'SV') {
        const st = b.eot.replace(/^SVO/, '');
        const nodeType = /^SubPanelRoot/.test(st) ? 4 : /^Zone/.test(st) ? 21 : /^Section/.test(st) ? 15 : /^(Area|SubArea)/.test(st) ? 5 : /^(Module|Submodule|Firmware|PowerSupply)/.test(st) ? 16 : /^Panel/.test(st) ? 3 : /^Network/.test(st) ? 2 : 8;
        o = { t, i: b.inst, name: b.name, desc: txt(b), nodeType, nodeSubtype: st, subs: [], annots: [], _eo: b.eo.a.ID };
        o._x = { desc: true, nodeType: true, nodeSubtype: true, subs: true, annots: true };
      } else if (t === 'PIV') {
        o = { t, i: b.inst, name: b.name, desc: txt(b) }; o._x = { desc: true };
      } else {
        o = baseObject(t, b.inst, false); o.name = b.name; o.desc = txt(b); o._x = { desc: true };
        if (isMs(t)) { const n = Number((b.p.Number_Of_States || [])[0]), st = b.p.State_text || b.p.State_Text || []; if (st.length) { o.states = st.length; o.stateText = st.slice(); o._x.states = o._x.stateText = true; } else if (n > 0) { o.states = n; o.stateText = Array.from({ length: n }, (_, j) => 'State ' + (j + 1)); } o.value = 1; }
        if (isBin(t)) { const at = b.p.Active_Text || b.p.activeText, it = b.p.Inactive_Text || b.p.inactiveText; if (at && at[0]) { o.activeText = at[0]; o._x.activeText = true; } if (it && it[0]) { o.inactiveText = it[0]; o._x.inactiveText = true; } }
        alarmDefaults(o);
      }
      d.objs.set(k, o);
    }
    // Structured View subordinates and zone members from the hierarchy trees
    const keyOfEo = id => { const b = bac.get(id); if (!b) return null; const t = TYPES[b.ty]; return t && d.objs.has(t + ':' + b.inst) ? t + ':' + b.inst : null; };
    const childrenOf = id => { const eo = byId.get(id), out = []; if (!eo) return out; const hf = kid(eo, 'HierarchyFeature'); for (const h of kids(hf, 'Hierarchy')) for (const ch of kids(h, 'Children')) for (const r of kids(ch, 'ElementRef')) { const x = refId(r.a.Target); if (x) out.push(x); } return out; };
    const svs = [...d.objs.values()].filter(o => o.t === 'SV');
    for (const sv of svs) for (const id of childrenOf(sv._eo)) { const k = keyOfEo(id); if (k && k !== 'SV:' + sv.i) { sv.subs.push(k); sv.annots.push(''); } }
    const svOfObj = new Map(); for (const sv of svs) for (const s of sv.subs) if (!/^SV:/.test(s)) svOfObj.set(s, sv);
    const byKey = new Map([...d.objs.values()].map(o => [o.t + ':' + o.i, o]));
    for (const z of [...d.objs.values()].filter(o => o.t === 'LSZ')) {
      const home = svOfObj.get('LSZ:' + z.i); if (!home) continue;
      const seen = new Set(), go = sv => { if (seen.has(sv.i)) return; seen.add(sv.i); for (const s of sv.subs) { if (/^LSP:/.test(s)) { if (!z.members.includes(s)) z.members.push(s); } else if (/^SV:/.test(s)) { const c = byKey.get(s); if (c && !c.subs.some(x => /^LSZ:/.test(x))) go(c); } } };
      go(home); if (z.members.length) z._x.members = true;
    }
    for (const o of d.objs.values()) delete o._eo;
    if (ncUse.size) warn('device ' + d.inst + ': life safety objects report to notification classes by category: ' + [...ncUse.entries()].sort((a, b) => a[0] - b[0]).map(([i, n]) => 'NC ' + i + ' "' + (ncs.find(x => x.i === i) || {}).desc + '" ' + n).join(', '));
    devices.push(d);
  }
  for (const k of Object.keys(skipped)) warn(skipped[k] + ' object(s) of type ' + k + ' are not supported by the simulator and were skipped');
  if (!devices.length) throw new Error('no panel with a BACnet Device object found in the SiB-X file');
  if (devices.length > 254) throw new Error(devices.length + ' devices: a virtual network holds at most 254');
  for (const d of devices) if (opt.macs[d.inst] !== undefined && !opt.noMac) used.add(opt.macs[d.inst]);
  let next = 1;
  const out = devices.map(d => {
    let mac = opt.macs[d.inst]; if (mac === undefined && !opt.noMac) { while (used.has(next)) next++; mac = next; used.add(mac); }
    const objs = [...d.objs.values()].sort((a, b) => ORDER.indexOf(a.t) - ORDER.indexOf(b.t) || a.i - b.i);
    return { inst: d.inst, name: d.name, desc: d.desc, vendorId: d.vendorId, vendorName: d.vendorName, model: d.model, fw: d.fw, appVer: d.appVer, dbRev: 1, mac, noAutoTL: true, noAutoSCH: true, noAutoNP: true, objs };
  });
  const n = out.reduce((s, d) => s + d.objs.length, 0);
  return { state: { version: 3, iAmMode: opt.iAm, cfg: { network: opt.network, localWhoIs: true }, devices: out }, objects: n + out.length, tool };
}

// ---------------------------------------------------------------------------------------------- whole upload
// files = [{name, text}] - the EDE file and, optionally, its state texts and unit texts files (any order). Returns {state, warnings, info}.
function classify(files) {
  const r = { main: null, state: null, unit: null, types: null };
  for (const f of files) {
    const n = String(f.name || '').toLowerCase(), txt = String(f.text || '');
    if (/object[-_ ]?types?/.test(n) && !r.types) r.types = f;      // e.g. <name>-Object-Types.csv: only used for type names in warnings
    else if (/statetexts?\b|state[-_ ]?texts?/.test(n) && !r.state) r.state = f;
    else if (/unit[-_ ]?texts?/.test(n) && !r.unit) r.unit = f;
    else if (!r.main) r.main = f;
    else if (txt.length > r.main.text.length) { r.main = f; }
  }
  return r;
}
function build(files, opt, warnFn) {
  const warnings = [], warn = m => { warnings.push(m); if (warnFn) warnFn(m); };
  const sx = files.find(f => isSibx(f.text));
  if (sx) {                                                  // Siemens SiB-X export instead of an EDE file
    if (files.length > 1) warn('a SiB-X file was uploaded: the other file(s) were ignored (' + files.filter(f => f !== sx).map(f => f.name).join(', ') + ')');
    const r = sibxConvert(sx.text, opt, warn);
    warn('Siemens SiB-X file' + (r.tool ? ' from ' + r.tool : '') + ': ' + r.state.devices.length + ' panel(s), ' + r.objects + ' BACnet objects; vendor 7 (Siemens), alarm reporting of zones and points is enabled');
    return { state: r.state, warnings, info: { main: sx.name, format: 'SiB-X', stateTexts: null, unitTexts: null, objectTypes: null, rows: r.objects } };
  }
  const c = classify(files); if (!c.main) throw new Error('no EDE file found in the upload');
  const rows = parse(c.main.text, warn), emb = rows.embedded;
  const merge = (x, y) => { const m = new Map(x); if (y) for (const [k, v] of y) m.set(k, v); return m; };
  const stateTexts = merge(emb.state, c.state ? parseTable(c.state.text) : null), unitTexts = merge(emb.unit, c.unit ? parseTable(c.unit.text) : null);
  if (emb.state.size || emb.unit.size) warn('texts found inside the EDE file: ' + emb.state.size + ' state text reference(s), ' + emb.unit.size + ' unit(s)');
  const typeNames = new Map(); if (c.types) for (const [k, v] of parseTable(c.types.text)) if (typeof k === 'number' && v[0]) typeNames.set(k, v[0].trim());
  const state = convert(rows, stateTexts, unitTexts, Object.assign({}, opt, { typeNames }), warn);
  return { state, warnings, info: { main: c.main.name, stateTexts: c.state ? c.state.name : null, unitTexts: c.unit ? c.unit.name : null, objectTypes: c.types ? c.types.name : null, rows: rows.length } };
}

  return { parse, parseTable, convert, build, classify, sibxConvert, isSibx, xmlTree, TYPES, ORDER };
})();
if (typeof module !== 'undefined') module.exports = EDE;
