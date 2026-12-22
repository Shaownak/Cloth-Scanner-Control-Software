import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createController} from '../working-software/src/server.js';

test('the capture routes require the operator key and proxy to the capture service',async()=>{
  let onUpstreamClose;const upstreamClosed=new Promise(resolve=>{onUpstreamClose=resolve;});
  const stub=http.createServer((req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(req.method==='POST'&&req.url==='/capture'){res.writeHead(202);res.end(JSON.stringify({accepted:true,cloth_id:'CL-TEST-001',state:'capturing'}));}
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
    const status=await (await request('/api/capture/status','operator')).json();
    assert.equal(status.state,'idle');
    assert.equal((await request('/api/capture/cancel','vision','POST')).status,401);
    assert.equal((await (await request('/api/capture/cancel','operator','POST')).json()).cancelled,true);
    assert.equal((await request('/api/capture/stream',null)).status,401);
    // The upstream never ends: frames must arrive while it is still open.
    const stream=await request('/api/capture/stream','operator');assert.equal(stream.status,200);
    const reader=stream.body.getReader();
    assert.deepEqual([...(await reader.read()).value],[0,0,0,2,7,8]);
    await reader.cancel();await upstreamClosed;
    const open=await request('/api/capture/stream','operator');assert.equal(open.status,200);
    stub.closeAllConnections();
    await new Promise(resolve=>stub.close(resolve));
    assert.equal((await request('/api/capture','operator','POST')).status,502);
  }finally{await app.close();stub.close();fs.rmSync(dir,{recursive:true,force:true});}
});
