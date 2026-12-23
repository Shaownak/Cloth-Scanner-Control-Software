import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createController} from '../working-software/src/server.js';

test('the capture routes require the operator key and proxy to the capture service',async()=>{
  let onUpstreamClose;const upstreamClosed=new Promise(resolve=>{onUpstreamClose=resolve;});
  const tables=[];
  const stub=http.createServer((req,res)=>{
    // The photo routes carry the table; only the path matters below.
    const asked=new URL(req.url,'http://stub');if(asked.searchParams.has('table'))tables.push(asked.searchParams.get('table'));req.url=asked.pathname;
    res.setHeader('Content-Type','application/json');
    if(req.method==='POST'&&req.url==='/capture'){res.writeHead(202);res.end(JSON.stringify({accepted:true,cloth_id:'CL-TEST-001',state:'capturing'}));}
    else if(req.method==='POST'&&req.url==='/upload'){const parts=[];req.on('data',x=>parts.push(x));req.on('end',()=>{res.writeHead(202);res.end(JSON.stringify({accepted:true,type:req.headers['content-type'],bytes:[...Buffer.concat(parts).subarray(0,4)],size:Buffer.concat(parts).length}));});}
    else if(req.method==='GET'&&req.url==='/photo'){res.writeHead(200,{'Content-Type':'image/jpeg'});res.end(Buffer.from([0xff,0xd8,0xff,1]));}
    else if(req.method==='GET'&&req.url==='/status'){res.writeHead(200);res.end(JSON.stringify({state:'idle',camera:'mock'}));}
    else if(req.method==='POST'&&req.url==='/cancel'){res.writeHead(200);res.end(JSON.stringify({cancelled:true,cloth_id:'CL-TEST-001'}));}
    else if(req.method==='GET'&&req.url==='/preview/stream'){res.on('close',onUpstreamClose);res.writeHead(200);res.write(Buffer.from([0,0,0,2,7,8]));}
    else{res.writeHead(404);res.end('{}');}
  });
  await new Promise(resolve=>stub.listen(0,'127.0.0.1',resolve));
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cloth-capture-'));
  const app=createController({dataDir:path.join(dir,'data'),inbox:path.join(dir,'inbox'),captureUrl:`http://127.0.0.1:${stub.address().port}`});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${app.server.address().port}`;
  const request=(route,role,method='GET')=>fetch(base+route,{method,headers:role?{Authorization:`Bearer ${app.keys[role+'_token']}`}:{}});
  try{
    assert.equal((await request('/api/capture',null,'POST')).status,401);
    assert.equal((await request('/api/capture','vision','POST')).status,401);
    assert.equal((await request('/api/capture/status','device')).status,401);
    const started=await (await request('/api/capture','operator','POST')).json();
    assert.equal(started.cloth_id,'CL-TEST-001');
    const upload=(role,body,type='image/jpeg')=>fetch(base+'/api/capture/upload',{method:'POST',body,headers:{'Content-Type':type,...(role?{Authorization:`Bearer ${app.keys[role+'_token']}`}:{})}});
    const photo=Buffer.alloc(3*1024*1024,1);photo.set([0xff,0xd8,0xff,0xe0]);
    assert.equal((await upload(null,Buffer.from('x'))).status,401);
    assert.equal((await upload('vision',Buffer.from('x'))).status,401);
    assert.equal((await upload('operator',Buffer.from('x'),'image/png')).status,415);
    const uploaded=await upload('operator',photo);assert.equal(uploaded.status,202);
    assert.deepEqual(await uploaded.json(),{accepted:true,type:'image/jpeg',bytes:[0xff,0xd8,0xff,0xe0],size:photo.length});
    const status=await (await request('/api/capture/status','operator')).json();
    assert.equal(status.state,'idle');
    assert.deepEqual(tables,['table-01','table-01']);
    // With a second table, a photo must say which table it is for.
    app.store.beginBoard({name:'Table 2',chip:'aabbccddeeff'});app.store.finishBoard(true);
    assert.equal((await request('/api/capture','operator','POST')).status,409);assert.equal((await upload('operator',photo)).status,409);
    assert.equal((await request('/api/capture?table=gone','operator','POST')).status,404);
    assert.equal((await request('/api/capture?table=esp-aabbccddeeff','operator','POST')).status,202);assert.equal(tables.at(-1),'esp-aabbccddeeff');
    assert.equal((await request('/api/capture/cancel','vision','POST')).status,401);
    assert.equal((await (await request('/api/capture/cancel','operator','POST')).json()).cancelled,true);
    assert.equal((await request('/api/capture/stream',null)).status,401);
    const photoOf=(name,role='operator')=>request('/api/capture/photo?name='+encodeURIComponent(name),role);
    assert.equal((await photoOf('CL-20261223-1_front.jpg','vision')).status,401);assert.equal((await photoOf('../data/credentials.json')).status,404);
    const shown=await photoOf('CL-20261223-1_back-2.jpg');assert.equal(shown.headers.get('content-type'),'image/jpeg');assert.deepEqual([...new Uint8Array(await shown.arrayBuffer())],[0xff,0xd8,0xff,1]);
    // The upstream never ends: frames must arrive while it is still open.
    const stream=await request('/api/capture/stream','operator');assert.equal(stream.status,200);
    const reader=stream.body.getReader();
    assert.deepEqual([...(await reader.read()).value],[0,0,0,2,7,8]);
    await reader.cancel();await upstreamClosed;
    const open=await request('/api/capture/stream','operator');assert.equal(open.status,200);
    stub.closeAllConnections();
    await new Promise(resolve=>stub.close(resolve));
    assert.equal((await request('/api/capture?table=table-01','operator','POST')).status,502);
  }finally{await app.close();stub.close();fs.rmSync(dir,{recursive:true,force:true});}
});
