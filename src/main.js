'use strict';
// ============================================================================
// BACnet/IP virtual-router + BBMD simulator - standalone runner (no Node-RED)
// Hosts the same engine as the Node-RED flow: one UDP socket, a small HTTP
// server for the web UI / admin API, a state file and a 1-second tick.
// Optionally also a BACnet/SC hub (TLS WebSocket server, src/bacnet-sc.js).
// Zero npm dependencies - only Node built-ins - so it bundles into one .exe.
// ============================================================================
const fs = require('fs'), path = require('path'), http = require('http'), dgram = require('dgram'), crypto = require('crypto');
const VERSION = '1.8.1';
let isSea = false; try { isSea = require('node:sea').isSea(); } catch (e) { /* older Node or not a single-executable app */ }

// Assets are embedded by build.js (__ASSETS__); when run from source they are read from this folder.
const A = typeof __ASSETS__ !== 'undefined' ? __ASSETS__ : (() => {
  const rd = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
  return { codec: rd('bacnet-codec.js'), ede: rd('ede-core.js'), engine: rd('engine.js'), sc: rd('bacnet-sc.js'), ui: rd('ui.html'), importPage: rd('import.html'), simPage: rd('sim.html'), xlsx: rd('xlsx.js'), sheet: rd('sheet-core.js') };
})();

// ------------------------------------------------------------------ settings
const DEFAULTS = {
  udpPort: 47808,                     // the ONE BACnet/IP port used on the outside network
  bindAddress: '0.0.0.0',             // local IP to bind (0.0.0.0 = all interfaces)
  broadcastAddress: '255.255.255.255',// use your subnet's directed broadcast (e.g. 192.168.1.255) on multi-homed PCs
  network: 1000,                      // virtual BACnet network number (default for a NEW state file)
  httpPort: 8080,                     // web UI / admin API; 0 = disabled
  httpBind: '127.0.0.1',              // 127.0.0.1 = this PC only; 0.0.0.0 = reachable from the network
  allowedHosts: [],                   // extra Host names accepted while httpBind is local (for a reverse proxy that passes its own host name on)
  stateFile: 'bacnet-sim-state.json',
  verbose: false,                     // print every protocol log entry to the console
  scHub: {                            // BACnet Secure Connect hub (standalone program only)
    enabled: false,
    port: 4443,                       // TCP port of the wss:// hub URI
    bind: '0.0.0.0',
    certDir: 'sc-certs',              // where --sc-make-certs writes the lab CA and certificates
    certFile: 'sc-certs/hub.crt',     // hub operational certificate (PEM, may include the chain)
    keyFile: 'sc-certs/hub.key',      // its private key (PEM)
    pfxFile: '',                      // PKCS#12 (.pfx/.p12, e.g. exported from Windows / AD CS) with certificate + key (+ chain); used instead of certFile/keyFile
    keyPassphrase: '',                // password of an encrypted key file or of the .pfx
    caFile: 'sc-certs/ca.crt',        // issuer certificate(s) trusted for connecting nodes (PEM, several may be concatenated, or one DER .cer)
    verifyPeers: true,                // false = accept nodes without a valid certificate (troubleshooting only)
    heartbeatTimeout: 300,            // s; a node silent for twice this long is disconnected
    maxConnections: 64,
    traceTls: false,                  // print every TLS handshake message to the console (deep troubleshooting)
    keyLogFile: '',                   // write TLS session keys here (NSS key log format) for Wireshark decryption
    upgradeToken: 'WebSocket',        // value of the Upgrade header in the hub's HTTP 101 answer (troubleshooting only)
    vmac: '',                         // hub VMAC, 12 hex digits; empty = random, kept in the identity file
    uuid: ''                          // hub Device UUID; empty = random, kept in the identity file
  },
  scNode: {                           // BACnet Secure Connect node: join an external hub (standalone program only; not together with scHub)
    enabled: false,
    primaryHub: '',                   // wss://host:port of the hub, e.g. wss://bms-server.example.local:47808
    failoverHub: '',                  // optional second hub, tried when the primary cannot be reached
    pfxFile: '',                      // node certificate: empty = use the scHub certificate settings (pfxFile or certFile/keyFile, keyPassphrase)
    certFile: '',
    keyFile: '',
    keyPassphrase: '',
    caFile: '',                       // CA certificate(s) that issued the hub certificate; empty = scHub.caFile
    verifyHub: true,                  // false = accept any hub certificate and host name (troubleshooting only)
    heartbeatTimeout: 60,             // s; a heartbeat is sent after this long without traffic
    reconnectDelay: 10,               // s before the first reconnect attempt; doubles up to 300 s while the hubs cannot be reached
    keyLogFile: '',                   // write TLS session keys here (NSS key log format) for Wireshark decryption
    vmac: '',                         // node VMAC, 12 hex digits; empty = random, kept in the identity file
    uuid: ''                          // node Device UUID; empty = random, kept in the identity file
  }
};
const HELP = `BACnet/IP virtual router + BBMD simulator ${VERSION}

Usage: bacnet-sim [options]
  --config <file>        settings file (default bacnet-sim.json beside the program; created on first run)
  --udp-port <n>         BACnet/IP UDP port (default ${DEFAULTS.udpPort})
  --bind <ip>            local IP to bind (default ${DEFAULTS.bindAddress})
  --broadcast <ip>       broadcast address to use (default ${DEFAULTS.broadcastAddress})
  --network <n>          virtual BACnet network number; overrides the one stored in the state file
  --http-port <n>        web UI port (default ${DEFAULTS.httpPort}, 0 = off)
  --http-bind <ip>       web UI bind address (default ${DEFAULTS.httpBind})
  --allow-host <names>   comma-separated host names a reverse proxy may send while the web UI is local-only
  --state <file>         state file (default ${DEFAULTS.stateFile})
  --verbose              print protocol log to the console

Excel (works on the state file, then exits; stop the simulator before importing):
  --export-xlsx <file>   write the configuration to an Excel workbook, one sheet per object type
  --import-xlsx <file>   check the workbook and apply its changes to the state file (a backup is kept)
  --dry-run              with --import-xlsx: only check and list the changes
  --version, --help

BACnet/SC hub (see docs/bacnet-sc.md):
  --sc-hub               run the BACnet/SC hub (same as "scHub": {"enabled": true} in the settings file)
  --sc-port <n>          hub TCP port (default ${DEFAULTS.scHub.port})
  --sc-trace             print every TLS handshake message of the hub to the console (troubleshooting)
  --sc-keylog <file>     write the TLS session keys to <file> so Wireshark can decrypt BACnet/SC traffic
                         (also works with --sc-test; the SSLKEYLOGFILE environment variable does the same)
  --sc-make-certs        create a lab CA and the hub certificate in the certDir folder, then exit
  --sc-names <list>      extra host names / IP addresses for the hub certificate (with --sc-make-certs)
  --sc-sign-csr <file>   sign a certificate request (.csr, e.g. from Desigo CC) with the lab CA, then exit
  --sc-make-node <name>  create a key and certificate for another BACnet/SC node, then exit

BACnet/SC node (joins an external hub; see docs/bacnet-sc.md):
  --sc-node <wss-uri>    connect to this hub as a node (same as "scNode": {"enabled": true, "primaryHub": ...})
  --sc-failover <uri>    failover hub for --sc-node

BACnet/SC node test client (connects to a hub, reports every step, writes sc-test-<time>.txt):
  --sc-test wss://host:port   hub to test, e.g. --sc-test wss://awsad02.bms.local:47808
  --sc-pfx <file>        node certificate + key (.pfx exported with its private key); password asked for,
                         or --sc-pass <pw> / environment variable BACNET_SC_PASS
  --sc-cert <f> --sc-key <f>  node certificate and key as PEM files instead of a .pfx
  --sc-ca <file>         CA certificate(s) that issued the hub certificate (.cer DER or PEM)
  --sc-insecure          carry on even if the hub certificate is not trusted or does not match the host name
  --sc-no-read           skip ReadProperty of the devices found
  --sc-ip <address>      connect to this IP address instead of looking up the URI's host name
`;
function keyLogPath() { const v = (typeof args !== 'undefined' && args['sc-keylog']) || process.env.SSLKEYLOGFILE; return v ? require('path').resolve(String(v)) : ''; }
const VALUE_FLAGS = ['config', 'udp-port', 'bind', 'broadcast', 'network', 'http-port', 'http-bind', 'state', 'allow-host', 'sc-port', 'sc-names', 'sc-sign-csr', 'sc-make-node', 'sc-test', 'sc-pfx', 'sc-pass', 'sc-cert', 'sc-key', 'sc-ca', 'sc-ip', 'sc-keylog', 'sc-node', 'sc-failover', 'export-xlsx', 'import-xlsx'];
function parseArgs(argv) {                                      // tolerant: ignores anything that is not a --flag (the exe path may appear in argv)
  const o = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]; if (!a.startsWith('--')) continue;
    const eq = a.indexOf('='), k = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (VALUE_FLAGS.includes(k)) { o[k] = eq < 0 ? argv[++i] : a.slice(eq + 1); if (o[k] === undefined) fatal('missing value for --' + k); }
    else if (['verbose', 'help', 'version', 'sc-hub', 'sc-make-certs', 'sc-trace', 'sc-insecure', 'sc-no-read', 'dry-run'].includes(k)) o[k] = true;
    else fatal('unknown option --' + k + '\n\n' + HELP);
  }
  return o;
}
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const say = (...a) => console.log(stamp(), ...a);
function fatal(msg) { console.error('\nERROR: ' + msg + '\n'); process.exit(1); }

const args = parseArgs(process.argv);
if (args.help) { console.log(HELP); process.exit(0); }
if (args.version) { console.log(VERSION); process.exit(0); }
// relative paths resolve beside the .exe (or the current directory when run from source)
const baseDir = isSea ? path.dirname(process.execPath) : process.cwd();
const rel = p => path.resolve(baseDir, p);

// ------------------------------------------------------------------ BACnet/SC node test client (runs instead of the simulator)
if (args['sc-test']) {
  const sc = { exports: {} }; new Function('module', 'require', A.sc)(sc, require);
  const cod = { exports: {} }; new Function('module', A.codec)(cod);
  const file = f => { for (const p of [path.resolve(process.cwd(), f), rel(f)]) if (fs.existsSync(p)) return fs.readFileSync(p); fatal('no such file: ' + f); };
  const caBuf = args['sc-ca'] ? file(args['sc-ca']) : null;
  const caPem = !caBuf ? undefined : /-----BEGIN CERTIFICATE-----/.test(caBuf.toString('latin1')) ? caBuf.toString('latin1') : (() => { try { return sc.exports.certs.pem('CERTIFICATE', new crypto.X509Certificate(caBuf).raw); } catch (e) { fatal('--sc-ca: not a PEM or DER certificate'); } })();
  if (!args['sc-pfx'] && !(args['sc-cert'] && args['sc-key'])) fatal('--sc-test needs the node certificate: --sc-pfx file.pfx (or --sc-cert file.crt --sc-key file.key)');
  if (!caPem) console.error('note: no --sc-ca given - the hub certificate cannot be checked (use --sc-insecure to carry on regardless)');
  const ask = q => new Promise(res => {                                   // password prompt without echo
    if (!process.stdin.isTTY) return res('');
    process.stdout.write(q); const inp = process.stdin; let v = ''; inp.setRawMode(true); inp.resume();
    const on = ch => { ch = ch.toString('utf8'); for (const c of ch) { if (c === '\r' || c === '\n') { inp.setRawMode(false); inp.pause(); inp.removeListener('data', on); process.stdout.write('\n'); return res(v); } if (c === '\u0003') process.exit(130); if (c === '\u007f' || c === '\b') v = v.slice(0, -1); else v += c; } };
    inp.on('data', on);
  });
  (async () => {
    let pass = args['sc-pass'] !== undefined ? args['sc-pass'] : process.env.BACNET_SC_PASS;
    if (pass === undefined && args['sc-pfx']) pass = await ask('Password for ' + args['sc-pfx'] + ' (Enter if none): ');
    const o = { url: args['sc-test'], pfx: args['sc-pfx'] ? file(args['sc-pfx']) : undefined, cert: args['sc-cert'] ? file(args['sc-cert']) : undefined, key: args['sc-key'] ? file(args['sc-key']) : undefined,
      passphrase: pass, ca: caPem, insecure: !!args['sc-insecure'], read: !args['sc-no-read'], ip: args['sc-ip'], saveDir: process.cwd(), keyLog: keyLogPath() };
    const r = await sc.exports.testClient(o, cod.exports, l => console.log(l));
    const stamp2 = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const out = path.resolve(process.cwd(), 'sc-test-' + stamp2 + '.txt');
    try { fs.writeFileSync(out, r.report); console.log('report written to ' + out); } catch (e) { console.error('cannot write the report: ' + e.message); }
    setTimeout(() => process.exit(r.code), 600);
  })().catch(e => fatal('test client: ' + e.stack));
} else startSimulator();

// ------------------------------------------------------------------ everything below: the simulator itself
function startSimulator() {

const cfgPath = rel(args.config || 'bacnet-sim.json');
const cfg = Object.assign({}, DEFAULTS);
if (fs.existsSync(cfgPath)) {
  let j; try { j = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) { fatal('cannot read ' + cfgPath + ': ' + e.message); }
  for (const k of Object.keys(DEFAULTS)) if (j[k] !== undefined) cfg[k] = j[k];
  if (j.scHub !== undefined) {
    if (!j.scHub || typeof j.scHub !== 'object') fatal('scHub must be an object, for example {"enabled": true}');
    cfg.scHub = Object.assign({}, DEFAULTS.scHub, j.scHub);
    for (const k of Object.keys(j.scHub)) if (!(k in DEFAULTS.scHub)) console.warn('warning: unknown setting "scHub.' + k + '" in ' + cfgPath);
  }
  if (j.scNode !== undefined) {
    if (!j.scNode || typeof j.scNode !== 'object') fatal('scNode must be an object, for example {"enabled": true, "primaryHub": "wss://hub.example.local:47808"}');
    cfg.scNode = Object.assign({}, DEFAULTS.scNode, j.scNode);
    for (const k of Object.keys(j.scNode)) if (!(k in DEFAULTS.scNode)) console.warn('warning: unknown setting "scNode.' + k + '" in ' + cfgPath);
  }
  for (const k of Object.keys(j)) if (!(k in DEFAULTS)) console.warn('warning: unknown setting "' + k + '" in ' + cfgPath);
} else if (!args.config) {
  try { fs.writeFileSync(cfgPath, JSON.stringify(DEFAULTS, null, 2) + '\n'); say('wrote default settings to ' + cfgPath); } catch (e) { /* read-only folder: run with defaults */ }
}
if (args['udp-port']) cfg.udpPort = Number(args['udp-port']);
if (args.bind) cfg.bindAddress = args.bind;
if (args.broadcast) cfg.broadcastAddress = args.broadcast;
if (args['http-port'] !== undefined) cfg.httpPort = Number(args['http-port']);
if (args['http-bind']) cfg.httpBind = args['http-bind'];
if (args['allow-host']) cfg.allowedHosts = args['allow-host'].split(',');
if (typeof cfg.allowedHosts === 'string') cfg.allowedHosts = cfg.allowedHosts.split(',');
if (!Array.isArray(cfg.allowedHosts)) fatal('allowedHosts must be a list of host names, for example ["sim.example.com"]');
cfg.allowedHosts = cfg.allowedHosts.map(h => String(h).trim().toLowerCase()).filter(Boolean);
if (args.state) cfg.stateFile = args.state;
if (args.verbose) cfg.verbose = true;
cfg.scHub = Object.assign({}, cfg.scHub);
if (args['sc-hub']) cfg.scHub.enabled = true;
if (args['sc-port']) cfg.scHub.port = Number(args['sc-port']);
if (args['sc-trace']) cfg.scHub.traceTls = true;
if (keyLogPath()) cfg.scHub.keyLogFile = keyLogPath();
cfg.scNode = Object.assign({}, cfg.scNode);
if (args['sc-node']) { cfg.scNode.enabled = true; cfg.scNode.primaryHub = args['sc-node']; }
if (args['sc-failover']) cfg.scNode.failoverHub = args['sc-failover'];
if (keyLogPath()) cfg.scNode.keyLogFile = keyLogPath();
const forceNetwork = args.network !== undefined;
if (forceNetwork) cfg.network = Number(args.network);
const isPort = (n, lo) => Number.isInteger(n) && n >= lo && n <= 65535;
if (!isPort(cfg.udpPort, 1)) fatal('udpPort must be 1-65535');
if (!isPort(cfg.httpPort, 0)) fatal('httpPort must be 0-65535');
if (!Number.isInteger(Number(cfg.network)) || cfg.network < 1 || cfg.network > 65534) fatal('network must be 1-65534');
if (!isPort(cfg.scHub.port, 1)) fatal('scHub.port must be 1-65535');
if (!(Number(cfg.scHub.heartbeatTimeout) >= 10)) fatal('scHub.heartbeatTimeout must be at least 10 seconds');
if (cfg.scNode.enabled && !args['sc-test']) {
  if (cfg.scHub.enabled) fatal('scHub and scNode cannot both be enabled: the simulator is either the BACnet/SC hub or a node of another hub');
  for (const k of ['primaryHub', 'failoverHub']) {
    const v = String(cfg.scNode[k] || ''); if (!v && k === 'failoverHub') continue;
    let u = null; try { u = new URL(v); } catch (e) { /* below */ }
    if (!u || u.protocol !== 'wss:' || !u.hostname) fatal('scNode.' + k + ' must be a hub URI such as wss://hub.example.local:47808' + (v ? ' (got "' + v + '")' : ''));
  }
  if (!(Number(cfg.scNode.heartbeatTimeout) >= 5)) fatal('scNode.heartbeatTimeout must be at least 5 seconds');
  if (!(Number(cfg.scNode.reconnectDelay) >= 1)) fatal('scNode.reconnectDelay must be at least 1 second');
}
const statePath = rel(cfg.stateFile);

// ------------------------------------------------------------------ Excel round trip (run and exit)
const loadMod = (src, name) => { const m = { exports: {} }; try { new Function('module', 'require', src)(m, require); } catch (e) { fatal('internal module ' + name + ': ' + e.message); } return m.exports; };
const XL = loadMod(A.xlsx, 'xlsx'), SHEET = loadMod(A.sheet, 'sheet-core');
const engineSrc0 = { codec: A.codec, ede: A.ede, engine: A.engine, port: cfg.udpPort, network: cfg.network };
if (args['export-xlsx'] || args['import-xlsx']) { xlsxCli().then(code => process.exit(code), e => fatal(e.stack || e.message)); return; }
async function xlsxCli() {
  const stateTxt = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : null;
  if (!stateTxt) say('note: no state file ' + statePath + ' yet - working on the built-in demo devices');
  let host; try { host = SHEET.createEngineHost(engineSrc0, stateTxt); } catch (e) { fatal('cannot load ' + statePath + ': ' + e.message); }
  if (args['export-xlsx']) {
    const out = path.resolve(process.cwd(), args['export-xlsx']);
    const buf = XL.write(SHEET.exportBook(host, { src: engineSrc0 }), { title: 'BACnet simulator configuration' });
    try { fs.writeFileSync(out, buf); } catch (e) { fatal('cannot write ' + out + ': ' + e.message + (e.code === 'EBUSY' || e.code === 'EPERM' ? ' (is it open in Excel?)' : '')); }
    say('exported ' + statePath + ' to ' + out);
    return 0;
  }
  const inFile = path.resolve(process.cwd(), args['import-xlsx']), dry = !!args['dry-run'];
  if (!dry) {                                                  // a running simulator would overwrite the state file again
    const busy = await new Promise(res => { const s = dgram.createSocket({ type: 'udp4', reuseAddr: false }); s.once('error', e => res(e.code === 'EADDRINUSE')); s.bind(cfg.udpPort, cfg.bindAddress, () => s.close(() => res(false))); });
    if (busy) fatal('UDP port ' + cfg.udpPort + ' is in use - the simulator seems to be running. Stop it first, or use "Upload Excel" on its web page to change the running simulator.\n(Use --dry-run to only check the workbook.)');
  }
  let sheets; try { sheets = XL.read(fs.readFileSync(inFile)); } catch (e) { fatal('cannot read ' + inFile + ': ' + e.message); }
  const plan = SHEET.planImport(host, sheets);
  const rep = SHEET.report(plan); console.log(rep);
  const repFile = inFile.replace(/\.xlsx$/i, '') + '-import-report.txt';
  try { fs.writeFileSync(repFile, 'Import of ' + inFile + ' into ' + statePath + (dry ? ' (dry run)' : '') + ' at ' + new Date().toISOString() + '\n\n' + rep + '\n'); say('report written to ' + repFile); } catch (e) { /* not essential */ }
  if (!plan.ok) { console.error('\nNothing was changed. Correct the cells listed above and import again.'); return 2; }
  if (dry) { say('dry run: ' + plan.changes.length + ' change(s) found, state file not changed'); return 0; }
  if (!plan.changes.length) { say('nothing to change'); return 0; }
  if (stateTxt) { const bak = statePath + '.bak-' + new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15); fs.writeFileSync(bak, stateTxt); say('previous state saved as ' + bak); }
  const tmp = statePath + '.tmp'; fs.writeFileSync(tmp, host.snapshot()); fs.renameSync(tmp, statePath);
  say('state file ' + statePath + ' updated with ' + plan.changes.length + ' change(s); start the simulator to use it');
  return 0;
}

// ------------------------------------------------------------------ BACnet/SC: certificate commands (run and exit)
const scModule = { exports: {} }; new Function('module', 'require', A.sc)(scModule, require);
const SC = scModule.exports;
if (args['sc-make-certs'] || args['sc-sign-csr'] || args['sc-make-node']) {
  const dir = rel(cfg.scHub.certDir);
  try {
    const ca = SC.certs.loadOrMakeCa(dir);
    say((ca.created ? 'created lab CA ' : 'using lab CA ') + path.join(dir, 'ca.crt') + ' (' + ca.cert.subject.replace(/\n/g, ', ') + ')');
    if (args['sc-make-certs']) {
      const hubKey = rel(cfg.scHub.keyFile), hubCrt = rel(cfg.scHub.certFile);
      if (fs.existsSync(hubCrt) && fs.existsSync(hubKey)) say('hub certificate ' + hubCrt + ' already exists - delete it (and ' + path.basename(hubKey) + ') to make a new one');
      else {
        const names = SC.certs.localNames().concat(args['sc-names'] ? args['sc-names'].split(',').map(x => x.trim()).filter(Boolean) : []);
        SC.certs.makeOperational(dir, ca, 'hub', 'BACnet-Sim hub ' + require('os').hostname(), [...new Set(names)]);
        if (path.join(dir, 'hub.crt') !== hubCrt) { fs.copyFileSync(path.join(dir, 'hub.crt'), hubCrt); fs.copyFileSync(path.join(dir, 'hub.key'), hubKey); }
        say('created hub certificate ' + hubCrt + ' for ' + [...new Set(names)].join(', '));
      }
    }
    if (args['sc-make-node']) {
      const n = String(args['sc-make-node']).replace(/[^A-Za-z0-9._-]/g, '_');
      SC.certs.makeOperational(dir, ca, n, n, []);
      say('created ' + path.join(dir, n + '.crt') + ' and ' + n + '.key (PEM), ' + n + '.cer (DER)');
    }
    if (args['sc-sign-csr']) {
      const f = rel(args['sc-sign-csr']); if (!fs.existsSync(f)) fatal('no such file: ' + f);
      const d = SC.certs.signCsr(fs.readFileSync(f), ca);
      const base = f.replace(/\.(csr|req|pem|der)$/i, '');
      fs.writeFileSync(base + '.crt', SC.certs.pem('CERTIFICATE', d)); fs.writeFileSync(base + '.cer', d);
      say('signed ' + f + ' -> ' + base + '.crt (PEM) and ' + base + '.cer (DER): ' + new crypto.X509Certificate(d).subject.replace(/\n/g, ', '));
    }
    say('import ' + path.join(dir, 'ca.cer') + ' as a trusted root on the other BACnet/SC devices');
  } catch (e) { fatal('certificate tool: ' + e.message); }
  process.exit(0);
}

// ------------------------------------------------------------------ engine host
const codecModule = { exports: {} }; new Function('module', A.codec)(codecModule);
const B = codecModule.exports;
const edeModule = { exports: {} }; new Function('module', A.ede)(edeModule);
const EDE = edeModule.exports;
const engineSrc = A.engine.replace('__PORT__', String(cfg.udpPort)).replace('__NETWORK__', String(cfg.network));
const engine = new Function('msg', 'context', 'node', 'B', 'EDE', engineSrc);
const store = {};
const ctx = { get: k => store[k], set: (k, v) => { store[k] = v; } };
const nodeShim = { warn: m => console.error(stamp(), 'engine warning:', m), error: m => console.error(stamp(), 'engine error:', m), log() { }, status() { } };

let sock = null, saveFailed = false;
function writeState(json) {
  try { const tmp = statePath + '.tmp'; fs.writeFileSync(tmp, json); fs.renameSync(tmp, statePath); saveFailed = false; }
  catch (e) { if (!saveFailed) console.error(stamp(), 'cannot write state file ' + statePath + ': ' + e.message); saveFailed = true; }
}
const jsonOut = v => JSON.stringify(v, (k, x) => (k[0] === '_' ? undefined : x));   // hide engine-internal "_" fields
function run(msg) {
  const out = engine(msg, ctx, nodeShim, B, EDE);
  if (sock) for (const m of out[0]) {                                              // out 1: UDP datagrams (and BACnet/SC NPDUs)
    if (m.sc !== undefined) { if (hub) hub.sendNpdu(m.sc, m.payload); else if (scNode) scNode.sendNpdu(m.sc, m.payload); continue; }
    const ip = m.ip === '255.255.255.255' ? cfg.broadcastAddress : m.ip;
    sock.send(m.payload, m.port, ip, err => { if (err) console.error(stamp(), 'UDP send to ' + ip + ':' + m.port + ' failed: ' + err.message); });
  }
  for (const m of out[1]) {                                                        // out 2: HTTP responses
    const r = m._http; if (!r) continue;
    r.writeHead(m.statusCode || 200, Object.assign({ 'cache-control': 'no-store', 'content-type': 'application/json' }, m.headers));
    r.end(jsonOut(m.payload));
  }
  for (const m of out[2]) writeState(m.payload);                                   // out 3: persistence
  return out;
}

// ------------------------------------------------------------------ state
if (fs.existsSync(statePath)) {
  let txt = null; try { txt = fs.readFileSync(statePath, 'utf8'); } catch (e) { fatal('cannot read state file ' + statePath + ': ' + e.message); }
  run({ topic: 'load', payload: txt });
  const stored = store.S.cfg.network;
  if (forceNetwork && stored !== cfg.network) { run({ req: { method: 'POST', params: { cmd: 'network' }, query: {} }, res: {}, payload: { network: cfg.network } }); say('virtual network changed from ' + stored + ' to ' + cfg.network + ' (--network)'); }
  else if (!forceNetwork && stored !== cfg.network && cfg.network !== DEFAULTS.network) say('note: the state file uses virtual network ' + stored + '; the "network" setting only applies to a NEW state file (use --network ' + cfg.network + ' or the web UI to change it)');
} else run({ topic: 'load-default' });

// ------------------------------------------------------------------ UDP
sock = dgram.createSocket({ type: 'udp4', reuseAddr: false });
sock.on('error', e => {
  if (e.code === 'EADDRINUSE') fatal('UDP port ' + cfg.udpPort + ' is already in use.\nAnother BACnet program (YABE, BACnet Explorer, a BACnet stack, another copy of this simulator) is probably running on this PC.\nClose it, or choose another port with --udp-port.');
  if (e.code === 'EACCES') fatal('no permission to use UDP port ' + cfg.udpPort + ' on ' + cfg.bindAddress + ': ' + e.message);
  if (e.code === 'EADDRNOTAVAIL') fatal(cfg.bindAddress + ' is not an address of this PC (bindAddress setting)');
  console.error(stamp(), 'UDP error:', e.message);
});
sock.on('message', (buf, r) => { try { run({ payload: buf, ip: r.address, port: r.port }); } catch (e) { console.error(stamp(), 'dropped datagram from ' + r.address + ': ' + e.message); } });
sock.on('listening', () => {
  try { sock.setBroadcast(true); } catch (e) { console.error(stamp(), 'cannot enable broadcast: ' + e.message); }
  startSc().then(startHttp);
});

// ------------------------------------------------------------------ BACnet/SC hub
let hub = null;
function scIdentity(h, label) {
  const idFile = statePath.replace(/(\.json)?$/i, '') + '-sc-identity.json';
  let id = {}; try { id = JSON.parse(fs.readFileSync(idFile, 'utf8')); } catch (e) { /* first run */ }
  if (h.vmac && !SC.parseVmac(h.vmac)) fatal(label + '.vmac must be 12 hex digits (not the broadcast address), e.g. "0A1B2C3D4E5F"');
  if (h.uuid && !SC.parseUuid(h.uuid)) fatal(label + '.uuid must be a UUID, e.g. "123e4567-e89b-12d3-a456-426614174000"');
  const vmac = SC.parseVmac(h.vmac) || SC.parseVmac(id.vmac) || SC.randomVmac();
  const uuid = SC.parseUuid(h.uuid) || SC.parseUuid(id.uuid) || SC.parseUuid(crypto.randomUUID());
  saveScIdentity(vmac, uuid, id);
  return { vmac, uuid };
}
function saveScIdentity(vmac, uuid, id) {
  const idFile = statePath.replace(/(\.json)?$/i, '') + '-sc-identity.json';
  if (!id) { id = {}; try { id = JSON.parse(fs.readFileSync(idFile, 'utf8')); } catch (e) { /* none */ } }
  const keep = { vmac: SC.vmacStr(vmac), uuid: SC.uuidStr(uuid) };
  if (keep.vmac !== id.vmac || keep.uuid !== id.uuid) { try { fs.writeFileSync(idFile, JSON.stringify(keep, null, 2) + '\n'); } catch (e) { console.error(stamp(), 'cannot write ' + idFile + ': ' + e.message + ' (the BACnet/SC VMAC/UUID will change on restart)'); } }
}
// trusted CA file: PEM (one or more certificates) or a single DER certificate (a Windows "DER encoded binary X.509 (.CER)" export)
function scCaPem(buf) {
  const t = buf.toString('latin1');
  if (/-----BEGIN CERTIFICATE-----/.test(t)) return buf;
  let c; try { c = new crypto.X509Certificate(buf); } catch (e) { throw new Error('not a PEM or DER certificate'); }
  return Buffer.from(SC.certs.pem('CERTIFICATE', c.raw));
}
// certificate, key and trusted CAs of a BACnet/SC block (scHub, or scNode falling back to the scHub settings)
function scCreds(h, label) {
  const files = h.pfxFile ? { pfxFile: rel(h.pfxFile), caFile: rel(h.caFile) } : { certFile: rel(h.certFile), keyFile: rel(h.keyFile), caFile: rel(h.caFile) };
  for (const [k, f] of Object.entries(files)) if (!fs.existsSync(f)) fatal(label + ': ' + k + ' ' + f + ' not found.\n' + (k === 'pfxFile' ? 'Check pfxFile in ' + cfgPath : 'Create lab certificates with:  bacnet-sim --sc-make-certs   (or set ' + k + ' to your own file)'));
  let ca, creds;
  try { ca = scCaPem(fs.readFileSync(files.caFile)); } catch (e) { fatal(label + ': caFile ' + files.caFile + ': ' + e.message); }
  if (h.pfxFile) {
    creds = { pfx: fs.readFileSync(files.pfxFile) };
    try { require('tls').createSecureContext({ pfx: creds.pfx, passphrase: h.keyPassphrase || undefined }); }
    catch (e) {
      const why = /mac verify/i.test(e.message) ? 'wrong password - set keyPassphrase to the password given when the .pfx was exported'
        : /unsupported/i.test(e.message) ? 'it uses old RC2/40-bit encryption that this program cannot read - export it again choosing "AES256-SHA256" (or TripleDES-SHA1) encryption, or convert it: openssl pkcs12 -in old.pfx -legacy -out tmp.pem, then openssl pkcs12 -export -in tmp.pem -out new.pfx'
        : /private key/i.test(e.message) ? 'it contains no private key - export the certificate again choosing "Yes, export the private key" (the certificate template must allow exporting the key)'
        : e.message;
      fatal(label + ': cannot read pfxFile ' + files.pfxFile + ': ' + why);
    }
  } else creds = { cert: fs.readFileSync(files.certFile), key: fs.readFileSync(files.keyFile) };
  return { creds, ca, passphrase: h.keyPassphrase };
}
function startSc() {
  if (cfg.scNode.enabled) return startScNode();
  const h = cfg.scHub; if (!h.enabled) return Promise.resolve();
  const { creds, ca, passphrase } = scCreds(h, 'BACnet/SC hub');
  const { vmac, uuid } = scIdentity(h, 'scHub');
  hub = new SC.Hub(Object.assign(creds, { port: h.port, bind: h.bind, ca, passphrase,
    verifyPeers: h.verifyPeers !== false, traceTls: !!h.traceTls, keyLog: h.keyLogFile ? require('path').resolve(String(h.keyLogFile)) : '', upgradeToken: String(h.upgradeToken || 'WebSocket'), heartbeat: Number(h.heartbeatTimeout), maxConnections: Number(h.maxConnections) || 64, vmac, uuid }), {
    npdu: (from, npdu, bcast) => { try { run({ payload: npdu, ip: 'SC', port: from, bcast }); } catch (e) { console.error(stamp(), 'dropped SC message from ' + from + ': ' + e.message); } },
    log: (dir, svc, src, dst, info) => { try { run({ topic: 'log', dir, svc, src, dst, info }); } catch (e) { /* ignore */ } if (!cfg.verbose && /Connect|Disconnect|SC-Connection/.test(svc)) say('BACnet/SC ' + src + ' ' + info); }
  });
  return hub.start().then(() => { run({ topic: 'sc', enabled: true }); }, e => fatal('BACnet/SC hub cannot start on port ' + h.port + ': ' + (e.code === 'EADDRINUSE' ? 'the port is already in use (scHub.port / --sc-port)' : e.message)));
}
let scNode = null;
function startScNode() {
  const n = cfg.scNode, hb = cfg.scHub;
  // the node's own certificate settings, else the scHub ones (one operational certificate per PC is usual)
  const own = n.pfxFile || n.certFile;
  const cb = own ? { pfxFile: n.pfxFile, certFile: n.certFile, keyFile: n.keyFile, keyPassphrase: n.keyPassphrase } : { pfxFile: hb.pfxFile, certFile: hb.certFile, keyFile: hb.keyFile, keyPassphrase: n.keyPassphrase || hb.keyPassphrase };
  cb.caFile = n.caFile || hb.caFile;
  const { creds, ca, passphrase } = scCreds(cb, 'BACnet/SC node');
  const { vmac, uuid } = scIdentity(n, 'scNode');
  try {
    scNode = new SC.Node(Object.assign(creds, { ca, passphrase, primary: n.primaryHub, failover: n.failoverHub || '', verifyHub: n.verifyHub !== false, heartbeat: Number(n.heartbeatTimeout), reconnect: Number(n.reconnectDelay),
      keyLog: n.keyLogFile ? require('path').resolve(String(n.keyLogFile)) : '', vmac, uuid, fixedVmac: !!n.vmac }), {
      npdu: (from, npdu, bcast) => { try { run({ payload: npdu, ip: 'SC', port: from, bcast }); } catch (e) { console.error(stamp(), 'dropped SC message from ' + from + ': ' + e.message); } },
      log: (dir, svc, src, dst, info) => { try { run({ topic: 'log', dir, svc, src, dst, info }); } catch (e) { /* ignore */ } if (!cfg.verbose && /Connect|Disconnect|SC-Connection/.test(svc)) say('BACnet/SC ' + info); },
      vmacChanged: v => saveScIdentity(v, uuid)
    });
  } catch (e) { fatal('BACnet/SC node: ' + e.message); }
  scNode.start(); run({ topic: 'sc', enabled: true });
  return Promise.resolve();
}
sock.bind(cfg.udpPort, cfg.bindAddress);

// ------------------------------------------------------------------ HTTP (web UI + admin API)
let server = null;
function startHttp() {
  if (cfg.httpPort === 0) return ready();
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(cfg.httpBind);
  const hostName = h => { h = String(h || '').toLowerCase(); const m = h.match(/^\[([^\]]*)\](:\d+)?$/); return m ? '[' + m[1] + ']' : h.replace(/:\d+$/, ''); };
  const hostOk = h => { const n = hostName(h); return ['localhost', '127.0.0.1', '[::1]'].includes(n) || cfg.allowedHosts.includes(n) || cfg.allowedHosts.includes('*'); };
  server = http.createServer((req, res) => {
    const send = (code, body, type) => { res.writeHead(code, { 'content-type': type || 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(body); };
    // DNS-rebinding protection when only reachable locally
    if (loopback && !hostOk(req.headers.host)) return send(403, 'forbidden host ' + hostName(req.headers.host) + ': add it to allowedHosts in bacnet-sim.json (or --allow-host) to use the simulator through a reverse proxy');
    let u; try { u = new URL(req.url, 'http://localhost'); } catch (e) { return send(400, 'bad request'); }
    const p = u.pathname.replace(/\/+$/, '') || '/';
    if (p === '/') { res.writeHead(302, { location: 'bacnet-sim' }); return res.end(); }   // relative, so it stays under a reverse proxy's path prefix
    if (p === '/bacnet-sim') return req.method === 'GET' ? send(200, A.ui, 'text/html; charset=utf-8') : send(405, 'method not allowed');
    if (p === '/bacnet-sim/sim') return req.method === 'GET' ? send(200, A.simPage, 'text/html; charset=utf-8') : send(405, 'method not allowed');
    if (p === '/bacnet-sim/import') return req.method === 'GET' ? send(200, A.importPage, 'text/html; charset=utf-8') : send(405, 'method not allowed');
    if (p === '/bacnet-sim/api/sc') return req.method === 'GET' ? send(200, JSON.stringify(hub ? Object.assign({ mode: 'hub' }, hub.status()) : scNode ? scNode.status() : { enabled: false }), 'application/json') : send(405, 'method not allowed');
    if (p === '/bacnet-sim/xlsx') return xlsxHttp(req, res, send);
    const m = p.match(/^\/bacnet-sim\/api\/([A-Za-z0-9-]+)$/);
    if (!m) return send(404, 'not found');
    const call = payload => { try { run({ req: { method: req.method, params: { cmd: m[1] }, query: Object.fromEntries(u.searchParams) }, res: {}, payload, _http: res }); } catch (e) { send(500, JSON.stringify({ error: e.message }), 'application/json'); } };
    if (req.method === 'GET') return call(undefined);
    if (req.method !== 'POST') return send(405, 'method not allowed');
    // JSON content-type required: forces a CORS preflight, so other websites in the browser cannot change the simulator
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return send(415, JSON.stringify({ error: 'Content-Type must be application/json' }), 'application/json');
    const chunks = []; let size = 0, over = false;
    const LIMIT = 60e6;                                          // EDE / SiB-X uploads of large sites are 10 MB and more
    req.on('data', c => { if (over) return; size += c.length; if (size > LIMIT) { over = true; chunks.length = 0; res.setHeader('connection', 'close'); send(413, JSON.stringify({ error: 'the upload is larger than ' + LIMIT / 1e6 + ' MB, the most the simulator accepts in one request' }), 'application/json'); } else chunks.push(c); });
    req.on('end', () => {
      if (over) return; let body = {}; try { const t = Buffer.concat(chunks).toString('utf8'); body = t ? JSON.parse(t) : {}; } catch (e) { return send(400, JSON.stringify({ error: 'invalid JSON' }), 'application/json'); } call(body); });
  });
  server.on('error', e => {
    if (e.code === 'EADDRINUSE') fatal('HTTP port ' + cfg.httpPort + ' is already in use (httpPort setting, 0 disables the web UI).');
    fatal('web server: ' + e.message);
  });
  server.listen(cfg.httpPort, cfg.httpBind, ready);
}

// ------------------------------------------------------------------ run
let lastLog = null;
function printLog() {
  const L = store.S.log; let i = lastLog ? L.lastIndexOf(lastLog) : -1;
  if (lastLog && i < 0) i = Math.max(-1, L.length - 51);
  for (const e of L.slice(i + 1)) console.log(e.ts.slice(0, 19).replace('T', ' '), e.dir.padEnd(3), String(e.svc).padEnd(28), e.src, '->', e.dst, e.info || '');
  lastLog = L[L.length - 1] || lastLog;
}
// ------------------------------------------------------------------ Excel download / upload on the web page (changes the running simulator)
const liveHost = {
  api(method, cmd, body, query) { const o = run({ req: { method, params: { cmd }, query: query || {} }, res: {}, payload: body || {} }); const r = o[1][o[1].length - 1]; return { code: r.statusCode || 200, body: r.payload }; },
  snapshot() { const o = run({ topic: 'save' }); return o[2].length ? o[2][o[2].length - 1].payload : null; }
};
function xlsxHttp(req, res, send) {
  const json = (code, v) => send(code, JSON.stringify(v), 'application/json');
  if (req.method === 'GET') {
    let buf; try { buf = XL.write(SHEET.exportBook(liveHost, { src: engineSrc0 }), { title: 'BACnet simulator configuration' }); } catch (e) { return json(500, { error: 'export failed: ' + e.message }); }
    const name = 'bacnet-sim-config-' + new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13) + '.xlsx';
    res.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': 'attachment; filename="' + name + '"', 'cache-control': 'no-store' });
    return res.end(buf);
  }
  if (req.method !== 'POST') return send(405, 'method not allowed');
  if (!/^application\/json/i.test(req.headers['content-type'] || '')) return json(415, { error: 'Content-Type must be application/json' });
  const chunks = []; let size = 0, over = false;
  req.on('data', c => { size += c.length; if (size > 40e6) { over = true; req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    if (over) return;
    let b; try { b = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return json(400, { error: 'invalid JSON' }); }
    let sheets; try { sheets = XL.read(Buffer.from(String(b.file || ''), 'base64')); } catch (e) { return json(400, { error: e.message }); }
    try {
      const scratch = SHEET.createEngineHost(engineSrc0, liveHost.snapshot());   // check everything on a copy first
      const plan = SHEET.planImport(scratch, sheets), out = { ok: plan.ok, dryRun: !!b.dryRun, errors: plan.errors, warnings: plan.warnings, changes: plan.changes, report: SHEET.report(plan) };
      if (plan.ok && !b.dryRun && plan.changes.length) {
        const fail = SHEET.applyOps(liveHost, plan.ops); liveHost.snapshot();
        out.applied = plan.ops.length - fail.length; if (fail.length) { out.ok = false; out.applyErrors = fail; }
        say('Excel upload: ' + plan.changes.length + ' change(s) applied' + (fail.length ? ', ' + fail.length + ' failed: ' + fail.join('; ') : ''));
      }
      json(200, out);
    } catch (e) { json(500, { error: 'import failed: ' + e.message }); }
  });
}
function ready() {
  const S = store.S;
  console.log('');
  say('BACnet/IP virtual router + BBMD simulator ' + VERSION + ' ready');
  say('  BACnet/IP    UDP ' + cfg.bindAddress + ':' + cfg.udpPort + '   (broadcasts via ' + cfg.broadcastAddress + ')');
  say('  Virtual net  ' + S.cfg.network + ' with ' + S.devices.length + ' devices: ' + S.devices.map(d => d.inst + ' (MAC ' + d.mac + ')').join(', '));
  if (hub) {
    const st = hub.status(), c = st.certificate;
    say('  BACnet/SC    hub wss://' + (cfg.scHub.bind === '0.0.0.0' ? require('os').hostname() : cfg.scHub.bind) + ':' + st.port + '   VMAC ' + st.vmac + '   UUID ' + st.uuid + (st.verifyPeers ? '' : '   (peer certificates NOT verified)'));
    if (c) {
      say('               certificate "' + c.subject + '" from "' + c.issuer + '", valid to ' + c.validTo.slice(0, 10) + ', names: ' + c.names.join(', '));
      if (st.keyLog) console.error(stamp(), 'warning: TLS session keys are being written to ' + st.keyLog + ' - anyone with this file can decrypt the BACnet/SC traffic; turn it off when finished');
      if (c.crl && c.crl.length) say('               revocation list (CRL) at ' + c.crl.join(' , '));
      if (Date.parse(c.validTo) < Date.now() || Date.parse(c.validFrom) > Date.now()) console.error(stamp(), 'warning: the BACnet/SC hub certificate is not valid now (' + c.validFrom.slice(0, 10) + ' to ' + c.validTo.slice(0, 10) + ')');
    }
  }
  if (scNode) {
    const st = scNode.status(), c = st.certificate;
    say('  BACnet/SC    node of hub ' + st.primaryHub + (st.failoverHub ? ' (failover ' + st.failoverHub + ')' : '') + '   VMAC ' + st.vmac + '   UUID ' + st.uuid + (st.verifyHub ? '' : '   (hub certificate NOT verified)'));
    if (c) say('               certificate "' + c.subject + '" from "' + c.issuer + '", valid to ' + c.validTo.slice(0, 10));
    if (st.keyLog) console.error(stamp(), 'warning: TLS session keys are being written to ' + st.keyLog + ' - anyone with this file can decrypt the BACnet/SC traffic; turn it off when finished');
    if (c && (Date.parse(c.validTo) < Date.now() || Date.parse(c.validFrom) > Date.now())) console.error(stamp(), 'warning: the BACnet/SC node certificate is not valid now (' + c.validFrom.slice(0, 10) + ' to ' + c.validTo.slice(0, 10) + ')');
  }
  say('  Web UI       ' + (cfg.httpPort ? 'http://' + (cfg.httpBind === '0.0.0.0' ? 'localhost' : cfg.httpBind) + ':' + cfg.httpPort + '/bacnet-sim' : 'disabled'));
  say('  State file   ' + statePath);
  say('Press Ctrl+C to stop (state is saved on exit).');
  console.log('');
  if (cfg.verbose) { lastLog = store.S.log[store.S.log.length - 1]; }
  setInterval(() => { try { run({ topic: 'tick' }); if (cfg.verbose) printLog(); } catch (e) { console.error(stamp(), 'tick error:', e.message); } }, 1000);
}

let closing = false;
function shutdown(sig) {
  if (closing) return; closing = true;
  say('stopping' + (sig ? ' (' + sig + ')' : '') + ' ...');
  try { store.S.tickN = 29; store.S.dirty = true; run({ topic: 'tick' }); } catch (e) { /* best effort save */ }   // the engine saves on its 30th tick
  try { if (server) server.close(); sock.close(); if (hub) hub.stop(); if (scNode) scNode.stop(); } catch (e) { /* ignore */ }
  setTimeout(() => process.exit(0), scNode ? 400 : 100);
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) { try { process.on(s, () => shutdown(s)); } catch (e) { /* signal not available on this OS */ } }
process.on('uncaughtException', e => { console.error(stamp(), 'unexpected error:', e && e.stack || e); });
}
