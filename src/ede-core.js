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
  const c = classify(files); if (!c.main) throw new Error('no EDE file found in the upload');
  const rows = parse(c.main.text, warn), emb = rows.embedded;
  const merge = (x, y) => { const m = new Map(x); if (y) for (const [k, v] of y) m.set(k, v); return m; };
  const stateTexts = merge(emb.state, c.state ? parseTable(c.state.text) : null), unitTexts = merge(emb.unit, c.unit ? parseTable(c.unit.text) : null);
  if (emb.state.size || emb.unit.size) warn('texts found inside the EDE file: ' + emb.state.size + ' state text reference(s), ' + emb.unit.size + ' unit(s)');
  const typeNames = new Map(); if (c.types) for (const [k, v] of parseTable(c.types.text)) if (typeof k === 'number' && v[0]) typeNames.set(k, v[0].trim());
  const state = convert(rows, stateTexts, unitTexts, Object.assign({}, opt, { typeNames }), warn);
  return { state, warnings, info: { main: c.main.name, stateTexts: c.state ? c.state.name : null, unitTexts: c.unit ? c.unit.name : null, objectTypes: c.types ? c.types.name : null, rows: rows.length } };
}

  return { parse, parseTable, convert, build, classify, TYPES, ORDER };
})();
if (typeof module !== 'undefined') module.exports = EDE;
