import { MODE } from '/mode.js';
import { CLASSIFICATIONS, parseJSON } from '/protocol.js';
import {initFirmwareUI} from '/firmware-ui.js';
import {initScanWindow} from '/scan-window.js';
const live=MODE==='live';
const $=id=>document.getElementById(id);
let token=live ? sessionStorage.getItem('selvedge-operator') || '' : '';
let snapshot=null, view='overview', importName='Pasted JSON', busy=false, timer=null, toastTimer, firmwareUI=null, captureUI=null;
// This browser's table. Everything it captures, uploads or controls belongs to this table only.
let tableId=live ? localStorage.getItem('selvedge-table') || '' : '';
const forTable=route=>tableId?`${route}?table=${encodeURIComponent(tableId)}`:route;
const sim={paused:true,display_ms:3000,counts:{good:0,defected:0,repairable:0},total:0,history:[],queue:[],events:[],active:null,device:{online:true,output:'off',device_id:'virtual-esp32'},nextId:1};
function event(message){sim.events.unshift({at:Date.now(),message});sim.events=sim.events.slice(0,30);}
function notify(message,error=false){
  // Anything outside an open dialog is hidden behind it, so the message moves into the dialog.
  ([...document.querySelectorAll('dialog[open]')].at(-1) || document.body).append($('toast'));$('toast').textContent=message;$('toast').classList.remove('hidden');$('toast').classList.toggle('error',error);clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').classList.add('hidden'),4500);}
function banner(message,error=false){$('banner').textContent=message;$('banner').classList.toggle('hidden',!message);$('banner').classList.toggle('error',error);}
async function api(route,options={}){
  const response=await fetch(route,{...options,headers:{Authorization:`Bearer ${token}`,...(options.body?{'Content-Type':'application/json'}:{}),...options.headers},signal:options.signal || AbortSignal.timeout(4500)});
  const data=await response.json();
  if(!response.ok){const e=new Error(data.error || 'Request failed.');e.status=response.status;throw e;}return data;
}
function stamp(at){return at?new Date(at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'}):'—';}
function simSnapshot(){return {...sim,states:{pending:sim.queue.length,completed:sim.history.filter(x=>x.state==='completed').length},device:{...sim.device,online:true},server_time:Date.now()};}
function drawOutput(output){
  for(const color of ['red','yellow','green']) $(color+'Lamp').classList.toggle('lit',CLASSIFICATIONS[output]?.color===color);
  for(const status of ['defected','repairable','good']) $(CLASSIFICATIONS[status].color+'Label').classList.toggle('active',status===output);
  const info=CLASSIFICATIONS[output];
  $('signalName').textContent=info?.label || 'Standby';
  $('signalDescription').textContent=info?.description || 'All lights are off. Awaiting inspection.';
  $('signalName').parentElement.className='signal-readout '+(output || 'off');
  $('outputCode').textContent=info?`CODE ${info.code}`:'CODE —';
  $('towerDot').classList.toggle('on',!!info);
}
function createCell(text){const cell=document.createElement('td');cell.textContent=text;return cell;}
function rows(target,items){
  const body=$(target);body.replaceChildren();
  if(!items.length){const tr=document.createElement('tr');const td=createCell(live?'Waiting for the AI server to send the first cloth result.':'No inspections yet. Upload JSON to get started.');td.colSpan=5;td.className='empty-row';tr.append(td);body.append(tr);return;}
  for(const item of items){const tr=document.createElement('tr');tr.dataset.id=String(item.id);tr.tabIndex=0;tr.title='View inspection details';
    tr.append(createCell(item.cloth_id));
    const statusCell=document.createElement('td'),chip=document.createElement('span');chip.className=`status-chip ${item.status}`;chip.textContent=CLASSIFICATIONS[item.status].label;statusCell.append(chip);tr.append(statusCell);
    tr.append(createCell(`${CLASSIFICATIONS[item.status].color} · ${CLASSIFICATIONS[item.status].code}`));
    const progress=item.state==='active' ? item.acknowledged_at ? (live?'ESP reported output':'Displaying') : 'Awaiting ESP' : ({pending:'Queued',completed:'Completed',interrupted:'Interrupted',cancelled:'Cancelled'}[item.state] || item.state);
    tr.append(createCell(progress),createCell(stamp(item.created_at)));body.append(tr);
  }
}
function render(){
  snapshot=live ? snapshot : simSnapshot();if(!snapshot)return;
  const s=snapshot,device=s.device,online=device.online;
  $('totalCount').textContent=s.total;for(const status of ['good','defected','repairable']) $(status+'Count').textContent=s.counts[status] || 0;
  $('queueCount').textContent=`${s.states.pending || 0} queued`;
  $('runButton').textContent=live?'▶ Start line':'▶ Start playback';
  $('runButton').disabled=!s.paused || (!live&&!s.queue.length);
  $('pauseButton').disabled=s.paused; $('clearButton').disabled=!s.paused || !s.queue.length;
  if(document.activeElement!==$('duration'))$('duration').value=String(s.display_ms);
  $('deviceBadge').textContent=live?(online?'● ESP32 connected':'○ ESP32 offline'):'No hardware needed';
  $('deviceBadge').className=`connection ${live?(online?'online':'offline'):''}`;
  const output=online?device.output:'off'; drawOutput(output);
  if(live&&!online){$('signalName').textContent='No connection';$('signalDescription').textContent='Output state unconfirmed. ESP32 timeout turns lights off.';}
  $('tableScene').classList.toggle('running',!!s.active&&!s.paused);
  $('tableStatus').textContent=s.paused?'Paused':s.active?'Inspecting':'Ready';
  $('tableStatus').classList.toggle('active',!s.paused&&!!s.active);
  const last=s.active || s.history[0];
  $('sceneCloth').textContent=last?last.cloth_id:'Waiting for a cloth result';
  $('sceneStatus').textContent=s.active?`CODE ${CLASSIFICATIONS[s.active.status].code} / ${s.active.status.toUpperCase()}`:live?'LISTENING FOR AI':'READY FOR JSON';
  // This marker illustrates the category, not a measured defect coordinate.
  $('defectMarker').classList.toggle('hidden',!s.active || s.active.status!=='defected');
  $('inputStep').textContent=s.total?`${s.total} results received`:live?'Listening to AI server':'Upload a result';
  $('processStep').textContent=s.active?s.active.acknowledged_at?'Output reported':'Command sent':s.paused?'Line paused':'Waiting for input';
  $('outputStep').textContent=CLASSIFICATIONS[output]?`${CLASSIFICATIONS[output].color} signal active`:online?'All outputs off':'State unconfirmed';
  rows('recentRows',s.history.slice(0,5));
  const filter=$('historyFilter').value;rows('historyRows',s.history.filter(x=>filter==='all'||x.status===filter));
  $('eventList').replaceChildren();for(const entry of s.events){const row=document.createElement('div');row.className='event-row';const time=document.createElement('time');time.textContent=stamp(entry.at);const text=document.createElement('span');text.textContent=entry.message;row.append(time,text);$('eventList').append(row);}
  $('setupDevice').textContent=live?s.table.name:device.device_id;
  $('setupConnection').textContent=live?(online?'Connected · reporting GPIO output state':'Offline · waiting for ESP32 reports'):'Simulation · no physical device';
  $('firmwareVersion').textContent=live?device.firmware || 'Not reported':'Virtual controller';
  $('rssi').textContent=device.rssi!==undefined&&device.rssi!==null?`${device.rssi} dBm`:'—';
  $('lastSeen').textContent=stamp(device.last_seen);$('serverAddress').textContent=live?location.origin:'Simulation only';
  if(live){const v=s.vision || {};$('visionState').textContent=v.heartbeat_online===true?'AI sender connected':v.heartbeat_online===false?'Heartbeat overdue':v.last_seen&&s.server_time-v.last_seen<15000?'Receiving results':'Waiting for AI';$('visionState').classList.toggle('active',v.heartbeat_online===true);$('visionCloth').textContent=v.last_cloth_id || '—';$('visionTime').textContent=stamp(v.last_result_at);$('visionPending').textContent=`${s.states.pending || 0} cloths`;$('visionHint').textContent=v.oldest_pending_ms>10000?`Oldest waiting cloth: ${Math.floor(v.oldest_pending_ms/1000)} seconds. Check line state and signal duration.`:'Every result is received automatically and displayed in order.';}
  if(live){drawTables();captureUI?.update(s);const held=!!s.active?.hold;$('releaseButton').classList.toggle('hidden',!held);if(held)$('releaseButton').textContent=`Turn ${CLASSIFICATIONS[s.active.status].color} light off · ${s.active.cloth_id}`;}
  if(live){
    const n=(s.states.pending || 0)+(s.active&&!s.active.acknowledged_at?1:0),results=`${n} result${n===1?' is':'s are'} waiting`;
    if(s.paused)banner(`The line is paused.${n?` ${results}, and no light comes on until you select Start line.`:' Select Start line when the table is ready.'}`,n>0);
    else banner(online?'':`ESP32 is out of contact. The line keeps running${n?`: ${results} and will light up when the ESP32 is back`:''}. Check its power and Wi-Fi.`,n>0);
  }
}
function rememberTable(id){tableId=id;if(id)localStorage.setItem('selvedge-table',id);else localStorage.removeItem('selvedge-table');}
// An answer about another table can arrive just after switching: it must never be shown as this one.
async function loadOverview(){
  const asked=tableId;let data;
  try{data=await api(forTable('/api/overview'));}
  catch(e){if(e.status!==404||!asked)throw e;if(tableId===asked){rememberTable('');snapshot=null;}data=await api('/api/overview');}
  accept(data);
}
function accept(data){
  if(data.choose_table){if(!tableId)chooseTable(data.tables);return;}
  if(tableId&&data.table.id!==tableId)return;
  rememberTable(data.table.id);snapshot=data;if($('tableDialog').open)$('tableDialog').close();render();
}
const tableStatus=t=>t.online?t.paused?'Connected · line paused':'Connected · line running':t.chip?'ESP32 offline':'No ESP32 connected';
function chooseTable(tables){
  const listed=JSON.stringify(tables.map(t=>[t.id,t.name,tableStatus(t)]));
  if($('tableDialog').dataset.listed!==listed){$('tableDialog').dataset.listed=listed;$('tableChoices').replaceChildren(...tables.map(t=>{const b=document.createElement('button');b.className='button secondary';b.textContent=`${t.name} · ${tableStatus(t)}`;b.onclick=()=>selectTable(t.id);return b;}));}
  if(!$('tableDialog').open)$('tableDialog').showModal();
}
async function selectTable(id){rememberTable(id);$('tableDialog').close();if(document.activeElement===$('duration'))$('duration').blur();await refresh();captureUI?.refresh();}
async function tableAction(route,body,done){try{await api(route,{method:'POST',body:JSON.stringify(body)});if(done)notify(done);}catch(e){notify(e.message,true);}await refresh();}
let tablesDrawn='';
function drawTables(){
  const {table,tables}=snapshot;
  $('tableCrumb').classList.toggle('hidden',tables.length>1);$('tablePicker').classList.toggle('hidden',tables.length<2);
  $('tableCrumb').textContent=$('sideTable').textContent=table.name;$('tableEyebrow').textContent=table.name.toUpperCase();
  const drawn=JSON.stringify([table.id,tables.map(t=>[t.id,t.name,t.pending,t.paused,t.online,t.busy,t.chip])]);if(drawn===tablesDrawn)return;tablesDrawn=drawn;
  $('tableSelect').replaceChildren(...tables.map(t=>new Option(t.name,t.id)));$('tableSelect').value=table.id;
  $('tableList').replaceChildren(...tables.map(t=>{
    const row=document.createElement('div'),about=document.createElement('div'),name=document.createElement('strong'),status=document.createElement('small'),actions=document.createElement('div');
    row.className='table-row';actions.className='table-row-actions';name.textContent=t.name;status.textContent=`${tableStatus(t)}${t.pending?` · ${t.pending} waiting`:''}${t.id===table.id?' · shown on this screen':''}`;
    about.append(name,status);
    const add=(label,run,disabled=false,title='')=>{const b=document.createElement('button');b.type='button';b.className='button secondary';b.textContent=label;b.disabled=disabled;b.title=title;b.setAttribute('aria-label',`${label} ${t.name}`);b.onclick=run;actions.append(b);};
    row.title=`Table ID for other programs: ${t.id}`;
    if(t.id!==table.id)add('Open',()=>selectTable(t.id));
    add('Blink',()=>tableAction('/api/control',{action:'blink',table_id:t.id},t.online?`The yellow light of ${t.name} blinks for 6 seconds.`:`${t.name} is out of contact. Its light blinks if it is back within a minute.`),!!t.busy,t.busy?'A result is lighting this tower now':'Blinks the yellow light, to show which tower this is');
    add('Rename',()=>{const next=prompt('New name for this table',t.name);if(next!==null&&next.trim()!==t.name)tableAction('/api/tables/rename',{table_id:t.id,name:next});});
    if(tables.length>1)add('Remove',()=>{if(confirm(`Remove ${t.name}? Its ESP32 can no longer connect until you set it up again.${t.pending?` ${t.pending} waiting result${t.pending===1?'':'s'} will be cancelled.`:''} Its history stays in the export.`))tableAction('/api/tables/remove',{table_id:t.id},`${t.name} removed.`);},!t.paused,t.paused?'':'Pause this line first');
    row.append(about,actions);return row;
  }));
}
async function refresh(){if(!token)return;try{await loadOverview();}catch(e){if(e.status===401){token='';sessionStorage.removeItem('selvedge-operator');if(!$('loginDialog').open)$('loginDialog').showModal();}else{if(snapshot){snapshot.device.online=false;render();}banner('Cannot reach the controller. Reconnecting automatically. Output state is unconfirmed.',true);}}}
async function poll(){await refresh();setTimeout(poll,700);}
function dispatchSimulation(){
  clearTimeout(timer);if(sim.paused)return;
  const next=sim.queue.shift();
  if(!next){sim.active=null;sim.device.output='off';sim.paused=true;event('Playback complete. All outputs off.');render();return;}
  next.state='active';next.acknowledged_at=Date.now();sim.active=next;sim.device.output=next.status;event(`${next.cloth_id}: code ${CLASSIFICATIONS[next.status].code} → ${CLASSIFICATIONS[next.status].color}.`);render();
  timer=setTimeout(()=>{next.state='completed';next.finished_at=Date.now();sim.active=null;dispatchSimulation();},sim.display_ms);
}
async function control(action){
  if(busy)return;busy=true;
  try{if(live)accept(await api('/api/control',{method:'POST',body:JSON.stringify({action,table_id:snapshot?.table.id,display_ms:Number($('duration').value)})}));
  else{if(action==='resume'){sim.paused=false;dispatchSimulation();}else if(action==='pause'){clearTimeout(timer);if(sim.active){sim.active.state='interrupted';sim.active.reason='Simulation paused';sim.active=null;}sim.paused=true;sim.device.output='off';event('Playback paused. All outputs off.');}
  else if(action==='clear'){for(const item of sim.queue)item.state='cancelled';sim.queue=[];event('Pending queue cleared.');}
  else if(action==='settings'){sim.display_ms=Number($('duration').value);event(`Signal duration set to ${sim.display_ms/1000} seconds.`);}render();}
  }catch(e){notify(e.message,true);}finally{busy=false;}
}
function changeView(next){view=next;for(const name of ['overview','activity','setup'])$(name+'View').classList.toggle('hidden',name!==next);document.querySelectorAll('.nav-item').forEach(b=>b.classList.toggle('selected',b.dataset.view===next));$('pageHeading').replaceChildren(document.createTextNode({overview:'Scanner control',activity:'Inspection history',setup:'Device & setup'}[next]));const dot=document.createElement('span');dot.className='title-dot';dot.textContent='.';$('pageHeading').append(dot);$('pageSubtitle').textContent={overview:live?'Your vision results. Your table. One clear signal.':'Test a vision result. See the signal come to life.',activity:'Every received result, with its classification and progress.',setup:'Connect your ESP32 and configure the tower outputs.'}[next];if(live&&next==='setup')firmwareUI?.load();}
function validation(){try{const items=parseJSON($('jsonEditor').value);$('validation').textContent=`Valid JSON · ${items.length} result${items.length===1?'':'s'} ready.`;$('validation').className='';return items;}catch(e){$('validation').textContent=e.message;$('validation').className='error-text';return null;}}
function openJSON(text,name='Pasted JSON'){importName=name;$('uploadTitle').textContent=name;$('jsonEditor').value=text;validation();if(!$('uploadDialog').open)$('uploadDialog').showModal();}
async function loadFile(file){if(!file)return;if(file.size>262144){notify('Choose a JSON file smaller than 256 KB.',true);return;}try{openJSON(await file.text(),file.name);}catch{notify('The file could not be read.',true);}}
async function submit(){if(live)return;const items=validation();if(!items||busy)return;busy=true;$('submitJSON').disabled=true;
  try{if(sim.queue.length+items.length>1000)throw new Error('Queue limit reached. Clear or process pending results.');for(const item of items){const entry={id:sim.nextId++,cloth_id:item.cloth_id,status:item.status,payload:item,source:importName,created_at:Date.now(),state:'pending'};sim.queue.push(entry);sim.history.unshift(entry);sim.total++;sim.counts[item.status]++;}event(`Loaded ${items.length} result(s) from ${importName}.`);if(sim.paused){sim.paused=false;dispatchSimulation();}else render();notify(`${items.length} result(s) loaded. Simulation running.`);
  $('uploadDialog').close();changeView('overview');
  }catch(e){notify(e.message,true);}finally{busy=false;$('submitJSON').disabled=false;}
}
function download(filename,text){const url=URL.createObjectURL(new Blob([text],{type:'application/octet-stream'}));const a=document.createElement('a');a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
const sample={schema_version:1,cloths:[{cloth_id:'CL-101',status:0,confidence:.99},{cloth_id:'CL-102',status:2,confidence:.96,defects:[{type:'hole'}]},{cloth_id:'CL-103',status:1,confidence:.92,defects:[{type:'loose_thread'}]},{cloth_id:'CL-104',status:0,confidence:.98}]};
$('sampleButton').onclick=()=>openJSON(JSON.stringify(sample,null,2),'Sample · four cloth results');
$('sampleInline').onclick=$('sampleButton').onclick;
$('formatButton').onclick=()=>openJSON(JSON.stringify({schema_version:1,cloth_id:'CL-001',status:2,confidence:.97},null,2),'JSON format example');
for(const id of ['uploadTop','dropzone'])$(id).onclick=()=>$('fileInput').click();
$('fileInput').onchange=e=>{loadFile(e.target.files[0]);e.target.value='';};
$('dropzone').ondragover=e=>{e.preventDefault();$('dropzone').classList.add('dragover');};
$('dropzone').ondragleave=()=>$('dropzone').classList.remove('dragover');
$('dropzone').ondrop=e=>{e.preventDefault();$('dropzone').classList.remove('dragover');loadFile(e.dataTransfer.files[0]);};
$('closeUpload').onclick=()=>$('uploadDialog').close();$('validateButton').onclick=validation;$('submitJSON').onclick=submit;
// Closing a result turns its light off. Worth a few tries: otherwise the light would stay on.
async function releaseLight(clothId,table=snapshot?.table.id){
  for(let tries=3;;)try{accept(await api('/api/control',{method:'POST',body:JSON.stringify({action:'release',table_id:table,cloth_id:clothId})}));return;}
  catch(e){if(!--tries){notify(`The light may still be on: ${e.message} Use “Turn light off” under Line control.`,true);return;}await new Promise(resolve=>setTimeout(resolve,1000));}
}
$('releaseButton').onclick=()=>releaseLight(snapshot.active?.cloth_id);
$('runButton').onclick=()=>control('resume');$('pauseButton').onclick=()=>control('pause');$('clearButton').onclick=()=>control('clear');$('duration').onchange=()=>control('settings');
$('allHistory').onclick=()=>changeView('activity');document.querySelectorAll('.nav-item').forEach(b=>b.onclick=()=>changeView(b.dataset.view));$('historyFilter').onchange=render;
$('configureESP').onclick=()=>{changeView('setup');$('espConfigPanel').scrollIntoView({behavior:'smooth',block:'start'});};
function details(e){const row=e.target.closest('tr[data-id]');if(!row || (e.type==='keydown'&&e.key!=='Enter'&&e.key!==' '))return;if(e.type==='keydown')e.preventDefault();const item=snapshot.history.find(x=>String(x.id)===row.dataset.id);$('detailsTitle').textContent=item.cloth_id;$('detailsJSON').textContent=JSON.stringify(item,null,2);$('detailsDialog').showModal();}
for(const id of ['recentRows','historyRows']){$(id).onclick=details;$(id).onkeydown=details;}$('closeDetails').onclick=()=>$('detailsDialog').close();
$('exportButton').onclick=async()=>{try{download('cloth-inspections.json',JSON.stringify(live?await api('/api/export'):sim.history,null,2));notify('Inspection history exported.');}catch(e){notify(e.message,true);}};
for(const id of ['loginDialog','tableDialog'])$(id).addEventListener('cancel',e=>e.preventDefault());
$('tableSelect').onchange=()=>selectTable($('tableSelect').value);
$('loginForm').onsubmit=async e=>{e.preventDefault();token=$('operatorKey').value.trim();try{await loadOverview();sessionStorage.setItem('selvedge-operator',token);$('operatorKey').value='';$('loginError').textContent='';$('loginDialog').close();}catch(err){token='';$('loginError').textContent=err.message;}};
$('logout').onclick=()=>{token='';sessionStorage.removeItem('selvedge-operator');$('loginDialog').showModal();notify('Signed out. The controller keeps its current line state.');};
$('localSignin').onclick=async()=>{
  try{
    const response=await fetch('/api/local-signin',{method:'POST',signal:AbortSignal.timeout(4500)});
    const data=await response.json();if(!response.ok)throw new Error(data.error || 'Skip is unavailable.');
    token=data.operator_token;await loadOverview();
    sessionStorage.setItem('selvedge-operator',token);$('operatorKey').value='';$('loginError').textContent='';$('loginDialog').close();
  }catch(e){token='';$('loginError').textContent=e.message;}
};
function initCapture(){
  const button=$('captureButton'),upload=$('uploadPhoto'),cancel=$('cancelCloth');button.classList.remove('hidden');upload.classList.remove('hidden');
  // Each cloth is two photos: the front, then the back once the operator has flipped it.
  const reset=s=>{const back=s?.state==='awaiting_back';button.disabled=upload.disabled=false;button.textContent=back?'📷 Capture back':'📷 Capture front';upload.textContent=back?'🖼 Upload back':'🖼 Upload front';cancel.classList.toggle('hidden',!back);};
  // Live camera feed in the inspection workspace; the table illustration returns when no camera is connected.
  const feed=$('cameraFeed'),pen=feed.getContext('2d'),illustration=document.querySelector('.fabric-svg');
  const showFeed=on=>{feed.classList.toggle('hidden',!on);illustration.classList.toggle('hidden',on);};
  const watching=()=>!document.hidden&&!$('overviewView').classList.contains('hidden')&&!!token;
  async function streamFeed(){
    if(!watching()){setTimeout(streamFeed,300);return;}
    const abort=new AbortController(),guard=setInterval(()=>{if(!watching())abort.abort();},500);
    let latest=null,drawing=false;
    async function draw(){
      if(drawing)return;drawing=true;
      while(latest){
        const data=latest;latest=null;
        try{const image=await createImageBitmap(new Blob([data]));
          if(!abort.signal.aborted){if(feed.width!==image.width||feed.height!==image.height){feed.width=image.width;feed.height=image.height;}pen.drawImage(image,0,0);showFeed(true);}
          image.close();
        }catch{/* Skip a damaged frame; the next one follows immediately. */}
      }
      drawing=false;
    }
    try{
      const response=await fetch('/api/capture/stream',{headers:{Authorization:`Bearer ${token}`},signal:abort.signal});
      if(!response.ok)throw new Error('offline');
      const reader=response.body.getReader();let pending=new Uint8Array(0);
      for(;;){
        const {done,value}=await reader.read();if(done)break;
        const joined=new Uint8Array(pending.length+value.length);joined.set(pending);joined.set(value,pending.length);
        // Each frame is a 4-byte length plus image bytes; zero means no camera. Only the newest frame is drawn.
        let at=0;const sizes=new DataView(joined.buffer);
        while(joined.length-at>=4){
          const size=sizes.getUint32(at);if(joined.length-at-4<size)break;
          if(size)latest=joined.slice(at+4,at+4+size);else{latest=null;showFeed(false);}
          at+=4+size;
        }
        pending=joined.slice(at);draw();
      }
    }catch{/* Reconnect below. */}
    clearInterval(guard);abort.abort();
    if(watching())showFeed(false);
    setTimeout(streamFeed,watching()?1500:300);
  }
  streamFeed();
  async function loadPhoto(name){
    const response=await fetch(`/api/capture/photo?name=${encodeURIComponent(name)}`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(25000)});
    if(!response.ok)throw new Error('This photo is not available.');return response.blob();
  }
  const scan=initScanWindow({loadPhoto,capture:()=>button.click(),upload:()=>upload.click(),cancel:()=>cancel.click(),startLine:()=>control('resume'),release:releaseLight,tableName:()=>snapshot?.table.name || ''});
  let next=0;const followIn=(ms,quiet)=>{clearTimeout(next);next=setTimeout(follow,ms,quiet);};
  async function follow(quiet=false){
    clearTimeout(next);
    try{const s=await api('/api/capture/status');
      // There is one camera. While it holds a cloth of another table, this table has to wait.
      if(s.table&&s.table!==tableId&&['capturing','inferring','submitting','awaiting_back'].includes(s.state)){
        const owner=snapshot?.tables.find(t=>t.id===s.table);
        button.disabled=upload.disabled=true;button.textContent=`📷 In use by ${owner?.name || 'a removed table'}`;upload.textContent='🖼 Upload front';
        cancel.classList.toggle('hidden',!!owner||s.state!=='awaiting_back');followIn(1500,true);return;
      }
      const labels={capturing:`📷 Capturing ${s.face || 'photo'}…`,inferring:`🔎 Scanning ${s.face || 'photo'}…`,submitting:'↗ Sending…'};
      if(labels[s.state]){button.disabled=upload.disabled=true;cancel.classList.add('hidden');button.textContent=s.step==='uploading'&&s.state==='inferring'?`↑ Uploading ${s.face || 'photo'}…`:labels[s.state];scan.progress(s);followIn(400,false);return;}
      reset(s);if(s.state!=='awaiting_back')scan.idle();
      if(quiet)return;
      if(s.state==='done'&&s.last_result)scan.done(s);
      else if(s.state==='awaiting_back')scan.needBack(s);
      else if(s.state==='failed')scan.failed(s.message || 'Capture failed.',false);
    }catch(e){reset();if(!quiet)scan.failed(e.message,false);}
  }
  async function begin(label,send,file){
    if(button.disabled||!tableId)return;button.disabled=upload.disabled=true;cancel.classList.add('hidden');const back=upload.textContent.includes('back');button.textContent=label;
    scan.begin(file?'uploading':'capturing',back?'back':'front',file,feed.classList.contains('hidden')?null:feed);
    try{await send();followIn(300,false);}
    catch(e){scan.failed(e.message,back);follow(true);}
  }
  button.onclick=()=>begin('📷 Capturing…',()=>api(forTable('/api/capture'),{method:'POST',body:'{}'}));
  // The scan API accepts JPEG only: JPEG files are sent untouched, other images are converted here.
  async function asJPEG(file){
    const head=new Uint8Array(await file.slice(0,3).arrayBuffer());
    if(head[0]===0xff&&head[1]===0xd8&&head[2]===0xff)return file;
    let image;try{image=await createImageBitmap(file);}catch{throw new Error('This browser cannot open that image. Use a JPEG or PNG file.');}
    const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;
    const pen=canvas.getContext('2d');pen.fillStyle='#fff';pen.fillRect(0,0,image.width,image.height);pen.drawImage(image,0,0);image.close();
    const jpeg=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.95));
    if(!jpeg)throw new Error('That image is too large to convert. Use a JPEG file.');
    return jpeg;
  }
  upload.onclick=()=>$('photoInput').click();
  $('photoInput').onchange=e=>{
    const file=e.target.files[0],target=forTable('/api/capture/upload');e.target.value='';if(!file)return;
    begin('🖼 Uploading…',async()=>{
      const photo=await asJPEG(file);
      if(photo.size>40*1024*1024)throw new Error('The image must be 40 MB or smaller.');
      await api(target,{method:'POST',body:photo,headers:{'Content-Type':'image/jpeg'},signal:AbortSignal.timeout(70000)});
    },file);
  };
  cancel.onclick=async()=>{
    try{await api('/api/capture/cancel',{method:'POST',body:'{}'});notify('Cloth cancelled. Nothing was sent to the tower.');}
    catch(e){notify(e.message,true);}
    follow(true);
  };
  // Keeps the button right after a reload, a sign-in or a press on another screen.
  setInterval(()=>{if(token&&!button.disabled&&!document.hidden)follow(true);},3000);
  return {refresh:()=>{scan.close();follow(true);},update:scan.update};
}
function clock(){$('clock').textContent=new Date().toLocaleDateString([],{day:'2-digit',month:'short',year:'numeric'});}clock();setInterval(clock,60000);
if(live){$('configureESP').classList.remove('hidden');$('espConfigPanel').classList.remove('hidden');captureUI=initCapture();$('tablesPanel').classList.remove('hidden');firmwareUI=initFirmwareUI({api,notify});$('setupView').prepend($('tablesPanel'));$('setupView').append($('aiSetup'));$('manualActions').classList.add('hidden');$('manualInput').classList.add('hidden');$('visionFeed').classList.remove('hidden');$('aiSetup').classList.remove('hidden');$('aiEndpoint').textContent=location.origin+'/api/inspections';$('modeBadge').textContent='LIVE CONTROLLER';$('modeBadge').classList.add('live');$('modeLabel').textContent='Continuous AI result stream';$('modeDescription').textContent='AI server → ESP32 → tower light';$('processorLabel').firstChild.textContent='ESP32 controller';$('runTitle').textContent='Table line control';$('totalNote').textContent='All results received · lifetime';$('runHint').textContent='Start once. The light of a cloth captured here stays on until you close its result. Signal duration is for results sent by other AI systems.';$('outputCaption').textContent='ESP REPORTED OUTPUT';$('footerLabel').textContent='Version 1.0 · automatic AI feed';$('logout').classList.remove('hidden');changeView('overview');if(!token)$('loginDialog').showModal();poll();}
else{event('Simulation ready. Upload JSON or try the sample batch.');render();}
