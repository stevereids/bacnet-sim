'use strict';
// Excel round trip: export -> read -> import must change nothing; edits, new devices/objects, deletes and errors.
const fs = require('fs'), path = require('path'), assert = require('assert'), cp = require('child_process'), os = require('os');
const X = require('../src/xlsx.js'), SC = require('../src/sheet-core.js');
const R = f => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
const src = { codec: R('bacnet-codec.js'), ede: R('ede-core.js'), engine: R('engine.js') };
let n = 0; const ok = m => { n++; console.log('ok - ' + m); };

const base = SC.createEngineHost(src, null), state0 = base.snapshot();
const book = X.read(X.write(SC.exportBook(base, { src })));
const sheet = name => book.find(s => s.name === name);
const hdr = (s, h) => { const i = s.rows[0].indexOf(h); assert(i >= 0, 'column ' + h + ' in ' + s.name); return i; };
const rowOf = (s, dev, inst) => s.rows.find(r => r && r[0] === dev && r[1] === inst);
const plan = (b, st) => SC.planImport(SC.createEngineHost(src, st || state0), b);
const clone = b => JSON.parse(JSON.stringify(b));

// 1. untouched workbook: no changes, every object type has a sheet with an example row
{
  const p = plan(book); assert(p.ok, SC.report(p)); assert.strictEqual(p.changes.length, 0, SC.report(p));
  for (const s of SC.SHEETS) { const sh = sheet(s.name); assert(sh, 'sheet ' + s.name); assert(sh.rows.slice(1).some(r => r && r[0] === 'EXAMPLE'), 'example row in ' + s.name); }
  ok('export -> import of an untouched workbook changes nothing; all ' + SC.SHEETS.length + ' object sheets have example rows');
}
// 2. edits, new device and objects (copied example rows), delete
let st1;
{
  const b = clone(book), ai = b.find(s => s.name === 'AI'), r2 = rowOf(ai, 1001, 2);
  r2[hdr(ai, 'High limit')] = 30; r2[hdr(ai, 'Event enable')] = '111'; r2[hdr(ai, 'Units')] = 64;
  const ex = ai.rows.find(r => r && r[0] === 'EXAMPLE').slice(); ex[0] = 1001; ex[1] = null; ex[hdr(ai, 'Name')] = 'New_Temp'; ai.rows.push(ex);
  const dv = b.find(s => s.name === 'Devices'); const nd = []; nd[0] = 1005; nd[hdr(dv, 'Device name')] = 'Plant-2'; dv.rows.push(nd);
  const bo = b.find(s => s.name === 'BO'); const nb = []; nb[0] = 1005; nb[1] = 1; nb[hdr(bo, 'Name')] = 'P2_Pump'; nb[hdr(bo, 'Active text')] = 'On'; bo.rows.push(nb);
  const sc = b.find(s => s.name === 'SCH'); const ns = []; ns[0] = 1005; ns[1] = 1; ns[hdr(sc, 'Name')] = 'P2_Time'; ns[hdr(sc, 'Value type')] = 'enumerated'; ns[hdr(sc, 'Default')] = 0; ns[hdr(sc, 'Monday')] = '06:00=1, 20:00=0'; ns[hdr(sc, 'Targets')] = 'BO:1'; sc.rows.push(ns);
  const va = b.find(s => s.name === 'Values'); const nv = []; nv[0] = 1005; nv[1] = 1; nv[2] = 'TV'; nv[hdr(va, 'Name')] = 'P2_Start'; nv[hdr(va, 'Value (priority 8)')] = 0.3125; va.rows.push(nv);
  const bv = b.find(s => s.name === 'BV'); rowOf(bv, 1001, 100)[hdr(bv, 'Delete')] = 'yes';
  const h = SC.createEngineHost(src, state0), p = SC.planImport(h, X.read(X.write(b.map(s => ({ name: s.name, rows: s.rows, header: true })))));
  assert(p.ok, SC.report(p));
  st1 = h.snapshot(); const S = JSON.parse(st1), d1 = S.devices.find(d => d.inst === 1001), d5 = S.devices.find(d => d.inst === 1005);
  const ai2 = d1.objs.find(o => o.t === 'AI' && o.i === 2);
  assert.strictEqual(ai2.hi, 30); assert.deepStrictEqual(ai2.evEn, [true, true, true]); assert.strictEqual(ai2.units, 64);
  assert(d1.objs.some(o => o.t === 'AI' && o.name === 'New_Temp' && o.sim && o.sim.mode === 'sine'), 'example row copied');
  assert(!d1.objs.some(o => o.t === 'BV' && o.i === 100), 'BV:100 deleted');
  assert(d5 && d5.name === 'Plant-2', 'device created');
  const bo1 = d5.objs.find(o => o.t === 'BO' && o.i === 1); assert.strictEqual(bo1.activeText, 'On');
  const sch = d5.objs.find(o => o.t === 'SCH' && o.i === 1); assert.strictEqual(sch.wk[0].length, 2); assert.strictEqual(sch.wp, 15);
  const tv = d5.objs.find(o => o.t === 'TV' && o.i === 1); assert(tv && tv.pa[7], 'time value at priority 8');
  ok('edits, a new device with objects, a copied example row and a delete are applied (' + p.changes.length + ' changes)');
  // applying the recorded ops to another copy gives the same state (this is what the web upload does)
  const h2 = SC.createEngineHost(src, state0); assert.deepStrictEqual(SC.applyOps(h2, p.ops), []);
  const a = JSON.parse(h2.snapshot()), c = JSON.parse(st1); assert.deepStrictEqual(a.devices.map(d => d.objs.length), c.devices.map(d => d.objs.length));
  ok('replaying the checked operations on the live engine gives the same devices');
  // the same workbook again: rows with a blank instance are matched by name, so nothing is added twice
  const p2 = plan(X.read(X.write(b.map(s => ({ name: s.name, rows: s.rows, header: true })))), st1);
  assert(p2.ok, SC.report(p2)); assert.strictEqual(p2.changes.length, 0, SC.report(p2));
  ok('importing the same workbook twice changes nothing the second time');
  const p3 = plan(X.read(X.write(SC.exportBook(SC.createEngineHost(src, st1), { src }))), st1);
  assert.strictEqual(p3.changes.length, 0, SC.report(p3)); ok('re-export after the import round-trips with no changes');
}
// 3. errors: nothing changes, and each error names sheet, row and column
{
  const b = clone(book), ao = b.find(s => s.name === 'AO'), ai = b.find(s => s.name === 'AI'), nc = b.find(s => s.name === 'NC'), sc = b.find(s => s.name === 'SCH');
  rowOf(ao, 1001, 2)[hdr(ao, 'Units')] = 'abc';
  rowOf(ai, 1001, 3)[hdr(ai, 'Event enable')] = '12';
  rowOf(ai, 1001, 6)[hdr(ai, 'Sim mode')] = 'follow'; rowOf(ai, 1001, 6)[hdr(ai, 'Sim source')] = 'AO:99';
  rowOf(ai, 1001, 7)[hdr(ai, 'Name')] = 'Room_Temp';
  rowOf(nc, 1001, 1)[hdr(nc, 'Recipients')] = '[{device:5}]';
  rowOf(sc, 1001, 1)[hdr(sc, 'Tuesday')] = '7am=1';
  const bi = b.find(s => s.name === 'BI'); bi.rows.push([9999, 1]);
  const h = SC.createEngineHost(src, state0), p = SC.planImport(h, b);
  assert(!p.ok); const cols = p.errors.map(e => e.sheet + '/' + e.column);
  for (const want of ['AO/Units', 'AI/Event enable', 'AI/Sim source', 'AI/Name', 'NC/Recipients', 'SCH/Tuesday', 'BI/Device']) assert(cols.includes(want), 'error for ' + want + ' in ' + cols.join(' '));
  assert(/nothing was changed/.test(SC.report(p)));
  ok('bad cells are reported by sheet, row and column (' + p.errors.length + ' errors)');
}
// 4. older workbook must not wind the Database_Revision back; a higher number raises it
{
  const S = JSON.parse(st1), rev = S.devices.find(d => d.inst === 1001).dbRev; assert(rev > 1);
  const b = clone(book), dv = b.find(s => s.name === 'Devices');
  let p = plan(b, st1); assert(!p.changes.some(c => /Database revision/.test(c)), 'not lowered');
  rowOf(dv, 1001, undefined) || null;
  const r = dv.rows.find(x => x && x[0] === 1001); r[hdr(dv, 'Database revision')] = rev + 50;
  const h = SC.createEngineHost(src, st1); p = SC.planImport(h, b);
  assert.strictEqual(JSON.parse(h.snapshot()).devices.find(d => d.inst === 1001).dbRev >= rev + 50, true);
  ok('Database revision: a lower number in the workbook is ignored, a higher one raises it');
}
// 5. reader copes with shared strings and dates the way Excel / LibreOffice save them
{
  const p = SC._p; assert.strictEqual(p.pTime(0.3125), '07:30:00'); assert.strictEqual(p.pDate(46381), '2026-12-25');
  assert.deepStrictEqual(p.pDay('7:00=1, 18:00=null'), [{ time: '07:00', value: 1 }, { time: '18:00', value: null }]);
  assert.deepStrictEqual(p.pBits(3, '')(110), [true, true, false]); assert.deepStrictEqual(p.pBits(3, '')(11), [false, true, true]);
  ok('times, dates, switching times and digit flags typed as numbers are understood');
  const lo = ['soffice', 'libreoffice'].find(c => { try { cp.execSync((process.platform === 'win32' ? 'where ' : 'command -v ') + c, { stdio: 'ignore' }); return true; } catch (e) { return false; } });
  if (lo) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xl-')), f = path.join(dir, 'a.xlsx'); fs.writeFileSync(f, X.write(SC.exportBook(base, { src })));
    fs.mkdirSync(path.join(dir, 'lo')); cp.execSync(lo + ' --headless --convert-to xlsx:"Calc MS Excel 2007 XML" --outdir ' + JSON.stringify(path.join(dir, 'lo')) + ' ' + JSON.stringify(f), { stdio: 'ignore', timeout: 120000 });
    const p2 = plan(X.read(fs.readFileSync(path.join(dir, 'lo', 'a.xlsx')))); assert(p2.ok, SC.report(p2)); assert.strictEqual(p2.changes.length, 0, SC.report(p2));
    ok('a workbook opened and saved by LibreOffice imports with no changes');
  } else console.log('# LibreOffice not installed - skipped the open/save check');
}
console.log(n + ' tests passed');
