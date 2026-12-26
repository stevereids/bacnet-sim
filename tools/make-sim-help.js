'use strict';
// Builds the field help shown beside the JSON editor on the simulation page (src/sim.html) from the
// column help of the Excel workbook (src/sheet-core.js), so both always say the same.
//   node tools/make-sim-help.js          rewrite the block between /*SIM-HELP*/ and /*END-SIM-HELP*/ in src/sim.html
//   node tools/make-sim-help.js --check  exit 1 if src/sim.html is out of date
const fs = require('fs'), path = require('path');
const SC = require('../src/sheet-core.js');
const API = { xo: 1, p8x: 1, tl: 1, sch: 1, nc: 1, alarm: 1, point: 1, 'acc-scale': 1 };

function build() {
  const H = {}, PRE = {};
  const json = t => t.replace(/\.?\s*$/, '')                // the workbook help speaks of cells; say it in JSON terms
    .replace(/\bTRUE\b/g, 'true').replace(/\bFALSE\b/g, 'false').replace(/\btrue or false\b/gi, 'true or false')
    .replace(/Three digits:?/g, 'Three booleans:').replace(/Two digits:?/g, 'Two booleans:').replace(/\b111 = ([a-z ]+)/g, '[true, true, true] = $1').replace(/\b000 = off/g, '[false, false, false] = off')
    .replace(/\b110 = /g, '[true, true, false] = ').replace(/\b11 = /g, '[true, true] = ')
    .replace(/,? ?comma separated:?/gi, ' (a list):').replace(/Blank = released/g, 'null = released').replace(/blank = /gi, 'null = ').replace(/Leave blank/g, 'null').replace(/ - or JSON/g, ', or').replace(/:\s*:/g, ':').replace(/\s+\(a list\):\s*/g, ' (a list): ');
  const put = (t, f, text, first) => { const M = first ? PRE : H; (M[t] = M[t] || {}); if (!M[t][f]) M[t][f] = first ? text : json(text); };
  for (const s of SC.SHEETS) for (const t of s.types) for (const c of s.cols) {
    if (!API[c.api] || c.day !== undefined || c.k === 'effFrom' || c.k === 'effTo') continue;
    if (c.api === 'acc-scale') continue;
    const f = c.api === 'p8x' ? (c.f === 'command' ? 'command' : 'value') : c.f;
    put(t, f, (c.h ? c.h + ': ' : '') + c.help);
  }
  const all = (t, f, text) => put(t, f, text, 1);
  for (const t of Object.keys(H)) { all(t, 'name', 'Object_Name: unique in the device'); all(t, 'desc', 'Description property'); }
  put('SCH', 'weekly', 'Weekly schedule: seven lists, Monday first, of {"time": "07:00", "value": 1}; a value of null relinquishes; [] = no entries that day', 1);
  put('SCH', 'effective', 'Effective period {"from": "2026-01-01", "to": "2026-12-31"}; null = always', 1);
  put('SCH', 'default', 'Schedule_Default: value written when no entry applies; null = relinquish', 1);
  put('ACC', 'scale', 'Scale {"type": "float", "value": 1} = units per pulse, or {"type": "integer", "value": 2} = power of ten', 1);
  put('ACC', 'prescale', 'Prescale {"multiplier": 1, "moduloDivide": 1}; null = none', 1);
  put('LP', 'value', 'Present value: settable only while out of service', 1);
  put('TL', 'start', 'Start time, for example "2026-12-25 08:00"; null = no start time', 1); put('TL', 'stop', 'Stop time; null = no stop time', 1);
  for (const t of ['TLM', 'EL']) { put(t, 'start', H.TL.start, 1); put(t, 'stop', H.TL.stop, 1); }
  put('NC', 'recipients', 'Recipient list: [{"device": 9999}] or [{"address": "192.168.1.20:47808"}]; also "process" (process identifier), "confirmed", "transitions" [3 booleans], "days" [7 booleans, Monday first], "from" and "to" times', 1);
  put('NC', 'priority', 'Priorities [to-offnormal, to-fault, to-normal], each 0-255', 1);
  put('NC', 'ackRequired', 'Acknowledgement required [to-offnormal, to-fault, to-normal], booleans', 1);
  for (const t of ['LSP', 'LSZ']) { put(t, 'eventEnable', 'Event_Enable [to-offnormal, to-fault, to-normal] booleans: [true, true, true] = alarm reporting on', 1); put(t, 'value', 'Present value (life safety state): 0 quiet, 1 pre-alarm, 2 alarm, 3 fault, 7 active, 8 tamper, 16 abnormal, 22 supervisory; 256-65535 vendor states', 1); }
  for (const t of ['LSP', 'LSZ']) { put(t, 'mode', 'Mode: 0 off, 1 on, 2 test, 3 manned, 4 unmanned, 5 armed, 6 disarmed, 7 prearmed, 8 slow, 9 fast, 10 disconnected, 11 enabled, 12 disabled, 13 automatic-release-disabled, 14 default; 256-65535 vendor modes (Siemens: 269 ISA activated, 285 ISA walk test). Must be one of accepted', 1); put(t, 'accepted', 'Accepted_Modes: the mode numbers a client may write', 1); }
  put('LP', 'spRef', 'Setpoint reference: read the setpoint from this object, for example "AV:1"; "" = use sp', 1);
  for (const t of ['TL', 'TLM', 'EL']) put(t, 'eventEnable', 'Event_Enable [to-offnormal, to-fault, to-normal] booleans for buffer-ready notifications', 1);
  for (const t of ['EE']) { put(t, 'limEn', 'Limit enable [low, high] booleans', 1); put(t, 'evEn', 'Event_Enable [to-offnormal, to-fault, to-normal] booleans', 1); }
  for (const t of Object.keys(PRE)) H[t] = Object.assign(H[t] || {}, PRE[t]);
  for (const t of ['AI', 'AO', 'AV', 'BI', 'BO', 'BV', 'MSI', 'MSO', 'MSV']) delete H[t];
  const sorted = {}; for (const t of Object.keys(H).sort()) sorted[t] = H[t];
  return sorted;
}
const ACTIONS = {
  release: '"release": true clears priority 8', command: '"command" writes a priority: {"priority": 5, "value": ...}' , start: '"start": true (or seconds) starts the timer',
  stop: '"stop": true stops it', expire: '"expire": true makes it expire now', reset: '"reset": true empties the averaging window', run: '"run": n runs action n',
  adjust: '"adjust": n adds n to the present value', programChange: '"programChange": "load" | "run" | "halt" | "restart" | "unload"', clear: '"clear": true empties the log buffer'
};
function block() { return '/*SIM-HELP*/const FIELD_HELP = ' + JSON.stringify(build()) + ', ACTION_HELP = ' + JSON.stringify(ACTIONS) + ';/*END-SIM-HELP*/'; }
const file = path.join(__dirname, '..', 'src', 'sim.html');
function apply(text) { const a = text.indexOf('/*SIM-HELP*/'), b = text.indexOf('/*END-SIM-HELP*/'); if (a < 0 || b < 0) throw new Error('markers missing in sim.html'); return text.slice(0, a) + block() + text.slice(b + '/*END-SIM-HELP*/'.length); }
if (require.main === module) {
  const old = fs.readFileSync(file, 'utf8'), now = apply(old);
  if (process.argv.includes('--check')) { if (old !== now) { console.error('src/sim.html field help is out of date: run node tools/make-sim-help.js'); process.exit(1); } console.log('sim.html field help is up to date'); }
  else { fs.writeFileSync(file, now); console.log('wrote field help for ' + Object.keys(build()).length + ' object types into src/sim.html'); }
}
module.exports = { build, apply };
