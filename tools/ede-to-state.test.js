'use strict';
// Tests for ede-to-state.js. Run:  node tools/ede-to-state.test.js
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process'), http = require('http');
const TOOL = path.join(__dirname, 'ede-to-state.js'), MAIN = path.join(__dirname, '..', 'src', 'main.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ede-')); let n = 0;
const run = (args, opt) => cp.spawnSync(process.execPath, [TOOL, ...args], Object.assign({ encoding: 'utf8' }, opt));
const t = (name, fn) => { fn(); n++; console.log('ok - ' + name); };
const HDR = '# keyname,device obj.-instance,object-name,object-type,object-instance,description,present-value-default,min-present-value,max-present-value,settable,supports COV,hi-limit,low-limit,state-text-reference,unit-code,vendor-specific-address\r\n';
const write = (name, text, enc) => { const f = path.join(tmp, name); fs.writeFileSync(f, text, enc); return f; };
const load = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const get = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p }, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(JSON.parse(b))); }).on('error', rej));

const sample = path.join(__dirname, 'sample', 'site_ede.csv');
let out = path.join(tmp, 'sample.json');
t('sample EDE converts: three devices, object counts, texts and units', () => {
  const r = run([sample, '-o', out]); assert.strictEqual(r.status, 0, r.stderr); assert.strictEqual(r.stderr, '');
  const s = load(out); assert.deepStrictEqual([s.version, s.cfg.network, s.iAmMode], [3, 1000, 'unicast']);
  // points + 3 notification classes + 1 schedule + 1 trend log
  assert.deepStrictEqual(s.devices.map(d => [d.inst, d.mac, d.name, d.objs.length]), [[1001, 1, 'AHU-1 Simulator', 340 + 5], [1002, 2, 'VAV-Controller Simulator', 56 + 5], [1003, 3, 'Boiler Simulator', 18 + 5]]);
  const d1 = s.devices[0], o = (t, i) => d1.objs.find(x => x.t === t && x.i === i);
  assert.strictEqual(o('AI', 3).units, 29); assert.strictEqual(o('AI', 4).units, 98); assert.strictEqual(o('BI', 1).activeText, 'Running'); assert.strictEqual(o('BI', 1).inactiveText, 'Stopped');
  assert.strictEqual(o('BI', 3).activeText, undefined, 'default texts are not stored'); assert.strictEqual(o('BO', 1).activeText, 'Run'); assert.strictEqual(o('BI', 2).inactiveText, 'Normal');
  assert.deepStrictEqual(s.devices[1].objs.find(x => x.t === 'MSI' && x.i === 1).stateText, ['Off', 'Low', 'High']);
  assert.deepStrictEqual(d1.objs.map(x => x.t).filter((v, i, a) => a.indexOf(v) === i), ['AI', 'AO', 'AV', 'BI', 'BO', 'BV', 'NC', 'SCH', 'TL']);
  assert.strictEqual(o('NC', 3).name, 'NotificationClass_3'); assert.strictEqual(o('TL', 1).src, 'AI:1'); assert.ok(o('AI', 1).sim.mode === 'sine' && o('BI', 5).sim.mode === 'toggle');
});
t('refuses to overwrite without --force; --quiet; --sim static; --network; --mac', () => {
  assert.strictEqual(run([sample, '-o', out]).status, 1); assert.ok(/already exists/.test(run([sample, '-o', out]).stderr));
  const r = run([sample, '-o', out, '--force', '-q', '--sim', 'static', '--network', '77', '--mac', '1003=9,1001=4', '--vendor-id', '12', '--i-am-mode', 'broadcast']); assert.strictEqual(r.status, 0); assert.strictEqual(r.stdout, '');
  const s = load(out); assert.deepStrictEqual([s.cfg.network, s.iAmMode, s.devices.map(d => d.mac), s.devices[0].vendorId], [77, 'broadcast', [4, 1, 9], 12]);
  assert.ok(s.devices.every(d => d.objs.every(o => !o.sim)), 'no simulation in static mode');
  assert.ok(run([sample, '--mac', '1001=1,1002=1', '-o', path.join(tmp, 'x.json')]).stderr.includes('two devices'));
  assert.strictEqual(run(['--network', '0', sample]).status, 1); assert.strictEqual(run([]).status, 1); assert.strictEqual(run(['nofile.csv']).status, 1); assert.strictEqual(run(['--help']).status, 0); assert.strictEqual(run(['--bogus', sample]).status, 1);
});
t('optional columns, semicolon files with decimal commas, column order from the header, quotes, warnings', () => {
  const hdr = '# keyname;device obj.-instance;object-name;object-type;object-instance;description;present-value-default;min-present-value;max-present-value;settable;supports COV;hi-limit;low-limit;state-text-reference;unit-code;vendor-specific-address\r\n';
  const R = (k, dev, name, type, inst, desc, pv, mn, mx, hi, lo, st, un) => [k, dev, name, type, inst, desc, pv, mn, mx, '', '', hi, lo, st, un, ''].join(';');
  const rows = [R('D5', 5, '"Plant; Main"', 8, 5, '"Boiler ""A"" room"', '', '', '', '', '', '', ''),
    R('a1', 5, 'Temp', 0, 1, '', '21,5', '10,5', 40, '35,5', 5, '', 62), R('a2', 5, 'Press', 0, 2, 'd', '', '', '', '', '', '', 999),
    R('o1', 5, 'Valve', 1, 1, '', 7, '', '', '', '', '', 98), R('b1', 5, 'Pump', 3, 1, '', 1, '', '', '', '', 100, ''), R('b2', 5, 'Pump2', 4, 1, '', 'active', '', '', '', '', 100, ''),
    R('b3', 5, 'Odd', 5, 1, '', 'maybe', '', '', '', '', 7777, ''), R('m1', 5, 'Mode', 19, 1, '', 2, '', '', '', '', 201, ''), R('m2', 5, 'Out', 14, 1, '', 3, '', '', '', '', 201, ''),
    R('x1', 5, 'Cal', 10, 1, '', '', '', '', '', '', '', ''), R('bad', 'abc', 'Z', 0, 1, '', '', '', '', '', '', '', ''), R('dup', 5, 'Temp2', 0, 1, '', '', '', '', '', '', '', '')];
  const f = write('semi.csv', hdr + rows.join('\r\n') + '\r\n');
  write('semiStateTexts.csv', '#State Text Reference\r\n100;Stopped;Running\r\n201;Off;Low;Mid;High\r\n300;One;Two;Three\r\n');
  write('semiUnitTexts.csv', '#units\r\n62;\xB0C\r\n98;%\r\n', 'latin1');
  const o2 = path.join(tmp, 'semi.json'), r = run([f, '-o', o2]); assert.strictEqual(r.status, 0, r.stderr); const w = r.stderr;
  assert.ok(/unit code\(s\) 999/.test(w) && /state text reference\(s\) 7777/.test(w) && /type 10/.test(w) && /bad device instance "abc"/.test(w) && /duplicate AI:1/.test(w) && /present-value-default "maybe"/.test(w), w);
  const d = load(o2).devices[0], o = (t, i) => d.objs.find(x => x.t === t && x.i === i);
  assert.deepStrictEqual([d.name, d.desc, d.inst], ['Plant; Main', 'Boiler "A" room', 5]);
  assert.strictEqual(o('AI', 1).name, 'Temp2', 'later duplicate wins'); assert.strictEqual(o('AI', 2).units, 999);
  const l = load((run([f, '-o', path.join(tmp, 'semi2.json'), '--force']), path.join(tmp, 'semi2.json')));
  const t1 = l.devices[0].objs.find(x => x.t === 'AI' && x.i === 1); assert.ok(t1);
  // second file without the duplicate row to check the optional columns
  const f3 = write('opt.csv', hdr + rows.filter(x => !x.startsWith('dup') && !x.startsWith('bad')).join('\r\n') + '\r\n'); fs.copyFileSync(path.join(tmp, 'semiStateTexts.csv'), path.join(tmp, 'optStateTexts.csv'));
  const o3 = path.join(tmp, 'opt.json'); assert.strictEqual(run([f3, '-o', o3]).status, 0); const d3 = load(o3).devices[0], q = (t, i) => d3.objs.find(x => x.t === t && x.i === i);
  assert.deepStrictEqual([q('AI', 1).value, q('AI', 1).sim.min, q('AI', 1).sim.max, q('AI', 1).hi, q('AI', 1).lo, q('AI', 1).units], [21.5, 10.5, 40, 35.5, 5, 62]);
  assert.deepStrictEqual([q('AO', 1).value, q('AO', 1).rd, q('AO', 1).units], [7, 7, 98]); assert.strictEqual(q('BI', 1).value, 1); assert.deepStrictEqual([q('BI', 1).activeText, q('BI', 1).inactiveText], ['Running', 'Stopped']);
  assert.deepStrictEqual([q('BO', 1).value, q('BO', 1).rd], [1, 1]); assert.strictEqual(q('BV', 1).value, 0);
  assert.deepStrictEqual([q('MSV', 1).states, q('MSV', 1).stateText, q('MSV', 1).value], [4, ['Off', 'Low', 'Mid', 'High'], 2]); assert.deepStrictEqual([q('MSO', 1).rd, q('MSO', 1).value, q('MSO', 1).states], [3, 3, 4]);
  assert.ok(!d3.objs.some(x => x.t === 'AI' && x.i === 1 && x.evEn.some(Boolean)), 'alarms stay disabled');
});
t('device with no device row, no state-text file, no unit file', () => {
  const f = write('lone.csv', HDR + 'k,42,Only,3,1,,,,,,,,,100,,\r\nk2,42,Level,13,1,,,,,,,,,100,,\r\n');
  const o2 = path.join(tmp, 'lone.json'), r = run([f, '-o', o2]); assert.strictEqual(r.status, 0); assert.ok(/state text reference\(s\) 100 are not defined/.test(r.stderr), r.stderr);
  const d = load(o2).devices[0]; assert.deepStrictEqual([d.inst, d.name, d.mac], [42, 'Device 42', 1]); assert.strictEqual(d.objs.find(x => x.t === 'TL').src, 'BI:1');
});

t('extra notification classes, schedules and trend logs are kept; unsupported types are skipped', () => {
  const R = (n, ty, i, name) => [n, 7, name, ty, i, '', '', '', '', '', '', '', '', '', '', ''].join(',');
  const rows = [R('d', 8, 7, 'Multi')]; for (let i = 1; i <= 3; i++) rows.push(R('a' + i, 0, i, 'Temp' + i));
  for (let i = 1; i <= 5; i++) rows.push(R('n' + i, 15, i, 'Class' + i)); for (let i = 1; i <= 3; i++) rows.push(R('s' + i, 17, i, 'Sched' + i)); for (let i = 1; i <= 4; i++) rows.push(R('t' + i, 20, i, 'Log' + i));
  rows.push(R('c', 10, 2, 'File2'), R('l', 11, 1, 'Group'), R('f', 10, 1, 'File'), R('p', 16, 1, 'Program'), R('g', 32, 1, 'Credential'));
  const f = write('multi.csv', HDR + rows.join('\r\n') + '\r\n'), o2 = path.join(tmp, 'multi.json'), r = run([f, '-o', o2]); assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(/5 object\(s\) of type/.test(r.stderr) || /not supported/.test(r.stderr), r.stderr);
  const d = load(o2).devices[0], ids = t => d.objs.filter(x => x.t === t).map(x => x.i);
  assert.deepStrictEqual([ids('NC'), ids('SCH'), ids('TL')], [[1, 2, 3, 4, 5], [1, 2, 3], [1, 2, 3, 4]]); assert.strictEqual(d.objs.length, 3 + 5 + 3 + 4 + 2);   // + Group and Program (supported since v1.6)
  assert.deepStrictEqual(d.objs.filter(x => x.t === 'TL').map(x => x.src), ['AI:1', 'AI:2', 'AI:3', 'AI:1']); assert.strictEqual(d.objs.find(x => x.t === 'NC' && x.i === 5).name, 'Class5');
});

t('single-file EDE: tables embedded in the file, text units, inline state texts', () => {
  // (a) the three files of the sample appended into one file -> same result as the three-file run
  const main = fs.readFileSync(sample, 'latin1').replace(/\s*$/, '\r\n'), st = fs.readFileSync(path.join(__dirname, 'sample', 'site_edeStateTexts.csv'), 'latin1'), un = fs.readFileSync(path.join(__dirname, 'sample', 'site_edeUnitTexts.csv'), 'latin1');
  const one = write('one.csv', main + '\r\n' + st.replace(/\s*$/, '\r\n') + '\r\n' + un, 'latin1'), o1 = path.join(tmp, 'one.json'), o3 = path.join(tmp, 'three.json');
  let r = run([one, '-o', o1]); assert.strictEqual(r.status, 0, r.stderr); assert.ok(/texts found inside the EDE file: 5 state text reference\(s\), 14\d unit/.test(r.stderr), r.stderr);
  assert.strictEqual(run([sample, '-o', o3]).status, 0); assert.deepStrictEqual(load(o1), load(o3));
  // (b) the same tables without any section comments: told apart by the number of texts
  const bare = write('bare.csv', main + '100,Stopped,Running\r\n101,Normal,Fault\r\n62,\xB0C\r\n98,%\r\n', 'latin1'); r = run([bare, '-o', path.join(tmp, 'bare.json')]); assert.strictEqual(r.status, 0, r.stderr);
  const bo = load(path.join(tmp, 'bare.json')).devices[0].objs.find(x => x.t === 'BI' && x.i === 1); assert.strictEqual(bo.activeText, 'Running');
  // (c) text units and inline state texts, no tables at all
  const R = (i, ty, name, st, un) => ['k' + i, 9, name, ty, i, '', '', '', '', '', '', '', '', st, un, ''].join(',');
  const f = write('inline.csv', HDR + [R(9, 8, 'Unit9', '', ''), R(1, 0, 'T', '', 'degrees-celsius'), R(2, 0, 'H', '', '%RH'), R(3, 0, 'P', '', 'kPa'), R(4, 0, 'F', '', 'degF'), R(5, 0, 'Q', '', '"liters per second"'), R(6, 0, 'X', '', 'furlongs'),
    R(7, 0, 'N', '', 'no-units'), R(1, 3, 'Run', '"Stopped;Running"', ''), R(1, 13, 'Mode', '"0=Off,1=Low,2=High"', ''), R(2, 3, 'Odd', 'mystery', '')].join('\r\n') + '\r\n');
  const o4 = path.join(tmp, 'inline.json'); r = run([f, '-o', o4]); assert.strictEqual(r.status, 0, r.stderr); const d = load(o4).devices[0], q = (t, i) => d.objs.find(x => x.t === t && x.i === i);
  assert.deepStrictEqual([1, 2, 3, 4, 5, 7].map(i => q('AI', i).units), [62, 29, 54, 64, 87, 95]); assert.strictEqual(q('AI', 6).units, 62, 'unknown unit keeps the default');
  assert.ok(/not recognised, default units kept: "furlongs"/.test(r.stderr) && /not recognised, default texts used: "mystery"/.test(r.stderr), r.stderr);
  assert.deepStrictEqual([q('BI', 1).inactiveText, q('BI', 1).activeText], ['Stopped', 'Running']); assert.deepStrictEqual([q('MSI', 1).states, q('MSI', 1).stateText], [3, ['Off', 'Low', 'High']]);
  // (d) units written with the file's own symbols map back through its unit table
  const f2 = write('sym.csv', HDR + [R(9, 8, 'S', '', ''), R(1, 0, 'T', '', '"my unit"')].join('\r\n') + '\r\n# unit texts\r\n62,my unit\r\n'); const o5 = path.join(tmp, 'sym.json'); assert.strictEqual(run([f2, '-o', o5]).status, 0);
  assert.strictEqual(load(o5).devices[0].objs.find(x => x.t === 'AI').units, 62);
});

t('semicolon EDE (European exports): header lines, decimal comma, Windows-1252 text, trend logs matched by name', () => {
  const txt = ['# Proposal_Engineering-Data-Exchange - B.I.G.-EU;;;;;;;;;;;;;;;;', 'PROJECT_NAME;semi.csv;;;;;;;;;;;;;;;', 'VERSION_OF_REFERENCEFILE;1;;;;;;;;;;;;;;;',
    'TIMESTAMP_OF_LAST_CHANGE;1/26/2018 8:04:03 AM;;;;;;;;;;;;;;;', 'AUTHOR_OF_LAST_CHANGE;Converter;;;;;;;;;;;;;;;', 'VERSION_OF_LAYOUT;3;;;;;;;;;;;;;;;',
    '#mandatory;mandatory;mandatory;mandatory;mandatory;optional;optional;optional;optional;optional;optional;optional;optional;optional;optional;optional',
    '# keyname;device obj.-instance;object-name;object-type;object-instance;description;present-value-default;min-present-value;max-present-value;commandable;supports COV;hi-limit;low-limit;state-text-reference;unit-code;vendor-specific-address',
    'X.DEV;1081;Floor heating;8;1081;;;;;N;N;;;;;80',
    'X.RT601XS1;1081;X.RT601XS1;2;0;Ønsket romtemp dag;21,5;;;Y;Y;3.402823E+38;-3.402823E+38;;62;80',
    'X.RT601;1081;X.RT601;0;19;Romtemperatur;;15,5;25;N;Y;24,5;16;;62;80',
    'X.SB401du;1081;X.SB401du;4;4;Dig utg. gulvvarmeventil;0;;;Y;Y;;;;;80',
    'X.RT601_TL;1081;X.RT601_TL;20;0;Romtemperatur_TL;;;;N;N;;;;;80', 'X.OTHER_TL;1081;X.OTHER_TL;20;1;;;;;N;N;;;;;80', ''].join('\r\n');
  for (const [name, enc] of [['semi.csv', 'utf8'], ['semi1252.csv', 'latin1']]) {
    const o2 = path.join(tmp, name + '.json'), r = run([write(name, txt, enc), '-o', o2]); assert.strictEqual(r.status, 0, r.stderr); assert.strictEqual(r.stderr, '', name);
    const d = load(o2).devices[0], o = (t, i) => d.objs.find(x => x.t === t && x.i === i);
    assert.strictEqual(d.name, 'Floor heating'); assert.strictEqual(o('AV', 0).desc, 'Ønsket romtemp dag'); assert.strictEqual(o('AV', 0).value, 21.5);
    assert.deepStrictEqual([o('AI', 19).sim.min, o('AI', 19).sim.max, o('AI', 19).hi, o('AI', 19).lo], [15.5, 25, 24.5, 16]);
    assert.strictEqual(o('TL', 0).src, 'AI:19', 'X.RT601_TL logs X.RT601'); assert.strictEqual(o('TL', 1).src, 'AI:19', 'no matching name: falls back to the first point');
  }
});
t('Siemens Desigo style EDE: -State-Texts / -Unit-Texts / -Object-Types files, unquoted line breaks, trend logs found by description', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'desigo-')), w = (n, t, e) => fs.writeFileSync(path.join(dir, n), t, e || 'utf8');
  w('Site-PXC1.csv', ['# Proposal_Engineering-Data-Exchange - B.I.G.-EU;;;;;;;;;;;;;;;;;', 'PROJECT_NAME;Site;;;;;;;;;;;;;;;;', 'VERSION_OF_LAYOUT;V2.2;;;;;;;;;;;;;;;;',
    '#mandatory;mandatory;mandatory;mandatory;mandatory;optional;optional;optional;optional;optional;optional;optional;optional;optional;optional;optional;optional;optional',
    '# keyname;device obj.-instance;object-name;object-type;object-instance;description;present-value-default;min-present-value;max-present-value;settable;supports COV;hi-limit;low-limit;state-text-reference;unit-code;vendor-specific-address;object-tag;object-tag-text',
    "S:PXC1;5001;S'PXC1;8;5001;PXC1;;;;N;;;;;;;0;", "PXC1'RM1;5001;PXC1'RM1;200;3;Room 1;;;;N;;;;;;;59;",
    "PXC1'RM1'AI1;5001;PXC1'RM1'AI1;0;1;01-TT-001;;-80;40;N;;;;;62;Fridge temperature;1;",
    "PXC1'RM1'Alm;5001;PXC1'RM1'Alm;5;7;01-TT-001-LLAL;;;;Y;;;;50011;;Fridge temperature - Low Low", 'Action Alarm;9;',
    "PXC1'RM1'Dsbl;5001;PXC1'RM1'Dsbl;5;8;01-TT-001-ALMD;;;;Y;;;;50012;;Fridge temperature #1 Alarms Disable", '(Rm 1) Temperature #1', 'Fridge temperature #1 Alarms Disable;9;',
    "PXC1'RM1'HB;5001;PXC1'RM1'HB;2;3;HB-002;;-3.402822E+38;3.402822E+38;Y;;;;;95;Heartbeat;4;",
    "PXC1'TND'TLog01;5001;PXC1'TND'TLog01;20;9;01-TT-001;;;;N;;;;;;Fridge temperature;18;", "PXC1'HB'Trend;5001;PXC1'HB'Trend;20;10;HB-002 Trend;;;;N;;;;;;Heartbeat trend;18;",
    "PXC1'Blk;5001;PXC1'Blk;201;869;Block;;;;N;;;;;;;58;", ''].join('\r\n'));
  w('Site-PXC1-State-Texts.csv', '#State Text Reference;;;;;;;\r\n#Reference Number;Text 1 or Inactive-Text ;Text 2 or Active-Text ;Text 3\r\n50011;Normal;Alarm;\r\n50012;Off;On;\r\n');
  w('Site-PXC1-Unit-Texts.csv', '#Encoding of BACnet Engineering Units;\r\n#Code;Unit Text\r\n62;\u00b0C;\r\n', 'latin1');
  w('Site-PXC1-Object-Types.csv', '#Encoding of BACnet Object Types;;;\r\n#Code;Object Type;;\r\n0;Analog input;\r\n201;Block object;\r\n');
  const o2 = path.join(dir, 'out.json'), r = run([path.join(dir, 'Site-PXC1.csv'), '-o', o2]); assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(/line 9: a field ran over 2 lines/.test(r.stderr) && /line 11: a field ran over 3 lines/.test(r.stderr), r.stderr);
  assert.ok(/1 object\(s\) of type 201 \(Block object\)/.test(r.stderr), r.stderr); assert.ok(!/state text reference/.test(r.stderr), 'state texts file found: ' + r.stderr);
  assert.ok(!/row skipped/.test(r.stderr), r.stderr);
  const d = load(o2).devices[0], o = (t, i) => d.objs.find(x => x.t === t && x.i === i);
  assert.strictEqual(d.name, "S'PXC1"); assert.deepStrictEqual([o('BV', 7).inactiveText, o('BV', 7).activeText, o('BV', 8).activeText], ['Normal', 'Alarm', 'On']);
  assert.strictEqual(o('AI', 1).units, 62); assert.strictEqual(o('TL', 9).src, 'AI:1', 'TLog01 logs the point with its description'); assert.strictEqual(o('TL', 10).src, 'AV:3', '"HB-002 Trend" logs HB-002');
});
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edesim-')), state = path.join(dir, 'bacnet-sim-state.json'); fs.copyFileSync(out.replace('sample.json', 'sample.json'), state);
  run([sample, '-o', state, '--force', '-q']);
  const cfg = write('sim.json', JSON.stringify({ udpPort: 47971, httpPort: 18971, bindAddress: '127.0.0.1', stateFile: state }));
  const sim = cp.spawn(process.execPath, [MAIN, '--config', cfg], { cwd: dir }); let log = ''; sim.stdout.on('data', d => log += d); sim.stderr.on('data', d => log += d);
  try {
    for (let i = 0; i < 100 && !/ready/.test(log); i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(/ready/.test(log), log);
    const st = await get(18971, '/bacnet-sim/api/state'); assert.deepStrictEqual(st.devices.map(d => d.inst), [1001, 1002, 1003]);
    const ob = await get(18971, '/bacnet-sim/api/objects?device=1001'); const bi1 = ob.find(o => o.k === 'BI:1'); assert.strictEqual(bi1.name, 'SupplyFan_Status'); assert.strictEqual(ob.length, 346);
    assert.ok(ob.find(o => o.k === 'AI:3').name === 'Room_RH' && ob.some(o => o.k === 'TL:1'));
    const ob2 = await get(18971, '/bacnet-sim/api/objects?device=1002'); assert.ok(ob2.some(o => o.k === 'MSV:3'));
    const tl = await get(18971, '/bacnet-sim/api/trend?device=1001&instance=1'); assert.ok(tl && !tl.error);
    n++; console.log('ok - the simulator loads the generated state file and serves the objects');
  } finally { sim.kill('SIGINT'); await new Promise(r => setTimeout(r, 400)); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log(n + ' checks passed');
})().catch(e => { console.error(e); process.exit(1); });
