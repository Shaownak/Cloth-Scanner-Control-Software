// A board's side of the direct messages, without hardware. It follows esp-code/src/main.cpp closely.
import dgram from 'node:dgram';
import {randomBytes} from 'node:crypto';
import {open,sign} from '../working-software/src/link.js';

const STATUS=['good','repairable','defected','off'];
export class MockBoard {
  // `lose()` returns true for a packet that should get lost, in either direction.
  constructor({host='127.0.0.1',port,device,token,firmware='MOCK-2.1.0',testing=false,lose=()=>false,onChange=()=>{}}) {
    Object.assign(this,{host,port,device,token,firmware,testing,lose,onChange});
    this.boot=randomBytes(8).toString('hex');this.controller='';this.sequence=this.answered=this.number=0;
    this.command='';this.output='off';this.contact=this.sent=0;this.off=null;this.now=false;
    this.socket=dgram.createSocket('udp4');this.socket.on('message',data=>{if(!this.lose())this.receive(data.toString('utf8'));});this.socket.on('error',()=>{});
    this.timer=setInterval(()=>this.work(),10);
  }
  show(output,lease) {
    clearTimeout(this.off);if(output!=='off')this.off=setTimeout(()=>this.show('off'),lease);
    if(output!==this.output){this.output=output;this.onChange(output);}
  }
  receive(packet) {
    const m=open(this.token,'controller',packet);
    if(!m||m.b!==this.boot||m.a>this.sequence||m.a<this.answered||(m.c===this.controller?m.n<=this.number:m.a<=this.answered))return;
    this.answered=m.a;this.number=m.n;this.controller=m.c;this.contact=Date.now();
    if(m.id===undefined){this.now=true;return;}
    this.accepted=true;if(this.testing)return;
    this.command=m.id;this.show(STATUS[m.s],m.l);if(m.w)this.now=true;
  }
  work() {
    const now=Date.now();if(now-this.sent<(this.now?30:now-this.contact>1000?120:250))return;
    this.sent=now;this.now=false;
    const packet=sign(this.token,'board',JSON.stringify({d:this.device,b:this.boot,n:++this.sequence,c:this.controller,id:this.command,o:this.output,u:Math.floor(process.uptime()*1000),r:-42,f:this.firmware,...(this.testing?{t:1}:{})}));
    if(!this.lose())this.socket.send(packet,this.port,this.host,()=>{});
  }
  close() {clearInterval(this.timer);clearTimeout(this.off);this.socket.close();}
}
