const fs = require('fs');
const path = require('path');

const VERSION = '1.0.0';
const HELP = `ede-to-state ${VERSION} - create a simulator state file from a BACnet EDE export

Usage:  node ede-to-state.js <ede.csv | siemens-sibx.xml> [options]

  -o, --out <file>         output file (default: <ede name>-state.json beside the input)
      --state-texts <f>    state texts file   (default: <ede name>StateTexts.csv or <ede name>-State-Texts.csv beside the input; optional -
                             a single-file EDE with the texts inside it, or written in the columns, works too)
      --unit-texts <f>     unit texts file    (default: <ede name>UnitTexts.csv or -Unit-Texts.csv; optional)
      --network <n>        virtual BACnet network number, 1-65534 (default 1000)
      --mac <list>         virtual MAC per device, e.g. 1001=5,1002=6 (others get the lowest free number from 1)
      --sim <mode>         default | static   (default: default)
                             default = the simulator's usual behaviour: AI sine wave, BI toggling, MSI random, rest static
                             static  = every value stays where it is until a client or the web page changes it
      --i-am-mode <m>      unicast | broadcast (default unicast)
      --vendor-id <n>      vendor identifier reported by every device (default 999)
  -f, --force              overwrite the output file if it exists
  -q, --quiet              only print errors
  -h, --help               this text
      --version            print the version
`;

// ---------------------------------------------------------------------------------------------- command line
function parseArgs(argv) {
  const a = { _: [], network: 1000, sim: 'default', iAm: 'unicast', vendorId: 999, macs: {} };
  const need = (i, n) => { if (i + 1 >= argv.length) fail(n + ' needs a value'); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s === '-h' || s === '--help') a.help = true;
    else if (s === '--version') a.version = true;
    else if (s === '-f' || s === '--force') a.force = true;
    else if (s === '-q' || s === '--quiet') a.quiet = true;
    else if (s === '-o' || s === '--out') a.out = need(i++, s);
    else if (s === '--state-texts') a.stateTexts = need(i++, s);
    else if (s === '--unit-texts') a.unitTexts = need(i++, s);
    else if (s === '--network') a.network = intArg(need(i++, s), s, 1, 65534);
    else if (s === '--vendor-id') a.vendorId = intArg(need(i++, s), s, 0, 65535);
    else if (s === '--sim') { a.sim = need(i++, s); if (!['default', 'static'].includes(a.sim)) fail('--sim must be default or static'); }
    else if (s === '--i-am-mode') { a.iAm = need(i++, s); if (!['unicast', 'broadcast'].includes(a.iAm)) fail('--i-am-mode must be unicast or broadcast'); }
    else if (s === '--mac') {
      for (const part of need(i++, s).split(',')) {
        const m = part.trim().match(/^(\d+)=(\d+)$/); if (!m) fail('--mac expects device=mac pairs such as 1001=5,1002=6');
        a.macs[Number(m[1])] = intArg(m[2], '--mac', 1, 254);
      }
    }
    else if (s.startsWith('-') && s.length > 1) fail('unknown option ' + s + ' (see --help)');
    else a._.push(s);
  }
  return a;
}
function intArg(v, name, lo, hi) { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) fail(name + ' must be a whole number from ' + lo + ' to ' + hi); return n; }
function fail(msg) { console.error('ERROR: ' + msg); process.exit(1); }


function main(argv) {
  const a = parseArgs(argv);
  if (a.help) { console.log(HELP); return; }
  if (a.version) { console.log(VERSION); return; }
  if (a._.length !== 1) fail('give the EDE .csv file (or Siemens SiB-X .xml file) to convert (see --help)');
  const input = path.resolve(a._[0]);
  if (!fs.existsSync(input)) fail('file not found: ' + input);
  const base = input.replace(/\.(csv|xml)$/i, '');
  const sib = re => {                                     // <name>StateTexts.csv, <name>-State-Texts.csv, <name>_StateTexts.csv ...
    const dir = path.dirname(input), stem = path.basename(base).toLowerCase();
    const f = fs.readdirSync(dir).find(x => x.toLowerCase().startsWith(stem) && re.test(x.slice(stem.length).toLowerCase()) && /\.(csv|txt)$/i.test(x));
    return path.join(dir, f || path.basename(base) + 'none');
  };
  const stFile = a.stateTexts ? path.resolve(a.stateTexts) : sib(/^[-_ ]?state[-_ ]?texts?\./), unFile = a.unitTexts ? path.resolve(a.unitTexts) : sib(/^[-_ ]?unit[-_ ]?texts?\./);
  const tyFile = sib(/^[-_ ]?object[-_ ]?types?\./);
  const out = path.resolve(a.out || base + '-state.json');
  if (fs.existsSync(out) && !a.force) fail(out + ' already exists - give another name with -o, or use --force to overwrite it');
  if (a.stateTexts && !fs.existsSync(stFile)) fail('state texts file not found: ' + stFile);
  if (a.unitTexts && !fs.existsSync(unFile)) fail('unit texts file not found: ' + unFile);
  const rd = f => {                                       // UTF-8, else Windows-1252 (common in semicolon-separated European exports)
    const b = fs.readFileSync(f); let t;
    try { t = new TextDecoder('utf-8', { fatal: true }).decode(b); } catch (e) { t = new TextDecoder('windows-1252').decode(b); }
    return t.replace(/^\uFEFF/, '');
  };
  const files = [{ name: path.basename(input), text: rd(input) }];
  if (!EDE.isSibx(files[0].text) && fs.existsSync(stFile)) files.push({ name: 'x_StateTexts.csv', text: rd(stFile) });     // the names only tell the converter which file is which
  if (fs.existsSync(unFile)) files.push({ name: 'x_UnitTexts.csv', text: rd(unFile) });
  if (fs.existsSync(tyFile)) files.push({ name: 'x_ObjectTypes.csv', text: rd(tyFile) });
  let r;
  try { r = EDE.build(files, a, a.quiet ? null : m => console.error('warning: ' + m)); } catch (e) { fail(e.message); }
  const state = r.state;
  fs.writeFileSync(out, JSON.stringify(state, (k, v) => (k[0] === '_' ? undefined : v), 1));
  if (!a.quiet) {
    console.log('Wrote ' + out);
    for (const d of state.devices) {
      const c = {}; for (const o of d.objs) c[o.t] = (c[o.t] || 0) + 1;
      console.log('  device ' + d.inst + ' "' + d.name + '" (virtual MAC ' + d.mac + '): ' + EDE.ORDER.filter(t => c[t]).map(t => c[t] + ' ' + t).join(', '));
    }
    console.log('Virtual network ' + state.cfg.network + '. Copy the file to the simulator folder as bacnet-sim-state.json (with the simulator stopped) and start it,');
    console.log('or upload the same EDE files on the simulator\'s import page (/bacnet-sim/import) - no script needed.');
  }
}
if (require.main === module) main(process.argv.slice(2));
module.exports = { EDE, main };
