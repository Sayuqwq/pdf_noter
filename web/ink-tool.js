import {readingPointer} from './view-rotation.js';
import {inkBounds, inkHit, inkHasVisiblePixels} from './ink-erasure.js';

/** Erasing previews never mutate the document; a release commits one transaction. */
export function createInkTool({reader,workspace,getSession,beforeGesture,onCommit,onError}) {
  const viewport=workspace.viewport, toolbar=document.querySelector('.tool-bar');
  const diameterControls=document.querySelector('#eraser-diameter-controls');
  const preview=document.createElement('div'),cursor=document.createElement('div');
  preview.id='eraser-size-preview';cursor.id='eraser-cursor';
  for(const ring of [preview,cursor]){
    ring.className='eraser-ring';ring.hidden=true;ring.setAttribute('aria-hidden','true');
    // Outside body: fixed dimensions are screen pixels, independent of software zoom.
    document.documentElement.append(ring);
  }
  let gesture=null,frame=0,cursorFrame=0,timer=0,lastPointer=null;
  const eventPages=new WeakMap();
  const screenDiameter=(index=reader.currentPage)=>getSession().eraserDiameter*reader.getPageScale(index)*workspace.canvasScale*workspace.ratio();
  function circle(element,x,y,diameter) {
    element.style.transform=`translate3d(${x}px,${y}px,0) translate(-50%,-50%)`;
    if(element.style.width!==`${diameter}px`){element.style.width=`${diameter}px`;element.style.height=`${diameter}px`;}
    element.hidden=false;
  }
  function hidePreview(){clearTimeout(timer);timer=0;preview.hidden=true;}
  function hideCursor(){if(cursorFrame)cancelAnimationFrame(cursorFrame);cursorFrame=0;cursor.hidden=true;}
  function showPreview(){
    hidePreview();hideCursor();if(!getSession().doc)return;
    const size=screenDiameter(),box=diameterControls.getBoundingClientRect(),bar=toolbar.getBoundingClientRect();
    const half=size/2, x=Math.max(half+5,Math.min(innerWidth-half-5,(box.left+box.right)/2));
    circle(preview,x,bar.bottom+12+half,size);timer=setTimeout(hidePreview,3000);
  }
  function pageAt(event) {
    if(eventPages.has(event))return eventPages.get(event);
    if(reader.isTranslationTarget?.(event.target))return null;
    // The browser already hit-tested hover events. During pointer capture use
    // the layout map; elementFromPoint was scanning the whole long-document DOM
    // for every hardware sample, including coalesced samples.
    const element=!gesture&&event.target?.closest?.('.pdf-page');
    const page=element&&reader.stage.contains(element)?reader.pages[Number(element.dataset.pageIndex)]:
      (!gesture&&event.target&&event.target!==reader.eraserInput?null:reader.pageAtClientPoint?.(readingPointer(event).clientX,readingPointer(event).clientY));
    const source=page&&!reader.isTranslatedPage?.(page.index)?page:null;
    eventPages.set(event,source);return source;
  }
  function showCursor(event) {
    lastPointer=event;
    if(getSession().tool!=='eraser'||!getSession().doc||!preview.hidden||viewport.classList.contains('panning')){hideCursor();return;}
    const page=pageAt(event);
    if(!page){hideCursor();return;}
    circle(cursor,event.clientX,event.clientY,screenDiameter(page.index));
  }
  function render(changes) {
    const g=gesture;if(!g)return;
    reader.annotations=g.session.notes.flatMap(note=>{
      const entry=g.changes.get(note.id);return entry?(entry.note?[entry.note]:[]):[note];
    });
    reader.renderInkChanges(changes);
  }
  function applyPath(page, points, dirty) {
    const g=gesture;
    if(!g.candidates.has(page.index))g.candidates.set(page.index,g.session.notes
      .filter(note=>note.type==='ink'&&note.pageIndex===page.index)
      .map(note=>({note,bounds:inkBounds(note,page.geometry)})).filter(entry=>entry.bounds));
    const radius=g.diameter/2, width=page.geometry.width,height=page.geometry.height;
    let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
    for(const [x,y] of points){left=Math.min(left,x*width-radius);top=Math.min(top,y*height-radius);right=Math.max(right,x*width+radius);bottom=Math.max(bottom,y*height+radius);}
    for(const candidate of g.candidates.get(page.index)) {
      const {note:original,bounds}=candidate;
      if(left>=bounds.x+bounds.width||right<=bounds.x||top>=bounds.y+bounds.height||bottom<=bounds.y)continue;
      const entry=g.changes.get(original.id),note=entry?entry.note:original;
      if(!note||!inkHit(note,page.geometry,points,g.diameter))continue;
      if(entry&&entry.original!==original)throw Error('笔迹已发生变化，请重新擦除。');
      if(g.mode==='object')g.changes.set(original.id,{original,note:null});
      else {
        const erasures=[...(note.erasures||[])],last=erasures.at(-1);
        const priorCount=original.erasures?.length||0;
        if(erasures.length>priorCount&&last.points.at(-1).every((v,i)=>Math.abs(v-points[0][i])<1e-9))
          erasures[erasures.length-1]={width:g.diameter,points:[...last.points,...points.slice(1)]};
        else erasures.push({width:g.diameter,points});
        if(erasures.length>4096||erasures.reduce((n,path)=>n+path.points.length,0)>100000)
          throw Error('这条笔迹的擦除记录已达上限。本次擦除已取消，可改用对象橡皮擦。');
        g.changes.set(original.id,{original,note:{...note,erasures}});
      }
      g.pages.add(page.index);dirty.set(original.id,g.changes.get(original.id).note);
    }
  }
  function flush() {
    if(frame)cancelAnimationFrame(frame);frame=0;
    const g=gesture;if(!g)return;
    if(getSession()!==g.session||reader.document?.id!==g.session.doc?.id||g.session.notes!==g.notesSnapshot){cancel();return;}
    const queue=g.queue.splice(0), paths=[], dirty=new Map(), boxes=new Map();
    try {
      for(const event of queue) {
        const page=pageAt(event);
        if(!page){g.previous=null;continue;}
        if(!boxes.has(page.index))boxes.set(page.index,reader.getPageClientRect(page.index));
        const box=boxes.get(page.index);
        const point=[Math.max(0,Math.min(1,(readingPointer(event).clientX-box.left)/box.width)),Math.max(0,Math.min(1,(readingPointer(event).clientY-box.top)/box.height))];
        const previous=g.previous?.page===page.index?g.previous.point:point;
        const last=paths.at(-1);
        if(last&&last.page===page&&g.previous?.page===page.index)last.points.push(point);
        else paths.push({page,points:[previous,point]});
        g.previous={page:page.index,point};
      }
      for(const path of paths)applyPath(path.page,path.points,dirty);
      if(dirty.size)render(dirty);
      if(queue.length)showCursor(queue.at(-1));
    }catch(error){cancel();onError(error);}
  }
  function cancel() {
    const g=gesture;gesture=null;
    if(frame)cancelAnimationFrame(frame);frame=0;
    if(!g)return;
    if(getSession()===g.session&&reader.document?.id===g.session.doc?.id){
      reader.annotations=g.session.notes;
      const current=new Map(g.session.notes.map(note=>[note.id,note]));
      reader.renderInkChanges(new Map([...g.changes.keys()].map(id=>[id,current.get(id)||null])));
    }
    if(viewport.hasPointerCapture(g.pointerId))viewport.releasePointerCapture(g.pointerId);
  }
  viewport.addEventListener('pointerdown',event=>{
    if(getSession().tool!=='eraser'||event.button!==0||event.isPrimary===false||!pageAt(event))return;
    if(beforeGesture()===false)return;
    event.preventDefault();event.stopImmediatePropagation();hidePreview();
    const session=getSession();
    gesture={session,notesSnapshot:session.notes,candidates:new Map(),pointerId:event.pointerId,mode:session.eraserMode,diameter:session.eraserDiameter,changes:new Map(),pages:new Set(),queue:[event],previous:null};
    viewport.setPointerCapture(event.pointerId);showCursor(event);flush();
  },true);
  window.addEventListener('pointermove',event=>{
    if(getSession().tool!=='eraser'||!getSession().doc){hideCursor();return;}
    lastPointer=event;const g=gesture;if(!g||g.pointerId!==event.pointerId){
      if(!cursorFrame)cursorFrame=requestAnimationFrame(()=>{cursorFrame=0;if(lastPointer)showCursor(lastPointer);});
      return;
    }
    event.preventDefault();event.stopPropagation();
    const samples=event.getCoalescedEvents?.();
    if(samples?.length){
      const last=samples.at(-1);
      if(last.clientX===event.clientX&&last.clientY===event.clientY&&eventPages.has(event))eventPages.set(last,eventPages.get(event));
      g.queue.push(...samples);
    }else g.queue.push(event);
    if(!frame)frame=requestAnimationFrame(flush);
  },true);
  window.addEventListener('pointerup',event=>{
    if(!gesture||gesture.pointerId!==event.pointerId)return;
    event.preventDefault();event.stopPropagation();gesture.queue.push(event);flush();
    const g=gesture;if(!g)return;
    try {
      for(const entry of g.changes.values())if(entry.note&&!inkHasVisiblePixels(entry.note,g.session.doc.pages[entry.note.pageIndex]))entry.note=null;
      gesture=null;if(viewport.hasPointerCapture(g.pointerId))viewport.releasePointerCapture(g.pointerId);
      reader.annotations=g.session.notes;
      if(g.changes.size)onCommit(g.session,g.changes);
    }catch(error){gesture=g;cancel();onError(error);}
  },true);
  viewport.addEventListener('pointercancel',cancel);
  viewport.addEventListener('lostpointercapture',cancel);
  window.addEventListener('blur',()=>{cancel();hidePreview();hideCursor();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden){cancel();hidePreview();hideCursor();}});
  for(const type of ['pointerdown','keydown','focusin','contextmenu','paste','drop'])window.addEventListener(type,event=>{
    const adjusting=diameterControls.contains(event.target)&&['pointerdown','focusin','keydown'].includes(type)&&
      !(event.ctrlKey||event.metaKey||event.altKey)&&(!event.key||/^[\d.]$/.test(event.key)||['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown','Backspace','Delete','Enter'].includes(event.key));
    if(!adjusting)hidePreview();
  },true);
  window.addEventListener('wheel',()=>{cancel();hidePreview();hideCursor();},{capture:true,passive:true});
  window.addEventListener('resize',()=>{cancel();hidePreview();hideCursor();});
  document.addEventListener('scroll',()=>{hidePreview();hideCursor();},true);
  document.documentElement.addEventListener('pointerleave',hideCursor);
  return {cancel,showPreview,reset(){cancel();hidePreview();hideCursor();},refreshCursor(){if(lastPointer)showCursor(lastPointer);}};
}
