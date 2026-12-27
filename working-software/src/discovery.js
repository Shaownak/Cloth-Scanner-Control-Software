// The controller's UDP port. It carries the direct messages (link.js), and lets a board with firmware
// 2.0 find this computer again after its network address changed. Such a board
// broadcasts a question over UDP, on the same port number as the dashboard, and accepts only an
// answer signed with its own device key. The key itself is never sent.
import dgram from 'node:dgram';
import {createHmac} from 'node:crypto';

export function answerSearch(text,{port,keyFor}) {
  let ask;try{ask=JSON.parse(text);}catch{return null;}
  if(ask?.find!=='cloth-controller'||typeof ask.device!=='string'||!/^[0-9a-f]{32}$/.test(ask.nonce))return null;
  const key=keyFor(ask.device);if(!key)return null;
  return JSON.stringify({port,proof:createHmac('sha256',key).update(`cloth-controller|${ask.nonce}|${ask.device}|${port}`).digest('hex')});
}
export function startDiscovery({host,port,keyFor,link}) {
  const socket=dgram.createSocket('udp4');
  socket.on('error',error=>{console.error(`Boards cannot search for this computer: ${error.message}`);try{socket.close();}catch{/* Already closed. */}});
  socket.on('message',(data,from)=>{if(data.length>512)return;const text=data.toString('utf8');if(text[0]!=='{')return link.receive(text,from);const reply=answerSearch(text,{port,keyFor});if(reply)socket.send(reply,from.port,from.address,()=>{});});
  socket.bind(port,host);socket.unref();
  link.send=(packet,toPort,address)=>{try{socket.send(packet,toPort,address,()=>{});}catch{/* Closed. */}};
  return ()=>{link.send=()=>{};try{socket.close();}catch{/* Already closed. */}};
}
