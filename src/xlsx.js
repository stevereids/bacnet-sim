'use strict';
// ============================================================================
// Minimal .xlsx writer and reader - Node built-ins only (zlib), no npm packages.
// Writes: sheets of plain values, a bold header row, a grey example row, frozen
// header, column widths, text-formatted columns, drop-down lists and input
// prompts (data validation). Reads: any workbook Excel or LibreOffice saves
// (shared strings, inline strings, rich text, numbers, booleans, formulas'
// cached values). Used by sheet-core.js for the Excel round trip.
// ============================================================================
const zlib = require('zlib');

// ---------------------------------------------------------------- zip
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf) { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function zip(files) {                                     // files: [{name, data: Buffer|string}]
  const parts = [], central = []; let off = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8'), raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const comp = zlib.deflateRawSync(raw, { level: 6 }), crc = crc32(raw);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, comp);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    central.push(ch, name); off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}
function unzip(buf) {                                     // -> {name: Buffer}
  let e = buf.length - 22; while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not an .xlsx file (no zip directory found) - save it from Excel as "Excel Workbook (*.xlsx)"');
  const n = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16); const out = {};
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('damaged .xlsx file');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl); p += 46 + nl + xl + cl;
    const ds = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28), data = buf.subarray(ds, ds + csize);
    out[name] = method === 0 ? data : method === 8 ? zlib.inflateRawSync(data) : null;
  }
  return out;
}

// ---------------------------------------------------------------- xml helpers
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
const unesc = s => s.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-fA-F]+|#\d+);/g, (m, x) => x === 'lt' ? '<' : x === 'gt' ? '>' : x === 'quot' ? '"' : x === 'apos' ? "'" : x === 'amp' ? '&' : x[1] === 'x' ? String.fromCodePoint(parseInt(x.slice(2), 16)) : String.fromCodePoint(Number(x.slice(1))));
const colName = i => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
const colIndex = s => { let n = 0; for (const ch of s) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };

// ---------------------------------------------------------------- writer
// sheet: {name, rows: [[value,...]], widths: [n,...], textCols: [i,...], header: true, exampleRows: [rowIndex,...],
//         validations: [{col, list: [...]} | {col, prompt, title}], wrap: true, tab: 'RRGGBB'}
const STYLE = { normal: 0, header: 1, example: 2, text: 3, wrap: 4, title: 5, exampleText: 6 };
const STYLES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="4"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>' +
  '<font><i/><sz val="11"/><color rgb="FF7F7F7F"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="14"/><name val="Calibri"/><family val="2"/></font></fonts>' +
  '<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F4E79"/><bgColor indexed="64"/></patternFill></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyNumberFormat="1"><alignment vertical="top" wrapText="1"/></xf>' +
  '<xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
  '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' +
  '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="49" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyNumberFormat="1"/></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

function cellXml(ref, v, s) {
  const st = s ? ' s="' + s + '"' : '';
  if (v === null || v === undefined || v === '') return s ? '<c r="' + ref + '"' + st + '/>' : '';
  if (typeof v === 'number' && isFinite(v)) return '<c r="' + ref + '"' + st + '><v>' + v + '</v></c>';
  if (typeof v === 'boolean') return '<c r="' + ref + '"' + st + ' t="b"><v>' + (v ? 1 : 0) + '</v></c>';
  const t = String(v);
  return '<c r="' + ref + '"' + st + ' t="inlineStr"><is><t' + (/^\s|\s$|\n/.test(t) ? ' xml:space="preserve"' : '') + '>' + esc(t) + '</t></is></c>';
}
function sheetXml(sh) {
  const textCols = new Set(sh.textCols || []), ex = new Set(sh.exampleRows || []), nCols = Math.max(1, ...sh.rows.map(r => r.length), (sh.widths || []).length);
  let x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">';
  x += '<sheetPr>' + (sh.tab ? '<tabColor rgb="FF' + sh.tab + '"/>' : '') + '</sheetPr>';
  x += '<sheetViews><sheetView workbookViewId="0"' + (sh.selected ? ' tabSelected="1"' : '') + '>' + (sh.header ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' : '') + '</sheetView></sheetViews>';
  x += '<sheetFormatPr defaultRowHeight="15"/><cols>';
  for (let i = 0; i < nCols; i++) x += '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + ((sh.widths || [])[i] || 14) + '" customWidth="1"' + (textCols.has(i) ? ' style="' + STYLE.text + '"' : '') + '/>';
  x += '</cols><sheetData>';
  sh.rows.forEach((r, ri) => {
    const isH = sh.header && ri === 0, isEx = ex.has(ri);
    x += '<row r="' + (ri + 1) + '"' + (isH && sh.headerHeight ? ' ht="' + sh.headerHeight + '" customHeight="1"' : '') + '>';
    for (let ci = 0; ci < r.length || (isEx && ci < nCols); ci++) {
      const s = isH ? STYLE.header : isEx ? (textCols.has(ci) ? STYLE.exampleText : STYLE.example) : (sh.styles && sh.styles[ri] !== undefined) ? sh.styles[ri] : sh.wrap ? STYLE.wrap : textCols.has(ci) ? STYLE.text : 0;
      x += cellXml(colName(ci) + (ri + 1), r[ci], s);
    }
    x += '</row>';
  });
  x += '</sheetData>';
  const last = Math.max(sh.rows.length + 500, 2000), vals = sh.validations || [];
  if (sh.header && sh.rows.length) x += '<autoFilter ref="A1:' + colName(nCols - 1) + Math.max(2, sh.rows.length) + '"/>';
  if (vals.length) {
    x += '<dataValidations count="' + vals.length + '">';
    for (const v of vals) {
      const ref = colName(v.col) + '2:' + colName(v.col) + last;
      const pr = v.prompt ? ' showInputMessage="1" promptTitle="' + esc(String(v.title || '').slice(0, 32)) + '" prompt="' + esc(String(v.prompt).slice(0, 255)) + '"' : '';
      if (v.list) x += '<dataValidation type="list" allowBlank="1" showErrorMessage="1" errorStyle="warning" errorTitle="Not in the list" error="Choose from the list, or type another value if you are sure."' + pr + ' sqref="' + ref + '"><formula1>"' + esc(v.list.join(',')) + '"</formula1></dataValidation>';
      else x += '<dataValidation allowBlank="1"' + pr + ' sqref="' + ref + '"/>';
    }
    x += '</dataValidations>';
  }
  return x + '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>';
}
function write(sheets, meta) {
  const names = sheets.map(s => s.name);
  if (new Set(names.map(n => n.toLowerCase())).size !== names.length) throw new Error('duplicate sheet names');
  for (const n of names) if (n.length > 31 || /[\\/?*[\]:]/.test(n)) throw new Error('bad sheet name ' + n);
  const files = [
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      sheets.map((s, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>' },
    { name: 'docProps/core.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      '<dc:title>' + esc((meta && meta.title) || 'BACnet simulator configuration') + '</dc:title><dc:creator>bacnet-sim</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">' + new Date().toISOString().slice(0, 19) + 'Z</dcterms:created></cp:coreProperties>' },
    { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView activeTab="' + Math.max(0, sheets.findIndex(s => s.selected)) + '"/></bookViews><sheets>' +
      sheets.map((s, i) => '<sheet name="' + esc(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets>' +
      (sheets.some(s => s.header && s.rows.length) ? '<definedNames>' + sheets.map((s, i) => s.header && s.rows.length ? '<definedName name="_xlnm._FilterDatabase" localSheetId="' + i + '" hidden="1">\'' + esc(s.name.replace(/'/g, "''")) + '\'!$A$1:$' + colName(Math.max(1, ...s.rows.map(r => r.length)) - 1) + '$' + Math.max(2, s.rows.length) + '</definedName>' : '').join('') + '</definedNames>' : '') + '</workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheets.map((s, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') +
      '<Relationship Id="rId' + (sheets.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' },
    { name: 'xl/styles.xml', data: STYLES_XML }
  ];
  sheets.forEach((s, i) => files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: sheetXml(s) }));
  return zip(files);
}

// ---------------------------------------------------------------- reader
// -> [{name, rows: [[value,...]]}]  (value: string | number | boolean | null; row/col gaps kept)
function textOf(x) { let t = ''; const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t\s*\/>/g; let m; const noPh = x.replace(/<rPh\b[\s\S]*?<\/rPh>/g, ''); while ((m = re.exec(noPh))) t += m[1] !== undefined ? unesc(m[1]) : ''; return t; }
function read(buf) {
  const z = unzip(buf), s = n => { const b = z[n]; return b ? b.toString('utf8') : null; };
  const wb = s('xl/workbook.xml'); if (!wb) throw new Error('not an Excel workbook (xl/workbook.xml missing)');
  const rels = {}; for (const m of (s('xl/_rels/workbook.xml.rels') || '').matchAll(/<Relationship\b([^>]*)\/?>/g)) { const id = /Id="([^"]+)"/.exec(m[1]), tg = /Target="([^"]+)"/.exec(m[1]); if (id && tg) rels[id[1]] = tg[1]; }
  const shared = []; const ss = s('xl/sharedStrings.xml'); if (ss) for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>|<si\s*\/>/g)) shared.push(m[1] ? textOf(m[1]) : '');
  const out = [];
  for (const m of wb.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const nm = /name="([^"]*)"/.exec(m[1]), rid = /r:id="([^"]+)"/.exec(m[1]) || /\bid="([^"]+)"/.exec(m[1]);
    if (!nm || !rid || !rels[rid[1]]) continue;
    let tg = rels[rid[1]].replace(/^\//, ''); if (!tg.startsWith('xl/')) tg = 'xl/' + tg;
    const x = s(tg); if (!x) continue;
    const rows = [];
    let rAuto = 0;
    for (const rm of x.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const rn = /\br="(\d+)"/.exec(rm[1]); const ri = rn ? Number(rn[1]) - 1 : rAuto; rAuto = ri + 1;
      const row = []; let cAuto = 0;
      for (const cm of (rm[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const a = cm[1], ref = /\br="([A-Z]+)\d+"/.exec(a), ci = ref ? colIndex(ref[1]) : cAuto; cAuto = ci + 1;
        const t = (/\bt="([^"]+)"/.exec(a) || [])[1], body = cm[2] || '', vm = /<v>([\s\S]*?)<\/v>/.exec(body), v = vm ? unesc(vm[1]) : null;
        let val = null;
        if (t === 's') val = v === null ? null : shared[Number(v)];
        else if (t === 'inlineStr') val = textOf(body);
        else if (t === 'str') val = v;
        else if (t === 'b') val = v === '1';
        else if (t === 'e') val = null;
        else if (v !== null && v !== '') val = Number(v);
        row[ci] = val === '' ? null : val;
      }
      rows[ri] = row;
    }
    for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
    out.push({ name: unesc(nm[1]), rows });
  }
  return out;
}

module.exports = { write, read, zip, unzip, crc32, colName };
