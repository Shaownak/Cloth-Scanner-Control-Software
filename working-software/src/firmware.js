// Sets up an ESP32 plugged into this computer: installs the ready-made firmware from
// esp-code/release, then sends the Wi-Fi details and access key to the board over USB.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {normalizeESPConfig} from '../../shared/esp-config.js';

const windows=process.platform==='win32';
export function usbPython(root){return path.join(root,'.tools','usb-venv',windows?'Scripts':'bin',windows?'python.exe':'python');}
export function runTool(executable,args,{input,onLine,timeoutMs=120000}={}) {
  return new Promise((resolve,reject)=>{
    const child=spawn(executable,args,{windowsHide:true,shell:false,stdio:['pipe','pipe','pipe'],env:{...process.env,PYTHONUNBUFFERED:'1',PYTHONUTF8:'1'}});
    let output='',rest='',timedOut=false;
    const add=chunk=>{output=(output+chunk).slice(-20000);const lines=(rest+chunk).split(/\r?\n|\r/);rest=lines.pop();for(const line of lines)onLine?.(line);};
    child.stdout.setEncoding('utf8').on('data',add);child.stderr.setEncoding('utf8').on('data',add);
    child.stdin.on('error',()=>{});child.stdin.end(input===undefined?'':JSON.stringify(input));
    const timeout=setTimeout(()=>{timedOut=true;child.kill();},timeoutMs);
    child.on('error',error=>{clearTimeout(timeout);reject(error);});
    child.on('close',code=>{clearTimeout(timeout);if(rest)onLine?.(rest);resolve({code:timedOut?-1:code,output});});
  });
}
export function requireLocalUSB(req) {
  if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) throw Object.assign(new Error('Open the dashboard on the computer the ESP32 is plugged into, at http://localhost:8090.'),{status:403});
}
export function lanAddresses() {
  return [...new Set(Object.values(os.networkInterfaces()).flat().filter(x=>x&&x.family==='IPv4'&&!x.internal&&!x.address.startsWith('169.254.')&&x.netmask!=='255.255.255.255').map(x=>x.address))];
}
const conflict=message=>Object.assign(new Error(message),{status:409});
const PROBLEMS={
  port_busy:'Another program is using the board. Close Arduino Serial Monitor, or stop usb_esp.py, then check again.',
  port_lost:'The board was unplugged. Plug it in again.',
  no_reply:'The board does not answer. If it is new, select Prepare board. Otherwise unplug it, plug it in again and check again.',
  wifi_not_found:ssid=>`Can’t find the Wi-Fi “${ssid}”. Check the name, that the network has 2.4 GHz, and that the board is close enough.`,
  wifi_password:ssid=>`“${ssid}” did not accept this password. Check it and save again. A very weak signal can look the same.`,
  wifi_timeout:ssid=>`Joining “${ssid}” took too long. Move the board closer to the router and save again.`,
  controller_unreachable:ssid=>`The board joined “${ssid}”, but can’t reach this computer. Put both on the same network, not a guest one, and allow this program through the computer’s firewall.`,
  controller_refused:()=>'The board reached the address, but this controller did not accept it. Check the computer address under More settings.',
  not_saved:()=>'The board could not store the settings. Select Prepare board, then save again.',
  invalid:()=>'The board did not accept these settings. Select Prepare board to update it, then save again.'
};
export class FirmwareManager {
  constructor({root,boards,runner=runTool,pythonPath}={}) {
    // `boards` is the store: it hands out each board's ID and key, and keeps them once they work.
    this.root=root;this.boards=boards;this.target=null;this.runner=runner;
    this.python=pythonPath || process.env.ESP_PYTHON || (fs.existsSync(usbPython(root))?usbPython(root):null);
    this.releaseDir=path.join(root,'esp-code','release');
    try{this.release=JSON.parse(fs.readFileSync(path.join(this.releaseDir,'release.json'),'utf8'));}catch{this.release=null;}
    this.ports=[];this.portsAt=0;this.listing=null;this.completion=null;this.clear();
  }
  clear(){this.state={step:'idle',port:null,message:'',error:false,progress:null,board:null,networks:[]};}
  available(){return !!this.python&&!!this.release;}
  busy(){return ['checking','preparing','saving'].includes(this.state.step);}
  publicState(){
    return {...this.state,ports:this.ports,available:this.available(),latest:this.release?.version || null,
      ...(this.available()?{}:{message:this.release?'The USB tools are not installed yet. Run npm run setup:usb on this computer, then restart the controller.':'USB setup is not included in this installation.'})};
  }
  async refreshPorts(){
    if(!this.available()||this.busy()||this.listing||Date.now()-this.portsAt<2000)return this.listing;
    this.listing=(async()=>{
      try{
        let found=null;await this.helper('ports',undefined,message=>{if(Array.isArray(message.ports))found=message.ports;},10000);
        if(found&&!this.busy()){this.ports=found.filter(x=>isSerialPort(x.port));if(this.state.port&&!this.ports.some(x=>x.port===this.state.port))this.clear();}
      }catch{/* Keep the last list; the next refresh tries again. */}
      finally{this.portsAt=Date.now();this.listing=null;}
    })();
    return this.listing;
  }
  helper(action,input,onMessage,timeoutMs){
    return this.runner(this.python,[path.join(this.root,'scripts','esp_setup.py'),action],{input,timeoutMs,onLine:line=>{let message;try{message=JSON.parse(line);}catch{return;}onMessage(message);}});
  }
  begin(step,port,message){
    if(!this.available())throw Object.assign(new Error(this.publicState().message),{status:503});
    if(this.busy())throw conflict('The ESP32 is still busy with the previous step.');
    if(typeof port!=='string'||!isSerialPort(port)||!this.ports.some(x=>x.port===port))throw conflict('That USB port is no longer connected. Plug the ESP32 in again.');
    const same=this.state.port===port;
    this.state={step,port,message,error:false,progress:null,board:same?this.state.board:null,networks:same?this.state.networks:[]};
  }
  finish(step,message,error=false){Object.assign(this.state,{step,message,error,progress:null});}
  track(work){this.completion=work.catch(()=>this.finish(this.state.board?'ready':'failed','The USB tools stopped unexpectedly. Check the cable and try again.',true));return this.publicState();}
  check({port}={}){this.begin('checking',port,'Looking at the board…');return this.track(this.runCheck(port));}
  async runCheck(port){
    let problem='no_reply';this.state.board=null;
    await this.helper('check',{port},message=>{
      if(message.evt==='hello'){this.state.board=pick(message,['firmware','chip','configured','ssid','red','green','yellow','active_low']);this.state.message='Looking for Wi-Fi networks…';}
      else if(message.evt==='networks'){this.state.networks=(message.list || []).filter(x=>typeof x.ssid==='string').map(x=>pick(x,['ssid','rssi','locked']));problem=null;}
      else if(message.evt==='error')problem=message.error;
    },45000);
    const board=this.state.board;
    if(board&&board.firmware!==this.release.version)return this.finish('needs_software',`This board has version ${board.firmware}. Select Prepare board to update it to ${this.release.version}. It keeps its Wi-Fi.`);
    if(board)return this.finish('ready',board.configured?`This board is set up for “${board.ssid}”. Save again only to change something.`:'The board is ready. Choose your Wi-Fi and enter the password.');
    if(problem==='other_software')return this.finish('needs_software','This board does not have the table software yet. Select Prepare board to install it. This replaces the program that is on it now.');
    this.finish(problem==='no_reply'?'needs_software':'failed',PROBLEMS[problem] || PROBLEMS.no_reply,problem!=='no_reply');
  }
  prepare({port,confirm_replace}={}){
    if(confirm_replace!==true)throw new Error('Confirm that this replaces the program on the selected ESP32.');
    this.begin('preparing',port,'Installing the table software…');return this.track(this.runPrepare(port));
  }
  async runPrepare(port){
    const files=this.release.files.flatMap(({offset,file})=>[offset,path.join(this.releaseDir,file)]);
    const sizes=this.release.files.map(({file})=>fs.statSync(path.join(this.releaseDir,file)).size),total=sizes.reduce((a,b)=>a+b,0);
    let result;
    for(const baud of ['460800','115200']){  // some cables and USB chips only manage the slower speed
      let index=0,last=0;this.state.progress=0;
      result=await this.runner(this.python,['-m','esptool','--chip','esp32','--port',port,'--baud',baud,'write-flash',...files],{timeoutMs:240000,onLine:line=>{
        const percent=/\s([\d.]+)%/.exec(line);if(!percent)return;
        const value=Number(percent[1]);if(value<last)index=Math.min(index+1,sizes.length-1);last=value;
        this.state.progress=Math.min(99,Math.round((sizes.slice(0,index).reduce((a,b)=>a+b,0)+sizes[index]*value/100)/total*100));
      }});
      if(result.code===0)break;
    }
    if(result.code!==0){
      const busy=/busy|exclusively lock|access is denied|permission/i.test(result.output),wrong=/this chip is|wrong .*chip/i.test(result.output);
      return this.finish('needs_software',busy?PROBLEMS.port_busy:wrong?'This is not a classic ESP32 (WROOM-32), so the table software does not fit it.':'The software could not be installed. Hold the board’s BOOT button, select Prepare board, and let go when the percentage starts to rise.',true);
    }
    Object.assign(this.state,{step:'checking',progress:null,message:'Software installed. Starting the board…'});
    await this.runCheck(port);
  }
  save({port,table,table_name,confirm_replace,...input}={}){
    const settings=normalizeESPConfig(input);
    if(this.state.port!==port||!this.state.board)throw conflict('Check the board first.');
    if(this.busy())throw conflict('The ESP32 is still busy with the previous step.');
    const board=this.boards.beginBoard({tableId:table,name:table_name,chip:this.state.board.chip,confirmReplace:confirm_replace});
    this.begin('saving',port,`Joining “${settings.ssid}”…`);this.target=board.device;
    return this.track(this.runSave(port,settings,board).finally(()=>{this.target=null;}));
  }
  async runSave(port,settings,board){
    let answer=null;
    await this.helper('save',{port,...settings,device:board.device,token:board.token},message=>{
      if(message.evt==='stage'&&message.stage==='reaching')this.state.message='Wi-Fi works. Looking for this computer…';
      else if(message.evt==='result'||message.evt==='error')answer=message;
    },100000);
    // Without an answer the board may still have saved: its first report over Wi-Fi then completes the setup.
    if(answer?.evt==='result')this.boards.finishBoard(answer.ok===true);
    if(answer?.ok){Object.assign(this.state.board,{configured:true,ssid:settings.ssid,...pick(settings,['red','green','yellow','active_low'])});return this.finish('connected',`${board.name} is connected. You can unplug the board and power it from any USB charger.`);}
    const reason=PROBLEMS[answer?.error] || PROBLEMS.no_reply;
    this.finish('ready',(typeof reason==='function'?reason(settings.ssid):reason)+(answer?.kept_previous?' The board kept its previous Wi-Fi.':''),true);
  }
  async waitForIdle(){await this.completion;await this.listing;}
}
function pick(from,keys){return Object.fromEntries(keys.filter(key=>from[key]!==undefined).map(key=>[key,from[key]]));}
export function isSerialPort(port){return /^COM[1-9][0-9]*$/i.test(port)||/^\/dev\/(tty(?:USB|ACM)[0-9]+|cu\.[A-Za-z0-9._-]+)$/.test(port);}
