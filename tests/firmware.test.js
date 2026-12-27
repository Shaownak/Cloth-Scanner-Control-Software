import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {FirmwareManager,requireLocalUSB} from '../working-software/src/firmware.js';
import {answerSearch} from '../working-software/src/discovery.js';
import {normalizeESPConfig} from '../shared/esp-config.js';
import {createController} from '../working-software/src/server.js';

const root=fileURLToPath(new URL('../',import.meta.url));
const token='test-device-key-'.repeat(3),port='/dev/cu.usbserial-1';
const settings={ssid:'Factory network',password:'example-secret-123',server:'http://192.168.1.10:8090',redPin:25,greenPin:26,yellowPin:27,polarity:'true'};
const release=JSON.parse(fs.readFileSync(path.join(root,'esp-code/release/release.json'),'utf8'));
const hash=file=>createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex');
const hello=(change={})=>({evt:'hello',app:'cloth-table',firmware:release.version,chip:'aabbccddeeff',configured:false,ssid:'',red:25,green:26,yellow:27,active_low:true,...change});
const networks={evt:'networks',list:[{ssid:'Factory network',rssi:-50,locked:true}]};

// Stands in for the Python helper and esptool. `board` holds what the next check and save answer.
function fakeTools(board){
  const calls=[];
  return {calls,runner:async(executable,args,{input,onLine}={})=>{
    calls.push({args,input});
    if(args.includes('esptool')){for(const line of board.flash || [])onLine(line);return {code:board.flashCodes?.shift() ?? 0,output:board.flashOutput || ''};}
    const action=args.at(-1),answers=action==='ports'?[{ports:(board.ports || [port]).map(x=>({port:x,description:'USB Serial'}))}]:board[action];
    for(const answer of answers)onLine(JSON.stringify(answer));
    await board.wait;return {code:0,output:''};
  }};
}
async function managerFor(board){
  const tools=fakeTools(board),finished=[],boards={beginBoard:({name})=>({device:'table-01',token,name:name || 'Table 1'}),finishBoard:worked=>finished.push(worked)},manager=new FirmwareManager({root,boards,pythonPath:'python',runner:tools.runner});
  await manager.refreshPorts();return {manager,finished,calls:tools.calls};
}
test('the ready-made firmware matches the source, and both source copies are the same',()=>{
  assert.equal(hash('esp-code/src/main.cpp'),release.source_sha256,'Run npm run firmware after changing main.cpp.');
  assert.equal(hash('arduino_ide/main.cpp'),release.source_sha256);
  for(const {file,sha256} of release.files)assert.equal(hash('esp-code/release/'+file),sha256);
  // 0x9000 holds the saved Wi-Fi. Installing an update must never write there.
  for(const {file,offset} of release.files){const start=Number(offset),end=start+fs.statSync(path.join(root,'esp-code/release',file)).size;assert.ok(end<=0x9000||start>=0xe000,file);}
});
test('setup input rejects wrong pins, addresses and Wi-Fi details',()=>{
  assert.deepEqual(normalizeESPConfig(settings),{ssid:'Factory network',password:'example-secret-123',server:'http://192.168.1.10:8090',red:25,green:26,yellow:27,active_low:true});
  assert.equal(normalizeESPConfig({...settings,password:'',polarity:'false'}).active_low,false);
  for(const change of [{server:'http://localhost:8090'},{redPin:6},{redPin:26},{ssid:'a'.repeat(33)},{ssid:''},{redPin:'25;command'},{password:'short'}])assert.throws(()=>normalizeESPConfig({...settings,...change}));
  assert.throws(()=>requireLocalUSB({socket:{remoteAddress:'192.168.1.5'}}),/plugged into/);requireLocalUSB({socket:{remoteAddress:'::ffff:127.0.0.1'}});
});
test('a new board is prepared, checked and connected, and its secrets only travel on stdin',async()=>{
  const board={check:[{evt:'error',error:'other_software'}],flash:['Writing at 0x1000 [==] 50.0% 1/2 bytes...'],save:[{evt:'stage',stage:'joining'},{evt:'stage',stage:'reaching'},{evt:'result',ok:true,ip:'192.168.1.9'}]};
  const {manager,calls,finished}=await managerFor(board);
  manager.check({port});assert.throws(()=>manager.check({port}),/busy/);await manager.waitForIdle();assert.equal(manager.publicState().step,'needs_software');
  assert.throws(()=>manager.prepare({port}),/Confirm/);assert.throws(()=>manager.save({port,...settings}),/Check the board/);
  board.check=[hello(),networks];manager.prepare({port,confirm_replace:true});await manager.waitForIdle();
  let state=manager.publicState();assert.equal(state.step,'ready');assert.deepEqual(state.networks,networks.list);
  const flash=calls.find(x=>x.args.includes('esptool')).args;assert.ok(flash.includes('0x10000')&&!flash.includes('0x9000')&&!flash.includes('erase-flash'));
  manager.save({port,...settings});await manager.waitForIdle();state=manager.publicState();
  assert.equal(state.step,'connected');assert.equal(state.board.ssid,'Factory network');assert.match(state.message,/Table 1 is connected/);assert.deepEqual(finished,[true]);
  const sent=calls.at(-1);assert.deepEqual([sent.input.token,sent.input.device,sent.input.password],[token,'table-01',settings.password]);
  assert.ok(!JSON.stringify(calls.map(x=>x.args)).includes(settings.password));assert.ok(!JSON.stringify(state).includes(token)&&!JSON.stringify(state).includes(settings.password));
});
test('each failure explains itself and leaves the form ready for another try',async()=>{
  const board={check:[hello({configured:true,ssid:'Old'}),networks]};const {manager}=await managerFor(board);
  manager.check({port});await manager.waitForIdle();
  for(const [error,text] of [['wifi_not_found',/Can’t find the Wi-Fi “Factory network”.*2\.4 GHz/],['wifi_password',/did not accept this password/],['controller_unreachable',/can’t reach this computer/],['no_such_code',/does not answer/]]){
    board.save=[{evt:'result',ok:false,error,kept_previous:true}];manager.save({port,...settings});await manager.waitForIdle();
    const state=manager.publicState();assert.equal(state.step,'ready');assert.equal(state.error,true);assert.match(state.message,text);assert.match(state.message,/kept its previous Wi-Fi/);
  }
  board.save=[{evt:'error',error:'port_lost'}];manager.save({port,...settings});await manager.waitForIdle();assert.match(manager.publicState().message,/unplugged/);
});
test('an older board asks for an update, a busy port is explained, and unplugging starts over',async()=>{
  const board={check:[hello({firmware:'1.9.0',configured:true}),networks]};const {manager,calls}=await managerFor(board);
  manager.check({port});await manager.waitForIdle();assert.equal(manager.publicState().step,'needs_software');assert.match(manager.publicState().message,/keeps its Wi-Fi/);
  Object.assign(board,{flashCodes:[1,1],flashOutput:'Could not exclusively lock port'});manager.prepare({port,confirm_replace:true});await manager.waitForIdle();
  assert.match(manager.publicState().message,/Another program/);assert.equal(calls.filter(x=>x.args.includes('esptool')).length,2);
  board.check=[{evt:'error',error:'port_busy'}];manager.check({port});await manager.waitForIdle();assert.equal(manager.publicState().step,'failed');
  board.ports=[];manager.portsAt=0;await manager.refreshPorts();assert.equal(manager.publicState().step,'idle');assert.throws(()=>manager.check({port}),/no longer connected/);
});
test('the USB routes need the operator, a paused line, and block starting it meanwhile',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cloth-usb-api-'));let finish;
  const app=createController({dataDir:path.join(dir,'data'),inbox:path.join(dir,'inbox')});
  app.firmware.python='python';app.firmware.runner=fakeTools({check:[hello(),networks],wait:null}).runner;
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const request=(route,role='operator',body)=>fetch(`http://127.0.0.1:${app.server.address().port}${route}`,{method:body===undefined?'GET':'POST',headers:{...(role?{Authorization:`Bearer ${app.keys[role+'_token']}`}:{}),'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
  try{
    for(const role of [null,'device','vision'])assert.equal((await request('/api/firmware/state',role)).status,401);
    assert.equal((await request('/api/firmware/save','vision',{})).status,401);
    const state=await (await request('/api/firmware/state')).json();assert.equal(state.ports[0].port,port);assert.deepEqual(state.running,[]);assert.ok(!JSON.stringify(state).includes(app.keys.device_token));
    const command=app.store.command();app.store.report({device_id:'table-01',command_id:command.command_id,output:'off'});app.store.control('resume');
    assert.equal((await request('/api/firmware/check','operator',{port})).status,409);app.store.control('pause');
    app.firmware.runner=fakeTools({check:[hello(),networks],wait:new Promise(resolve=>{finish=resolve;})}).runner;
    assert.equal((await request('/api/firmware/check','operator',{port})).status,202);
    assert.equal((await request('/api/control','operator',{action:'resume'})).status,409);
    finish();await app.firmware.waitForIdle();assert.equal(app.firmware.publicState().step,'ready');
  }finally{finish?.();await app.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('a board finds the controller again, and only a signed answer counts',async()=>{
  const nonce='0123456789abcdef'.repeat(2),ask=JSON.stringify({find:'cloth-controller',device:'table-01',nonce}),keyFor=device=>device==='table-01'?token:null;
  // Calculated separately with Python's hmac, so a change of format is noticed.
  assert.deepEqual(JSON.parse(answerSearch(ask,{port:8090,keyFor})),{port:8090,proof:'37c676b5324225fb71572450015fa75aa7ea85777368cce55426cd1617643e2d'});
  for(const bad of ['','{}',ask.replace('table-01','other'),ask.replace(nonce,'short')])assert.equal(answerSearch(bad,{port:8090,keyFor}),null);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cloth-find-')),app=createController({dataDir:path.join(dir,'data'),inbox:path.join(dir,'inbox')}),socket=dgram.createSocket('udp4');
  try{
    await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
    const answered=new Promise(resolve=>socket.once('message',data=>resolve(JSON.parse(data))));socket.send(ask,app.server.address().port,'127.0.0.1');
    assert.equal((await answered).port,app.server.address().port);
  }finally{socket.close();await app.close();fs.rmSync(dir,{recursive:true,force:true});}
});
