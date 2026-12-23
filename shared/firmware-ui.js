// "Connect an ESP32" on the Device & setup page: plug in, prepare once, name the table, enter Wi-Fi, save.
const OTHER='\u0000other';
export function initFirmwareUI({api,notify}){
  const $=id=>document.getElementById(id),form=$('configForm'),field=form.elements,show=(id,on)=>$(id).classList.toggle('hidden',!on);
  const setupVisible=()=>!$('setupView').classList.contains('hidden')&&!document.hidden;
  let state=null,loading=false,chosenPort='',filledFor='',networksDrawn='',tablesDrawn='',tableFor='';
  const names={idle:'Waiting for USB',checking:'Checking',needs_software:'Needs software',preparing:'Installing',ready:'Ready',saving:'Connecting',connected:'Connected',failed:'Problem'};
  const working=()=>['checking','preparing','saving'].includes(state?.step);
  function draw(){
    const {step,port,ports,available,running,board}=state,busy=working(),paused=!running.length;
    let message=state.message;
    if(available&&step==='idle')message=!ports.length?'Plug the ESP32 into this computer with a USB data cable.':!paused?`ESP32 found. Checking restarts it, so its light goes off for a few seconds. ${running.join(' and ')} ${running.length>1?'are':'is'} running: if this board belongs there, pause that line first.`:ports.length>1&&!chosenPort?'Several USB boards found. Choose your ESP32.':'New ESP32 found.';
    $('espStep').textContent=!available?'Not available':step==='idle'&&ports.length?'ESP32 found':names[step];$('espStep').classList.toggle('active',['ready','connected'].includes(step));
    if(board&&!paused&&!busy)message=`This ESP32 may belong to ${running.join(' or ')}, which is running. Pause that line to continue.`;
    $('espMessage').textContent=message;$('espMessage').className='esp-message'+(state.error?' error':step==='connected'?' success':'');
    show('espProgress',busy);if(state.progress===null)$('espProgress').removeAttribute('value');else $('espProgress').value=state.progress;
    show('espPortRow',ports.length>1);
    const options=['',...ports.map(x=>x.port)];
    if([...$('espPort').options].map(x=>x.value).join()!==options.join())$('espPort').replaceChildren(...options.map(value=>new Option(value?`${value} · ${ports.find(x=>x.port===value).description}`:'Choose a board',value)));
    $('espPort').value=port || chosenPort;$('espPort').disabled=busy;
    const outdated=board&&state.latest&&board.firmware!==state.latest;
    show('espPrepare',step==='needs_software');$('espPrepare').textContent=outdated?'Update board':'Prepare board';
    show('espCheck',!busy&&(!!port||(!paused&&!!target())));$('espCheck').textContent=port?'Check again':'Check this ESP32';
    show('configForm',!!board&&!outdated&&['ready','saving','connected'].includes(step));
    for(const input of form.querySelectorAll('input,select,button'))input.disabled=busy;
    $('espPrepare').disabled=!paused;$('espCheck').disabled=false;$('espSave').disabled=busy||!paused;
    $('espSave').textContent=step==='saving'?'Connecting, up to 40 seconds…':'Save';
    drawTableChoice();fill();
  }
  // The board's own table, else the first table that has no board yet, else a new one.
  function drawTableChoice(){
    const {tables,board}=state;if(!board)return;
    const listed=JSON.stringify(tables.map(t=>[t.id,t.name]));
    if(listed!==tablesDrawn){tablesDrawn=listed;const keep=field.table.value;field.table.replaceChildren(...tables.map(t=>new Option(t.name,t.id)),new Option('New table…',''));field.table.value=keep;if(field.table.selectedIndex<0)tableFor='';}
    if(tableFor===board.chip)return;tableFor=board.chip;
    field.table.value=(tables.find(t=>t.chip===board.chip) || tables.find(t=>!t.chip))?.id || '';nameTable();
  }
  function nameTable(){
    const chosen=state.tables.find(t=>t.id===field.table.value);let n=state.tables.length+1;while(state.tables.some(t=>t.name===`Table ${n}`))n++;
    field.table_name.value=chosen?.name || `Table ${n}`;
  }
  const target=()=>chosenPort || (state.ports.length===1?state.ports[0].port:'');
  // Fills the form once per checked board, so it never overwrites what is being typed.
  function fill(){
    const {board,networks,addresses,step}=state;if(!board||step==='checking')return;
    const listed=JSON.stringify(networks);
    if(listed!==networksDrawn){
      networksDrawn=listed;const keep=field.network.value,strength=x=>x.rssi>=-60?'strong':x.rssi>=-72?'fair':'weak';
      field.network.replaceChildren(new Option('Choose your Wi-Fi',''),...networks.map(x=>new Option(`${x.ssid} · ${strength(x)}${x.locked?'':' · no password'}`,x.ssid)),new Option('Other network…',OTHER));
      field.network.value=keep;if(field.network.selectedIndex<0)field.network.value='';
    }
    if(filledFor===board.chip)return;filledFor=board.chip;
    field.redPin.value=board.red;field.greenPin.value=board.green;field.yellowPin.value=board.yellow;field.polarity.value=String(board.active_low);
    if(networks.some(x=>x.ssid===board.ssid))field.network.value=board.ssid;
    else if(board.ssid){field.network.value=OTHER;field.ssid.value=board.ssid;}  // hidden, or out of range
    $('espAddresses').replaceChildren(...addresses.map(x=>new Option(x)));field.server.value=addresses[0] || '';
    pickNetwork();
  }
  function pickNetwork(){
    const other=field.network.value===OTHER,open=state?.networks.find(x=>x.ssid===field.network.value)?.locked===false;
    show('espOtherRow',other);field.ssid.required=other;
    field.password.required=!other&&!open;field.password.placeholder=open?'Not needed for this network':other?'Leave empty if it has none':'Wi-Fi password';
  }
  async function send(action,body){
    try{state={...state,...await api('/api/firmware/'+action,{method:'POST',body:JSON.stringify(body)})};draw();}
    catch(error){notify(error.message,true);}
  }
  async function load(){
    if(loading)return;loading=true;
    try{
      state=await api('/api/firmware/state');
      if(!state.ports.some(x=>x.port===chosenPort))chosenPort='';
      draw();
      // A board that was just plugged in is checked by itself, but never while a line runs.
      if(state.available&&state.step==='idle'&&target()&&!state.running.length&&!document.hidden)await send('check',{port:target()});
    }catch(error){show('configForm',false);show('espPrepare',false);show('espCheck',false);$('espStep').textContent='Not available';$('espMessage').textContent=error.message;$('espMessage').className='esp-message';}
    finally{loading=false;}
  }
  $('espPort').onchange=()=>{chosenPort=$('espPort').value;if(chosenPort&&!state.running.length)send('check',{port:chosenPort});else draw();};
  $('espCheck').onclick=()=>{
    const port=state.port || target(),running=state.running;
    if(running.length&&!confirm(`Checking restarts this ESP32. If it belongs to ${running.join(' or ')}, that light goes off for a few seconds and the line may pause. Continue?`))return;
    filledFor=tableFor='';send('check',{port,confirm_restart:running.length>0});
  };
  field.table.onchange=nameTable;
  $('espPrepare').onclick=()=>{
    if(confirm(`Install the table software on the ESP32 at ${state.port}? This replaces the program on it now.`))send('prepare',{port:state.port,confirm_replace:true});
  };
  $('espShow').onchange=()=>{field.password.type=$('espShow').checked?'text':'password';};
  field.network.onchange=()=>{field.password.value='';pickNetwork();};
  form.onsubmit=event=>{
    event.preventDefault();const values=Object.fromEntries(new FormData(form)),{network,...rest}=values;
    const chosen=state.tables.find(t=>t.id===values.table),replaces=!!chosen&&chosen.chip!==state.board.chip&&(!!chosen.chip||chosen.online);
    if(replaces&&!confirm(chosen.chip?`${chosen.name} already has another ESP32. Use this one instead? The old one can no longer connect.`:`${chosen.name} already has an ESP32 that was connected a moment ago. If this is that same board, continue. If not, this one replaces it.`))return;
    send('save',{...rest,confirm_replace:replaces,port:state.port,ssid:network===OTHER?values.ssid:network});
  };
  // A wrong value inside the closed section would otherwise block Save without showing why.
  form.addEventListener('invalid',()=>{form.querySelector('details').open=true;},true);
  setInterval(()=>{if(setupVisible())load();},1000);
  return {load};
}
