import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../working-software/src/store.js';
import {createController} from '../working-software/src/server.js';
import {parseInspections} from '../shared/protocol.js';

const temp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'cloth-tables-'));
function twoTables(){
  const dir=temp();let time=100000;const store=new Store(path.join(dir,'test.sqlite'),{now:()=>time});
  const board=store.beginBoard({name:'Table 2',chip:'aabbccddeeff'});store.finishBoard(true);
  return {store,board,one:'table-01',two:board.device,advance:ms=>time+=ms,cleanup:()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});}};
}
const answer=(store,id,command=store.command(id))=>{store.report({device_id:id,command_id:command.command_id,output:command.status});return command;};

test('each table has its own queue, Start/Pause, duration and light',()=>{
  const {store:s,one,two,advance,cleanup}=twoTables();try{
    answer(s,one);answer(s,two);
    s.ingest([{cloth_id:'a',status:0,table_id:one},{cloth_id:'b',status:2,table_id:two},{cloth_id:'c',status:1,table_id:two}],'test');
    s.control('settings',1000,two);s.control('resume',undefined,two);
    // Only table 2 was started: table 1 stays dark although it has a result waiting.
    assert.equal(answer(s,one).status,'off');const b=answer(s,two);assert.equal(b.status,'defected');
    assert.equal(s.overview(one).display_ms,3000);assert.equal(s.overview(one).queue.length,1);assert.equal(s.overview(two).queue.length,1);
    s.control('resume',undefined,one);assert.equal(answer(s,one).status,'good');
    assert.throws(()=>s.report({device_id:one,command_id:b.command_id,output:'defected'}),/Stale/);
    // Losing one board pauses neither line.
    advance(3000);answer(s,two);advance(3000);answer(s,two);s.tick();
    assert.equal(s.overview(one).device.online,false);assert.equal(s.overview(one).paused,false);assert.equal(s.overview(two).paused,false);
    assert.deepEqual(s.overview(one).history.map(x=>x.cloth_id),['a']);assert.deepEqual(s.overview(two).history.map(x=>x.cloth_id),['c','b']);
    s.control('pause',undefined,one);
    s.control('pause',undefined,two);s.ingest({cloth_id:'d',status:0,table_id:one},'test');s.ingest({cloth_id:'e',status:0,table_id:two},'test');
    s.control('clear',undefined,two);assert.equal(s.overview(two).queue.length,0);assert.equal(s.overview(one).queue.length,1);
  }finally{cleanup();}
});
test('with several tables, a result without a table is refused instead of lighting the wrong one',()=>{
  const {store:s,one,two,cleanup}=twoTables();try{
    assert.throws(()=>s.ingest([{cloth_id:'a',status:0,table_id:one},{cloth_id:'b',status:0}],'test'),e=>e.status===409&&/b: There are several tables/.test(e.message));
    assert.throws(()=>s.ingest({cloth_id:'a',status:0,table_id:'gone'},'test'),e=>e.status===409);
    assert.equal(s.exportAll().length,0);assert.throws(()=>s.control('pause'),/several tables/);
    assert.equal(s.overview().choose_table,true);assert.deepEqual(s.overview().tables.map(t=>t.name),['Table 1','Table 2']);
    assert.deepEqual(parseInspections({table_id:two,cloths:[{cloth_id:'a',status:0},{cloth_id:'b',status:0,table_id:one}]}).map(x=>x.table_id),[two,one]);
    assert.throws(()=>parseInspections({cloth_id:'a',status:0,table_id:'bad id'}),/table_id/);
  }finally{cleanup();}
});
test('names are unique, and a removed table keeps its history but loses its board',()=>{
  const {store:s,board,one,two,cleanup}=twoTables();try{
    s.rename(two,'  Cutting table ');assert.equal(s.table(two).name,'Cutting table');
    for(const bad of ['','x'.repeat(41),'TABLE 1',5])assert.throws(()=>s.rename(two,bad));s.rename(one,'table 1');
    s.ingest({cloth_id:'a',status:0,table_id:two},'test');answer(s,two);s.control('resume',undefined,two);assert.throws(()=>s.remove(two),/Pause/);
    s.control('pause',undefined,two);s.remove(two);assert.throws(()=>s.command(two),/no longer exists/);assert.throws(()=>s.report({device_id:two,command_id:'x',output:'off'}),e=>e.status===403);
    assert.deepEqual(s.exportAll().map(x=>[x.table_name,x.state]),[['Cutting table','cancelled']]);assert.throws(()=>s.remove(one),/only table/);
    // The same board can come back as a new table, with a new key and no old history.
    const again=s.beginBoard({name:'Cutting table',chip:'aabbccddeeff'});assert.notEqual(again.device,two);assert.notEqual(again.token,board.token);
    s.finishBoard(true);assert.equal(s.overview(again.device).total,0);
  }finally{cleanup();}
});
test('a failed setup changes nothing, and moving or replacing a board needs a paused line and a yes',()=>{
  const {store:s,board,one,two,cleanup}=twoTables();try{
    s.beginBoard({name:'Table 3',chip:'112233445566'});s.finishBoard(false);assert.equal(s.tables().length,2);
    s.beginBoard({tableId:two,name:'Renamed',chip:'aabbccddeeff'});s.finishBoard(false);assert.equal(s.table(two).token,board.token);assert.equal(s.table(two).name,'Table 2');
    assert.throws(()=>s.beginBoard({tableId:two,chip:'112233445566'}),/already has another ESP32/);
    s.beginBoard({tableId:two,chip:'112233445566',confirmReplace:true});s.finishBoard(true);assert.equal(s.table(two).chip,'112233445566');
    // Moving that board to table 1 leaves table 2 without a board.
    answer(s,two);s.control('resume',undefined,two);assert.throws(()=>s.beginBoard({tableId:one,chip:'112233445566'}),/running Table 2/);s.control('pause',undefined,two);
    const moved=s.beginBoard({tableId:one,chip:'112233445566'}),old=s.table(two).token;s.finishBoard(true);
    assert.equal(s.table(one).token,moved.token);assert.equal(s.table(two).chip,null);assert.notEqual(s.table(two).token,old);
  }finally{cleanup();}
});
test('Blink flashes yellow for a few seconds, also on a running line, but never delays a result',()=>{
  const {store:s,one,two,advance,cleanup}=twoTables();try{
    s.control('resume',undefined,two);answer(s,two);answer(s,one);
    // Asked while the board is out of contact: it starts once the board is back.
    s.control('blink',undefined,two);advance(20000);const seen=[];
    for(let i=0;i<8;i++){seen.push(answer(s,two).status);assert.equal(answer(s,one).status,'off');advance(1000);}
    assert.deepEqual(seen,['repairable','off','repairable','off','repairable','off','off','off']);
    s.control('blink',undefined,two);advance(61000);assert.equal(answer(s,two).status,'off');
    // A result that arrives during a blink is shown at once, and no blink can start over a result.
    s.control('blink',undefined,two);const blink=answer(s,two);assert.equal(blink.status,'repairable');s.ingest({cloth_id:'a',status:2,table_id:two},'test');
    const result=s.command(two);assert.equal(result.cloth_id,'a');answer(s,two,blink);assert.equal(s.overview(two).active.acknowledged_at,null);answer(s,two,result);
    assert.throws(()=>s.control('blink',undefined,two),/lighting/);assert.equal(s.overview(two).tables[1].busy,true);
  }finally{cleanup();}
});
test('an existing installation keeps its history, settings and board as Table 1',()=>{
  const dir=temp(),file=path.join(dir,'old.sqlite');let s;try{
    const old=new DatabaseSync(file);old.exec(`CREATE TABLE inspections (id INTEGER PRIMARY KEY AUTOINCREMENT, cloth_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', dispatched_at INTEGER, acknowledged_at INTEGER, finished_at INTEGER, display_ms INTEGER, reason TEXT);
      CREATE INDEX queue_state ON inspections(state,id);CREATE TABLE receipts (key TEXT PRIMARY KEY, ids TEXT NOT NULL, fingerprint TEXT);CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings VALUES ('paused','false'),('display_ms','5000');CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, message TEXT NOT NULL);
      INSERT INTO inspections(cloth_id,status,payload,source,created_at,state) VALUES ('old','good','{"cloth_id":"old"}','x',1,'completed'),('waiting','good','{"cloth_id":"waiting"}','x',2,'pending');`);old.close();
    s=new Store(file);const o=s.overview();assert.deepEqual([o.table,o.total,o.display_ms,o.paused,o.queue.length],[{id:'table-01',name:'Table 1'},2,5000,true,1]);assert.equal(s.table('table-01').token,null);
    s.beginBoard({name:'Table 2',chip:'aabbccddeeff'});s.finishBoard(true);s.close();s=new Store(file);
    assert.equal(s.tables().length,2);assert.equal(s.overview('table-01').total,2);
  }finally{s?.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('over HTTP every board has its own key, and a new board is accepted once it has saved',async()=>{
  const dir=temp(),app=createController({dataDir:path.join(dir,'data'),inbox:path.join(dir,'inbox')});await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const call=async(route,key,body)=>{const r=await fetch(`http://127.0.0.1:${app.server.address().port}${route}`,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return [r.status,await r.json()];};
  try{
    const {store,keys}=app,board=store.beginBoard({name:'Table 2',chip:'aabbccddeeff'}),ask=`/api/device/command?device_id=${board.device}`,off={device_id:board.device,command_id:'setup',output:'off'};
    // While it is tested the board gets only "off", and the table does not exist yet.
    assert.deepEqual([(await call(ask,board.token))[1].status,store.tables().length],['off',1]);assert.equal((await call(ask,'wrong'))[0],401);
    assert.equal((await call('/api/device/report',board.token,off))[0],200);assert.equal(store.tables().length,2);
    // One board's key opens neither the other table nor the dashboard.
    assert.equal((await call('/api/device/command?device_id=table-01',board.token))[0],401);assert.equal((await call(ask,keys.device_token))[0],401);
    assert.equal((await call('/api/overview',board.token))[0],401);assert.equal((await call('/api/device/command?device_id=table-01',keys.device_token))[0],200);
    const [,seen]=await call('/api/overview',keys.operator_token);assert.equal(seen.choose_table,true);assert.ok(!JSON.stringify(seen).includes(board.token));
    assert.ok(!JSON.stringify((await call(`/api/overview?table=${board.device}`,keys.operator_token))[1]).includes(board.token));
    assert.equal((await call('/api/inspections',keys.vision_token,{cloth_id:'a',status:0}))[0],409);assert.equal((await call('/api/inspections',keys.vision_token,{cloth_id:'a',status:0,table_id:board.device}))[0],201);
    for(const route of ['rename','remove'])assert.equal((await call('/api/tables/'+route,keys.vision_token,{table_id:board.device,name:'x'}))[0],401);
    assert.equal((await call('/api/tables/rename',keys.operator_token,{table_id:board.device,name:'Table 1'}))[0],409);
    assert.equal((await call('/api/tables/remove',keys.operator_token,{table_id:board.device}))[0],200);assert.equal((await call(ask,board.token))[0],401);
  }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('a captured cloth keeps its light on until its result is closed',()=>{
  const {store:s,one,two,advance,cleanup}=twoTables();try{
    const add=(cloth_id,hold_light=true)=>s.ingest({cloth_id,status:2,table_id:one,hold_light},'test'),state=id=>s.overview(one).history.find(x=>x.cloth_id===id).state,close=id=>s.control('release',undefined,one,id);
    answer(s,one);s.control('resume',undefined,one);add('a');add('b');add('c',false);
    // On for as long as it takes, also through a lost connection; closing another table's or an unknown result changes nothing.
    for(let i=0;i<5;i++){assert.equal(answer(s,one).cloth_id,'a');advance(20000);}s.control('release',undefined,two,'a');close('other');assert.equal(state('a'),'active');
    close('a');assert.equal(state('a'),'completed');assert.equal(answer(s,one).cloth_id,'b');close('a');assert.equal(state('b'),'active');
    // Without a cloth ID the light that is on goes off. A result that is not held keeps its normal time.
    s.control('release',undefined,one);assert.equal(answer(s,one).cloth_id,'c');advance(3000);assert.equal(answer(s,one).status,'off');assert.equal(state('c'),'completed');
    // Closed before its light was on, or before it even arrived: shown for the normal time instead of forever.
    s.control('pause',undefined,one);add('d');close('d');close('e');add('e');s.control('resume',undefined,one);
    for(const id of ['d','e']){assert.equal(answer(s,one).cloth_id,id);advance(3000);s.tick();assert.equal(state(id),'completed');}
  }finally{cleanup();}
});
