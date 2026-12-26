'use strict';
// Siemens SiB-X (FS20 fire panel) import: a small synthetic file with the same structure as an FXS2002 export.
const assert = require('assert'), EDE = require('../src/ede-core.js');
let n = 0; const ok = m => { n++; console.log('ok - ' + m); };

const p = (name, ...vals) => '<EOParameter Name="' + name + '"><EOParameterTypeRef Target="#ID=\'x\'+Name=\'' + name + '\'"/>' +
  (vals.length > 1 || Array.isArray(vals[0]) ? '<EOListInstance>' + [].concat(...vals).map(v => '<Element><EOEnumInstance Name="S"><Value Value="' + v + '"/></EOEnumInstance></Element>').join('') + '</EOListInstance>'
    : '<EOStringInstance><Value Value="' + vals[0] + '"/></EOStringInstance>') + '</EOParameter>';
const eo = (id, eot, type, inst, name, params, children) => '<EngineeringObject ID="' + id + '"><StandardFeature><Description Value=""/><EOTypeRef Target="#ID=\'EOT_FI_' + eot + 'Elem\'"/></StandardFeature>' +
  (params ? '<ParameterFeature>' + params.join('') + '</ParameterFeature>' : '') +
  (children ? '<HierarchyFeature><Hierarchy><HierarchyType Value="Detection"/><Children>' + children.map(c => '<ElementRef Target="#ID=\'' + c + '\'"/>').join('') + '</Children></Hierarchy></HierarchyFeature>' : '') +
  (type !== null ? '<EOBACnetFeature><ObjectIdentifier><ObjectType Value="' + type + '"/><InstanceNumber Value="' + inst + '"/></ObjectIdentifier><ObjectName Value="' + name + '"/></EOBACnetFeature>' : '') + '</EngineeringObject>';
const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<SBTDocument xmlns="http://www.sibt.com/Industry/03.00/BuildingTechnologies/domain/" SiBXSchemaVersion="03.00.001">\n' +
  '<DocumentInfo Version="61.00.025"><LastModified Timestamp="2018-12-04T12:56:59Z" Tool="FXS2002 version 7.1.0.R2"/></DocumentInfo><Content><!-- <MetaFeature> is not needed -->' +
  '<InstanceFeature><Site ID="S"><GroupFeature><EngineeringGroup ID="FS20-Fire"><StandardFeature><Category Type="MetaDataVersion"><Value Value="61.0.25_31"/></Category></StandardFeature><ObjectContainerFeature>' +
  '<ObjectContainer ID="255/2-OC_FI_GlobalConfigElem"><ObjectFeature>' + eo('255/4855-FI_BACnetClientElem', 'BACnetClient', null, 0, '', [p('clientDeviceId', '9999'), p('customerText', 'Desigo CC &amp; client')]) + '</ObjectFeature></ObjectContainer>' +
  '<ObjectContainer ID="1/1-OC_FI_PanelFc2020Elem"><StandardFeature><MainObjectRef Target="#ID=\'1/1-FI_SVOPanelFc2020Elem\'"/></StandardFeature><ObjectFeature>' +
  eo('1/1-FI_PanelFc2020Elem', 'PanelFc2020', 22, 1, 'LZ_PANEL_1_1/1', [p('customerText', 'Demonstration Panel'), p('Alarm_Values', [16, 267]), p('Life_Safety_Alarm_Values', []), p('Fault_Values', [3, 256]), p('Accepted_Modes', [])]) +
  eo('1/334-FI_BACnetDeviceElem', 'BACnetDevice', 8, 1, 'DE_BACNET_DEVICE_1_1/334', [p('customerText', 'Own device')]) +
  eo('1/209-FI_BACnetNotificationClassElem', 'BACnetNotificationClass', 15, 3, 'NC_ZONES', [p('bacnetPriority', '3', '3', '10').replace(/EOEnumInstance Name="S"/g, 'EOIntegerInstance').replace(/<\/EOEnumInstance>/g, '</EOIntegerInstance>'), p('ackRequired', 'true', 'true', 'false').replace(/EOEnumInstance Name="S"/g, 'EOBooleanInstance').replace(/<\/EOEnumInstance>/g, '</EOBooleanInstance>'), p('customerText', 'Zones')]) +
  eo('1/352-FI_BACnetNotificationClassElem', 'BACnetNotificationClass', 15, 9, 'NC_STATIONS', [p('bacnetPriority', '3', '3', '10'), p('ackRequired', 'true', 'true', 'false'), p('customerText', 'Stations')]) +
  eo('1/1203-FI_ZoneAutomaticElem', 'ZoneAutomatic', 22, 1203, 'LZ_ZONE_1_1/1203', [p('customerText', '1/01 Lobby North'), p('Alarm_Values', [16, 1, 267]), p('Life_Safety_Alarm_Values', [2]), p('Fault_Values', []), p('Accepted_Modes', [9, 14, 8, 1, 0, 269, 2, 285, 14])]) +
  eo('1/1203-FI_SVOZoneAutomaticElem', 'SVOZoneAutomatic', 29, 1203, 'SV__ZONE_1_1/1203', null, ['1/1295-FI_SVOChannelLogSensorDaAutomaticWiredElem', '1/1203-FI_ZoneAutomaticElem']) +
  eo('1/1295-FI_ChannelLogSensorDaAutomaticWiredElem', 'ChannelLogSensorDaAutomaticWired', 21, 1295, 'LP_SENSOR_1/1295', [p('Alarm_Values', [6, 7, 16]), p('Fault_Values', [3]), p('Accepted_Modes', [1, 0, 274, 276])]) +
  eo('1/1295-FI_SVOChannelLogSensorDaAutomaticWiredElem', 'SVOChannelLogSensorDaAutomaticWired', 29, 1295, 'SV__SENSOR_1/1295', null, ['1/1295-FI_ChannelLogSensorDaAutomaticWiredElem']) +
  eo('1/322-FI_BACnetCommandPanelElem', 'BACnetCommandPanel', 19, 322, 'MV_BACNET_BLOCK_CMD_1/1_1/322', [p('customerText', 'Panel block commands'), p('Number_Of_States', '3'), p('State_text', 'NONE', 'ACK_ALL', 'RESET_ALL').replace(/EOEnumInstance Name="S"/g, 'EOStringInstance').replace(/<\/EOEnumInstance>/g, '</EOStringInstance>')]) +
  eo('1/254-FI_VerificationAlarmElem', 'VerificationAlarm', 318, 254, 'TI_AVC_1/1_1/254', [p('customerText', '')]) +
  eo('1/80-FI_SVOSubPanelRootDetectionElem', 'SVOSubPanelRootDetection', 29, 80, 'SV__ROOT_DETECTION', null, ['1/1203-FI_SVOZoneAutomaticElem']) +
  '</ObjectFeature></ObjectContainer></ObjectContainerFeature></EngineeringGroup></GroupFeature></Site></InstanceFeature></Content></SBTDocument>\n';

const warnings = [];
const r = EDE.build([{ name: 'panel.xml', text: xml }], {}, w => warnings.push(w));
const d = r.state.devices[0], g = k => d.objs.find(o => o.t + ':' + o.i === k);
assert.strictEqual(r.info.format, 'SiB-X'); assert.strictEqual(r.state.devices.length, 1);
assert.strictEqual(d.inst, 1); assert.strictEqual(d.name, 'DE_BACNET_DEVICE_1_1/334'); assert.strictEqual(d.vendorId, 7); assert.strictEqual(d.model, 'FC2020');
assert.strictEqual(d.desc, 'Demonstration Panel'); assert.strictEqual(d.fw, '61.00.025'); assert.strictEqual(d.appVer, '61.0.25_31');
assert.ok(d.noAutoTL && d.noAutoSCH && d.noAutoNP, 'no trend log, schedule or network port added');
ok('one panel -> device 1 "' + d.name + '", vendor 7, model FC2020, description from the panel');

const nc = g('NC:3'); assert.deepStrictEqual(nc.prio, [3, 3, 10]); assert.deepStrictEqual(nc.ack, [true, true, false]); assert.strictEqual(nc.desc, 'Zones');
assert.strictEqual(nc.rcpt.length, 1); assert.strictEqual(nc.rcpt[0].rcpt.inst, 9999); assert.ok(nc.rcpt[0].conf);
ok('notification classes keep priorities and ack-required; the site BACnet client (Desigo CC 9999) is their recipient');

const z = g('LSZ:1203');
assert.deepStrictEqual(z.accepted, [9, 14, 8, 1, 0, 269, 2, 285]); assert.strictEqual(z.mode, 1);
assert.deepStrictEqual(z.alarmValues, [16, 1, 267]); assert.deepStrictEqual(z.lsAlarmValues, [2]); assert.deepStrictEqual(z.evEn, [true, true, true]);
assert.strictEqual(z.ncls, 3, 'zones report to the "Zones" class'); assert.strictEqual(g('LSZ:1').ncls, 9, 'the panel reports to "Stations"');
assert.deepStrictEqual(z.members, ['LSP:1295']); assert.deepStrictEqual(g('LSP:1295').faultValues, [3]);
ok('life safety zone: accepted modes (Siemens values kept), alarm values, life safety alarm values, notification class by category, zone members from the Detection tree');

const ms = g('MSV:322'); assert.strictEqual(ms.states, 3); assert.deepStrictEqual(ms.stateText, ['NONE', 'ACK_ALL', 'RESET_ALL']);
assert.deepStrictEqual(g('SV:1203').subs, ['SV:1295', 'LSZ:1203']); assert.deepStrictEqual(g('SV:80').subs, ['SV:1203']); assert.strictEqual(g('SV:80').nodeType, 4); assert.strictEqual(g('SV:1203').nodeType, 21);
assert.ok(!d.objs.some(o => o.t === 'TL' || o.t === 'SCH'), 'no invented objects');
assert.ok(warnings.some(w => /318 \(VerificationAlarm\)/.test(w)), 'type 318 reported as skipped');
assert.ok(warnings.some(w => /device 9999 \(Desigo CC & client\)/.test(w)), 'recipient reported');
ok('multi-state texts, Structured View subordinates and node types; type 318 skipped with a warning');

assert.ok(EDE.isSibx(xml) && !EDE.isSibx('keyname,device obj.-instance,object-name\n'));
ok('SiB-X is recognised by its content, EDE csv is not');
console.log(n + ' SiB-X tests passed');
