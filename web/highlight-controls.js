import {mergeTextFragments, selectionTextRect} from './text-fragments.js';
import {LEAF_STYLES} from './annotation-editor.js';
import {rangeFromQuote,wordsForRect} from './highlight-range.js';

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
  const rect=(r,p)=>[(r.left-p.left)/p.width,(r.top-p.top)/p.height,r.width/p.width,r.height/p.height];
  function rangeFor(note) {
    if(reader.isTranslatedPage?.(note.pageIndex))return null;
    const page=reader.pages?.[note.pageIndex];if(!page?.textLoaded||!page.words?.length||page.words.length>50000||!page.el.isConnected)return null;
    const session=getSession(),key=JSON.stringify([note.rects||[],note.quote||'']);
    if(rangeCache&&rangeCache.session===session&&rangeCache.id===note.id&&rangeCache.key===key&&rangeCache.page===page&&rangeCache.text===page.text&&rangeCache.version===page.textVersion&&(!rangeCache.range||(rangeCache.range.startContainer.isConnected&&rangeCache.range.endContainer.isConnected)))return rangeCache.range?{page,range:rangeCache.range.cloneRange()}:null;
    const absent=()=>{rangeCache={session,id:note.id,key,page,text:page.text,version:page.textVersion,range:null};return null;};
    if(note.quote?.trim()){
      const range=rangeFromQuote(page,note);if(!range)return absent();
      rangeCache={session,id:note.id,key,page,text:page.text,version:page.textVersion,range:range.cloneRange()};return {page,range};
    }
    const box=page.el.getBoundingClientRect();if(!box.width||!box.height)return null;
    const rectWords=(note.rects||[]).map(r=>({rect:r,indices:new Set(wordsForRect(r,page.words))}));
    const matches=[];
    for(const span of page.text.querySelectorAll('span[data-word-index]')) {
      const word=page.words[Number(span.dataset.wordIndex)],node=span.firstChild;if(!word||!node||!word.text?.length)continue;
      const d=word.direction||[1,0],axis=Math.abs(d[0])>=Math.abs(d[1])?0:1,cross=1-axis,w=word.rect;
      const candidates=rectWords.filter(item=>item.indices.has(Number(span.dataset.wordIndex))).map(item=>item.rect);
      if(!candidates.length)continue;
      // Most selected words are fully covered, including the interior of very
      // long selections. Only partial boundary words need character layout.
      if(candidates.some(r=>r[axis]<=w[axis]+.000001&&r[axis]+r[axis+2]>=w[axis]+w[axis+2]-.000001)){
        matches.push({node,first:0,last:word.text.length});continue;
      }
      // Bound a single malformed, huge word without limiting normal selections.
      if(word.text.length>5000)return absent();
      const chars=[];
      for(let i=0;i<word.text.length;i++) {
        const sample=document.createRange();sample.setStart(node,i);sample.setEnd(node,i+1);const bounds=sample.getBoundingClientRect();if(!bounds.width||!bounds.height)continue;
        const c=rect(bounds,box),center=c[axis]+c[axis+2]/2;
        if(candidates.some(r=>center>=r[axis]-.00001&&center<=r[axis]+r[axis+2]+.00001))chars.push(i);
      }
      if(chars.length)matches.push({node,first:chars[0],last:chars.at(-1)+1});
    }
    if(!matches.length)return absent();
    const range=document.createRange();range.setStart(matches[0].node,matches[0].first);range.setEnd(matches.at(-1).node,matches.at(-1).last);
    if(range.collapsed)return absent();
    rangeCache={session,id:note.id,key,page,text:page.text,version:page.textVersion,range:range.cloneRange()};return {page,range};
  }
  function patchFor(page,range) {
    const box=page.el.getBoundingClientRect(),fragments=[];
    for(const span of page.text.querySelectorAll('span[data-word-index]')) {
      const node=span.firstChild,word=page.words[Number(span.dataset.wordIndex)];if(!node||!word||!range.intersectsNode(node))continue;
      const from=range.startContainer===node?range.startOffset:0,to=Math.min(word.text.length,range.endContainer===node?range.endOffset:word.text.length);
      if(from>=to)continue;
      const part=document.createRange();part.setStart(node,from);part.setEnd(node,to);
      for(const b of part.getClientRects()) {
        if(!b.width||!b.height)continue;
        const native=selectionTextRect(rect(b,box),word,from===0,to===word.text.length);
        if(native[2]>0&&native[3]>0)fragments.push({...word,rect:native,startsWord:from===0,endsWord:to===word.text.length});
      }
    }
    const quote=range.toString().trim();if(!quote||quote.length>100000||!fragments.length)return null;
    return {quote,rects:mergeTextFragments(fragments,[page.geometry.width,page.geometry.height])};
  }
  function endpoint(range,side,page) {
    const node=side==='start'?range.startContainer:range.endContainer,offset=side==='start'?range.startOffset:range.endOffset;
    const span=node.parentElement?.closest('span[data-word-index]'),word=page.words[Number(span?.dataset.wordIndex)];if(!word||!node.length)return null;
    const n=Math.max(0,Math.min(node.length-1,side==='start'?offset:offset-1)),part=document.createRange();part.setStart(node,n);part.setEnd(node,n+1);const b=part.getBoundingClientRect(),d=word.direction||[1,0];
    const horizontal=Math.abs(d[0])>=Math.abs(d[1]),forward=horizontal?d[0]>=0:d[1]>=0;
    if(horizontal)return {x:(side==='start')===forward?b.left:b.right,y:(b.top+b.bottom)/2};
    return {x:(b.left+b.right)/2,y:(side==='start')===forward?b.top:b.bottom};
  }
  function releaseClickPoint() {
    for(const button of [start,end])button.style.removeProperty('--range-handle-hit');
  }
  function place(button,point,avoid) {
    button.style.removeProperty('--range-handle-hit');
    if(!point){button.hidden=true;return;}
    const view=workspace.viewport.getBoundingClientRect();button.hidden=point.x<view.left||point.x>view.right||point.y<view.top||point.y>view.bottom;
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
  function render() {
    const session=getSession(),note=selected();
    if(!note||rangeCache?.session!==session||rangeCache?.page!==reader.pages[note.pageIndex])rangeCache=null;
    if(drag&&(drag.session!==session||note?.id!==drag.id||isEditing()))cancel();
    if(pickerSession&&(pickerSession!==session||pickerSignature!==signature(pickerIds)||!sameHits()))hidePicker();
    const active=drag?{page:drag.page,range:drag.range}:note?.type==='highlight'&&!isEditing()?rangeFor(note):null;
    controls.hidden=!active;if(!active)return;
    const avoid=drag?null:reader.pdfLinks.highlightClickPoint(note.id);
    controls.dataset.highlightId=drag?.id||note.id;place(start,endpoint(active.range,'start',active.page),avoid);place(end,endpoint(active.range,'end',active.page),avoid);
  }
  function release(d){try{if(d.handle.hasPointerCapture(d.pointerId))d.handle.releasePointerCapture(d.pointerId);}catch{}}
  function cancel() {
    if(!drag)return;const d=drag;drag=null;suppressClickUntil=performance.now()+350;cancelAnimationFrame(frame);frame=0;release(d);onPreview(d.id,null,d.session);
    const toolbar=document.querySelector('#annotation-popover');if(toolbar)toolbar.style.visibility='';render();
  }
  function begin(event,side,handle) {
    const session=getSession(),note=selected();if(event.button!==0||drag||!session||!note||note.type!=='highlight'||isEditing())return;
    const found=rangeFor(note);if(!found)return;
    const p=endpoint(found.range,side,found.page);if(!p)return;
    event.preventDefault();event.stopImmediatePropagation();hidePicker();
    drag={session,id:note.id,page:found.page,range:found.range,original:found.range.cloneRange(),side,handle,pointerId:event.pointerId,x:event.clientX,y:event.clientY,dx:event.clientX-p.x,dy:event.clientY-p.y,expected:structuredClone(note.rects),patch:null};
    getSelection()?.removeAllRanges();const toolbar=document.querySelector('#annotation-popover');if(toolbar)toolbar.style.visibility='hidden';
    handle.setPointerCapture(event.pointerId);frame=requestAnimationFrame(tick);
  }
  function update() {
    const d=drag;if(!d||d.session!==getSession()||selected()?.id!==d.id||!d.page.el.isConnected||!d.range.startContainer.isConnected||!d.range.endContainer.isConnected){cancel();return;}
    const box=d.page.el.getBoundingClientRect(),x=Math.max(box.left+1,Math.min(box.right-1,d.x-d.dx)),y=Math.max(box.top+1,Math.min(box.bottom-1,d.y-d.dy));
    const visible=controls.style.visibility;controls.style.visibility='hidden';let caret;
    try{const p=document.caretPositionFromPoint?.(x,y);if(p)caret={node:p.offsetNode,offset:p.offset};else{const r=document.caretRangeFromPoint?.(x,y);if(r)caret={node:r.startContainer,offset:r.startOffset};}}finally{controls.style.visibility=visible;}
    const span=caret?.node?.parentElement?.closest('span[data-word-index]');if(!span||!d.page.text.contains(span)||caret.node!==span.firstChild)return;
    const word=d.page.words[Number(span.dataset.wordIndex)];if(!word)return;
    const offset=Math.max(0,Math.min(word.text.length,caret.offset)),next=d.original.cloneRange();
    try{
      const position=document.createRange();position.setStart(caret.node,offset);position.collapse(true);
      if(d.side==='start'){const limit=d.original.cloneRange();limit.collapse(false);if(position.compareBoundaryPoints(Range.START_TO_START,limit)>=0)return;next.setStart(caret.node,offset);}
      else{const limit=d.original.cloneRange();limit.collapse(true);if(position.compareBoundaryPoints(Range.START_TO_START,limit)<=0)return;next.setEnd(caret.node,offset);}
    }catch{return;}
    const patch=patchFor(d.page,next);if(!patch)return;
    if(next.startContainer===d.range.startContainer&&next.startOffset===d.range.startOffset&&next.endContainer===d.range.endContainer&&next.endOffset===d.range.endOffset)return;
    d.range=next;d.patch=patch;onPreview(d.id,patch,d.session);render();
  }
  function tick() {
    if(!drag)return;const view=workspace.viewport.getBoundingClientRect(),margin=28;
    const speed=drag.y<view.top+margin?-Math.min(18,(view.top+margin-drag.y)/3):drag.y>view.bottom-margin?Math.min(18,(drag.y-view.bottom+margin)/3):0;
    if(speed)workspace.viewport.scrollTop+=speed/workspace.ratio();update();if(drag)frame=requestAnimationFrame(tick);
  }
  function move(event){if(!drag||event.pointerId!==drag.pointerId)return;event.preventDefault();event.stopImmediatePropagation();drag.x=event.clientX;drag.y=event.clientY;}
  function up(event){
    if(!drag||event.pointerId!==drag.pointerId)return;event.preventDefault();event.stopImmediatePropagation();drag.x=event.clientX;drag.y=event.clientY;update();if(!drag)return;
    const d=drag,patch=d.patch,unchanged=d.range.startContainer===d.original.startContainer&&d.range.startOffset===d.original.startOffset&&d.range.endContainer===d.original.endContainer&&d.range.endOffset===d.original.endOffset;suppressClickUntil=performance.now()+350;cancel();if(!patch||unchanged||d.session!==getSession())return;
    try{Promise.resolve(onCommit(d.id,patch,d.expected,d.session)).catch(onError);}catch(error){onError(error);}
  }
  function signature(ids){return JSON.stringify(ids.map(id=>{const n=getNote(id);return n&&[n.id,n.pageIndex,n.rects,n.style,n.color,n.quote,n.comment];}));}
  function sameHits(){
    if(!pickerPoint)return true;
    if(picker.dataset.objectChoice){
      const index=getNote(pickerIds[0])?.pageIndex,box=reader.getPageClientRect(index);
      if(!box?.width)return false;
      const hits=reader.sourceHits(index,(pickerPoint.x-box.left)/box.width,(pickerPoint.y-box.top)/box.height,box.width);
      return hits.length===pickerIds.length&&hits.every((note,i)=>note.id===pickerIds[i]);
    }
    const hit=(pickerSession.notes||[]).filter(note=>{
      if(note.type!=='highlight'||reader.isTranslatedPage?.(note.pageIndex))return false;const box=reader.getPageClientRect(note.pageIndex);if(!box?.width||!box.height)return false;
      const x=(pickerPoint.x-box.left)/box.width,y=(pickerPoint.y-box.top)/box.height;
      return (reader.getAnnotationRects(note)||[]).some(([left,top,width,height])=>x>=left&&x<=left+width&&y>=top&&y<=top+height);
    }).map(n=>n.id).sort();
    return JSON.stringify(hit)===JSON.stringify([...pickerIds].sort());
  }
  function hidePicker(){pickerSession=null;pickerIds=[];pickerSignature='';pickerPoint=null;picker.hidden=true;picker.replaceChildren();}
  function showPicker(ids,point,choose=null) {
    cancel();hidePicker();const session=getSession(),records=ids.map(id=>getNote(id)).filter(note=>note&&(choose||note.type==='highlight'));if(!session||!records.length)return;
    if(choose)picker.dataset.objectChoice='true';else delete picker.dataset.objectChoice;
    if(records.length===1){(choose||onSelect)(records[0].id);return;}
    if(!choose)onClear();pickerSession=session;pickerIds=records.map(n=>n.id);pickerSignature=signature(pickerIds);pickerPoint=point?{x:point.x,y:point.y}:null;
    const header=document.createElement('div');header.className='highlight-picker-header';const title=document.createElement('span');title.textContent=`此处有 ${records.length} 条标记`;
    const close=document.createElement('button');close.type='button';close.className='highlight-picker-close';close.setAttribute('aria-label','关闭标记选择');close.textContent='×';close.addEventListener('click',hidePicker);header.append(title,close);
    const list=document.createElement('div');list.className='highlight-choices';const brief=text=>String(text||'').replace(/\s+/g,' ').trim().slice(0,180);
    records.forEach((note,index)=>{const choice=document.createElement('button');choice.type='button';choice.className='highlight-choice';choice.dataset.highlightId=note.id;
      const label=document.createElement('span');label.className='highlight-choice-label';const dot=document.createElement('span');dot.className='highlight-choice-dot';if(/^#[\da-f]{6}$/i.test(note.color||''))dot.style.background=note.color;dot.setAttribute('aria-hidden','true');label.append(dot,document.createTextNode(`${index+1} · ${LEAF_STYLES[note.style]||LEAF_STYLES.light}`));
      const quote=document.createElement('span');quote.className='highlight-choice-quote';quote.textContent=brief(note.quote);const comment=document.createElement('span');comment.className='highlight-choice-comment';comment.textContent=brief(note.comment)||'未填写批注';choice.append(label,quote,comment);
      const confirm=()=>{const valid=pickerSession===getSession()&&getNote(note.id);hidePicker();if(valid)(choose||onSelect)(note.id);};
      choice.addEventListener(choose?'dblclick':'click',confirm);
      if(choose)choice.addEventListener('click',event=>{if(event.detail===0)confirm();});
      list.append(choice);
    });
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
  function destroy(){cancel();hidePicker();rangeCache=null;window.removeEventListener('pointermove',move,true);window.removeEventListener('pointerup',up,true);window.removeEventListener('pointercancel',lost,true);window.removeEventListener('keydown',key,true);window.removeEventListener('pointerdown',outside,true);window.removeEventListener('click',click,true);window.removeEventListener('blur',cancel);window.removeEventListener('resize',render);workspace.viewport.removeEventListener('scroll',scrolled);controls.remove();picker.remove();}
  start.addEventListener('pointerdown',event=>begin(event,'start',start));end.addEventListener('pointerdown',event=>begin(event,'end',end));
  for(const button of [start,end])button.addEventListener('lostpointercapture',lost);
  window.addEventListener('pointermove',move,true);window.addEventListener('pointerup',up,true);window.addEventListener('pointercancel',lost,true);window.addEventListener('keydown',key,true);window.addEventListener('pointerdown',outside,true);window.addEventListener('click',click,true);window.addEventListener('blur',cancel);window.addEventListener('resize',render);workspace.viewport.addEventListener('scroll',scrolled,{passive:true});
  return {render,cancel,hidePicker,showPicker,releaseClickPoint,destroy,get dragging(){return !!drag;},get editingId(){return drag?.id;}};
}
