// Starts the dashboard server and the capture API, together or separately.
//   npm run dev        both, with the real camera and the scan API set in capture-service/config.env
//   npm run server     only the dashboard server (controller)
//   npm run api        only the capture API (camera + scan API)
//   npm run dev:mock   both plus the mock scan API, with a mock camera: no hardware, nothing real is scanned
// Ctrl+C stops everything that was started. PORT, CAPTURE_PORT and CAMERA_DRIVER can override the defaults.
import {spawn} from 'node:child_process';
import net from 'node:net';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const windows=process.platform==='win32';
const python=process.env.PYTHON || (windows?'python':'python3');
const serverPort=process.env.PORT || '8090',apiPort=process.env.CAPTURE_PORT || '8093',mockPort=process.env.MOCK_INFER_PORT || '8094';
const mockURL=`http://127.0.0.1:${mockPort}`;

const mode=process.argv[2] || 'all';
const modes={all:['server','api'],server:['server'],api:['api'],mock:['mock','server','api']};
if(!modes[mode]){console.error(`Unknown mode "${mode}". Use one of: ${Object.keys(modes).join(', ')}.`);process.exit(1);}

const services={
  server:{name:'Dashboard server',port:serverPort,health:'/api/health',command:process.execPath,args:['working-software/src/server.js'],
    env:{PORT:serverPort,CAPTURE_URL:process.env.CAPTURE_URL || `http://127.0.0.1:${apiPort}`}},
  api:{name:'Capture API',port:apiPort,health:'/health',command:python,args:['capture-service/capture_service.py'],
    env:{CAPTURE_PORT:apiPort,SERVER_URL:process.env.SERVER_URL || `http://localhost:${serverPort}`,
      // Mock mode overrides every config.env value, so no login or photo can reach the real scan API.
      ...(mode==='mock'?{CAMERA_DRIVER:'mock',API_URL:mockURL,GCS_UPLOAD_URL:mockURL,API_USERNAME:'mock',API_PASSWORD:'mock',BUCKET:'mock-bucket'}
        :{CAMERA_DRIVER:process.env.CAMERA_DRIVER || (windows?'sony':'gphoto2')})}},
  mock:{name:'Mock scan API',port:mockPort,health:'/health',command:python,args:['capture-service/mock_inference_server.py'],env:{MOCK_INFER_PORT:mockPort}}
};

const running=new Map();let stopping=false,exitCode=0;
function finishIfDone(){if(stopping&&!running.size)process.exit(exitCode);}
function stop(code=0){
  if(!stopping){stopping=true;exitCode=code;for(const child of running.values())child.kill('SIGTERM');}
  finishIfDone();
}
// Ctrl+C reaches the services directly from the terminal. Signalling them again here would
// interrupt the capture API while it is releasing the camera, so only wait for them to finish.
process.on('SIGINT',()=>{if(!stopping){stopping=true;console.log('\nStopping…');}finishIfDone();});
for(const signal of ['SIGTERM','SIGHUP'])process.on(signal,()=>stop());

function portInUse(port){
  return new Promise(resolve=>{
    const socket=net.connect({host:'127.0.0.1',port:Number(port)});
    socket.on('connect',()=>{socket.destroy();resolve(true);});socket.on('error',()=>resolve(false));
  });
}
function start(key){
  const {name,command,args,env}=services[key];
  const child=spawn(command,args,{cwd:root,stdio:'inherit',env:{...process.env,PYTHONUNBUFFERED:'1',...env}});
  const ended=reason=>{
    if(!running.delete(key))return;
    if(!stopping){console.error(`${name} ${reason}.${running.size?' Stopping the rest.':''}`);stop(1);}
    finishIfDone();
  };
  running.set(key,child);
  child.on('error',error=>ended(`could not start (${error.message})`));
  child.on('exit',code=>ended(`stopped unexpectedly (exit code ${code})`));
}
async function ready(key){
  const {port,health}=services[key];
  for(let i=0;i<100&&!stopping;i++){
    try{if((await fetch(`http://127.0.0.1:${port}${health}`,{signal:AbortSignal.timeout(1000)})).ok)return;}catch{/* Not up yet. */}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  if(!stopping){console.error(`${services[key].name} did not become ready.`);stop(1);}
}

const taken=[];
for(const key of modes[mode])if(await portInUse(services[key].port))taken.push(services[key]);
if(taken.length){
  for(const {name,port} of taken)console.error(`${name}: port ${port} is already in use. It is probably already running; stop that copy first.`);
  process.exit(1);
}
// One at a time: the capture API reads the key that the dashboard server creates on its first start.
for(const key of modes[mode]){if(stopping)break;start(key);await ready(key);}
if(!stopping)console.log(`\nRunning: ${modes[mode].map(key=>services[key].name).join(' + ')}${modes[mode].includes('server')?`\nDashboard: http://localhost:${serverPort}`:''}\nPress Ctrl+C to stop.\n`);
