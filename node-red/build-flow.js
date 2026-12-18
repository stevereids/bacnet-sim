// Generates bacnet-sim-flow.json (importable Node-RED flow)
// usage: node build-flow.js [udpPort=47808] [virtualNetwork=1000]
const fs = require('fs'), path = require('path');
const SRC = f => path.join(__dirname, '..', 'src', f);
const PORT = Number(process.argv[2] || 47808), NET = Number(process.argv[3] || 1000);
const strip = f => fs.readFileSync(f, 'utf8').replace(/if \(typeof module[^\n]*\n?/, '');
const code = strip(SRC('bacnet-codec.js')) + '\n' + strip(SRC('ede-core.js')) + '\n' +
  fs.readFileSync(SRC('engine.js'), 'utf8').replace('__PORT__', String(PORT)).replace('__NETWORK__', String(NET));
const html = fs.readFileSync(SRC('ui.html'), 'utf8'), importHtml = fs.readFileSync(SRC('import.html'), 'utf8'), simHtml = fs.readFileSync(SRC('sim.html'), 'utf8');
const STATE = 'bacnet-sim-state.json', TAB = 'bacsim-tab';
const N = [];
N.push({ id: TAB, type: 'tab', label: 'BACnet/IP Router Simulator', disabled: false, info: 'BACnet/IP virtual router + BBMD simulator. UI: /bacnet-sim' });
N.push({ id: 'bacsim-engine', type: 'function', z: TAB, name: 'BACnet router/BBMD engine', func: code, outputs: 3, timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [], x: 560, y: 120,
  wires: [['bacsim-out'], ['bacsim-httpres'], ['bacsim-filew']] });
N.push({ id: 'bacsim-in', type: 'udp in', z: TAB, name: 'BACnet/IP ' + PORT, iface: '', port: String(PORT), ipv: 'udp4', multicast: 'false', group: '', datatype: 'buffer', x: 140, y: 120, wires: [['bacsim-engine']] });
// udp out re-uses the udp in socket (outport = listening port) so every datagram leaves from the BACnet port
N.push({ id: 'bacsim-out', type: 'udp out', z: TAB, name: 'BACnet/IP ' + PORT, addr: '', iface: '', port: '', ipv: 'udp4', outport: String(PORT), base64: false, multicast: 'broad', x: 840, y: 120, wires: [] });
N.push({ id: 'bacsim-tick', type: 'inject', z: TAB, name: 'tick 1s', props: [{ p: 'topic', vt: 'str' }], repeat: '1', crontab: '', once: true, onceDelay: 2, topic: 'tick', x: 140, y: 200, wires: [['bacsim-engine']] });
N.push({ id: 'bacsim-boot', type: 'inject', z: TAB, name: 'load state', props: [], repeat: '', crontab: '', once: true, onceDelay: 0.5, topic: '', x: 140, y: 260, wires: [['bacsim-filer']] });
N.push({ id: 'bacsim-filer', type: 'file in', z: TAB, name: 'read state', filename: STATE, filenameType: 'str', format: 'utf8', chunk: false, sendError: true, encoding: 'none', allProps: false, x: 320, y: 260, wires: [['bacsim-ldtag']] });
N.push({ id: 'bacsim-ldtag', type: 'change', z: TAB, name: 'topic=load', rules: [{ t: 'set', p: 'topic', pt: 'msg', to: 'load', tot: 'str' }], x: 500, y: 260, wires: [['bacsim-engine']] });
N.push({ id: 'bacsim-catch', type: 'catch', z: TAB, name: 'no state file', scope: ['bacsim-filer'], uncaught: false, x: 320, y: 320, wires: [['bacsim-lddef']] });
N.push({ id: 'bacsim-lddef', type: 'change', z: TAB, name: 'topic=load-default', rules: [{ t: 'set', p: 'topic', pt: 'msg', to: 'load-default', tot: 'str' }, { t: 'set', p: 'payload', pt: 'msg', to: '', tot: 'str' }], x: 520, y: 320, wires: [['bacsim-engine']] });
N.push({ id: 'bacsim-filew', type: 'file', z: TAB, name: 'save state', filename: STATE, filenameType: 'str', appendNewline: false, createDir: true, overwriteFile: 'true', encoding: 'none', x: 840, y: 200, wires: [[]] });
N.push({ id: 'bacsim-ui-in', type: 'http in', z: TAB, name: 'GET /bacnet-sim', url: '/bacnet-sim', method: 'get', upload: false, swaggerDoc: '', x: 130, y: 400, wires: [['bacsim-ui-tpl']] });
N.push({ id: 'bacsim-ui-tpl', type: 'template', z: TAB, name: 'UI page', field: 'payload', fieldType: 'msg', format: 'html', syntax: 'plain', template: html, output: 'str', x: 340, y: 400, wires: [['bacsim-httpres']] });
N.push({ id: 'bacsim-imp-in', type: 'http in', z: TAB, name: 'GET /bacnet-sim/import', url: '/bacnet-sim/import', method: 'get', upload: false, swaggerDoc: '', x: 130, y: 430, wires: [['bacsim-imp-tpl']] });
N.push({ id: 'bacsim-imp-tpl', type: 'template', z: TAB, name: 'Import page', field: 'payload', fieldType: 'msg', format: 'html', syntax: 'plain', template: importHtml, output: 'str', x: 340, y: 430, wires: [['bacsim-httpres']] });
N.push({ id: 'bacsim-sim-in', type: 'http in', z: TAB, name: 'GET /bacnet-sim/sim', url: '/bacnet-sim/sim', method: 'get', upload: false, swaggerDoc: '', x: 130, y: 580, wires: [['bacsim-sim-tpl']] });
N.push({ id: 'bacsim-sim-tpl', type: 'template', z: TAB, name: 'Simulation page', field: 'payload', fieldType: 'msg', format: 'html', syntax: 'plain', template: simHtml, output: 'str', x: 350, y: 580, wires: [['bacsim-httpres']] });
N.push({ id: 'bacsim-api-get', type: 'http in', z: TAB, name: 'GET api', url: '/bacnet-sim/api/:cmd', method: 'get', upload: false, swaggerDoc: '', x: 130, y: 460, wires: [['bacsim-engine']] });
N.push({ id: 'bacsim-api-post', type: 'http in', z: TAB, name: 'POST api', url: '/bacnet-sim/api/:cmd', method: 'post', upload: false, swaggerDoc: '', x: 130, y: 520, wires: [['bacsim-engine']] });
N.push({ id: 'bacsim-httpres', type: 'http response', z: TAB, name: '', statusCode: '', headers: {}, x: 840, y: 460, wires: [] });
fs.writeFileSync(path.join(__dirname, 'bacnet-sim-flow.json'), JSON.stringify(N, null, 2));
console.log('wrote bacnet-sim-flow.json,', N.length, 'nodes; UDP port', PORT, '; default virtual network', NET);
