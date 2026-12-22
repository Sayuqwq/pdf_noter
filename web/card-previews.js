import {readingBounds,readingPointer} from './view-rotation.js';
// Flatten reading cards at overview size. A ready miniature contains the real
// typeset card; active controls always use the original DOM. Only nearby cards
// enter the idle queue. A card owns its pixels until its content or size changes.
const SVG='http://www.w3.org/2000/svg';
const raster=.32, budget=12*1024*1024, maxCards=320;
const overviewLimit=.25;
const serializer=new XMLSerializer();
let rules;
function snapshotCSS(){
  if(rules)return rules;
  // The same rich-text rules control lists, inline Markdown, tables and diagrams.
  // Reading geometry is shared with the card measurement surface.
  const styles=['*{box-sizing:border-box}button{font:inherit;color:inherit;border:0;background:transparent}svg.icon{width:18px;height:18px;stroke:currentColor;stroke-width:1.65;fill:none;stroke-linecap:round;stroke-linejoin:round}[hidden]{display:none!important}'];
  for(const sheet of document.styleSheets){
    if(sheet.ownerNode?.hasAttribute('data-leaf-typography')){styles.push(sheet.ownerNode.textContent);continue;}
    if(!sheet.href?.endsWith('/annotation-editor.css'))continue;
    for(const rule of sheet.cssRules)if(/card-|note-card|leafnote-richtext/.test(rule.selectorText||''))styles.push(rule.cssText);
  }
  rules=styles.join('\n');return rules;
}

function cardFragment(card,w,h){
  if(!w||!h)return null;
  const width=Math.max(1,Math.ceil(w*raster)),height=Math.max(1,Math.ceil(h*raster));
  if(width*height>500000 || width>2048 || height>2048)return null;
  const css=getComputedStyle(card),fo=document.createElementNS(SVG,'foreignObject');
  fo.setAttribute('width',w);fo.setAttribute('height',h);
  const root=document.createElement('div');root.className='bookx-card-measure';fo.append(root);
  const copy=document.createElement('article');copy.className='note-card';
  // The real card paints its shadow, fill, selection and borders. Keep their
  // measured insets in the image, without baking theme or ownership into them.
  Object.assign(copy.style,{position:'relative',width:w+'px',height:h+'px',minWidth:'0',maxWidth:'none',minHeight:'0',
    boxShadow:'none',background:'transparent',borderWidth:css.borderWidth,borderColor:'transparent',color:css.color,
    fontFamily:css.fontFamily,fontSize:css.fontSize,lineHeight:css.lineHeight});
  copy.style.setProperty('--mark',css.getPropertyValue('--mark'));
  copy.style.setProperty('--leafnote-font-size','15px');
  root.append(copy);
  for(const child of card.children)if(child.matches('.card-content,.card-drag-strip'))copy.append(child.cloneNode(true));
  for(const hidden of copy.querySelectorAll('[hidden]'))hidden.remove();
  for(const link of copy.querySelectorAll('a[href]'))link.removeAttribute('href');
  const images=[...card.querySelectorAll('img')];
  const copies=copy.querySelectorAll('img');
  if(images.length!==copies.length)return null;
  for(const [i,img] of images.entries()){
    if(!img.complete||!img.naturalWidth||!img.offsetWidth)return null;
    const canvas=document.createElement('canvas'), k=Math.min(1,256/Math.max(img.naturalWidth,img.naturalHeight));
    canvas.width=Math.max(1,Math.round(img.naturalWidth*k));canvas.height=Math.max(1,Math.round(img.naturalHeight*k));
    canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height);
    copies[i].style.width=img.offsetWidth+'px';copies[i].style.height=img.offsetHeight+'px';copies[i].src=canvas.toDataURL();
  }
  return {card,fo,w,h,width,height};
}

// Rasterize several real cards in one image document. The shared stylesheet
// is parsed once per group. Each card receives its own replaceable bitmap.
async function rasterGroup(group,encode){
  const svg=document.createElementNS(SVG,'svg');
  const style=document.createElementNS(SVG,'style');style.textContent=snapshotCSS();svg.append(style);
  let y=0,width=0;
  for(const tile of group){
    const view=document.createElementNS(SVG,'svg');view.setAttribute('y',y);
    view.setAttribute('width',tile.width);view.setAttribute('height',tile.height);
    view.setAttribute('viewBox',`0 0 ${tile.w} ${tile.h}`);view.setAttribute('preserveAspectRatio','none');
    view.append(tile.fo);svg.append(view);tile.y=y;y+=tile.height;width=Math.max(width,tile.width);
  }
  svg.setAttribute('width',width);svg.setAttribute('height',y);
  const image=new Image();
  image.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(serializer.serializeToString(svg));
  await image.decode();
  const atlas=new OffscreenCanvas(width,y);
  atlas.getContext('2d',{willReadFrequently:true}).drawImage(image,0,0);
  return encode(atlas.transferToImageBitmap(),group.map(({width,height,y})=>({width,height,y})));
}

export function createCardPreviews(board,{scale,inRange,viewport,sheet,available,cameraMoving,room,record}){
  let near=null,queue=new Set(),bytes=0,idle=0,timer=0,serial=0;
  const entries=new Map(),jobs=new Map(),pendingEncodes=new Map(),quick=new Map();
  let failed=new WeakSet(),worker=null,sequence=0;
  function stopWorker(){
    worker?.terminate();worker=null;
    for(const task of pendingEncodes.values())task.reject(Error('Card preview cancelled'));
    pendingEncodes.clear();
  }
  function encode(bitmap,tiles){
    if(!worker){
      worker=new Worker(new URL('./card-preview-worker.js',import.meta.url));
      worker.onmessage=({data})=>{
        const task=pendingEncodes.get(data.id);if(!task)return;
        pendingEncodes.delete(data.id);
        if(data.blobs)task.resolve(data.blobs);else task.reject(Error('Card preview unavailable'));
      };
      worker.onerror=stopWorker;
    }
    return new Promise((resolve,reject)=>{
      const id=++sequence;pendingEncodes.set(id,{resolve,reject});
      try{worker.postMessage({id,bitmap,tiles},bitmap?[bitmap]:[]);}
      catch(error){pendingEncodes.delete(id);bitmap?.close();reject(error);}
    });
  }
  let quickBytes=0;
  function clearQuick(card){
    const preview=quick.get(card);if(!preview)return;
    quick.delete(card);
    if(preview.url){quickBytes-=preview.bytes;URL.revokeObjectURL(preview.url);}
    card.style.removeProperty('--overview-first-paint');delete card.dataset.firstPaint;
  }
  function prepareText(card,w,h){
    if(quick.has(card)||entries.has(card)||!w||!h)return;
    const note=record(card),widthPixels=Math.ceil(w*.125),heightPixels=Math.ceil(h*.125);
    if(!note?.comment||widthPixels*heightPixels>16000||card.querySelector('.card-asset,.leafnote-flowchart,table'))return;
    const meta=[card.querySelector('.card-page').textContent,card.querySelector('.card-date').textContent,note.quote].filter(Boolean).join('   ');
    const tile={w,h,widthPixels,heightPixels,meta:meta.slice(0,120),text:note.comment.slice(0,1800)};
    quick.set(card,tile);return {card,tile};
  }
  async function paintText(group){
    try{
      const blobs=await encode(null,group.map(item=>item.tile));
      for(const [i,{tile,card}] of group.entries()){
        if(quick.get(card)!==tile)continue;
        const cost=4*tile.widthPixels*tile.heightPixels+blobs[i].size;
        if(bytes+quickBytes+cost>Math.min(budget,room())){clearQuick(card);continue;}
        tile.url=URL.createObjectURL(blobs[i]);tile.bytes=cost;quickBytes+=cost;
        card.style.setProperty('--overview-first-paint',`url("${tile.url}")`);card.dataset.firstPaint='';
      }
    }catch{for(const {card,tile} of group)if(quick.get(card)===tile)clearQuick(card);}
  }
  function discard(card){
    clearQuick(card);
    const pixels=entries.get(card);
    if(pixels){
      bytes-=pixels.bytes;entries.delete(card);delete card.dataset.overviewPixels;
      card.style.removeProperty('--overview-pixels');
      URL.revokeObjectURL(pixels.url);
    }
    failed.delete(card);const pending=jobs.get(card);if(pending)pending.cancelled=true;
  }
  function reset(){
    serial++;near=null;queue.clear();cancelIdleCallback(idle);idle=0;clearTimeout(timer);delete board.dataset.overview;delete board.dataset.tiny;delete board.dataset.keyboard;clearPointer();
    for(const card of entries.keys())discard(card);
    for(const card of quick.keys())clearQuick(card);
    for(const pending of jobs.values())pending.cancelled=true;timer=0;failed=new WeakSet();stopWorker();
  }
  function trim(limit){
    for(const card of quick.keys()){if(bytes+quickBytes<=limit)break;clearQuick(card);}
    while(bytes>limit&&entries.size)discard(entries.keys().next().value);
  }
  function publish(tile,blob){
    const {card,width,height,w,h}=tile;
    const cost=4*width*height+blob.size,limit=Math.min(budget,room());
    if(cost>limit)return;
    clearQuick(card);trim(limit-cost);
    if(entries.size>=maxCards)discard(entries.keys().next().value);
    const url=URL.createObjectURL(blob);
    entries.set(card,{w,h,url,bytes:cost});bytes+=cost;
    card.style.setProperty('--overview-pixels',`url("${url}")`);card.dataset.overviewPixels='';
  }
  async function capture(group){
    const tokens=group.map(({card,w,h})=>{const token={serial,w,h};jobs.set(card,token);return token;});
    try{
      const results=await rasterGroup(group,(bitmap,tiles)=>{
        if(tokens.every(t=>t.cancelled||t.serial!==serial)){bitmap.close();return [];}
        return encode(bitmap,tiles);
      });
      group.forEach(({card},i)=>{
        const pixels=results[i],token=tokens[i];
        if(token.cancelled||token.serial!==serial||!card.isConnected)return;
        if(pixels)publish(group[i],pixels);else failed.add(card);
      });
    }catch{for(const {card} of group)if(!jobs.get(card)?.cancelled){failed.add(card);clearQuick(card);}}
    finally{
      for(const {card} of group){
        const token=jobs.get(card);jobs.delete(card);
        if(token?.cancelled&&token.serial===serial&&card.isConnected)queue.add(card);
      }
      start();
    }
  }
  function start(){
    if(idle||jobs.size>=24||!queue.size||!available()||cameraMoving())return;
    // The text pass is enough while the camera is moving. Prioritized diagrams
    // and other cards without that pass can still be prepared in spare time.
    if(timer&&quick.get(queue.values().next().value)?.url)return;
    idle=requestIdleCallback(deadline=>{
      idle=0;if(!available()||cameraMoving())return;
      // While input is arriving, admit only a small group in a genuine idle
      // interval. A continuous cold pan can thus catch up without a forced job.
      if(timer&&(jobs.size||deadline.timeRemaining()<5)){if(!jobs.size)start();return;}
      const started=performance.now(),group=[];
      let height=0,pixels=0;
      for(const card of queue){
        if(height>=1536||pixels>=250000||group.length>=(timer?2:12)||timer&&quick.get(card)?.url)break;
        queue.delete(card);
        if(!card.isConnected||entries.has(card)||failed.has(card)||jobs.has(card))continue;
        if(card.querySelector('.leafnote-flowchart[data-flowchart-state="loading"]'))continue;
        try{
          const size=sizes.get(card);
          const tile=size&&cardFragment(card,size.w,size.h);
          if(tile){group.push(tile);height+=tile.height;pixels+=tile.width*tile.height;}
          else {failed.add(card);clearQuick(card);}
        }catch{failed.add(card);clearQuick(card);}
        if(performance.now()-started>(timer?1:3))break;
      }
      if(group.length)capture(group);
      start();
    },timer?{}:{timeout:250});
  }
  function plan(force=false){
    const z=scale();if(!available()){delete board.dataset.overview;return;}
    // The camera already has a composited surface. Resume prefetch at the
    // settled scale instead of measuring or rasterizing cards mid-flight.
    if(cameraMoving())return;
    const overview=z<overviewLimit,tiny=z<=.125;board.toggleAttribute('data-overview',overview);board.toggleAttribute('data-tiny',tiny);
    const top=viewport.scrollTop/z,h=viewport.clientHeight/z;
    if(!force&&near&&near.z===z&&top>=near.low&&top+h<=near.high){start();return;}
    const a=top-.8*h,b=top+1.8*h;
    near={z,low:top-.35*h,high:top+1.35*h,first:a,last:b};
    const visible=[],around=[];
    for(const item of inRange(a,b)){
      if(!item)continue;
      const {card,box,isLink}=item;
      if(isLink||box.bottom<=a||box.top>=b)continue;
      if(!failed.has(card))(box.bottom>=top&&box.top<=top+h?visible:around).push(item);
    }
    const middle=top+h/2;
    const distance=item=>Math.abs((item.box.top+item.box.bottom)/2-middle);
    for(const item of visible)item.previewPriority=item.card.querySelector('.leafnote-flowchart,table,.card-asset')?0:1;
    queue=new Set();
    const wanted=new Set(),text=[];
    for(const {card} of [...visible.sort((a,b)=>a.previewPriority-b.previewPriority||distance(a)-distance(b)),...around.sort((a,b)=>distance(a)-distance(b))].slice(0,overview?maxCards:24)){
      wanted.add(card);
      const size=sizes.get(card);
      if(tiny&&size){const item=prepareText(card,size.w,size.h);if(item)text.push(item);}
      if(entries.has(card)){const image=entries.get(card);entries.delete(card);entries.set(card,image);}
      else if(!jobs.has(card))queue.add(card);
    }
    for(let i=0;i<text.length;i+=24)paintText(text.slice(i,i+24));
    for(const card of quick.keys())if(!tiny||!wanted.has(card))clearQuick(card);
    start();
  }
  function changed(items){
    if(!near||items.length>24){plan(true);return;}
    if(!available()||cameraMoving()||!board.hasAttribute('data-overview'))return;
    const text=[];
    for(const item of items){
      if(!item||item.isLink)continue;
      const {card,box}=item;
      if(box.bottom<=near.first||box.top>=near.last){queue.delete(card);continue;}
      if(entries.has(card)||jobs.has(card)||failed.has(card))continue;
      const size=sizes.get(card);
      if(board.hasAttribute('data-tiny')&&size){
        const initial=prepareText(card,size.w,size.h);
        if(initial)text.push(initial);
      }
      queue.add(card);
    }
    if(text.length)paintText(text);
    start();
  }
  function motion(){
    if(!available() || (scale()>=overviewLimit&&!board.hasAttribute('data-overview')))return;
    clearTimeout(timer);timer=setTimeout(()=>{timer=0;plan(true);},180);
  }
  const sizes=new WeakMap();
  function resized(card,w,h){
    sizes.set(card,{w,h});
    const canvas=entries.get(card)||jobs.get(card)||quick.get(card);
    if(canvas&&(Math.abs(canvas.w-w)>=1||Math.abs(canvas.h-h)>=1))discard(card);
    const height=h+'px';
    if(card.style.getPropertyValue('--motion-height')!==height)card.style.setProperty('--motion-height',height);
    delete card.dataset.previewMeasuring;
  }
  // Edge handles extend outside the card. Materialize nearby cards before hit
  // testing a press, including the first press after crossing the notes lane.
  // Keyboard traversal always has the full controls at overview size.
  let pointerFrame=0,pointer=null;
  const interactive=new Set();
  function clearPointer(){
    cancelAnimationFrame(pointerFrame);pointerFrame=0;pointer=null;
    for(const card of interactive)delete card.dataset.nearPointer;
    interactive.clear();
  }
  function revealPointer(){
    pointerFrame=0;
    if(!pointer||!board.hasAttribute('data-overview'))return;
    const rect=readingBounds(sheet),unit=rect.width/sheet.offsetWidth;
    if(!unit)return;
    const x=(pointer.clientX-rect.left)/unit,y=(pointer.clientY-rect.top)/unit,margin=8/unit;
    const next=new Set();
    for(const item of inRange(y-margin,y+margin)){
      if(!item||item.isLink)continue;
      const {box,card}=item;
      if(x>=box.left-margin&&x<=box.right+margin&&y>=box.top-margin&&y<=box.bottom+margin)next.add(card);
    }
    for(const card of interactive)if(!next.has(card)){delete card.dataset.nearPointer;interactive.delete(card);}
    for(const card of next)if(!interactive.has(card)){interactive.add(card);card.dataset.nearPointer='';}
  }
  viewport.addEventListener('pointermove',event=>{
    if(event.buttons||!board.hasAttribute('data-overview'))return;
    board.removeAttribute('data-keyboard');pointer={clientX:readingPointer(event).clientX,clientY:readingPointer(event).clientY};
    if(!pointerFrame)pointerFrame=requestAnimationFrame(revealPointer);
  },{passive:true});
  viewport.addEventListener('pointerleave',clearPointer);
  window.addEventListener('keydown',event=>{
    if(event.key==='Tab'&&board.hasAttribute('data-overview'))board.dataset.keyboard='';
  },true);
  // A manually scrolled card keeps its precise inner scroll position during motion.
  board.addEventListener('scroll',event=>{
    const card=event.target.closest?.('.note-card');
    if(card)card.toggleAttribute('data-inner-scroll',[...card.querySelectorAll('.card-scroll,.table-scroll,.leafnote-flowchart')].some(e=>e.scrollTop||e.scrollLeft));
  },true);
  return {plan,changed,motion,reset,discard,resized,trim,get bytes(){return bytes+quickBytes;}};
}
