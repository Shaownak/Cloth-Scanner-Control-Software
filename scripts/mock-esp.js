// Protocol test client. It does not switch real GPIO or certify physical wiring.
//   npm run mock-esp -- "Table 2"      the name is needed when there are several tables
//   LOSS=0.5 npm run mock-esp          loses half of the packets, like weak Wi-Fi
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MockBoard } from './mock-board.js';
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
const {hostname,port}=new URL(base),loss=Number(process.env.LOSS || 0);
console.log(`MOCK ESP32 · ${device} · ${base} · no real hardware. Stop this before connecting the physical board.`);
const board=new MockBoard({host:hostname,port:Number(port),device,token,lose:()=>Math.random()<loss,onChange:output=>console.log(`${new Date().toISOString()} · ${output}`)});
const stop=()=>{board.close();process.exit(0);};process.on('SIGINT',stop);process.on('SIGTERM',stop);
