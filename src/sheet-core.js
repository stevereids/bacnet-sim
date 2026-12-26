'use strict';
// ============================================================================
// Excel round trip for the simulator configuration.
//   exportBook(host)              -> sheet descriptors for xlsx.write()
//   planImport(host, sheets, opt) -> validates a workbook on a scratch copy and
//                                    returns {errors, warnings, changes, ops}
//   applyOps(host, ops)           -> replays validated ops on the real engine
//   createEngineHost(src, state)  -> an engine with no network, for offline work
// A "host" is {api(method, cmd, body, query) -> {code, body}, snapshot() -> state JSON}.
// Every change goes through the engine's own admin API, so a cell is checked by
// exactly the code that checks the web page and the API.
// ============================================================================

// ---------------------------------------------------------------- engine host without network
function createEngineHost(src, stateText) {
  const cm = { exports: {} }; new Function('module', src.codec)(cm);
  const em = { exports: {} }; if (src.ede) new Function('module', src.ede)(em);
  const eng = new Function('msg', 'context', 'node', 'B', 'EDE', src.engine.replace('__PORT__', String(src.port || 47808)).replace('__NETWORK__', String(src.network || 1000)));
  const store = {}, ctx = { get: k => store[k], set: (k, v) => { store[k] = v; } }, nd = { warn() { }, error() { }, log() { }, status() { } };
  let last = null; const run = m => { const o = eng(m, ctx, nd, cm.exports, src.ede ? em.exports : undefined); if (o[2].length) last = o[2][o[2].length - 1].payload; return o; };
  run(stateText ? { topic: 'load', payload: stateText } : { topic: 'load-default' });
  return {
    api(method, cmd, body, query) { const o = run({ req: { method, params: { cmd }, query: query || {} }, res: {}, payload: body || {} }); const r = o[1][o[1].length - 1]; return { code: r.statusCode || 200, body: r.payload }; },
    snapshot() { run({ topic: 'save' }); return last; },
    store
  };
}

// ---------------------------------------------------------------- cell parsing / formatting
const BLANK = v => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const bad = m => { const e = new Error(m); e.cell = true; return e; };
function pNum(v) { if (typeof v === 'number') return v; const s = String(v).trim().replace(/,(?=\d{3}\b)/g, ''); const x = Number(s); if (s === '' || !isFinite(x)) throw bad('"' + v + '" is not a number'); return x; }
function pInt(v) { const x = pNum(v); if (!Number.isInteger(x)) throw bad('"' + v + '" is not a whole number'); return x; }
function pBool(v) { if (typeof v === 'boolean') return v; if (typeof v === 'number') return v !== 0; const s = String(v).trim().toLowerCase(); if (['true', 'yes', 'y', '1', 'on', 'x'].includes(s)) return true; if (['false', 'no', 'n', '0', 'off'].includes(s)) return false; throw bad('"' + v + '" is not TRUE or FALSE'); }
function pBits(n, names) {
  return v => {
    if (Array.isArray(v)) return v.map(Boolean);
    let s = typeof v === 'number' ? String(v).padStart(n, '0') : String(v).trim();
    if (/[,;]/.test(s) || /true|false/i.test(s)) { const a = s.split(/[,;\s]+/).filter(Boolean).map(pBool); if (a.length !== n) throw bad('needs ' + n + ' values (' + names + ')'); return a; }
    s = s.replace(/\s/g, ''); if (!new RegExp('^[01]{' + n + '}$').test(s)) throw bad('"' + v + '" must be ' + n + ' digits of 1 or 0 (' + names + '), for example "' + '1'.repeat(n) + '"'); return [...s].map(c => c === '1');
  };
}
const fBits = a => Array.isArray(a) ? a.map(x => x ? '1' : '0').join('') : '';
function pJson(v) { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch (e) { throw bad('not valid JSON (' + e.message.replace(/^Unexpected token/, 'unexpected character') + ') - text must be in "double quotes"'); } }
const fJson = v => v === null || v === undefined || (Array.isArray(v) && !v.length) ? '' : JSON.stringify(v);
function pList(v) { if (Array.isArray(v)) return v; const s = String(v).trim(); if (s.startsWith('[')) return pJson(s); if (s === '-' || s.toLowerCase() === 'none') return []; return s.split(/\s*[,;\n]\s*/).filter(Boolean); }
const fList = a => Array.isArray(a) ? a.map(x => typeof x === 'object' && x !== null ? null : String(x)).includes(null) ? JSON.stringify(a) : a.join(', ') : '';
const pNums = v => pList(typeof v === 'number' ? String(v) : v).map(pNum);
const pText = v => String(v);
function pTime(v) {                                           // Excel may turn 07:30 into a fraction of a day
  if (typeof v === 'number' && v >= 0 && v < 1) { const s = Math.round(v * 86400); return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(x => String(x).padStart(2, '0')).join(':'); }
  return String(v).trim();
}
function pDate(v) {                                           // ... and 2026-12-25 into a serial day number
  if (typeof v === 'number' && v > 20000 && v < 80000) { const d = new Date(Math.round((v - 25569) * 86400000)); return d.toISOString().slice(0, 10) + (v % 1 ? ' ' + d.toISOString().slice(11, 19) : ''); }
  return String(v).trim();
}
const pValText = v => typeof v === 'number' ? v : String(v);   // value objects: the engine parses the text itself
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
function pDay(v) {                                            // "07:00=1, 18:00=0"
  const s = String(v).trim(); if (s === '-' || s.toLowerCase() === 'none' || s === '[]') return [];
  if (s.startsWith('[')) return pJson(s);
  return s.split(/\s*[,;\n]\s*/).filter(Boolean).map(p => {
    const m = /^(\d{1,2}:\d{2}(?::\d{2})?)\s*=\s*(.*)$/.exec(p); if (!m) throw bad('"' + p + '" should be time=value, for example 07:00=1');
    const t = m[2].trim().toLowerCase(); const val = t === '' || t === 'null' || t === 'relinquish' ? null : t === 'true' ? true : t === 'false' ? false : isFinite(Number(m[2])) ? Number(m[2]) : (() => { throw bad('value "' + m[2] + '" after ' + m[1] + ' is not a number'); })();
    return { time: m[1].length === 4 ? '0' + m[1] : m[1], value: val };
  });
}
const hm5 = t => String(t).replace(/^(\d\d:\d\d):00$/, '$1');
const fDay = d => (d || []).map(e => hm5(e.time) + '=' + (e.value === null || e.value === undefined ? 'null' : typeof e.value === 'boolean' ? (e.value ? 1 : 0) : e.value)).join(', ');
const fTarget = t => (t.device !== undefined && t.device !== null ? t.device + '/' : '') + t.object;
const pTargets = v => pList(v).map(x => { if (typeof x === 'object') return x; const m = /^(?:(\d+)\/)?([A-Za-z]+:\d+)$/.exec(String(x).trim()); if (!m) throw bad('target "' + x + '" should be like BO:1 or 1002/BO:1'); return m[1] ? { object: m[2].toUpperCase(), device: Number(m[1]) } : { object: m[2].toUpperCase() }; });

// ---------------------------------------------------------------- column specification
// col(header, key, parse, api, field, help, extra): get(ctx) gives the cell for export; the parsed cell goes to api/field.
const col = (h, k, p, api, f, help, x) => Object.assign({ h, k, p, api, f: f || k, help }, x || {});
const BOOLS = ['TRUE', 'FALSE'];
const NOTIFY = ['alarm', 'event'];
const cName = col('Name', 'name', pText, 'point', 'name', 'Object_Name - must be unique in the device', { get: c => c.o.name, w: 26 });
const cDesc = col('Description', 'desc', pText, 'point', 'desc', 'Description property', { get: c => c.o.desc, w: 30 });
const cOos = (api, g) => col('Out of service', 'oos', pBool, api || 'ovr', 'oos', 'Out_Of_Service TRUE or FALSE', { list: BOOLS, get: g || (c => !!c.o.oos) });
const cFault = (api, g) => col('Fault', 'fault', pBool, api || 'ovr', 'fault', 'TRUE = reliability fault (fault status flag set)', { list: BOOLS, get: g || (c => !!c.o.fault) });
const SIM_MODES = ['static', 'sine', 'ramp', 'random', 'toggle', 'follow'];
const SIM_COLS = [
  ['Sim min', 'min', pNum, 'sine, ramp, random: lowest value (0)'], ['Sim max', 'max', pNum, 'sine, ramp, random: highest value (100)'],
  ['Sim period', 'period', pNum, 'sine (600 s), random for binary/multi-state (30 s), toggle (30 s): seconds'], ['Sim phase', 'phase', pNum, 'sine: phase in radians (0)'],
  ['Sim noise', 'noise', pNum, 'sine: random noise up to +/- noise/2 (0)'], ['Sim rate', 'rate', pNum, 'ramp: change per second (1)'],
  ['Sim step', 'step', pNum, 'random analog: largest step each second (5% of the range)'], ['Sim source', 'source', pText, 'follow: object followed, for example AO:1'],
  ['Sim gain', 'gain', pNum, 'follow analog: multiplier (1)'], ['Sim offset', 'offset', pNum, 'follow analog: added (0)'], ['Sim lag', 'lag', pNum, 'follow analog: first-order lag in seconds (5)'],
  ['Sim delay', 'delay', pNum, 'follow binary/multi-state: seconds before copying (0)'], ['Sim invert', 'invert', pBool, 'follow binary: TRUE = opposite of the source']
];
function pointCols(t) {
  const an = /^A[IOV]$/.test(t), bn = /^B[IOV]$/.test(t), ms = /^MS[IOV]$/.test(t), cmd = t === 'AO' || t === 'BO' || t === 'MSO';
  const cs = [cName, cDesc];
  if (an) cs.push(col('Units', 'units', pInt, 'point', 'units', 'BACnet engineering units number: 62 degC, 64 degF, 98 %, 95 no units, 48 kW, 19 kWh, 29 %RH, 3 A, 5 V (see the reference for more)', { get: c => c.o.units, w: 8 }),
    col('COV increment', 'covInc', pNum, 'point', 'covInc', 'COV_Increment: change that triggers a COV notification', { get: c => c.o.covInc }));
  if (bn) cs.push(col('Active text', 'activeText', pText, 'point', 'activeText', 'Text for state 1 (Active)', { get: c => c.o.activeText || 'Active' }),
    col('Inactive text', 'inactiveText', pText, 'point', 'inactiveText', 'Text for state 0 (Inactive)', { get: c => c.o.inactiveText || 'Inactive' }));
  if (ms) cs.push(col('States', 'states', pInt, 'point', 'states', 'Number_Of_States, 1-255', { get: c => c.o.states, w: 8 }),
    col('State texts', 'stateText', pList, 'point', 'stateText', 'State_Text, comma separated, state 1 first: Off, Low, High', { get: c => (c.o.stateText || []).join(', '), w: 30 }));
  if (cmd) cs.push(col('Relinquish default', 'rd', pNum, 'point', 'relinquishDefault', 'Value when no priority is commanded', { get: c => c.o.rd }),
    col('Value (priority 8)', 'p8', pNum, 'p8', 'value', 'Written at priority 8. Leave blank = priority 8 released', { get: c => c.o.pa ? c.o.pa[7] : null, blankMeans: 'release' }));
  else cs.push(col('Present value', 'value', pNum, 'value', 'value', 'Starting/held value. Only applied when Sim mode is blank or static (a simulation moves it)', { get: c => c.o.value }));
  cs.push(cOos(), cFault());
  if (!cmd) {
    cs.push(col('Sim mode', 'simMode', pText, 'sim', 'mode', 'static (hold), sine, ramp, random, toggle (binary), follow (copy another object)', { list: SIM_MODES, get: c => c.o.sim ? c.o.sim.mode : '' }));
    for (const [h, f, p, help] of SIM_COLS) {
      if (bn && ['min', 'max', 'phase', 'noise', 'rate', 'step', 'gain', 'offset', 'lag'].includes(f)) continue;
      if (ms && ['min', 'max', 'phase', 'noise', 'rate', 'step', 'gain', 'offset', 'lag', 'invert'].includes(f)) continue;
      if (an && ['delay', 'invert'].includes(f)) continue;
      cs.push(col(h, 'sim.' + f, p, 'sim', f, help, { get: c => c.o.sim && c.o.sim[f] !== undefined ? c.o.sim[f] : null, w: f === 'source' ? 11 : 9, list: f === 'invert' ? BOOLS : undefined }));
    }
  }
  if (t === 'AI') cs.push(
    col('High limit', 'hi', pNum, 'alarm', 'highLimit', 'Alarm high limit', { get: c => c.a.highLimit }), col('Low limit', 'lo', pNum, 'alarm', 'lowLimit', 'Alarm low limit', { get: c => c.a.lowLimit }),
    col('Deadband', 'db', pNum, 'alarm', 'deadband', 'Return-to-normal deadband', { get: c => c.a.deadband }),
    col('Limit enable', 'limEn', pBits(2, 'low, high'), 'alarm', 'limitEnable', 'Two digits: low limit, high limit. 11 = both enabled', { get: c => fBits(c.a.limitEnable), text: true }));
  if (t === 'BI') cs.push(col('Alarm value', 'av', pInt, 'alarm', 'alarmValue', 'State that is the alarm: 0 or 1', { list: ['0', '1'], get: c => c.a.alarmValue }));
  if (t === 'AI' || t === 'BI') cs.push(
    col('Event enable', 'evEn', pBits(3, 'to-offnormal, to-fault, to-normal'), 'alarm', 'eventEnable', 'Three digits: to-offnormal, to-fault, to-normal. 111 = alarms on, 000 = off', { get: c => fBits(c.a.eventEnable), text: true }),
    col('Time delay', 'td', pInt, 'alarm', 'timeDelay', 'Seconds the alarm condition must last', { get: c => c.a.timeDelay }),
    col('Notify type', 'notify', pText, 'alarm', 'notifyType', 'alarm or event', { list: NOTIFY, get: c => c.a.notifyType }),
    col('Notification class', 'ncls', pInt, 'alarm', 'notificationClass', 'Notification class number (NC sheet)', { get: c => c.a.notificationClass }));
  return cs;
}
const logCommon = [
  col('Buffer size', 'bufferSize', pInt, 'tl', 'bufferSize', 'Records kept, 1-5000', { get: c => c.t.bufferSize }),
  col('Stop when full', 'stopWhenFull', pBool, 'tl', 'stopWhenFull', 'TRUE = stop when full, FALSE = overwrite the oldest', { list: BOOLS, get: c => c.t.stopWhenFull }),
  col('Enable', 'enable', pBool, 'tl', 'enable', 'Log_Enable', { list: BOOLS, get: c => c.t.enabled }),
  col('Start time', 'start', v => pDate(v), 'tl', 'start', 'YYYY-MM-DD hh:mm (blank = no start time)', { get: c => c.t.start ? c.t.start.slice(0, 16).replace('T', ' ') : null, text: true }),
  col('Stop time', 'stop', v => pDate(v), 'tl', 'stop', 'YYYY-MM-DD hh:mm (blank = no stop time)', { get: c => c.t.stop ? c.t.stop.slice(0, 16).replace('T', ' ') : null, text: true }),
  col('Notification threshold', 'thr', pInt, 'tl', 'notificationThreshold', 'Records between buffer-ready notifications (0 = off)', { get: c => c.t.notification.threshold }),
  col('Notification class', 'ncls', pInt, 'tl', 'notificationClass', 'Notification class for buffer-ready notifications', { get: c => c.t.notification.class }),
  col('Event enable', 'evEn', pBits(3, 'to-offnormal, to-fault, to-normal'), 'tl', 'eventEnable', 'Three digits; 111 = buffer-ready notifications on', { get: c => fBits(c.t.notification.eventEnable), text: true }),
  col('Notify type', 'notify', pText, 'tl', 'notifyType', 'alarm or event', { list: NOTIFY, get: c => c.t.notification.notifyType })
];
const logName = col('Name', 'name', pText, 'tl', 'name', 'Object_Name', { get: c => c.o.name, w: 26 });
const xName = col('Name', 'name', pText, 'xo', 'name', 'Object_Name', { get: c => c.o.name, w: 26 });
const xDesc = col('Description', 'desc', pText, 'xo', 'desc', 'Description property', { get: c => c.o.desc, w: 30 });
const xf = (h, f, p, help, x) => col(h, f, p, 'xo', f, help, Object.assign({ get: c => c.x[f] }, x || {}));
const xb = (h, f, help) => xf(h, f, pBool, help, { list: BOOLS });
const xl = (h, f, help) => xf(h, f, pList, help, { get: c => fList(c.x[f]), w: 22 });
const xj = (h, f, help, g) => xf(h, f, pJson, help, { get: g || (c => fJson(c.x[f])), w: 40 });
const xOF = [xb('Out of service', 'oos', 'Out_Of_Service'), xb('Fault', 'fault', 'TRUE = reliability fault')];
const lsNums = v => pList(typeof v === 'number' ? String(v) : v).map(x => /^\d+$/.test(String(x).trim()) ? Number(x) : String(x).trim());
const lsAlarm = [
  col('Alarm values', 'alarmValues', lsNums, 'alarm', 'alarmValues', 'States that are an offnormal alarm, comma separated numbers or names: 1, 16, 267 or pre-alarm, abnormal (256-65535: vendor states)', { get: c => (c.a.alarmValues || []).join(', '), text: true, w: 16 }),
  col('Life safety alarm values', 'lsAlarmValues', lsNums, 'alarm', 'lifeSafetyAlarmValues', 'States that are a life safety alarm: 2 (alarm)', { get: c => (c.a.lifeSafetyAlarmValues || []).join(', '), text: true, w: 16 }),
  col('Fault values', 'faultValues', lsNums, 'alarm', 'faultValues', 'States that are a fault: 3 (fault)', { get: c => (c.a.faultValues || []).join(', '), text: true, w: 14 }),
  col('Event enable', 'evEn', pBits(3, 'to-offnormal, to-fault, to-normal'), 'alarm', 'eventEnable', 'Three digits: to-offnormal, to-fault, to-normal. 111 = alarms on', { get: c => fBits(c.a.eventEnable), text: true }),
  col('Time delay', 'td', pInt, 'alarm', 'timeDelay', 'Seconds', { get: c => c.a.timeDelay }),
  col('Notify type', 'notify', pText, 'alarm', 'notifyType', 'alarm or event', { list: NOTIFY, get: c => c.a.notifyType }),
  col('Notification class', 'ncls', pInt, 'alarm', 'notificationClass', 'Notification class number (NC sheet)', { get: c => c.a.notificationClass })];
const VK_TYPES = { CSV: 'CharacterString', IV: 'Integer', PIV: 'PositiveInteger', LAV: 'LargeAnalog', BSV: 'BitString', OSV: 'OctetString', DV: 'Date', TV: 'Time', DTV: 'DateTime', DPV: 'DatePattern', TPV: 'TimePattern', DTPV: 'DateTimePattern' };

const SHEETS = [
  ...['AI', 'AO', 'AV', 'BI', 'BO', 'BV', 'MSI', 'MSO', 'MSV'].map(t => ({ name: t, types: [t], title: { AI: 'Analog Input', AO: 'Analog Output', AV: 'Analog Value', BI: 'Binary Input', BO: 'Binary Output', BV: 'Binary Value', MSI: 'Multi-state Input', MSO: 'Multi-state Output', MSV: 'Multi-state Value' }[t], tab: '2E75B6', cols: pointCols(t) })),
  { name: 'NC', types: ['NC'], title: 'Notification Class', tab: 'C55A11', cols: [col('Name', 'name', pText, 'nc', 'name', 'Object_Name', { get: c => c.o.name, w: 26 }), cDesc,
    col('Priority', 'prio', pNums, 'nc', 'priority', 'Three numbers 0-255: to-offnormal, to-fault, to-normal. Example: 100, 100, 200', { get: c => c.n.priority.join(', '), text: true }),
    col('Ack required', 'ack', pBits(3, 'to-offnormal, to-fault, to-normal'), 'nc', 'ackRequired', 'Three digits; 110 = acknowledge offnormal and fault transitions', { get: c => fBits(c.n.ackRequired), text: true }),
    col('Recipients', 'rcpt', pJson, 'nc', 'recipients', 'JSON list: [{"device":12345}] or [{"address":"192.168.1.20:47808","confirmed":true,"process":1}]', { get: c => fJson(c.n.recipients), w: 50 })] },
  { name: 'TL', types: ['TL'], title: 'Trend Log', tab: '548235', cols: [logName, cDesc,
    col('Source', 'source', pText, 'tl', 'source', 'Object recorded, for example AI:1', { get: c => c.t.source, w: 10 }),
    col('Logging type', 'loggingType', pText, 'tl', 'loggingType', 'polled or cov', { list: ['polled', 'cov'], get: c => c.t.loggingType }),
    col('Interval', 'interval', pNum, 'tl', 'interval', 'Seconds between polled records', { get: c => c.t.interval }), ...logCommon] },
  { name: 'TLM', types: ['TLM'], title: 'Trend Log Multiple', tab: '548235', cols: [logName, cDesc,
    col('Sources', 'sources', pList, 'tl', 'sources', 'Objects recorded, comma separated: AI:1, AI:2, BO:1', { get: c => (c.t.sources || []).join(', '), w: 30 }),
    col('Interval', 'interval', pNum, 'tl', 'interval', 'Seconds between records', { get: c => c.t.interval }), ...logCommon] },
  { name: 'EL', types: ['EL'], title: 'Event Log', tab: '548235', cols: [logName, cDesc, ...logCommon] },
  { name: 'SCH', types: ['SCH'], title: 'Schedule', tab: '7030A0', cols: [col('Name', 'name', pText, 'sch', 'name', 'Object_Name', { get: c => c.o.name, w: 26 }), cDesc,
    col('Value type', 'valueType', pText, 'sch', 'valueType', 'real, enumerated (binary 0/1, multi-state state), unsigned, signed or boolean', { list: ['real', 'enumerated', 'unsigned', 'signed', 'boolean'], get: c => c.s.default && c.s.default.type !== 'null' ? c.s.default.type : (c.s.weekly.flat()[0] || {}).type || 'real' }),
    col('Default', 'default', v => (String(v).trim().toLowerCase() === 'null' ? null : pNum(v)), 'sch', 'default', 'Schedule_Default; null = relinquish', { get: c => c.s.default && c.s.default.type !== 'null' ? (typeof c.s.default.value === 'boolean' ? (c.s.default.value ? 1 : 0) : c.s.default.value) : 'null' }),
    ...DAYS.map((d, i) => col(d, 'day' + i, pDay, 'sch', 'weekly', 'Switching times: time=value, comma separated. Example: 07:00=1, 18:00=0. null = relinquish. - = no entries', { get: c => fDay(c.s.weekly[i]), w: 22, day: i, text: true })),
    col('Exceptions', 'exceptions', pJson, 'sch', 'exceptions', 'JSON list, for example [{"date":"2026-12-25","times":[{"time":"00:00","value":0}]}] or {"calendar":"CAL:1",...}; [] = none', { get: c => fJson(c.s.exceptions.map(e => Object.assign({}, e, { times: e.times.map(t => ({ time: hm5(t.time), value: t.value })) }))), w: 50 }),
    col('Targets', 'targets', pTargets, 'sch', 'targets', 'Objects written: BO:1, AV:3, 1002/BO:1 (other device)', { get: c => c.s.targets.map(fTarget).join(', '), w: 22 }),
    col('Priority', 'priority', pInt, 'sch', 'priority', 'Priority_For_Writing 1-16', { get: c => c.s.priority }),
    col('Effective from', 'effFrom', v => pDate(v), 'sch', 'effective', 'YYYY-MM-DD; blank = always', { get: c => c.s.effective ? c.s.effective.from : null, text: true }),
    col('Effective to', 'effTo', v => pDate(v), 'sch', 'effective', 'YYYY-MM-DD; blank = always', { get: c => c.s.effective ? c.s.effective.to : null, text: true }),
    col('Out of service', 'oos', pBool, 'sch', 'oos', 'TRUE = the schedule stops writing', { list: BOOLS, get: c => !!c.s.outOfService })] },
  { name: 'CAL', types: ['CAL'], title: 'Calendar', tab: '7030A0', cols: [xName, xDesc, xj('Date list', 'dateList', 'JSON list: [{"date":"2026-12-25"}, {"date":"*-12-26"}, {"from":"2026-07-20","to":"2026-08-31"}, {"month":12,"week":"any","weekday":1}]')] },
  { name: 'EE', types: ['EE'], title: 'Event Enrollment', tab: 'C55A11', cols: [xName, xDesc, xf('Event type', 'etype', pInt, '1 = change of state, 5 = out of range', { list: ['1', '5'] }), xf('Monitored object', 'ref', pText, 'Object watched, for example AI:1'),
    xf('High limit', 'hi', pNum, 'Out of range high limit'), xf('Low limit', 'lo', pNum, 'Out of range low limit'), xf('Deadband', 'db', pNum, 'Out of range deadband'),
    xf('Limit enable', 'limEn', pBits(2, 'low, high'), 'Two digits: low, high', { get: c => fBits(c.x.limEn), text: true }), xf('Alarm value', 'av', pInt, 'Change of state: alarm state 0 or 1'),
    xf('Time delay', 'td', pInt, 'Seconds'), xf('Notification class', 'ncls', pInt, 'Notification class'), xf('Notify type', 'notify', pInt, '0 = alarm, 1 = event', { list: ['0', '1'] }),
    xf('Event enable', 'evEn', pBits(3, 'to-offnormal, to-fault, to-normal'), 'Three digits; 111 = on', { get: c => fBits(c.x.evEn), text: true })] },
  { name: 'LP', types: ['LP'], title: 'Loop (PID)', tab: 'BF8F00', cols: [xName, xDesc, xf('Controlled variable', 'cv', pText, 'Measured object, for example AI:1'), xf('Manipulated variable', 'mv', pText, 'Object written, for example AO:1 or SG:1'),
    xf('Setpoint', 'sp', pNum, 'Setpoint value'), xf('Setpoint reference', 'spRef', pText, 'Read the setpoint from this object (for example AV:1); blank = use Setpoint'),
    xf('Action', 'action', pInt, '0 = direct (cooling), 1 = reverse (heating)', { list: ['0', '1'] }), xf('Kp', 'kp', pNum, 'Proportional constant'), xf('Ki', 'ki', pNum, 'Integral constant (per second)'), xf('Kd', 'kd', pNum, 'Derivative constant'),
    xf('Bias', 'bias', pNum, 'Added to the output'), xf('Min output', 'minOut', pNum, 'Lowest output'), xf('Max output', 'maxOut', pNum, 'Highest output'), xf('Priority', 'prio', pInt, 'Priority for writing the manipulated variable, 1-16'),
    xf('Update interval ms', 'intv', pInt, 'Milliseconds between updates (fastest 1000)'), xf('Units', 'units', pInt, 'Output units (98 = %)'), xf('COV increment', 'covInc', pNum, 'COV_Increment'), ...xOF] },
  { name: 'LSP', types: ['LSP'], title: 'Life Safety Point', tab: 'C00000', cols: [xName, xDesc, xf('Present value', 'value', pInt, 'Life safety state: 0 quiet, 1 pre-alarm, 2 alarm, 3 fault, 7 active, 8 tamper, 22 supervisory (see the reference)'),
    xf('Mode', 'mode', pInt, '0 off, 1 on, 2 test, 3 manned, 4 unmanned, 5 armed, 6 disarmed ...'), xl('Accepted modes', 'accepted', 'Mode numbers, comma separated: 0, 1, 2'),
    xf('Silenced', 'silenced', pInt, '0 unsilenced, 1 audible silenced, 2 visible silenced, 3 all silenced'), xf('Operation expected', 'opExp', pInt, '0 none ... 9 (see the reference)'),
    xf('Maintenance required', 'maint', pInt, '0 none, 1 periodic test, 2 need service operational, 3 need service inoperative'), ...xOF, ...lsAlarm] },
  { name: 'LSZ', types: ['LSZ'], title: 'Life Safety Zone', tab: 'C00000', cols: [xName, xDesc, xf('Present value', 'value', pInt, 'Life safety state (as LSP)'), xf('Mode', 'mode', pInt, 'Life safety mode (as LSP)'), xl('Accepted modes', 'accepted', 'Mode numbers: 0, 1, 2'),
    xf('Silenced', 'silenced', pInt, '0-3'), xf('Operation expected', 'opExp', pInt, '0-9'), xl('Zone members', 'members', 'Objects in the zone: LSP:1, LSP:2'), ...xOF, ...lsAlarm] },
  { name: 'ACC', types: ['ACC'], title: 'Accumulator', tab: 'BF8F00', cols: [xName, xDesc, xf('Pulse rate per minute', 'rate', pNum, 'Simulated pulses per minute; 0 = not counting'), xf('Present value', 'value', pInt, 'Pulse count'),
    xf('Max value', 'max', pInt, 'Max_Pres_Value; the count wraps to 0 after it'), xf('Units', 'units', pInt, 'Units (95 = no units)'),
    col('Scale type', 'scaleType', pText, 'acc-scale', 'type', 'float = units per pulse, integer = power of ten', { list: ['float', 'integer'], get: c => c.x.scale ? (c.x.scale.k === 'float' ? 'float' : 'integer') : 'float' }),
    col('Scale value', 'scaleValue', pNum, 'acc-scale', 'value', 'Scale factor', { get: c => c.x.scale ? c.x.scale.v : 1 }),
    xj('Prescale', 'prescale', 'JSON {"multiplier":1,"moduloDivide":1}; blank = none', c => c.x.pre ? JSON.stringify({ multiplier: c.x.pre.m, moduloDivide: c.x.pre.d }) : ''),
    xf('Limit monitoring interval', 'lim', pInt, 'Seconds'), xf('Value before change', 'vbc', pInt, 'Value_Before_Change'), xf('Value set', 'vset', pInt, 'Value_Set'), ...xOF] },
  { name: 'AD', types: ['AD'], title: 'Access Door', tab: 'BF8F00', cols: [xName, xDesc,
    col('Command (priority 8)', 'p8', pInt, 'p8x', 'command', '0 lock, 1 unlock, 2 pulse unlock, 3 extended pulse unlock. Blank = released', { get: c => c.x.priorityArray ? c.x.priorityArray[7] : null, blankMeans: 'release' }),
    xf('Relinquish default', 'rd', pInt, '0-3 as Command'), xf('Door status', 'doorStatus', pInt, '0 closed, 1 opened, 2 unknown, 3 door fault, 6 closing, 7 opening ...'), xb('Lock fault', 'lockFault', 'TRUE = lock fault'),
    xf('Pulse time', 'pulse', pInt, 'Door_Pulse_Time, tenths of a second'), xf('Extended pulse time', 'ext', pInt, 'Tenths of a second'), xf('Unlock delay', 'delay', pInt, 'Seconds'),
    xf('Open too long', 'tooLong', pInt, 'Seconds'), xl('Door members', 'members', 'Objects, comma separated'), ...xOF] },
  { name: 'AP', types: ['AP'], title: 'Access Point', tab: 'BF8F00', cols: [xName, xDesc, xf('Authentication status', 'authStatus', pInt, '0 not ready, 1 ready, 2 disabled, 3-6 waiting/in progress'),
    xf('Authorization mode', 'authMode', pInt, '0 authorize, 1 grant active, 2 deny all, 3 verification required, 4 authorization delayed, 5 none'), xf('Active policy', 'policy', pInt, 'Active_Authentication_Policy'),
    xf('Number of policies', 'nPolicies', pInt, 'Number_Of_Authentication_Policies'), xl('Access doors', 'doors', 'Doors: AD:1, AD:2'), xf('Priority', 'prio', pInt, 'Priority for writing the doors'),
    xf('Credential', 'cred', pText, 'Access_Event_Credential "objectType:instance", for example 32:7'), ...xOF] },
  { name: 'Values', types: Object.keys(VK_TYPES), title: 'Value objects (all types)', typeCol: true, tab: '2E75B6', cols: [xName, xDesc,
    col('Value (priority 8)', 'p8', pValText, 'p8x', 'value', 'Written at priority 8 in the format of the type (see Help). Blank = released', { get: c => c.x.priorityArray ? c.x.priorityArray[7] : null, blankMeans: 'release', text: true, w: 20 }),
    xf('Relinquish default', 'relinquishDefault', pValText, 'Value when no priority is commanded', { text: true, w: 20 }),
    xf('Units', 'units', pInt, 'Integer, Positive Integer, Large Analog only'), xf('COV increment', 'covInc', pNum, 'Integer, Positive Integer, Large Analog only'),
    xl('Bit texts', 'bitText', 'BitString only: a name per bit, comma separated'), ...xOF] },
  { name: 'SV', types: ['SV'], title: 'Structured View', tab: '7F7F7F', cols: [xName, xDesc,
    xf('Node type', 'nodeType', pText, 'unknown, system, network, device, organizational, area, equipment, point, collection, property, functional, other, subsystem, building, floor, section, module, tree, member, protocol, room, zone'),
    xf('Node subtype', 'nodeSubtype', pText, 'Free text'),
    xf('Subordinates', 'subordinates', pList, 'Children: AI:1, SV:2, 1002/AI:1 - or JSON [{"object":"SV:2","annotation":"Floor 1"}]', { get: c => (c.x.subordinates || []).some(s => s.annotation) ? JSON.stringify(c.x.subordinates) : (c.x.subordinates || []).map(s => s.object).join(', '), w: 40 })] },
  { name: 'NP', types: ['NP'], title: 'Network Port', tab: '7F7F7F', cols: [xName, xDesc, xf('Network type', 'networkType', pText, 'ethernet, mstp, ipv4 or virtual', { list: ['ethernet', 'mstp', 'ipv4', 'virtual'] }),
    xf('Network number', 'networkNumber', pInt, '0-65534'), xf('Link speed', 'linkSpeed', pNum, 'Bits per second'), xf('IP address', 'ipAddress', pText, 'IPv4'), xf('Subnet mask', 'subnetMask', pText, 'IPv4'),
    xf('Gateway', 'gateway', pText, 'IPv4'), xl('DNS servers', 'dnsServers', 'IPv4 addresses, comma separated'), xf('UDP port', 'udpPort', pInt, '1-65535'),
    xf('IP mode', 'ipMode', pText, 'normal, foreign or bbmd', { list: ['normal', 'foreign', 'bbmd'] }), xf('MAC address', 'macAddress', pText, 'Six hex bytes 00:1a:2b:3c:4d:5e'),
    xf('Max master', 'maxMaster', pInt, 'MS/TP 1-127'), xf('Max info frames', 'maxInfoFrames', pInt, 'MS/TP 1-255'), ...xOF] },
  { name: 'SG', types: ['SG'], title: 'Staging', tab: 'BF8F00', cols: [xName, xDesc,
    col('Value (priority 8)', 'p8', pNum, 'p8x', 'value', 'Written at priority 8. Blank = released', { get: c => c.x.priorityArray ? c.x.priorityArray[7] : null, blankMeans: 'release' }),
    xf('Relinquish default', 'relinquishDefault', pNum, 'Value when nothing is commanded'),
    xj('Stages', 'stages', 'JSON: [{"limit":20,"deadband":5,"values":"100","name":"Stage 1"}, ...]; values: one digit per target, 1 = on'),
    xf('Targets', 'targets', pList, 'Outputs switched: BO:1, BO:2, 1002/BO:1', { get: c => (c.x.targets || []).join(', '), w: 22 }),
    xf('Priority', 'priority', pInt, 'Priority for writing the targets'), xf('Units', 'units', pInt, 'Units (98 = %)'), xf('Min value', 'min', pNum, 'Min_Pres_Value'), xf('Max value', 'max', pNum, 'Max_Pres_Value'), ...xOF] },
  { name: 'TMR', types: ['TMR'], title: 'Timer', tab: 'BF8F00', cols: [xName, xDesc, xf('Default timeout', 'defaultTimeout', pNum, 'Seconds'), xf('Minimum', 'minimum', pNum, 'Shortest run, seconds'), xf('Maximum', 'maximum', pNum, 'Longest run, seconds'),
    xf('Targets', 'targets', pList, 'Points written on each change of state', { get: c => (c.x.targets || []).join(', '), w: 22 }),
    xj('State change values', 'stateChangeValues', 'JSON {"idleToRunning":1,"runningToIdle":0,"runningToExpired":0,...}; null = write nothing', c => JSON.stringify(c.x.stateChangeValues)),
    xf('Priority', 'priority', pInt, 'Priority for writing the targets'), ...xOF] },
  { name: 'AVG', types: ['AVG'], title: 'Averaging', tab: 'BF8F00', cols: [xName, xDesc, xf('Source', 'source', pText, 'Object averaged, for example AI:1'), xf('Window interval', 'windowInterval', pInt, 'Seconds'), xf('Window samples', 'windowSamples', pInt, 'Samples in the window, 1-1000')] },
  { name: 'PC', types: ['PC'], title: 'Pulse Converter', tab: 'BF8F00', cols: [xName, xDesc, xf('Input', 'input', pText, 'Accumulator read, for example ACC:1'), xf('Scale factor', 'scaleFactor', pNum, 'Units per pulse'), xf('Units', 'units', pInt, 'Units (18 = Wh)'),
    col('Present value', 'value', pNum, 'xo', 'value', 'Present_Value', { get: c => c.x.presentValue }), xf('COV increment', 'covInc', pNum, 'COV_Increment'), xf('COV period', 'covPeriod', pInt, 'Seconds (0 = off)'), ...xOF] },
  { name: 'LC', types: ['LC'], title: 'Load Control', tab: 'BF8F00', cols: [xName, xDesc, xj('Requested shed level', 'requestedShedLevel', 'JSON {"percent":80}, {"level":2} or {"amount":15}', c => JSON.stringify(c.x.requestedShedLevel)),
    xf('Start time', 'startTime', v => pDate(v), 'YYYY-MM-DD hh:mm or now', { text: true }), xf('Shed duration', 'shedDuration', pInt, 'Minutes (0 = until cancelled)'), xf('Duty window', 'dutyWindow', pInt, 'Minutes'),
    xb('Enable', 'enable', 'FALSE = requests are ignored'), xl('Shed levels', 'shedLevels', 'Level numbers: 1, 2, 3'), xl('Shed level descriptions', 'shedLevelDescriptions', 'Text for each level, comma separated'),
    xf('Full duty baseline', 'fullDutyBaseline', pNum, 'kW'), xf('State description', 'stateDescription', pText, 'Free text'), xf('Target', 'target', pText, 'Point written while shedding'),
    xf('Priority', 'priority', pInt, 'Priority for writing the target'), xb('Non compliant', 'nonCompliant', 'TRUE = report non-compliant while shedding'), ...xOF] },
  { name: 'CMD', types: ['CMD'], title: 'Command', tab: 'BF8F00', cols: [xName, xDesc, xj('Actions', 'actions', 'JSON: [{"text":"Night","commands":[{"object":"AV:1","value":16,"priority":10,"postDelay":2}]}]')] },
  { name: 'PRG', types: ['PRG'], title: 'Program', tab: 'BF8F00', cols: [xName, xDesc, xf('Location', 'location', pText, 'Free text'), xf('Instance of', 'instanceOf', pText, 'Free text'),
    xf('Run target', 'runTarget', pText, 'Point set to 1 while running'), xf('Priority', 'priority', pInt, 'Priority for writing the run target'), ...xOF] },
  { name: 'GRP', types: ['GRP'], title: 'Group', tab: 'BF8F00', cols: [xName, xDesc,
    xf('Members', 'members', pList, 'AI:1, AV:2 - or JSON [{"object":"AV:1","properties":["present-value","status-flags"]}]', { get: c => { const m = c.x.members || []; return m.every(z => same(z.properties, ['present-value'])) ? m.map(z => z.object).join(', ') : JSON.stringify(m); }, w: 40 })] },
  { name: 'GG', types: ['GG'], title: 'Global Group', tab: 'BF8F00', cols: [xName, xDesc,
    xf('Members', 'members', pList, 'AI:1, 1002/AI:1 - or JSON [{"object":"AV:1","property":"present-value","name":"Setpoint"}]', { get: c => { const m = c.x.members || []; return m.every(z => z.property === 'present-value' && !z.name) ? m.map(z => z.object).join(', ') : JSON.stringify(m.map(z => ({ object: z.object, property: z.property, name: z.name }))); }, w: 40 }),
    xf('Requested update interval', 'requestedUpdateInterval', pInt, 'Seconds'), ...xOF] }
];
const DEV_COLS = [
  col('Device name', 'deviceName', pText, 'dev', 'deviceName', 'Object_Name of the Device object', { get: d => d.name, w: 26 }),
  col('Description', 'description', pText, 'dev', 'description', 'Description', { get: d => d.desc, w: 30 }),
  col('Vendor ID', 'vendorId', pInt, 'dev', 'vendorId', 'Vendor_Identifier 0-65535', { get: d => d.vendorId }),
  col('Vendor name', 'vendorName', pText, 'dev', 'vendorName', 'Vendor_Name', { get: d => d.vendorName, w: 22 }),
  col('Model name', 'modelName', pText, 'dev', 'modelName', 'Model_Name', { get: d => d.model }),
  col('Firmware revision', 'firmwareRevision', pText, 'dev', 'firmwareRevision', 'Firmware_Revision', { get: d => d.fw, text: true }),
  col('Application software version', 'applicationSoftwareVersion', pText, 'dev', 'applicationSoftwareVersion', 'Application_Software_Version', { get: d => d.appVer, text: true }),
  col('Database revision', 'dbRev', pInt, 'dbrev', 'value', 'Database_Revision. The simulator raises it by itself when objects change. A higher number here raises it to that number; a lower one is ignored', { get: d => d.dbRev }),
  col('MAC', 'mac', pInt, 'create', 'mac', 'Virtual MAC 1-254, used only when the device is created (blank = first free)', { get: d => d.mac })
];
const KEY_COLS = ['Device', 'Instance'];
const sheetByName = n => SHEETS.find(s => s.name.toLowerCase() === String(n).toLowerCase());
const sheetOfType = t => SHEETS.find(s => s.types.includes(t));
const allCols = s => s.cols;

// ---------------------------------------------------------------- reading the engine
function collect(host) {
  const st = host.api('GET', 'state').body, cfg = host.api('GET', 'config').body.devices;
  const devs = cfg.map(d => {
    const nc = {}; for (const n of host.api('GET', 'nc', null, { device: d.inst }).body) nc[n.instance] = n;
    return { d, ctxOf: o => ctxFor(host, d, o, nc), revs: (st.devices.find(x => x.inst === d.inst) || {}).dbRev };
  });
  return { st, devs };
}
function ctxFor(host, d, o, nc) {
  const c = { o, d }, k = o.t + ':' + o.i, q = { device: d.inst, object: k };
  if (o.t === 'AI' || o.t === 'BI' || o.t === 'LSP' || o.t === 'LSZ') c.a = host.api('GET', 'alarm', null, q).body;
  if (o.t === 'TL' || o.t === 'TLM' || o.t === 'EL') c.t = host.api('GET', 'trend', null, Object.assign({ count: 0 }, q)).body;
  if (o.t === 'SCH') c.s = host.api('GET', 'schedule', null, { device: d.inst, instance: o.i }).body;
  if (o.t === 'NC') c.n = nc ? nc[o.i] : host.api('GET', 'nc', null, { device: d.inst }).body.find(n => n.instance === o.i);
  const sh = sheetOfType(o.t);
  if (sh && !['NC', 'TL', 'TLM', 'EL', 'SCH'].includes(o.t) && !/^(A|B|MS)[IOV]$/.test(o.t)) { const r = host.api('GET', 'xo', null, q); c.x = r.code === 200 ? r.body.fields : {}; }
  return c;
}
const cellOf = (c, ctx) => { let v; try { v = c.get(ctx); } catch (e) { v = null; } return v === undefined ? null : v; };

// ---------------------------------------------------------------- export
function exportBook(host, opt) {
  opt = opt || {};
  const { st, devs } = collect(host);
  const ex = exampleRows(opt.src);
  const out = [];
  out.push(helpSheet(st));
  out.push({ name: 'Simulator', header: true, rows: [['Setting', 'Value', 'Meaning'], ['Network number', st.network, 'Virtual BACnet network behind the router (1-65534)'],
    ['I-Am mode', st.iAmMode, 'unicast or broadcast'], ['Answer local Who-Is', st.localWhoIs, 'TRUE = answer a Who-Is without a network number from the local network']], widths: [24, 14, 70], tab: '000000',
    validations: [{ col: 1, prompt: 'Change the value only; the setting names must stay as they are', title: 'Value' }] });
  const dRows = [['Device', ...DEV_COLS.map(c => c.h), 'Delete']];
  dRows.push(['EXAMPLE', 'AHU-2 Simulator', 'Air handling unit 2', 999, 'Node-RED BACnet Simulator', 'NR-BACSIM-1', '1.0.0', '1.0.0', null, null, null]);
  for (const x of devs) dRows.push([x.d.inst, ...DEV_COLS.map(c => cellOf(c, x.d)), null]);
  out.push(dataSheet('Devices', 'Devices: one row per simulated device', dRows, [10, ...DEV_COLS.map(c => c.w || 14), 8], DEV_COLS, '000000', [0]));
  for (const s of SHEETS) {
    const head = [...KEY_COLS, ...(s.typeCol ? ['Type'] : []), ...s.cols.map(c => c.h), 'Delete'];
    const rows = [head];
    for (const e of (ex[s.name] || [])) rows.push(['EXAMPLE', e.i, ...(s.typeCol ? [e.t] : []), ...s.cols.map(c => cellOf(c, e.ctx)), null]);
    const exN = rows.length - 1;
    for (const x of devs) for (const o of x.d.objs.filter(o => s.types.includes(o.t)).sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.i - b.i))) {
      const ctx = x.ctxOf(o); rows.push([x.d.inst, o.i, ...(s.typeCol ? [o.t] : []), ...s.cols.map(c => cellOf(c, ctx)), null]);
    }
    out.push(dataSheet(s.name, s.title, rows, [10, 9, ...(s.typeCol ? [8] : []), ...s.cols.map(c => c.w || Math.max(10, Math.min(18, c.h.length + 2))), 8], s.cols, s.tab, Array.from({ length: exN }, (_, i) => i + 1), s.typeCol));
  }
  return out;
}
function dataSheet(name, title, rows, widths, cols, tab, exampleRows, typeCol) {
  const off = name === 'Devices' ? 1 : 2 + (typeCol ? 1 : 0), validations = [], textCols = [];
  validations.push({ col: 0, title: 'Device', prompt: name === 'Devices' ? 'Device instance 0-4194302. EXAMPLE rows are ignored on import.' : 'Device instance (Devices sheet). Rows marked EXAMPLE are ignored: copy one, then put a device number here.' });
  if (name !== 'Devices') validations.push({ col: 1, title: 'Instance', prompt: 'Object instance. Blank = next free instance when the object is added.' });
  if (typeCol) validations.push({ col: 2, title: 'Type', prompt: 'Value object type: ' + Object.keys(VK_TYPES).join(', '), list: Object.keys(VK_TYPES) });
  cols.forEach((c, i) => { validations.push({ col: off + i, title: c.h.slice(0, 32), prompt: c.help + (c.blankMeans ? '' : '. Blank = unchanged') + (c.day === undefined && c.api !== 'acc-scale' ? ' [API field: ' + (c.api === 'sim' ? 'sim.' : '') + c.f + ']' : ''), list: c.list }); if (c.text) textCols.push(off + i); });
  validations.push({ col: off + cols.length, title: 'Delete', prompt: 'yes = delete this ' + (name === 'Devices' ? 'device' : 'object') + ' on import', list: ['yes'] });
  if (typeCol) textCols.push(2);
  return { name, header: true, rows, widths, validations, textCols, exampleRows, tab, headerHeight: 30, title };
}
function exampleRows(src) {                                    // one object of every type with its defaults, from a scratch engine
  const ex = {}; if (!src) return ex;
  let h; try { h = createEngineHost(src, null); } catch (e) { return ex; }
  const demo = h.api('GET', 'config').body.devices;
  h.api('POST', 'device', { deviceInstance: 4194000, deviceName: 'example', objects: { trendLogs: 1, schedules: 1 } });
  const dd = () => h.api('GET', 'config').body.devices.find(d => d.inst === 4194000);
  for (const s of SHEETS) for (const t of s.types) {
    let from = null, obj = null;
    for (const d of demo) { obj = d.objs.find(o => o.t === t && (t !== 'AI' || o.sim) ); if (obj) { from = d; break; } }
    if (!obj) { h.api('POST', 'object-add', { deviceInstance: 4194000, type: t }); from = dd(); obj = from.objs.find(o => o.t === t); }
    if (!obj) continue;
    (ex[s.name] = ex[s.name] || []).push({ t, i: obj.i, ctx: ctxFor(h, from, obj) });
    if (!s.typeCol) break;
  }
  return ex;
}
function helpSheet(st) {
  const R = [['BACnet simulator - Excel configuration'], [''],
    ['How it works'],
    ['1. Each object type has its own sheet; each row is one object. The Devices sheet lists the devices.'],
    ['2. Grey rows marked EXAMPLE show every setting of that type with its default value. They are ignored on import: copy one, put a device number in the Device column and change what you need.'],
    ['3. To add objects, add rows. A blank Instance gets the next free instance. To delete, put yes in the Delete column. Rows of objects not in the workbook are left alone.'],
    ['4. A blank cell means "leave unchanged" (for a new object: the default). Exception: a blank "Value (priority 8)" or "Command (priority 8)" means released.'],
    ['5. Click a column heading cell or any cell below it to see what the setting means. Columns can be reordered or removed; the heading text identifies them.'],
    ['6. Import checks every row with the simulator\'s own rules before anything is saved. If there are errors, nothing is changed and each error names its sheet, row and column.'],
    [''], ['Formats'],
    ['Lists: comma separated, for example AI:1, AI:2. Another device\'s object: 1002/AI:1. Empty list: -'],
    ['Flags such as Event enable: one digit per flag, 1 = on, for example 111. The order is in the column help.'],
    ['Schedules: one column per day, switching times as time=value, for example 07:00=1, 18:00=0. null = relinquish, - = no entries.'],
    ['JSON cells (Exceptions, Recipients, Stages, Actions, Date list ...): the same JSON as the API; see the Object Settings Reference.'],
    ['Value objects: CharacterString text; Integer and Positive Integer whole numbers; Large Analog a number; BitString 1s and 0s (10110000); OctetString hex (0a1b2c);'],
    ['   Date YYYY-MM-DD, Time hh:mm:ss, DateTime YYYY-MM-DD hh:mm:ss; pattern types may use * for any part, odd/even, last, and a weekday (*-*-* Mon).'],
    ['Units: BACnet engineering units numbers, for example 62 degC, 64 degF, 98 %, 29 %RH, 95 no units, 3 A, 5 V, 47 W, 48 kW, 18 Wh, 19 kWh, 80 m3 (see the reference).'],
    [''], ['Exported ' + new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC from ' + st.devices.length + ' devices on virtual network ' + st.network + '.']];
  return { name: 'Help', rows: R, widths: [120], wrap: true, styles: { 0: 5, 2: 5, 10: 5 }, selected: true };
}

// ---------------------------------------------------------------- import
function headerMap(row, cols, sheet, warn) {
  const m = {}, norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  (row || []).forEach((h, i) => {
    const n = norm(h); if (!n) return;
    if (n === 'device') m.device = i; else if (n === 'instance') m.instance = i; else if (n === 'type') m.type = i; else if (n === 'delete') m.del = i;
    else { const c = cols.find(c => norm(c.h) === n || norm(c.f) === n || norm(c.k) === n); if (c) m[c.k] = i; else warn(sheet + ': column "' + h + '" is not known and was ignored'); }
  });
  return m;
}
const isExample = v => typeof v === 'string' && /^(example|e\.g\.?)/i.test(v.trim());
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const tryParse = (c, v) => { try { return BLANK(v) ? undefined : c.p(v); } catch (e) { return { __err: e.message }; } };

function planImport(host, sheets, opt) {
  opt = opt || {};
  const errors = [], warnings = [], changes = [], ops = [];
  const warn = m => warnings.push(m), err = (sheet, row, colH, m) => errors.push({ sheet, row, column: colH || '', message: m });
  const book = {}; for (const s of sheets) book[s.name.toLowerCase()] = s;
  const known = new Set(['help', 'simulator', 'devices', ...SHEETS.map(s => s.name.toLowerCase())]);
  for (const s of sheets) if (!known.has(s.name.toLowerCase())) warn('sheet "' + s.name + '" is not a simulator sheet and was ignored');
  const run = (op, where) => { const r = host.api(op.method || 'POST', op.cmd, op.body); if (r.code !== 200) { err(where.sheet, where.row, where.col, r.body && r.body.error || 'refused'); return false; } ops.push(op); return true; };

  // simulator settings
  const sim = book.simulator;
  if (sim) {
    const st = host.api('GET', 'state').body;
    for (let r = 1; r < sim.rows.length; r++) {
      const [k, v] = sim.rows[r] || []; if (BLANK(k) || BLANK(v)) continue; const key = String(k).trim().toLowerCase(), w = { sheet: 'Simulator', row: r + 1, col: 'Value' };
      try {
        if (key === 'network number') { const n = pInt(v); if (n !== st.network) { if (run({ cmd: 'network', body: { network: n } }, w)) changes.push('Simulator: network number ' + st.network + ' -> ' + n); } }
        else if (key === 'i-am mode') { const m = String(v).trim().toLowerCase(); if (m !== st.iAmMode) { if (run({ cmd: 'mode', body: { iAmMode: m } }, w)) changes.push('Simulator: I-Am mode ' + st.iAmMode + ' -> ' + m); } }
        else if (key === 'answer local who-is') { const b = pBool(v); if (b !== st.localWhoIs) { if (run({ cmd: 'network', body: { localWhoIs: b } }, w)) changes.push('Simulator: answer local Who-Is ' + st.localWhoIs + ' -> ' + b); } }
        else warn('Simulator row ' + (r + 1) + ': setting "' + k + '" is not known');
      } catch (e) { err('Simulator', r + 1, 'Value', e.message); }
    }
  }

  // devices
  const devRows = [], devNow = () => host.api('GET', 'config').body.devices;
  const ds = book.devices;
  if (ds && ds.rows.length) {
    const hm = headerMap(ds.rows[0], DEV_COLS, 'Devices', warn);
    if (hm.device === undefined) err('Devices', 1, 'Device', 'the Devices sheet needs a "Device" column');
    else for (let r = 1; r < ds.rows.length; r++) {
      const row = ds.rows[r] || [], dv = row[hm.device]; if (BLANK(dv) && row.every(BLANK)) continue; if (isExample(dv)) continue;
      let inst; try { inst = pInt(dv); if (inst < 0 || inst > 4194302) throw bad('must be 0-4194302'); } catch (e) { err('Devices', r + 1, 'Device', 'device instance ' + e.message); continue; }
      const cells = {}; for (const c of DEV_COLS) if (hm[c.k] !== undefined) { const v = tryParse(c, row[hm[c.k]]); if (v && v.__err) err('Devices', r + 1, c.h, v.__err); else if (v !== undefined) cells[c.k] = v; }
      devRows.push({ r: r + 1, inst, cells, del: hm.del !== undefined && !BLANK(row[hm.del]) && /^(y|yes|x|true|delete)$/i.test(String(row[hm.del]).trim()) });
    }
  }
  for (const x of devRows.filter(x => x.del)) {
    if (!devNow().some(d => d.inst === x.inst)) { warn('Devices row ' + x.r + ': device ' + x.inst + ' marked for deletion does not exist'); continue; }
    if (run({ cmd: 'device-delete', body: { deviceInstance: x.inst } }, { sheet: 'Devices', row: x.r })) changes.push('Device ' + x.inst + ' deleted');
  }
  for (const x of devRows.filter(x => !x.del)) {
    const cur = devNow().find(d => d.inst === x.inst), w = { sheet: 'Devices', row: x.r };
    if (!cur) {
      const b = { deviceInstance: x.inst, objects: { trendLogs: 0, schedules: 0 }, simulate: false };
      if (x.cells.deviceName !== undefined) b.deviceName = x.cells.deviceName; if (x.cells.description !== undefined) b.description = x.cells.description;
      if (x.cells.vendorId !== undefined) b.vendorId = x.cells.vendorId; if (x.cells.vendorName !== undefined) b.vendorName = x.cells.vendorName; if (x.cells.modelName !== undefined) b.modelName = x.cells.modelName;
      if (x.cells.firmwareRevision !== undefined) b.firmwareRevision = x.cells.firmwareRevision; if (x.cells.applicationSoftwareVersion !== undefined) b.applicationSoftwareVersion = x.cells.applicationSoftwareVersion;
      if (x.cells.mac !== undefined) b.mac = x.cells.mac; if (x.cells.dbRev !== undefined) b.databaseRevision = x.cells.dbRev;
      if (run({ cmd: 'device', body: b }, w)) changes.push('Device ' + x.inst + ' created' + (b.deviceName ? ' ("' + b.deviceName + '")' : ''));
      continue;
    }
    const body = { deviceInstance: x.inst }; const diff = [];
    for (const c of DEV_COLS.filter(c => c.api === 'dev')) if (x.cells[c.k] !== undefined && !same(String(x.cells[c.k]), String(c.get(cur)))) { body[c.f] = x.cells[c.k]; diff.push(c.h + ' "' + c.get(cur) + '" -> "' + x.cells[c.k] + '"'); }
    if (diff.length && run({ cmd: 'device-config', body }, w)) changes.push('Device ' + x.inst + ': ' + diff.join(', '));
    if (x.cells.mac !== undefined && x.cells.mac !== cur.mac) warn('Devices row ' + x.r + ': MAC of an existing device is not changed (it is only used when a device is created)');
    if (x.cells.dbRev !== undefined && x.cells.dbRev > (cur.dbRev || 0)) x.setRev = x.cells.dbRev;   // raise only: an older file must not wind the revision back
  }

  // object rows
  const rowsAll = [];
  for (const s of SHEETS) {
    const sh = book[s.name.toLowerCase()]; if (!sh || !sh.rows.length) continue;
    const hm = headerMap(sh.rows[0], s.cols, s.name, warn);
    if (hm.device === undefined) { err(s.name, 1, 'Device', 'sheet needs a "Device" column'); continue; }
    for (let r = 1; r < sh.rows.length; r++) {
      const row = sh.rows[r] || []; if (row.every(BLANK)) continue; const dv = row[hm.device]; if (isExample(dv)) continue;
      const where = { sheet: s.name, row: r + 1 };
      if (BLANK(dv)) { err(s.name, r + 1, 'Device', 'no device number'); continue; }
      let inst; try { inst = pInt(dv); } catch (e) { err(s.name, r + 1, 'Device', e.message); continue; }
      let t = s.types[0];
      if (s.typeCol) { const tv = hm.type === undefined ? '' : String(row[hm.type] || '').trim().toUpperCase(); const t2 = VK_TYPES[tv] ? tv : Object.keys(VK_TYPES).find(k => VK_TYPES[k].toUpperCase() === tv.replace(/\s|VALUE$/g, '')); if (!t2) { err(s.name, r + 1, 'Type', 'Type must be one of ' + Object.keys(VK_TYPES).join(', ')); continue; } t = t2; }
      let oi = hm.instance === undefined ? null : row[hm.instance];
      if (!BLANK(oi)) { try { oi = pInt(oi); if (oi < 0 || oi > 4194302) throw bad('must be 0-4194302'); } catch (e) { err(s.name, r + 1, 'Instance', 'instance ' + e.message); continue; } } else oi = null;
      const cells = {};
      for (const c of s.cols) if (hm[c.k] !== undefined) { let raw = row[hm[c.k]]; if (s.typeCol && (c.k === 'p8' || c.k === 'relinquishDefault') && typeof raw === 'number') raw = /^(TV|TPV)$/.test(t) ? pTime(raw) : /^(DV|DPV|DTV|DTPV)$/.test(t) ? pDate(raw) : raw; if (BLANK(raw)) { if (c.blankMeans) cells[c.k] = { blank: true }; continue; } const v = tryParse(c, raw); if (v && v.__err) err(s.name, r + 1, c.h, v.__err); else cells[c.k] = { v, raw }; }
      rowsAll.push({ s, t, inst, oi, cells, where, del: hm.del !== undefined && !BLANK(row[hm.del]) && /^(y|yes|x|true|delete)$/i.test(String(row[hm.del]).trim()) });
    }
  }
  const seen = {};
  for (const x of rowsAll) if (x.oi !== null) { const k = x.inst + '/' + x.t + ':' + x.oi; if (seen[k]) err(x.where.sheet, x.where.row, 'Instance', x.t + ':' + x.oi + ' of device ' + x.inst + ' is also on row ' + seen[k]); else seen[k] = x.where.row; }
  // deletes, then adds (so later rows can refer to new objects), then settings
  for (const x of rowsAll.filter(x => x.del)) {
    if (x.oi === null) { err(x.where.sheet, x.where.row, 'Instance', 'give the instance of the object to delete'); continue; }
    const d = devNow().find(d => d.inst === x.inst); if (!d) { err(x.where.sheet, x.where.row, 'Device', 'unknown device ' + x.inst); continue; }
    if (!d.objs.some(o => o.t === x.t && o.i === x.oi)) { warn(x.where.sheet + ' row ' + x.where.row + ': ' + x.t + ':' + x.oi + ' marked for deletion does not exist in device ' + x.inst); continue; }
    if (run({ cmd: 'object-delete', body: { deviceInstance: x.inst, object: x.t + ':' + x.oi } }, x.where)) changes.push(x.inst + ' ' + x.t + ':' + x.oi + ' deleted');
  }
  const live = rowsAll.filter(x => !x.del);
  for (const x of live) {
    const d = devNow().find(d => d.inst === x.inst);
    if (!d) { err(x.where.sheet, x.where.row, 'Device', 'device ' + x.inst + ' does not exist - add it to the Devices sheet'); x.skip = true; continue; }
    if (x.oi === null && x.cells.name && x.cells.name.v !== undefined) { const same1 = d.objs.find(o => o.t === x.t && o.name === String(x.cells.name.v)); if (same1) { x.oi = same1.i; continue; } }   // blank instance but the name exists: that object (so importing twice adds nothing twice)
    if (x.oi !== null && d.objs.some(o => o.t === x.t && o.i === x.oi)) continue;
    const b = { deviceInstance: x.inst, type: x.t }; if (x.oi !== null) b.instance = x.oi;
    if (x.cells.name && x.cells.name.v !== undefined) b.name = String(x.cells.name.v);
    const r = host.api('POST', 'object-add', b);
    if (r.code !== 200) { err(x.where.sheet, x.where.row, 'Instance', r.body.error); x.skip = true; continue; }
    const k = r.body.object; x.oi = Number(k.split(':')[1]); b.instance = x.oi; ops.push({ cmd: 'object-add', body: b });
    x.added = changes.push(x.inst + ' ' + k + ' added' + (b.name ? ' ("' + b.name + '")' : ''));
  }
  for (const x of live) if (!x.skip) applyRow(host, x, run, changes, err);
  for (const x of devRows) if (x.setRev !== undefined) { const now1 = devNow().find(d => d.inst === x.inst); if (now1 && now1.dbRev >= x.setRev) continue; if (run({ cmd: 'db-revision', body: { deviceInstance: x.inst, value: x.setRev } }, { sheet: 'Devices', row: x.r, col: 'Database revision' })) changes.push('Device ' + x.inst + ': Database revision set to ' + x.setRev); }
  return { ok: !errors.length, errors, warnings, changes, ops };
}

function applyRow(host, x, run, changes, err) {
  const d = host.api('GET', 'config').body.devices.find(d => d.inst === x.inst), o = d.objs.find(o => o.t === x.t && o.i === x.oi);
  const ctx = ctxFor(host, d, o), k = x.t + ':' + x.oi, base = { deviceInstance: x.inst };
  const groups = {}, diffs = [], put = (api, c, f, v) => { (groups[api] = groups[api] || { cols: [], body: {} }); groups[api].body[f] = v; groups[api].cols.push(c.h); };
  const fmt = v => BLANK(v) ? 'blank' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  let simChanged = false;
  for (const c of x.s.cols) {
    const cell = x.cells[c.k]; if (!cell) continue;
    if (c.blankMeans === 'release' && cell.blank) { const cur = cellOf(c, ctx); if (cur !== null && cur !== undefined) { put(c.api, c, 'release', true); diffs.push(c.h + ' ' + fmt(cur) + ' -> released'); } continue; }
    const v = cell.v, nv = cell.raw, curRaw = cellOf(c, ctx), cur = BLANK(curRaw) ? undefined : tryParse(c, curRaw);
    if (cur !== undefined && !(cur && cur.__err) && same(cur, v)) continue;
    if (c.api === 'sim') { simChanged = true; diffs.push(c.h + ' ' + fmt(curRaw) + ' -> ' + fmt(nv)); continue; }
    if (c.api === 'value') { const mode = x.cells.simMode ? x.cells.simMode.v : o.sim ? o.sim.mode : ''; if (mode && mode !== 'static') continue; put('ovr', c, 'value', v); diffs.push(c.h + ' ' + fmt(curRaw) + ' -> ' + fmt(nv)); continue; }
    if (c.day !== undefined) { const w = (ctx.s.weekly || []).map(day => day.map(e => ({ time: e.time, value: e.value }))); const g = groups.sch && groups.sch.body.weekly ? groups.sch.body.weekly : w; g[c.day] = v; put('sch', c, 'weekly', g); diffs.push(c.h + ' "' + fmt(curRaw) + '" -> "' + fmt(nv) + '"'); continue; }
    if (c.k === 'effFrom' || c.k === 'effTo') { const e = (groups.sch && groups.sch.body.effective) || Object.assign({ from: null, to: null }, ctx.s.effective || {}); e[c.k === 'effFrom' ? 'from' : 'to'] = v; put('sch', c, 'effective', e); diffs.push(c.h + ' ' + fmt(curRaw) + ' -> ' + fmt(nv)); continue; }
    if (c.api === 'acc-scale') { const sc = (groups.xo && groups.xo.body.scale) || { type: ctx.x.scale && ctx.x.scale.k === 'float' ? 'float' : 'integer', value: ctx.x.scale ? ctx.x.scale.v : 1 }; sc[c.f] = v; put('xo', c, 'scale', sc); diffs.push(c.h + ' ' + fmt(curRaw) + ' -> ' + fmt(nv)); continue; }
    put(c.api === 'p8' ? 'ovr' : c.api === 'p8x' ? 'xo' : c.api, c, c.f, v); diffs.push(c.h + ' ' + fmt(curRaw) + ' -> ' + fmt(nv));
  }
  if (simChanged) {
    const s = {}; const mode = x.cells.simMode ? x.cells.simMode.v : o.sim && o.sim.mode; if (!mode) { err(x.where.sheet, x.where.row, 'Sim mode', 'give a Sim mode for the simulation settings'); return; }
    if (!SIM_MODES.includes(mode)) { err(x.where.sheet, x.where.row, 'Sim mode', 'Sim mode must be one of ' + SIM_MODES.join(', ')); return; }
    s.mode = mode; for (const c of x.s.cols.filter(c => c.api === 'sim' && c.f !== 'mode')) { const cell = x.cells[c.k]; const v = cell ? cell.v : o.sim && o.sim.mode === mode ? o.sim[c.f] : undefined; if (v !== undefined && v !== null) s[c.f] = v; }
    if (mode === 'follow' && !s.source) { err(x.where.sheet, x.where.row, 'Sim source', 'a follow simulation needs a Sim source'); return; }
    if (mode === 'follow' && !d.objs.some(z => z.t + ':' + z.i === String(s.source).toUpperCase())) { err(x.where.sheet, x.where.row, 'Sim source', 'Sim source ' + s.source + ' does not exist in device ' + x.inst); return; }
    if (s.source) s.source = String(s.source).toUpperCase();
    (groups.ovr = groups.ovr || { cols: [], body: {} }); groups.ovr.body.sim = s; groups.ovr.cols.push('Sim mode');
  }
  const CMD = { point: 'point-config', ovr: 'override', alarm: 'alarm-config', xo: 'xo-config', tl: 'trend-config', sch: 'schedule-config', nc: 'nc-config' };
  let okAll = true;
  for (const api of ['point', 'xo', 'nc', 'tl', 'sch', 'alarm', 'ovr']) {
    const g = groups[api]; if (!g) continue;
    let body;
    if (api === 'xo') body = Object.assign({}, base, { object: k, set: g.body });
    else if (api === 'sch' || api === 'nc') body = Object.assign({}, base, { instance: x.oi }, g.body);
    else body = Object.assign({}, base, { object: k }, g.body);
    if (!run({ cmd: CMD[api], body }, { sheet: x.where.sheet, row: x.where.row, col: g.cols.join(', ') })) okAll = false;
  }
  if (okAll && diffs.length && !x.added) changes.push(x.inst + ' ' + k + ' (' + o.name + '): ' + diffs.join('; '));
  else if (okAll && diffs.length && x.added) changes[x.added - 1] += ': ' + diffs.join('; ');
}
function applyOps(host, ops) {
  const fail = [];
  for (const op of ops) { const r = host.api(op.method || 'POST', op.cmd, op.body); if (r.code !== 200) fail.push(op.cmd + ': ' + (r.body && r.body.error)); }
  return fail;
}
function report(plan) {
  const L = [];
  if (plan.errors.length) { L.push(plan.errors.length + ' error(s) - nothing was changed:'); for (const e of plan.errors) L.push('  ' + e.sheet + ' row ' + e.row + (e.column ? ' [' + e.column + ']' : '') + ': ' + e.message); }
  if (plan.warnings.length) { L.push(plan.warnings.length + ' warning(s):'); for (const w of plan.warnings) L.push('  ' + w); }
  if (plan.errors.length) return L.join('\n');
  L.push(plan.changes.length ? plan.changes.length + ' change(s):' : 'No changes.'); for (const c of plan.changes) L.push('  ' + c);
  return L.join('\n');
}

module.exports = { createEngineHost, exportBook, planImport, applyOps, report, SHEETS, DEV_COLS, _p: { pDay, pBits, pList, pTime, pDate } };
