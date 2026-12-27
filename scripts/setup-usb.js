// One-time setup of the USB tools behind the dashboard's "Connect an ESP32" page:
//   npm run setup:usb       Needs Python 3.10+ and Internet access.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {usbPython} from '../working-software/src/firmware.js';

const root=fileURLToPath(new URL('../',import.meta.url)),windows=process.platform==='win32';
const folder=`${root}.tools/usb-venv`,run=(command,args)=>execFileSync(command,args,{stdio:'inherit'});
try{
  if(!fs.existsSync(usbPython(root)))run(process.env.PYTHON || (windows?'python':'python3'),['-m','venv',folder]);
  run(usbPython(root),['-m','pip','install','--disable-pip-version-check','pyserial~=3.5','esptool~=5.0']);
  console.log('\nUSB tools are ready. Open the dashboard and select Configure ESP32.');
}catch(error){console.error(`\nUSB tools could not be installed. Check that Python 3.10 or newer and the Internet are available. (${error.message})`);process.exit(1);}
