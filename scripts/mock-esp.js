// Protocol test client. It does not switch real GPIO or certify physical wiring.
//   npm run mock-esp -- "Table 2"      the name is needed when there are several tables
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const base=process.env.SERVER_URL || 'http://localhost:8090';
const data=process.env.DATA_DIR || (process.env.CREDENTIALS_FILE&&path.dirname(process.env.CREDENTIALS_FILE)) || fileURLToPath(new URL('../working-software/data',import.meta.url));
const wanted=process.argv[2] || process.env.DEVICE_ID;
let device=wanted || 'table-01',token=process.env.DEVICE_TOKEN;
if(!token){
  const db=new DatabaseSync(path.join(data,'controller.sqlite'),{readOnly:true}),tables=db.prepare('SELECT id,name,token FROM tables WHERE removed_at IS NULL').all();db.close();
  const matches=tables.filter(t=>!wanted||[t.id,t.name].some(x=>x.toLowerCase()===wanted.toLowerCase()));
  if(matches.length!==1){console.error(`Choose a table: ${tables.map(t=>`"${t.name}"`).join(', ')}`);process.exit(1);}
  device=matches[0].id;token=matches[0].token || JSON.parse(readFileSync(process.env.CREDENTIALS_FILE || path.join(data,'credentials.json'),'utf8')).device_token;
}
let previous='';
console.log(`MOCK ESP32 · ${device} · ${base} · no real hardware. Stop this before connecting the physical board.`);
let running=true;process.on('SIGINT',()=>{running=false;});
while(running){
  try{
    const headers={Authorization:`Bearer ${token}`};
    const response=await fetch(`${base}/api/device/command?device_id=${encodeURIComponent(device)}`,{headers,signal:AbortSignal.timeout(2000)});
    if(!response.ok)throw new Error(`Command rejected: ${response.status}`);
    const command=await response.json();
    if(command.command_id!==previous){console.log(`${new Date().toISOString()} · ${command.cloth_id || 'idle'} · ${command.status}`);previous=command.command_id;}
    const report=await fetch(`${base}/api/device/report`,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({device_id:device,command_id:command.command_id,output:command.status,rssi:-42,uptime_ms:Math.floor(process.uptime()*1000),firmware:'MOCK-1.0.0'}),signal:AbortSignal.timeout(2000)});
    if(!report.ok)console.log(`Report rejected: ${report.status}. Mock output off.`);
  }catch(e){console.error(e.message);}
  await new Promise(resolve=>setTimeout(resolve,400));
}
