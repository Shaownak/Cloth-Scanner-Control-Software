import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Store } from './store.js';
import { credentials } from './credentials.js';
import { FirmwareManager,lanAddresses,requireLocalUSB } from './firmware.js';
import { startDiscovery } from './discovery.js';
import { BoardLink } from './link.js';
import { OFF_CODE } from '../../shared/protocol.js';
import { bodyJSON,bodyPhoto,json,staticFile } from '../../shared/http.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
export function createController({dataDir=process.env.DATA_DIR || path.join(root,'working-software/data'),inbox=process.env.INBOX_DIR || path.join(root,'working-software/vision-inbox'),deviceId=process.env.DEVICE_ID || 'table-01',captureUrl=process.env.CAPTURE_URL || 'http://127.0.0.1:8093'}={}) {
  if(!/^[a-zA-Z0-9_-]{1,40}$/.test(deviceId)) throw new Error('DEVICE_ID must contain 1–40 letters, digits, underscores or hyphens.');
  fs.mkdirSync(dataDir,{recursive:true}); fs.mkdirSync(inbox,{recursive:true});
  for(const name of ['processed','failed']) fs.mkdirSync(path.join(inbox,name),{recursive:true});
  const keys=credentials(dataDir); const store=new Store(path.join(dataDir,'controller.sqlite'),{deviceId});
  const firmware=new FirmwareManager({root,boards:store});
  const routes={'/':path.join(root,'shared/dashboard.html'),'/app.js':path.join(root,'shared/dashboard.js'),'/style.css':path.join(root,'shared/style.css'),'/responsive.css':path.join(root,'shared/responsive.css'),'/protocol.js':path.join(root,'shared/protocol.js'),'/firmware-ui.js':path.join(root,'shared/firmware-ui.js'),'/scan-window.js':path.join(root,'shared/scan-window.js'),'/mode.js':path.join(root,'working-software/public/mode.js')};
  function auth(req,roles) {
    const token=(req.headers.authorization || '').replace(/^Bearer /,'');
    const ok=roles.some(role=>{const expected=keys[`${role}_token`];return Buffer.byteLength(token)===Buffer.byteLength(expected)&&timingSafeEqual(Buffer.from(token),Buffer.from(expected));});
    if(!ok) throw Object.assign(new Error('An authorized API key is required.'),{status:401});
  }
  const same=(a,b)=>Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
  // Each board has its own key. A table without one still uses the shared device key.
  const tableKey=table=>table.token || keys.device_token;
  function deviceAuth(req,id) {
    const token=(req.headers.authorization || '').replace(/^Bearer /,''),table=typeof id==='string'&&store.table(id);
    if(table&&same(token,tableKey(table)))return 'table';
    const waiting=typeof id==='string'&&store.boardWaiting(id);
    if(waiting&&same(token,waiting.token))return 'new';
    if(!table&&[keys.device_token,...store.tables().map(tableKey)].some(key=>same(token,key)))throw Object.assign(new Error('Unknown device ID.'),{status:403});
    throw Object.assign(new Error('An authorized API key is required.'),{status:401});
  }
  // While a board is being set up, the table it belongs to (or may belong to) cannot start.
  function setupTouches(id) {
    const {board}=firmware.state,owner=board&&store.tableByChip(board.chip);
    // A board nobody has linked yet may be the one of any table without a linked board.
    return !board||firmware.target===id||(owner?owner.id===id:!store.table(id).chip);
  }
  // Lines that a USB step could disturb: a known board's own table, or any running line for a board not checked yet.
  const linesAtRisk=port=>{const {board}=firmware.state,known=board&&(!port||port===firmware.state.port);return store.tables().filter(t=>!t.paused&&(!known||setupTouches(t.id))).map(t=>t.name);};
  const captureBase=captureUrl.replace(/\/$/,'');
  async function proxyCapture(res,route,method,photo) {
    // Forwards the dashboard's capture trigger, or an uploaded photo, to the camera computer's capture service.
    try {
      const upstream=await fetch(captureBase+route,{method,headers:{...(process.env.CAPTURE_TOKEN?{Authorization:`Bearer ${process.env.CAPTURE_TOKEN}`}:{}),...(method==='POST'?{'Content-Type':photo?'image/jpeg':'application/json'}:{})},...(method==='POST'?{body:photo || '{}'}:{}),signal:AbortSignal.timeout(photo?60000:5000)});
      return json(res,upstream.status,await upstream.json());
    } catch {return json(res,502,{error:'The capture service is not reachable. Start capture-service/capture_service.py on the camera computer.'});}
  }
  async function proxyPhoto(res,name) {
    if(!/^CL-[0-9-]{1,40}_(front|back)(-[0-9]{1,3})?\.jpg$/.test(name || '')) return json(res,404,{error:'This photo is not available.'});
    let photo;
    try {
      const upstream=await fetch(`${captureBase}/photo?name=${encodeURIComponent(name)}`,{headers:process.env.CAPTURE_TOKEN?{Authorization:`Bearer ${process.env.CAPTURE_TOKEN}`}:{},signal:AbortSignal.timeout(20000)});
      if(!upstream.ok) {await upstream.body?.cancel();return json(res,404,{error:'This photo is not available.'});}
      photo=Buffer.from(await upstream.arrayBuffer());
    } catch {return json(res,502,{error:'The capture service is not reachable.'});}
    res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':photo.length,'Cache-Control':'private, max-age=3600','X-Content-Type-Options':'nosniff'});res.end(photo);
  }
  const streams=new Set();
  async function proxyStream(res) {
    // Passes live camera frames straight through; ends when either side disconnects.
    const abort=new AbortController(); streams.add(abort); res.on('close',()=>abort.abort());
    const connect=setTimeout(()=>abort.abort(),4000);
    try {
      const upstream=await fetch(captureBase+'/preview/stream',{headers:process.env.CAPTURE_TOKEN?{Authorization:`Bearer ${process.env.CAPTURE_TOKEN}`}:{},signal:abort.signal});
      clearTimeout(connect);
      if(!upstream.ok) {await upstream.body?.cancel();return json(res,502,{error:'No live camera stream available.'});}
      res.writeHead(200,{'Content-Type':'application/octet-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      await pipeline(Readable.fromWeb(upstream.body),res);
    } catch {if(res.headersSent) res.destroy(); else json(res,502,{error:'The capture service is not reachable.'});}
    finally {clearTimeout(connect);streams.delete(abort);}
  }
  const server=http.createServer(async(req,res)=>{
    try {
      const url=new URL(req.url,'http://localhost'); const route=url.pathname;
      if(route==='/api/health' && req.method==='GET') return json(res,200,{ok:true,version:'1.0.0'});
      if(route.startsWith('/api/')) {
        if(route==='/api/device/command' && req.method==='GET') {
          const id=url.searchParams.get('device_id');
          if(deviceAuth(req,id)==='new') return json(res,200,{command_id:'setup',status:'off',status_code:OFF_CODE,cloth_id:null,lease_ms:4500,reason:'setup'});
          return json(res,200,store.command(id));
        }
        if(route==='/api/device/report' && req.method==='POST') {
          const report=await bodyJSON(req);
          // A board reports only after it saved its new settings, so this also completes a setup whose cable was pulled early.
          if(deviceAuth(req,report?.device_id)==='new') store.finishBoard(true);
          return json(res,200,store.report(report));
        }
        if(route==='/api/vision/heartbeat' && req.method==='POST') {auth(req,['vision']);return json(res,200,store.visionHeartbeat(await bodyJSON(req)));}
        if(route==='/api/local-signin' && req.method==='POST') {
          // Same localhost trust as the USB installer: anyone at this computer can already read credentials.json.
          if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) throw Object.assign(new Error('Skip works only in a browser on the controller computer. Enter the operator key instead.'),{status:403});
          return json(res,200,{operator_token:keys.operator_token});
        }
        if(route==='/api/inspections' && req.method==='POST') {
          auth(req,['vision']); const result=store.ingest(await bodyJSON(req),'AI server / HTTP',req.headers['idempotency-key']); return json(res,result.duplicate?200:201,result);
        }
        auth(req,['operator']);
        const captureRoute=to=>`${to}?table=${encodeURIComponent(store.resolve(url.searchParams.get('table')).id)}`;
        if(route==='/api/capture/stream' && req.method==='GET') return await proxyStream(res);
        if(route==='/api/capture' && req.method==='POST') return await proxyCapture(res,captureRoute('/capture'),'POST');
        if(route==='/api/capture/upload' && req.method==='POST') {const target=captureRoute('/upload');return await proxyCapture(res,target,'POST',await bodyPhoto(req));}
        if(route==='/api/capture/photo' && req.method==='GET') return await proxyPhoto(res,url.searchParams.get('name'));
        if(route==='/api/capture/status' && req.method==='GET') return proxyCapture(res,'/status','GET');
        if(route==='/api/capture/cancel' && req.method==='POST') return proxyCapture(res,'/cancel','POST');
        if(route.startsWith('/api/firmware/')){
          requireLocalUSB(req);
          if(route==='/api/firmware/state'&&req.method==='GET'){
            await firmware.refreshPorts();
            return json(res,200,{...firmware.publicState(),running:linesAtRisk(),tables:store.summaries(),addresses:lanAddresses().map(ip=>`http://${ip}:${server.address().port}`)});
          }
          const step={'/api/firmware/check':'check','/api/firmware/prepare':'prepare','/api/firmware/save':'save'}[route];
          if(step&&req.method==='POST'){
            const input=await bodyJSON(req);
            // Opening the USB port can restart the board. If it might be running a line, the operator decides.
            const running=step==='check'&&input.confirm_restart===true?[]:linesAtRisk(input.port);
            if(running.length)throw Object.assign(new Error(`Pause ${running.join(' and ')} before setting up this ESP32.`),{status:409});
            return json(res,202,firmware[step](input));
          }
        }
        if(route==='/api/overview' && req.method==='GET') return json(res,200,store.overview(url.searchParams.get('table')));
        if(route==='/api/tables/rename' && req.method==='POST') {const b=await bodyJSON(req);store.rename(b.table_id,b.name);return json(res,200,{tables:store.summaries()});}
        if(route==='/api/tables/remove' && req.method==='POST') {const b=await bodyJSON(req);store.remove(b.table_id);return json(res,200,{tables:store.summaries()});}
        if(route==='/api/control' && req.method==='POST') {const b=await bodyJSON(req);if(b.action==='resume'&&firmware.busy()&&setupTouches(store.resolve(b.table_id).id))throw Object.assign(new Error('Wait for the ESP32 setup to finish before starting the line.'),{status:409});return json(res,200,store.control(b.action,b.display_ms,b.table_id,b.cloth_id));}
        if(route==='/api/export' && req.method==='GET') {
          res.setHeader('Content-Disposition','attachment; filename="cloth-inspections.json"');
          return json(res,200,store.exportAll());
        }
        return json(res,404,{error:'Unknown API route or method.'});
      }
      if(req.method!=='GET') return json(res,405,{error:'Method not allowed.'});
      return await staticFile(res,route,routes);
    } catch(e) {if(!res.headersSent) json(res,e.status || 400,{error:e.message});}
  });
  server.requestTimeout=60000; /* A 20 MB photo upload can be slow over Wi-Fi. */ server.headersTimeout=10000; server.keepAliveTimeout=5000;
  const link=new BoardLink({store,keysFor:id=>{const table=store.table(id),waiting=store.boardWaiting(id);return [...(table?[{key:tableKey(table)}]:[]),...(waiting?[{key:waiting.token,waiting:true}]:[])];}});
  let stopDiscovery=()=>{};
  server.on('listening',()=>{const {address,port}=server.address();stopDiscovery=startDiscovery({host:address==='::'?'0.0.0.0':address,port,keyFor:id=>{const table=store.table(id);return store.boardWaiting(id)?.token || (table?tableKey(table):null);},link});});
  const ticker=setInterval(()=>{store.tick();link.push();},100); ticker.unref();
  function watchInbox() {
    for(const name of fs.readdirSync(inbox).filter(x=>x.endsWith('.json')).sort()) {
      const filename=path.join(inbox,name); let content;
      try {
        const stat=fs.lstatSync(filename);
        if(!stat.isFile() || stat.isSymbolicLink()) continue;
        if(stat.size>262144) throw new Error('File must be 256 KB or smaller.');
        content=fs.readFileSync(filename,'utf8');
        const input=JSON.parse(content.replace(/^\uFEFF/,''));
        store.ingest(input,`inbox: ${name}`,'file:'+createHash('sha256').update(content).digest('hex'));
      } catch(e) {
        if(e.code==='ENOENT') continue;
        // A full queue is temporary: keep the file in the inbox for later.
        if(e.message.startsWith('Queue capacity')) continue;
        const target=path.join(inbox,'failed',`${Date.now()}-${name}`);
        try {fs.renameSync(filename,target);fs.writeFileSync(target+'.error.txt',e.message+'\n');store.event(`Rejected inbox file ${name}: ${e.message}`);} catch(moveError) {console.error('Inbox error:',moveError.message);}
        continue;
      }
      try {fs.renameSync(filename,path.join(inbox,'processed',`${Date.now()}-${name}`));} catch(e) {console.error('Cannot archive inbox file:',e.message);}
    }
  }
  const watcher=setInterval(watchInbox,1000); watcher.unref();
  return {server,store,keys,firmware,link,close:async()=>{clearInterval(ticker);clearInterval(watcher);stopDiscovery();for(const stream of streams)stream.abort();
    // Running requests may finish, but a board that lost power mid-request would keep its connection open forever.
    const giveUp=setTimeout(()=>server.closeAllConnections(),2000);await new Promise(resolve=>server.close(resolve));clearTimeout(giveUp);
    await firmware.waitForIdle();store.close();}};
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const app=createController(); const port=Number(process.env.PORT || 8090); const host=process.env.HOST || '0.0.0.0';
  app.server.listen(port,host,()=>console.log(`Cloth table controller: http://localhost:${port}\nESP32 server URL: http://YOUR_COMPUTER_LAN_IP:${port}\nTables: ${app.store.tables().map(t=>t.name).join(', ')}\nEvery line starts paused. Run npm run keys to view the three access keys.\nKeep this service on a trusted local network.`));
  const shutdown=async()=>{app.store.stopAll('Controller shutting down.');await app.close();process.exit(0);};
  process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
}
