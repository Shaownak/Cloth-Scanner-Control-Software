// Developers only: compiles esp-code/src/main.cpp into the ready-made files in esp-code/release,
// which the dashboard installs on every ESP32. Run after changing the firmware:
//   npm run firmware        Needs arduino-cli, the esp32 board package and ArduinoJson 7.4.2.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url)),release=path.join(root,'esp-code','release');
const source=fs.readFileSync(path.join(root,'esp-code','src','main.cpp'));
const version=/FIRMWARE_VERSION = "([^"]+)"/.exec(source)[1];
const cli=process.env.ARDUINO_CLI || 'arduino-cli',board='esp32:esp32:esp32';
const work=fs.mkdtempSync(path.join(os.tmpdir(),'cloth-firmware-'));
try{
  const sketch=path.join(work,'firmware'),out=path.join(work,'out');fs.mkdirSync(sketch);
  fs.writeFileSync(path.join(sketch,'main.cpp'),source);fs.writeFileSync(path.join(sketch,'firmware.ino'),'// See main.cpp.\n');
  // The files are published, so keep this computer's folder names out of them.
  // --clean matters: a cached core library would ignore the flag.
  const flag=`-ffile-prefix-map=${os.homedir()}=~`;
  execFileSync(cli,['compile','--clean','--fqbn',board,'--build-property',`compiler.cpp.extra_flags=${flag}`,'--build-property',`compiler.c.extra_flags=${flag}`,'--output-dir',out,sketch],{stdio:'inherit'});
  const properties=execFileSync(cli,['compile','--fqbn',board,'--show-properties',sketch],{encoding:'utf8'});
  const platform=/^runtime\.platform\.path=(.+)$/m.exec(properties)[1].trim();
  const files=[
    ['bootloader.bin','0x1000',path.join(out,'firmware.ino.bootloader.bin')],
    ['partitions.bin','0x8000',path.join(out,'firmware.ino.partitions.bin')],
    ['boot_app0.bin','0xe000',path.join(platform,'tools','partitions','boot_app0.bin')],
    ['firmware.bin','0x10000',path.join(out,'firmware.ino.bin')]
  ];
  fs.mkdirSync(release,{recursive:true});
  const hash=data=>createHash('sha256').update(data).digest('hex');
  const listed=files.map(([file,offset,from])=>{
    const data=fs.readFileSync(from);if(data.includes(os.homedir()))throw new Error(`${file} contains a personal folder name.`);
    fs.writeFileSync(path.join(release,file),data);return {file,offset,sha256:hash(data)};
  });
  // Offset 0x9000 is deliberately absent: it holds the board's saved Wi-Fi, which an update must keep.
  fs.writeFileSync(path.join(release,'release.json'),JSON.stringify({version,source_sha256:hash(source),files:listed},null,2)+'\n');
  fs.writeFileSync(path.join(root,'arduino_ide','main.cpp'),source);
  console.log(`Firmware ${version} is ready in esp-code/release.`);
}finally{fs.rmSync(work,{recursive:true,force:true});}
