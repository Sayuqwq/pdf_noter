import {readingBounds,readingPointer,toScreen,viewTurns} from './view-rotation.js';
import {mergeTextFragments} from './text-fragments.js';
import {characterEdge,pageCaret,wordFragment} from './pdf-text-geometry.js';
import {LEAF_STYLES} from './annotation-editor.js';
import {cardTypeLabel} from './card-dom.js';
import {pageTextIndexes,partAt,rangeFromQuote,wordsForRect} from './highlight-range.js';

// PDF-specific adapter for LeafNote's range handles and overlapping-mark picker.
// The adapter owns only temporary DOM/preview state; the host owns note history.
export function createHighlightControls({workspace,reader,getSession,getNote,isEditing=()=>false,onSelect=()=>{},onClear=()=>{},onCommit=()=>{},onPreview=()=>{},onError=()=>{}}) {
  const controls=document.createElement('div');controls.className='highlight-range-controls';controls.hidden=true;
  const start=document.createElement('button'),end=document.createElement('button');
  for(const [button,side,label] of [[start,'start','调整标记起点'],[end,'end','调整标记终点']]) {
    button.type='button';button.className=`range-handle ${side}`;button.setAttribute('aria-label',label);controls.append(button);
  }
  const picker=document.createElement('div');picker.className='highlight-picker';picker.hidden=true;picker.setAttribute('role','dialog');picker.setAttribute('aria-label','选择重叠标记');
  document.body.append(controls,picker);
  let drag=null,frame=0,pickerSession=null,pickerIds=[],pickerSignature='',pickerPoint=null,rangeCache=null,suppressClickUntil=0;
  const ui=()=>workspace.uiScale||1;
  const selected=()=>{const session=getSession();return session?.selected?getNote(session.selected):null;};
  function rangeFor(note) {
    if(reader.isTranslatedPage?.(note.pageIndex))return null;
    const page=reader.pages?.[note.pageIndex];if(!page?.textLoaded||!page.words?.length||page.words.length>50000||!page.el.isConnected)return null;
    const session=getSession(),key=JSON.stringify([note.rects||[],note.quote||'']);
    if(rangeCache&&rangeCache.session===session&&rangeCache.id===note.id&&rangeCache.key===key&&rangeCache.page===page&&rangeCache.text===page.text&&rangeCache.version===page.textVersion)return rangeCache.range?{page,range:rangeCache.range}:null;
    const remember=range=>{rangeCache={session,id:note.id,key,page,text:page.text,version:page.textVersion,range};return range?{page,range}:null;};
    if(note.quote?.trim())return remember(rangeFromQuote(page,note));
    const box=readingBounds(page.el);if(!box.width||!box.height)return null;
    const rectWords=(note.rects||[]).map(r=>({rect:r,indices:new Set(wordsForRect(r,page.words))}));
    const matches=new Map();
    for(const span of page.text.querySelectorAll('span[data-word-index]')) {
      const word=page.words[Number(span.dataset.wordIndex)],node=span.firstChild;if(!word||!node||!word.text?.length)continue;
      const d=word.direction||[1,0],axis=Math.abs(d[0])>=Math.abs(d[1])?0:1,w=word.rect;
      const candidates=rectWords.filter(item=>item.indices.has(Number(span.dataset.wordIndex))).map(item=>item.rect);
      if(!candidates.length)continue;
      // Only partial boundary words need per-character inspection.
      if(candidates.some(r=>r[axis]<=w[axis]+.000001&&r[axis]+r[axis+2]>=w[axis]+w[axis+2]-.000001)){
        matches.set(node,{first:0,last:word.text.length});continue;
      }
      // Bound a single malformed, huge word without limiting normal selections.
      if(word.text.length>5000)return remember(null);
      const chars=[];
      for(let i=0;i<word.text.length;i++) {
        const center=(characterEdge(word,i)+characterEdge(word,i+1,true))/2;
        if(candidates.some(r=>center>=r[axis]-.00001&&center<=r[axis]+r[axis+2]+.00001))chars.push(i);
      }
      if(chars.length)matches.set(node,{first:chars[0],last:chars.at(-1)+1});
    }
    if(!matches.size)return remember(null);
    let range=null,fewestGaps=Infinity;
    for(const index of pageTextIndexes(page)){
      const selected=index.nodes.filter(part=>matches.has(part.node));
      if(!selected.length)continue;
      const first=selected[0],last=selected.at(-1),gaps=last.order-first.order+1-selected.length;
      if(gaps<fewestGaps){
        range={index,start:first.start+matches.get(first.node).first,end:last.start+matches.get(last.node).last};
        fewestGaps=gaps;
        if(!gaps)break;
      }
    }
    return remember(range);
  }
  function patchFor(page,range) {
    const fragments=[];
    const first=partAt(range.index,range.start),last=partAt(range.index,range.end,true);
    for(let i=first.order;i<=last.order;i++) {
      const {word,start}=range.index.nodes[i];
      const from=Math.max(0,range.start-start),to=Math.min(word.text.length,range.end-start);
      if(from>=to)continue;
      const fragment=wordFragment(word,from,to);
      if(fragment.rect[2]>0&&fragment.rect[3]>0)fragments.push(fragment);
    }
    const quote=range.index.text.slice(range.start,range.end).trim();if(!quote||quote.length>100000||!fragments.length)return null;
    return {quote,rects:mergeTextFragments(fragments,[page.geometry.width,page.geometry.height])};
  }
  function endpoint(page,range,side) {
    const {word,start}=partAt(range.index,range[side],side==='end');
    const edge=characterEdge(word,range[side]-start,side==='end');
    const b=readingBounds(page.el),r=word.markRect||word.rect,d=word.direction||[1,0];
    if(Math.abs(d[0])>=Math.abs(d[1]))return {x:b.left+b.width*edge,y:b.top+b.height*(r[1]+r[3]/2)};
    return {x:b.left+b.width*(r[0]+r[2]/2),y:b.top+b.height*edge};
  }
  function releaseClickPoint() {
    for(const button of [start,end])button.style.removeProperty('--range-handle-hit');
  }
  function place(button,point,avoid) {
    button.style.removeProperty('--range-handle-hit');
    if(!point){button.hidden=true;return;}
    const view=readingBounds(workspace.viewport);button.hidden=point.x<view.left||point.x>view.right||point.y<view.top||point.y>view.bottom;
    button.style.cursor=viewTurns()%2?"ns-resize":"";
    point=toScreen(point.x,point.y);
    if(avoid)avoid=toScreen(avoid.x,avoid.y);
    button.style.left=`${point.x/ui()}px`;button.style.top=`${point.y/ui()}px`;
    if(avoid && !button.hidden){
      // Cut only the first click out of the invisible hit area. The visible
      // handle and its drag origin stay on the exact character endpoint.
      const size=button.offsetWidth, gap=4/ui();
      const x=size/2+(avoid.x-point.x)/ui(), y=size/2+(avoid.y-point.y)/ui();
      if(x>=-gap && y>=-gap && x<=size+gap && y<=size+gap){
        const outline=`M0 0H${size}V${size}H0Z`, hole=`M${x-gap} ${y-gap}h${2*gap}v${2*gap}h${-2*gap}Z`;
        button.style.setProperty('--range-handle-hit',`path(evenodd, "${outline} ${hole}")`);
      }
    }
  }
  let textPointer=null,selectionHidden=false;
  const inPageText=node=>(node?.nodeType===1?node:node?.parentElement)?.closest('.pdf-text-layer');
  function selectingText(){
    const selection=window.getSelection();
    return textPointer!==null||!!(selection&&!selection.isCollapsed&&inPageText(selection.anchorNode));
  }
  function textDown(event){
    if(event.button!==0||!event.isPrimary||drag||!inPageText(event.target))return;
    textPointer=event.pointerId;controls.hidden=true;
  }
  function textUp(event){
    if(textPointer===null||event.pointerId!=null&&textPointer!==event.pointerId)return;
    textPointer=null;render();
  }
  function selectionChanged(){
    if(!drag&&selected()?.type==='highlight'&&selectingText()!==selectionHidden)render();
  }
  const selectionEvents=new AbortController(),capture={capture:true,signal:selectionEvents.signal};
  window.addEventListener('pointerdown',textDown,capture);
  for(const type of ['pointerup','pointercancel','blur'])window.addEventListener(type,textUp,capture);
  document.addEventListener('selectionchange',selectionChanged,capture);
  function render() {
    const session=getSession(),note=selected();
    if(!note||rangeCache?.session!==session||rangeCache?.page!==reader.pages[note.pageIndex])rangeCache=null;
    if(drag&&(drag.session!==session||note?.id!==drag.id||isEditing()))cancel();
    if(pickerSession&&(pickerSession!==session||pickerSignature!==signature(pickerIds)||!sameHits()))hidePicker();
    selectionHidden=!drag&&note?.type==='highlight'&&selectingText();
    if(selectionHidden){controls.hidden=true;return;}
    const active=drag?{page:drag.page,range:drag.range}:note?.type==='highlight'&&!isEditing()?rangeFor(note):null;
    controls.hidden=!active;if(!active)return;
    const avoid=drag?null:reader.pdfLinks.highlightClickPoint(note.id);
    controls.dataset.highlightId=drag?.id||note.id;place(start,endpoint(active.page,active.range,'start'),avoid);place(end,endpoint(active.page,active.range,'end'),avoid);
  }
  function release(d){if(controls.hasPointerCapture(d.pointerId))controls.releasePointerCapture(d.pointerId);}
  function cancel() {
    if(!drag)return;const d=drag;drag=null;suppressClickUntil=performance.now()+350;cancelAnimationFrame(frame);frame=0;d.untrack();delete controls.dataset.dragging;release(d);onPreview(d.id,null,d.session);
    const toolbar=document.querySelector('#annotation-popover');if(toolbar)toolbar.style.visibility='';render();
  }
  function begin(event,side) {
    const session=getSession(),note=selected();if(event.button!==0||drag||!session||!note||note.type!=='highlight'||isEditing())return;
    const found=rangeFor(note);if(!found)return;
    const p=endpoint(found.page,found.range,side);if(!p)return;
    event.preventDefault();event.stopImmediatePropagation();hidePicker();
    drag={session,id:note.id,page:found.page,range:found.range,original:found.range,textVersion:found.page.textVersion,side,pointerId:event.pointerId,x:readingPointer(event).clientX,y:readingPointer(event).clientY,dx:readingPointer(event).clientX-p.x,dy:readingPointer(event).clientY-p.y,expected:structuredClone(note.rects),patch:null};
    getSelection()?.removeAllRanges();const toolbar=document.querySelector('#annotation-popover');if(toolbar)toolbar.style.visibility='hidden';
    drag.untrack=workspace.trackObjectDrag(event,remember,up);
    controls.dataset.dragging='';controls.setPointerCapture(event.pointerId);schedule();
  }
  function update() {
    const d=drag;if(!d||d.session!==getSession()||selected()?.id!==d.id||!d.page.el.isConnected||!d.page.textLoaded||d.page.textVersion!==d.textVersion){cancel();return;}
    const box=readingBounds(d.page.el),x=Math.max(box.left+1,Math.min(box.right-1,d.x-d.dx)),y=Math.max(box.top+1,Math.min(box.bottom-1,d.y-d.dy));
    const caret=pageCaret(d.page,x,y,box);if(!caret)return;
    const part=d.original.index.byNode.get(caret.node);if(!part)return;
    let offset=part.start+caret.offset;
    if(d.side==='start'&&offset===part.end)offset=d.original.index.nodes[part.order+1]?.start??offset;
    if(d.side==='end'&&offset===part.start)offset=d.original.index.nodes[part.order-1]?.end??offset;
    if(offset===d.range[d.side])return;
    const next={...d.original,[d.side]:offset};if(next.end<=next.start)return;
    const patch=patchFor(d.page,next);if(!patch)return;
    d.range=next;d.patch=patch;onPreview(d.id,patch,d.session);
  }
  function schedule(){if(drag&&!frame)frame=requestAnimationFrame(tick);}
  function tick() {
    frame=0;if(!drag)return;const view=readingBounds(workspace.viewport),margin=28;
    const speed=drag.y<view.top+margin?-Math.min(18,(view.top+margin-drag.y)/3):drag.y>view.bottom-margin?Math.min(18,(drag.y-view.bottom+margin)/3):0;
    const previous=workspace.viewport.scrollTop;
    if(speed&&!drag.panning)workspace.viewport.scrollTop+=speed/workspace.ratio();
    update();if(drag)render();
    if(workspace.viewport.scrollTop!==previous)schedule();
  }
  function remember(event){drag.x=readingPointer(event).clientX;drag.y=readingPointer(event).clientY;drag.panning=!!(event.buttons&2);schedule();}
  function move(event){if(!drag||event.pointerId!==drag.pointerId)return;event.preventDefault();event.stopImmediatePropagation();remember(event);}
  function up(event){
    if(!drag||event.pointerId!==drag.pointerId)return;event.preventDefault();event.stopImmediatePropagation();drag.x=readingPointer(event).clientX;drag.y=readingPointer(event).clientY;update();if(!drag)return;
    const d=drag,patch=d.patch,unchanged=d.range[d.side]===d.original[d.side];suppressClickUntil=performance.now()+350;cancel();if(!patch||unchanged||d.session!==getSession())return;
    try{Promise.resolve(onCommit(d.id,patch,d.expected,d.session)).catch(onError);}catch(error){onError(error);}
  }
  function signature(ids){return JSON.stringify(ids.map(id=>{const n=getNote(id);return n&&[n.id,n.pageIndex,n.rects,n.style,n.color,n.quote,n.comment];}));}
  function sameHits(){
    if(!pickerPoint)return true;
    const index=getNote(pickerIds[0])?.pageIndex,box=reader.getPageClientRect(index);
    if(!box?.width||!box.height)return false;
    const hits=reader.sourceHits(index,(pickerPoint.x-box.left)/box.width,(pickerPoint.y-box.top)/box.height,box.width);
    return hits.length===pickerIds.length&&hits.every((note,i)=>note.id===pickerIds[i]);
  }
  function hidePicker(){pickerSession=null;pickerIds=[];pickerSignature='';pickerPoint=null;picker.hidden=true;picker.replaceChildren();}
  function showPicker(ids,point,choose=null) {
    cancel();hidePicker();const session=getSession(),records=ids.map(id=>getNote(id)).filter(Boolean);if(!session||!records.length)return;
    if(choose)picker.dataset.objectChoice='true';else delete picker.dataset.objectChoice;
    if(records.length===1){(choose||onSelect)(records[0].id);return;}
    if(!choose&&onClear()===false)return;
    pickerSession=session;pickerIds=records.map(n=>n.id);pickerSignature=signature(pickerIds);pickerPoint=point?{x:point.x,y:point.y}:null;
    const header=document.createElement('div');header.className='highlight-picker-header';const title=document.createElement('span');title.textContent=`此处有 ${records.length} 条标记`;
    const close=document.createElement('button');close.type='button';close.className='highlight-picker-close';close.setAttribute('aria-label','关闭标记选择');close.textContent='×';close.addEventListener('click',hidePicker);header.append(title,close);
    const list=document.createElement('div');list.className='highlight-choices';const brief=text=>String(text||'').replace(/\s+/g,' ').trim().slice(0,180);
    records.forEach((note,index)=>{const choice=document.createElement('button');choice.type='button';choice.className='highlight-choice';choice.dataset.highlightId=note.id;
      const kind=note.type==='highlight'?(LEAF_STYLES[note.style]||LEAF_STYLES.light):cardTypeLabel(note.type);
      const label=document.createElement('span');label.className='highlight-choice-label';const dot=document.createElement('span');dot.className='highlight-choice-dot';if(/^#[\da-f]{6}$/i.test(note.color||''))dot.style.background=note.color;dot.setAttribute('aria-hidden','true');label.append(dot,document.createTextNode(`${index+1} · ${kind}`));
      const quote=document.createElement('span');quote.className='highlight-choice-quote';quote.textContent=brief(note.quote);const comment=document.createElement('span');comment.className='highlight-choice-comment';comment.textContent=brief(note.comment)||'未填写批注';choice.append(label,quote,comment);
      const confirm=()=>{const valid=pickerSession===getSession()&&getNote(note.id);hidePicker();if(valid)(choose||onSelect)(note.id);};
      choice.addEventListener(choose?'dblclick':'click',confirm);
      if(choose)choice.addEventListener('click',event=>{if(event.detail===0)confirm();});
      list.append(choice);
    });
    if(point)point=toScreen(point.x,point.y);
    picker.append(header,list);picker.hidden=false;const box=picker.getBoundingClientRect(),x=point?.x??innerWidth/2,y=point?.y??innerHeight/2;
    picker.style.left=`${Math.max(8,Math.min(innerWidth-box.width-8,x))/ui()}px`;picker.style.top=`${Math.max(8,y-box.height-10>=8?y-box.height-10:Math.min(innerHeight-box.height-8,y+10))/ui()}px`;
    list.firstElementChild?.focus({preventScroll:true});
  }
  function key(event){
    if(event.key==='Escape'&&drag){event.preventDefault();event.stopImmediatePropagation();cancel();return;}
    if(picker.hidden)return;
    if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();hidePicker();return;}
    if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
    const choices=[...picker.querySelectorAll('.highlight-choice')],i=choices.indexOf(document.activeElement);if(!choices.length)return;
    const index=event.key==='Home'?0:event.key==='End'?choices.length-1:event.key==='ArrowDown'?(i+1)%choices.length:(i<=0?choices.length-1:i-1);
    event.preventDefault();event.stopImmediatePropagation();choices[index].focus({preventScroll:true});choices[index].scrollIntoView({block:'nearest'});
  }
  function outside(event){if(!drag)suppressClickUntil=0;if(!picker.hidden&&!picker.contains(event.target))hidePicker();}
  function click(event){if(performance.now()<suppressClickUntil){suppressClickUntil=0;event.preventDefault();event.stopImmediatePropagation();}}
  function scrolled(){if(pickerSession)hidePicker();}
  function lost(event){if(drag&&event.pointerId===drag.pointerId)cancel();}
  function destroy(){selectionEvents.abort();cancel();hidePicker();rangeCache=null;window.removeEventListener('pointermove',move,true);window.removeEventListener('pointerup',up,true);window.removeEventListener('pointercancel',lost,true);window.removeEventListener('keydown',key,true);window.removeEventListener('pointerdown',outside,true);window.removeEventListener('click',click,true);window.removeEventListener('blur',cancel);window.removeEventListener('resize',render);workspace.viewport.removeEventListener('scroll',scrolled);controls.remove();picker.remove();}
  start.addEventListener('pointerdown',event=>begin(event,'start'));end.addEventListener('pointerdown',event=>begin(event,'end'));
  controls.addEventListener('lostpointercapture',lost);
  window.addEventListener('pointermove',move,true);window.addEventListener('pointerup',up,true);window.addEventListener('pointercancel',lost,true);window.addEventListener('keydown',key,true);window.addEventListener('pointerdown',outside,true);window.addEventListener('click',click,true);window.addEventListener('blur',cancel);window.addEventListener('resize',render);workspace.viewport.addEventListener('scroll',scrolled,{passive:true});
  return {render,cancel,hidePicker,showPicker,releaseClickPoint,destroy,get dragging(){return !!drag;},get editingPageIndex(){return drag?.page.index;},get editingId(){return drag?.id;}};
}
