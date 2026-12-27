// The large window that follows one cloth: taking, uploading and scanning its photos, then the result.
import { CLASSIFICATIONS } from '/protocol.js';
const $=id=>document.getElementById(id);
const ICONS={good:'✓',repairable:'↻',defected:'✕'};
const STEPS=['Front photo','Front scan','Back photo','Back scan','Result'];
const make=(tag,className,text)=>{const node=document.createElement(tag);if(className)node.className=className;if(text!==undefined)node.textContent=text;return node;};
// "gsmCutExternal" → "GSM cut external"
export function defectName(key){
  const words=String(key).replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/[_-]+/g,' ').trim().toLowerCase().replace(/\bgsm\b/g,'GSM');
  return words.charAt(0).toUpperCase()+words.slice(1);
}
// `loadPhoto(name)` gets a photo as a Blob. `capture`, `upload`, `cancel` and `startLine` do what the page's own buttons do.
export function initScanWindow({loadPhoto,capture,upload,cancel,startLine,release,tableName}){
  const dialog=$('scanDialog'),photos=new Map();
  let phase='',result=null,startedAt=0,timed='',stageShows='',hidden=false,snapshot=null;
  const show=(id,on)=>$(id).classList.toggle('hidden',!on);
  const open=()=>{if(!dialog.open)dialog.showModal();};
  // The light belongs to the result on show: once that result is gone, the light goes off.
  const dismiss=()=>{if(result){const {cloth_id}=result;result=null;release(cloth_id);}};
  function photo(name){
    if(!photos.has(name)){
      const loading=loadPhoto(name);loading.catch(()=>photos.delete(name));photos.set(name,loading);
      while(photos.size>4)photos.delete(photos.keys().next().value);
    }
    return photos.get(name);
  }
  async function paint(canvas,blob,wanted=()=>true){
    const image=await createImageBitmap(blob,{resizeWidth:1400,resizeQuality:'medium'});
    if(wanted()){canvas.width=image.width;canvas.height=image.height;canvas.getContext('2d').drawImage(image,0,0);}
    image.close();
  }
  // The stage shows the photo being worked on: a local file at once, a camera photo as soon as it is taken.
  function stage(key,blob){
    if(stageShows===key)return;stageShows=key;$('scanStage').classList.remove('has-photo');
    if(blob)Promise.resolve(blob).then(data=>paint($('scanPhoto'),data,()=>stageShows===key)).then(()=>{if(stageShows===key)$('scanStage').classList.add('has-photo');}).catch(()=>{});
  }
  function steps(current,done=current){
    $('scanSteps').replaceChildren(...STEPS.map((name,i)=>{const item=make('li',i<done?'done':i===current?'current':'',name);if(i===current)item.setAttribute('aria-current','step');return item;}));
  }
  function layout(next,title,cloth){
    phase=next;dialog.dataset.phase=next;$('scanTitle').textContent=title;$('scanCloth').textContent=[tableName(),cloth].filter(Boolean).join(' · ');
    const working=['capturing','uploading','scanning','submitting'].includes(next);
    show('scanStage',working);show('scanProgress',working);show('scanVerdict',next==='done');show('scanFaces',next==='done'||next==='awaiting_back');
    show('scanFlip',next==='awaiting_back');show('scanError',next==='failed');
    show('scanCapture',!working);show('scanUpload',!working);show('scanCancel',next==='awaiting_back');show('scanStart',false);show('scanDone',next==='done');
    $('scanClose').setAttribute('aria-label',working?'Hide this window; the scan continues':next==='done'?'Close and turn the light off':'Close');
  }
  function working(step,face,cloth){
    if(phase!==step||timed!==`${cloth}${face}`){
      if(timed!==`${cloth}${face}`){if(!(timed.endsWith(face)&&!timed.startsWith('CL-')))startedAt=Date.now();timed=`${cloth}${face}`;}
      const words={capturing:`Taking the ${face} photo…`,uploading:`Uploading the ${face} photo…`,scanning:`Scanning the ${face} for defects…`,submitting:'Preparing the result…'};
      layout(step,words[step],cloth);$('scanMessage').textContent={capturing:'Keep the cloth still.',uploading:'Sending the photo to the scanner.',scanning:'The AI is checking the fabric. Keep the cloth on the table.',submitting:'Sending the result to the table.'}[step];
      steps(step==='submitting'?4:(face==='back'?2:0)+(step==='scanning'?1:0));tick();
    }
    if(!hidden)open();
  }
  function tick(){$('scanTime').textContent=`${Math.max(0,Math.floor((Date.now()-startedAt)/1000))} s`;}
  setInterval(()=>{if(dialog.open&&!$('scanProgress').classList.contains('hidden'))tick();},500);
  function faceCard(side,face){
    const card=make('article',`scan-face ${face.status}`),picture=make('div','scan-face-photo'),canvas=make('canvas'),info=make('div','scan-face-info'),head=make('div','scan-face-head');
    canvas.setAttribute('role','img');canvas.setAttribute('aria-label',`Photo of the ${side}`);picture.append(canvas);
    if(face.photo_file)photo(face.photo_file).then(blob=>paint(canvas,blob)).then(()=>picture.classList.add('has-photo')).catch(()=>picture.replaceChildren(make('span','','Photo not available')));
    head.append(make('strong','',side==='front'?'Front':'Back'),make('span',`status-chip ${face.status}`,`${ICONS[face.status]} ${CLASSIFICATIONS[face.status].label}`));
    const defects=make('ul','scan-defects'),keys=face.defect_keys || [];
    for(const key of keys)defects.append(make('li','',defectName(key)));
    if(!keys.length)defects.append(make('li','none',face.status==='good'?'No defects found':'No defect names were sent'));
    const facts=[];
    if(Number.isFinite(face.detection_count))facts.push(`${face.detection_count} detection${face.detection_count===1?'':'s'}`);
    if(face.shape_check)facts.push(`Shape check: ${face.shape_check==='pass'?'passed':face.shape_check==='fail'?'failed':face.shape_check}`);
    if(Number.isFinite(face.inference_time_s))facts.push(`Scanned in ${face.inference_time_s.toFixed(1)} s`);
    info.append(head,defects,make('p','muted',facts.join(' · ')));card.append(picture,info);return card;
  }
  const faceCards=faces=>$('scanFaces').replaceChildren(...['front','back'].filter(side=>faces?.[side]).map(side=>faceCard(side,faces[side])));
  // Follows this result to the tower, from the same data as the rest of the page.
  function light(){
    if(phase!=='done'||!result||!snapshot)return;
    const color=CLASSIFICATIONS[result.status].color,online=snapshot.device.online,item=snapshot.history.find(x=>x.cloth_id===result.cloth_id);
    const waiting=!online?`The ${color} light comes on when the ESP32 is back in contact.`:'';
    let text=`Sending the result to ${tableName()}…`,held=false;
    if(item?.state==='active'&&item.acknowledged_at&&item.hold)text=online?`The ${color} light is on. It turns off when you close this window.`:`The ${color} light is on, but the ESP32 is out of contact now. After you close this window it may turn off a little late.`;
    else if(item?.state==='pending'){held=snapshot.paused;text=held?`The line is paused, so the ${color} light has not come on yet.`:waiting || `The ${color} light is next in the queue.`;}
    else if(item?.state==='active')text=item.acknowledged_at?`The ${color} light is on.`:waiting || `Switching on the ${color} light…`;
    else if(item?.state==='completed')text=`The ${color} light was shown and is off now.`;
    else if(item)text=item.state==='cancelled'?'This result was cleared from the queue, so no light was shown.':'The line was paused while the light was on.';
    if($('scanLight').textContent!==text)$('scanLight').textContent=text;
    $('scanVerdict').classList.toggle('lit',item?.state==='active'&&!!item.acknowledged_at);show('scanStart',held);
  }
  function labels(back,ready=true){
    $('scanCapture').textContent=back?'📷 Capture back':'📷 Capture front';$('scanUpload').textContent=back?'🖼 Upload back':'🖼 Upload front';
    $('scanCapture').disabled=$('scanUpload').disabled=!ready;
  }
  $('scanClose').onclick=$('scanDone').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{hidden=true;dismiss();});
  $('scanCapture').onclick=capture;$('scanUpload').onclick=upload;$('scanCancel').onclick=cancel;$('scanStart').onclick=startLine;
  return {
    labels,
    // Called at the press itself, before the capture service has answered.
    begin(step,face,file,liveView){
      dismiss();hidden=false;startedAt=Date.now();timed=`local${face}`;phase='';
      if(file)stage(`file-${startedAt}`,file);
      else{stage(`live-${startedAt}`);if(liveView){const canvas=$('scanPhoto');canvas.width=liveView.width;canvas.height=liveView.height;canvas.getContext('2d').drawImage(liveView,0,0);$('scanStage').classList.add('has-photo');}}
      working(step,face,'');
    },
    progress(s){
      dismiss();
      const step=s.state==='submitting'?'submitting':s.state==='capturing'?'capturing':s.step==='uploading'?'uploading':'scanning';
      // Replaces the live view with the photo that was taken. An uploaded file is already showing.
      if(s.photo&&!stageShows.startsWith('file-'))stage(s.photo,photo(s.photo));
      working(step,s.face || 'back',s.cloth_id);
    },
    // The front is scanned, or a back failed and is still needed.
    needBack(s){
      hidden=false;layout('awaiting_back',s.error?'The back needs another photo':'Now flip the cloth',s.cloth_id);steps(2);
      $('scanFlipText').textContent=s.error || 'The front is done. Turn the cloth over, then capture or upload the back.';$('scanFlip').classList.toggle('error',!!s.error);
      faceCards(s.faces);labels(true);open();
    },
    done(s){
      if(result?.cloth_id!==s.last_result.cloth_id)dismiss();
      hidden=false;result=s.last_result;const info=CLASSIFICATIONS[result.status];
      layout('done','Detection result',result.cloth_id);steps(-1,5);
      $('scanVerdict').className=`scan-verdict ${result.status}`;$('scanIcon').textContent=ICONS[result.status];$('scanName').textContent=info.label;
      const names=[...new Set((result.defects || []).map(x=>defectName(x.type)))];
      $('scanSummary').textContent=names.length?names.join(', '):info.description;
      $('scanLight').textContent='';faceCards(result.faces || s.faces);labels(false);light();open();
    },
    failed(message,back){dismiss();hidden=false;layout('failed','The scan did not finish','');steps(-1,0);$('scanErrorText').textContent=message;labels(back);open();},
    // Another screen finished or cancelled what this window was waiting for.
    idle(){if(phase==='awaiting_back'&&dialog.open){phase='';dialog.close();}},
    update(next){snapshot=next;light();},
    close(){if(dialog.open)dialog.close();}
  };
}
