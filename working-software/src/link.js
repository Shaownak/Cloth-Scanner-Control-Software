// Direct messages to and from each board (firmware 2.1 and newer), over UDP on the dashboard's port
// number. Both sides repeat a small signed message until the other has answered, so a lost packet
// costs a fraction of a second instead of a whole connection. See docs/PROTOCOL.md.
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

const PUSH_FOR_MS=30000;
export const sign=(key,from,text)=>createHmac('sha256',key).update(`${from}|${text}`).digest('hex')+text;
// Returns the message if its signature is right, otherwise null.
export function open(key,from,packet) {
  if(!/^[0-9a-f]{64}\{/.test(packet))return null;
  const text=packet.slice(64),expected=createHmac('sha256',key).update(`${from}|${text}`).digest();
  if(!timingSafeEqual(expected,Buffer.from(packet.slice(0,64),'hex')))return null;
  try{return JSON.parse(text);}catch{return null;}
}
export class BoardLink {
  // keysFor(device) lists the keys that may sign for it: [{key,waiting}]. `waiting` marks a board that is being set up.
  constructor({store,keysFor,now=()=>Date.now()}) {
    this.store=store;this.keysFor=keysFor;this.now=now;this.send=()=>{};
    this.id=randomBytes(8).toString('hex');this.number=0;this.peers=new Map();
  }
  answer(to,key,boot,heard,command) {
    const reported=command&&this.store.table(to.device)&&this.store.state(to.device).device;
    const wanted=!!command&&(reported?.command_id!==command.command_id||reported?.output!==command.status);
    this.send(sign(key,'controller',JSON.stringify({b:boot,a:heard,n:++this.number,c:this.id,...(command?{id:command.command_id,s:command.status_code,l:command.lease_ms,...(wanted?{w:1}:{})}:{})})),to.port,to.address);
  }
  receive(packet,from) {
    if(!/^[0-9a-f]{64}\{/.test(packet))return;
    let device;try{device=JSON.parse(packet.slice(64)).d;}catch{return;}
    if(typeof device!=='string')return;
    const owner=this.keysFor(device).find(x=>open(x.key,'board',packet));if(!owner)return;
    const state=open(owner.key,'board',packet);
    if(!/^[0-9a-f]{16}$/.test(state.b)||!Number.isSafeInteger(state.n)||state.n<1)return;
    const to={device,address:from.address,port:from.port};
    // Only a board that repeats this run's ID is live. Anything else may be a recording, so it only learns the ID.
    if(state.c!==this.id)return this.answer(to,owner.key,state.b,state.n);
    const peer=this.peers.get(device) || {heard:new Map()};
    if(state.n<=(peer.heard.get(state.b) || 0))return;  // repeated, or overtaken by a newer one
    peer.heard.delete(state.b);peer.heard.set(state.b,state.n);if(peer.heard.size>20)peer.heard.delete(peer.heard.keys().next().value);
    this.peers.set(device,Object.assign(peer,to,{boot:state.b,at:this.now()}));
    if(state.t)return this.answer(to,owner.key,state.b,state.n,{command_id:'setup',status:'off',status_code:3,lease_ms:1000});
    // A board sends normal messages only after it saved its new settings, so this also completes a setup whose cable was pulled early.
    if(owner.waiting)this.store.finishBoard(true);
    try{this.store.report({device_id:device,command_id:state.id,output:state.o,uptime_ms:state.u,rssi:state.r,firmware:state.f});}
    catch{/* It still shows an earlier light. The answer below corrects that. */}
    this.answer(to,owner.key,state.b,state.n,this.store.command(device,true));
  }
  // Called many times a second: repeats what a board has not confirmed yet, without waiting to be asked.
  push() {
    for(const [device,peer] of this.peers) {
      if(this.now()-peer.at>PUSH_FOR_MS)continue;
      if(!this.store.table(device)){this.peers.delete(device);continue;}
      const command=this.store.command(device,true),{device:reported}=this.store.state(device),owner=this.keysFor(device).find(x=>!x.waiting);
      if(owner&&(reported?.command_id!==command.command_id||reported?.output!==command.status))this.answer(peer,owner.key,peer.boot,peer.heard.get(peer.boot),command);
    }
  }
}
