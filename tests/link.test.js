import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createController} from '../working-software/src/server.js';
import {BoardLink,open,sign} from '../working-software/src/link.js';
import {MockBoard} from '../scripts/mock-board.js';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,ms=5000){for(const end=Date.now()+ms;Date.now()<end;await pause(10))if(check())return;assert.ok(check(),'timed out');}
async function controller(run){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cloth-link-')),app=createController({dataDir:path.join(dir,'data'),inbox:path.join(dir,'inbox')}),boards=[];
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const board=options=>{const b=new MockBoard({port:app.server.address().port,device:'table-01',token:app.keys.device_token,...options});boards.push(b);return b;};
  try{await run(app,board,app.server.address().port);}finally{for(const b of boards)try{b.close();}catch{/* Closed by the test. */}await app.close();fs.rmSync(dir,{recursive:true,force:true});}
}
const add=(app,cloth_id,status,hold_light)=>app.store.ingest({cloth_id,status,hold_light},'test');

test('a result reaches the board at once, and a held light survives a long dropout',()=>controller(async(app,board)=>{
  let silent=false;const changes=[],b=board({lose:()=>silent,onChange:x=>changes.push(x)}),{store}=app;
  await until(()=>store.online('table-01'));store.control('resume');await pause(300);
  let started=Date.now();add(app,'a',2,true);await until(()=>b.output==='defected');assert.ok(Date.now()-started<400);
  await until(()=>store.active('table-01').acknowledged_at);
  silent=true;await pause(5600);assert.equal(store.online('table-01'),false);assert.deepEqual(changes,['defected']);
  // Closed during the dropout: off as soon as there is contact again, and the next result follows.
  store.control('release',undefined,undefined,'a');add(app,'b',0);assert.equal(b.output,'defected');
  silent=false;started=Date.now();await until(()=>b.output==='good');assert.ok(Date.now()-started<600);
  // A light that is not held ends by itself even if contact is lost.
  await until(()=>store.active('table-01').acknowledged_at);silent=true;await until(()=>b.output==='off',4500);assert.deepEqual(changes,['defected','good','off']);
}));
test('with most packets lost, lights still come on quickly and never blink',()=>controller(async(app,board)=>{
  // Losses come in bursts, as measured on real Wi-Fi: about 60% each way.
  let bad=false,seed=7;const random=()=>(seed=seed*16807%2147483647)/2147483647,flip=setInterval(()=>{bad=random()<0.55;},150);
  const changes=[],b=board({lose:()=>random()<(bad?0.95:0.2),onChange:x=>changes.push(x)}),{store}=app,delays=[];
  try{
    await until(()=>store.online('table-01'),8000);store.control('resume');
    for(let i=0;i<6;i++){
      const started=Date.now();add(app,`c${i}`,2,true);await until(()=>b.output==='defected',8000);delays.push(Date.now()-started);await pause(900);
      store.control('release',undefined,undefined,`c${i}`);await until(()=>b.output==='off',8000);
    }
  }finally{clearInterval(flip);}
  assert.deepEqual(changes,Array(6).fill(['defected','off']).flat());
  assert.ok(delays.sort((x,y)=>x-y)[3]<1000,`delays ${delays}`);
}));
test('Pause and Blink reach a direct board, and a restarted controller is accepted again',()=>controller(async(app,board)=>{
  const changes=[],b=board({onChange:x=>changes.push(x)}),{store}=app;await until(()=>store.online('table-01'));
  store.control('blink');await until(()=>changes.length>=3,4000);assert.deepEqual(changes.slice(0,3),['repairable','off','repairable']);
  store.control('resume');add(app,'a',2,true);await until(()=>b.output==='defected');store.control('pause');await until(()=>b.output==='off');
  app.link.id='0123456789abcdef';app.link.number=0;app.link.peers.clear();const {last_seen}=store.state('table-01').device;
  await until(()=>store.state('table-01').device.last_seen>last_seen+300);assert.equal(b.controller,'0123456789abcdef');
}));
test('forged, altered, repeated and recorded messages change nothing',()=>{
  const key='k'.repeat(24),sent=[],reports=[],command={command_id:'1',status:'good',status_code:0,lease_ms:1000};
  const store={table:id=>id==='t',state:()=>({device:null}),command:()=>command,report:x=>reports.push(x),finishBoard:()=>reports.push('finished')};
  const link=new BoardLink({store,keysFor:id=>id==='t'?[{key}]:[]});link.send=packet=>sent.push(open(key,'controller',packet));
  const state=(n,change={})=>({d:'t',b:'0123456789abcdef',n,c:link.id,id:'1',o:'good',f:'x',...change}),from={address:'127.0.0.1',port:9},receive=(message,k=key,who='board')=>link.receive(sign(k,who,JSON.stringify(message)),from);
  // Calculated separately with Python's hmac, so a change of format is noticed.
  assert.equal(sign(key,'board','{"d":"t"}').slice(0,64),'6390d29314de9e22686096a653984e806e209acdc7e17af253fbe349cae68b1f');
  receive(state(1),'x'.repeat(24));receive(state(1),key,'controller');receive(state(1,{d:'other'}));link.receive('nonsense',from);link.receive(sign(key,'board',JSON.stringify(state(1))).replace('good','off!'),from);
  receive(state(0));receive(state(1,{b:'short'}));assert.deepEqual([sent.length,reports.length],[0,0]);
  // From an earlier run of the controller: it only learns the new ID, and gets no light.
  receive(state(5,{c:'fedcba9876543210'}));assert.equal(reports.length,0);assert.deepEqual([sent[0].a,sent[0].c,sent[0].id],[5,link.id,undefined]);
  receive(state(6));receive(state(6));receive(state(4));assert.equal(reports.length,1);assert.deepEqual([sent.length,sent[1].id,sent[1].s,sent[1].w],[2,'1',0,1]);
  receive(state(7,{t:1}));assert.equal(reports.length,1);assert.equal(sent[2].id,'setup');
});
test('a board in setup proves its new key directly, and its first normal message completes the setup',()=>controller(async(app,board)=>{
  const {device,token}=app.store.beginBoard({name:'Table 2',chip:'aabbccddeeff'});
  const trial=board({device,token,testing:true});await until(()=>trial.accepted);trial.close();assert.equal(app.store.table(device),undefined);
  board({device,token});await until(()=>app.store.online(device));assert.equal(app.store.table(device).name,'Table 2');
  const wrong=board({device,token:'wrong-key-'.repeat(4)});await pause(400);assert.equal(wrong.contact,0);
}));
