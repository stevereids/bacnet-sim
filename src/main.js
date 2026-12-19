'use strict';
// ============================================================================
// BACnet/IP virtual-router + BBMD simulator - standalone runner (no Node-RED)
// Hosts the same engine as the Node-RED flow: one UDP socket, a small HTTP
// server for the web UI / admin API, a state file and a 1-second tick.
// Zero npm dependencies - only Node built-ins - so it bundles into one .exe.
// ============================================================================
const fs = require('fs'), path = require('path'), http = require('http'), dgram = require('dgram');
const VERSION = '1.1.5';
let isSea = false; try { isSea = require('node:sea').isSea(); } catch (e) { /* older Node or not a single-executable app */ }

// Assets are embedded by build.js (__ASSETS__); when run from source they are read from this folder.
const A = typeof __ASSETS__ !== 'undefined' ? __ASSETS__ : (() => {
  const rd = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
  return { codec: rd('bacnet-codec.js'), ede: rd('ede-core.js'), engine: rd('engine.js'), ui: rd('ui.html'), importPage: rd('import.html'), simPage: rd('sim.html') };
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
  verbose: false                      // print every protocol log entry to the console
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
  --version, --help
`;
const VALUE_FLAGS = ['config', 'udp-port', 'bind', 'broadcast', 'network', 'http-port', 'http-bind', 'state', 'allow-host'];
function parseArgs(argv) {                                      // tolerant: ignores anything that is not a --flag (the exe path may appear in argv)
  const o = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]; if (!a.startsWith('--')) continue;
    const eq = a.indexOf('='), k = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (VALUE_FLAGS.includes(k)) { o[k] = eq < 0 ? argv[++i] : a.slice(eq + 1); if (o[k] === undefined) fatal('missing value for --' + k); }
    else if (['verbose', 'help', 'version'].includes(k)) o[k] = true;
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

const cfgPath = rel(args.config || 'bacnet-sim.json');
const cfg = Object.assign({}, DEFAULTS);
if (fs.existsSync(cfgPath)) {
  let j; try { j = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) { fatal('cannot read ' + cfgPath + ': ' + e.message); }
  for (const k of Object.keys(DEFAULTS)) if (j[k] !== undefined) cfg[k] = j[k];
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
const forceNetwork = args.network !== undefined;
if (forceNetwork) cfg.network = Number(args.network);
const isPort = (n, lo) => Number.isInteger(n) && n >= lo && n <= 65535;
if (!isPort(cfg.udpPort, 1)) fatal('udpPort must be 1-65535');
if (!isPort(cfg.httpPort, 0)) fatal('httpPort must be 0-65535');
if (!Number.isInteger(Number(cfg.network)) || cfg.network < 1 || cfg.network > 65534) fatal('network must be 1-65534');
const statePath = rel(cfg.stateFile);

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
  if (sock) for (const m of out[0]) {                                              // out 1: UDP datagrams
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
  startHttp();
});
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
    const m = p.match(/^\/bacnet-sim\/api\/([A-Za-z0-9-]+)$/);
    if (!m) return send(404, 'not found');
    const call = payload => { try { run({ req: { method: req.method, params: { cmd: m[1] }, query: Object.fromEntries(u.searchParams) }, res: {}, payload, _http: res }); } catch (e) { send(500, JSON.stringify({ error: e.message }), 'application/json'); } };
    if (req.method === 'GET') return call(undefined);
    if (req.method !== 'POST') return send(405, 'method not allowed');
    // JSON content-type required: forces a CORS preflight, so other websites in the browser cannot change the simulator
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return send(415, JSON.stringify({ error: 'Content-Type must be application/json' }), 'application/json');
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > 5e6) { req.destroy(); } else chunks.push(c); });
    req.on('end', () => { let body = {}; try { const t = Buffer.concat(chunks).toString('utf8'); body = t ? JSON.parse(t) : {}; } catch (e) { return send(400, JSON.stringify({ error: 'invalid JSON' }), 'application/json'); } call(body); });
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
function ready() {
  const S = store.S;
  console.log('');
  say('BACnet/IP virtual router + BBMD simulator ' + VERSION + ' ready');
  say('  BACnet/IP    UDP ' + cfg.bindAddress + ':' + cfg.udpPort + '   (broadcasts via ' + cfg.broadcastAddress + ')');
  say('  Virtual net  ' + S.cfg.network + ' with ' + S.devices.length + ' devices: ' + S.devices.map(d => d.inst + ' (MAC ' + d.mac + ')').join(', '));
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
  try { if (server) server.close(); sock.close(); } catch (e) { /* ignore */ }
  setTimeout(() => process.exit(0), 100);
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) { try { process.on(s, () => shutdown(s)); } catch (e) { /* signal not available on this OS */ } }
process.on('uncaughtException', e => { console.error(stamp(), 'unexpected error:', e && e.stack || e); });
