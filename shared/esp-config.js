export const OUTPUT_PINS = [4,13,14,16,17,18,19,21,22,23,25,26,27,32,33];
const bytes=text=>new TextEncoder().encode(text).length;
// Checks what the operator entered before it is sent to the board.
export function normalizeESPConfig(input) {
  if(!input || typeof input!=='object' || Array.isArray(input)) throw new Error('Enter the ESP32 connection settings.');
  const ssid=input.ssid, password=input.password ?? '';
  if(typeof ssid!=='string' || !ssid.trim() || bytes(ssid)>32 || /[\x00-\x1f]/.test(ssid)) throw new Error('Choose a Wi-Fi network, or enter a name of 1–32 characters.');
  if(typeof password!=='string' || /[\x00-\x1f]/.test(password) || (password && (bytes(password)<8 || bytes(password)>63))) throw new Error('A Wi-Fi password has 8–63 characters. Leave it empty only for a network without a password.');
  let url;try {url=new URL(input.server);}catch{throw new Error('Enter this computer’s network address, such as http://192.168.1.10:8090.');}
  if(url.protocol!=='http:' || url.username || url.password || url.search || url.hash || !['','/'].includes(url.pathname)) throw new Error('Use an http:// address without a path, credentials, or query.');
  if(['localhost','127.0.0.1','0.0.0.0','[::1]'].includes(url.hostname)) throw new Error('Use this computer’s network address. localhost would refer to the ESP32 itself.');
  const pins=[input.redPin ?? 25,input.greenPin ?? 26,input.yellowPin ?? 27].map(Number);
  if(pins.some(pin=>!OUTPUT_PINS.includes(pin))) throw new Error('Choose output GPIOs for ESP32 WROOM-32: '+OUTPUT_PINS.join(', ')+'.');
  if(new Set(pins).size!==3) throw new Error('Use three different GPIO pins for red, green and yellow.');
  if(![true,false,'true','false'].includes(input.polarity ?? true)) throw new Error('Select active LOW or active HIGH relay polarity.');
  return {ssid,password,server:url.origin,red:pins[0],green:pins[1],yellow:pins[2],active_low:input.polarity!==false&&input.polarity!=='false'};
}
