'use strict';
// Builds dist/bacnet-sim.exe (Windows) using Node's built-in Single Executable Application support.
//   node build.js               -> bundle + sea blob + exe          (needs Node 20.12+, internet for `npx postject`)
//   node build.js --bundle-only -> just dist/bacnet-sim.js (runs with `node dist/bacnet-sim.js`)
const fs = require('fs'), path = require('path'), vm = require('vm'), cp = require('child_process');
const root = __dirname, dist = path.join(root, 'dist'), win = process.platform === 'win32';
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const step = m => console.log('\n==> ' + m);
const die = m => { console.error('\n[ERROR] ' + m); process.exit(1); };
const q = p => '"' + p + '"';

fs.mkdirSync(dist, { recursive: true });

step('1/5 bundling sources into dist/bacnet-sim.js');
const rd = f => fs.readFileSync(path.join(root, 'src', f), 'utf8');
const assets = { codec: rd('bacnet-codec.js'), ede: rd('ede-core.js'), engine: rd('engine.js'), sc: rd('bacnet-sc.js'), ui: rd('ui.html'), importPage: rd('import.html'), simPage: rd('sim.html'), xlsx: rd('xlsx.js'), sheet: rd('sheet-core.js') };
const bundle = "'use strict';\nconst __ASSETS__ = " + JSON.stringify(assets) + ';\n' + rd('main.js').replace(/^'use strict';\r?\n/, '');
try { new vm.Script(bundle, { filename: 'bacnet-sim.js' }); } catch (e) { die('bundle has a syntax error: ' + e.message); }
const bundlePath = path.join(dist, 'bacnet-sim.js');
fs.writeFileSync(bundlePath, bundle);
console.log('    ' + bundlePath + ' (' + Math.round(bundle.length / 1024) + ' KB)');
if (process.argv.includes('--bundle-only')) { console.log('\nDone (bundle only).'); process.exit(0); }

const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 20 || (maj === 20 && min < 12)) die('Node.js ' + process.version + ' is too old for single-executable builds. Install Node.js 22 LTS from https://nodejs.org and run the build again.');

step('2/5 creating the SEA blob');
const seaCfg = path.join(dist, 'sea-config.json'), blob = path.join(dist, 'sea-prep.blob');
fs.writeFileSync(seaCfg, JSON.stringify({ main: 'dist/bacnet-sim.js', output: 'dist/sea-prep.blob', disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }, null, 2));
let r = cp.spawnSync(process.execPath, ['--experimental-sea-config', 'dist/sea-config.json'], { cwd: root, stdio: 'inherit' });
if (r.status !== 0 || !fs.existsSync(blob)) die('could not create the SEA blob (see messages above).');

step('3/5 copying the Node.js runtime');
const exe = path.join(dist, win ? 'bacnet-sim.exe' : 'bacnet-sim');
try { if (fs.existsSync(exe)) fs.rmSync(exe); fs.copyFileSync(process.execPath, exe); } catch (e) { die('cannot create ' + exe + ': ' + e.message + (win ? '\n        (is bacnet-sim.exe still running? close it first)' : '')); }
if (win) {                                                // the copied node.exe is code-signed; the signature is invalid once we inject, so strip it when signtool is available
  const s = cp.spawnSync('signtool', ['remove', '/s', exe], { shell: true, stdio: 'ignore' });
  console.log(s.status === 0 ? '    removed the original code signature' : '    (signtool not found - skipping signature removal, this is normally fine)');
}

step('4/5 injecting the program into the executable (npx postject - needs internet access the first time)');
const mac = process.platform === 'darwin' ? ' --macho-segment-name NODE_SEA' : '';
r = cp.spawnSync('npx --yes postject ' + q(exe) + ' NODE_SEA_BLOB ' + q(blob) + ' --sentinel-fuse ' + FUSE + mac, { cwd: root, shell: true, stdio: 'inherit' });
if (r.status !== 0) die('postject failed. Check your internet / proxy settings (npm config get proxy) and try again,\n        or install it once with:  npm install -g postject   and rerun build.bat.');

step('5/5 finishing');
for (const f of ['bacnet-sim.json', 'README.md']) if (fs.existsSync(path.join(root, f))) fs.copyFileSync(path.join(root, f), path.join(dist, f));
for (const f of ['sea-config.json', 'sea-prep.blob']) { try { fs.rmSync(path.join(dist, f)); } catch (e) { /* keep */ } }
const t = cp.spawnSync(q(exe) + ' --version', { shell: true, encoding: 'utf8' });
if (t.status !== 0 || !/^\d+\.\d+\.\d+/.test(t.stdout || '')) die('the executable was created but did not run correctly:\n' + (t.stdout || '') + (t.stderr || ''));
console.log('    self-test OK: version ' + t.stdout.trim());
console.log('\nSUCCESS: ' + exe + '  (' + Math.round(fs.statSync(exe).size / 1048576) + ' MB)');
