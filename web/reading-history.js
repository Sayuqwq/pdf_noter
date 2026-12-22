import {readingBounds,readingPointer} from './view-rotation.js';
import {captureTopAnchor} from './link-position.js';
const SIDE_BUTTON_PAUSE_MS = 500;

/** Per-session reading positions. History contains no document or annotation data. */
export function createReadingHistory({workspace, reader, getSession, isBlocked=()=>false, canRestore=()=>true, beforeNavigate=()=>true, navigate}) {
  const viewport=workspace.viewport, limit=120, idleDelay=1500;
  let gesture=null, timer=0, generation=0, pending=false, flight=null, held=null;
  const history=session=>session.readingHistory ||= {entries:[],index:-1};
  function capture() {
    if(!reader.document || !reader.pages?.length)return null;
    const box=readingBounds(viewport);
    const stage=readingBounds(reader.stage);
    const anchor=stage&&!reader.cleanGrid?captureTopAnchor({pages:reader.pages,viewport:box,stage,unit:workspace.ratio()*workspace.canvasScale}):null;
    const index=anchor?.pageIndex??reader.currentPage,page=reader.getPageClientRect(index);
    if(!page?.height)return null;
    // Find the page from cheap boxes, then measure only that page. Chromium's
    // fractional layout rounding must not accumulate into repeated history jumps.
    return {rotation:workspace.rotation??0,pageIndex:index,y:(box.top-page.top)/page.height,
      x:viewport.scrollLeft/Math.max(1,workspace.notesLayer.offsetWidth*workspace.canvasScale),
      canvasScale:workspace.canvasScale,uiScale:workspace.uiScale,
      readingMode:reader.readingMode,coverSingle:reader.coverSingle,cleanReading:!!reader.cleanReading,
      cleanTight:!!getSession()?.viewState?.cleanTight,cleanColumns:getSession()?.viewState?.cleanColumns,cleanReturnView:getSession()?.viewState?.cleanReturnView};
  }
  function equal(a,b) {
    if(!a||!b||(a.rotation??0)!==(b.rotation??0)||a.readingMode!==b.readingMode||a.coverSingle!==b.coverSingle||a.cleanReading!==b.cleanReading||
      a.cleanReading&&(a.cleanColumns!==b.cleanColumns||!!a.cleanTight!==!!b.cleanTight||a.cleanColumns&&a.pageIndex!==b.pageIndex)||
      Math.abs(a.canvasScale-b.canvasScale)>1e-7||Math.abs(a.uiScale-b.uiScale)>1e-7)return false;
    const unit=a.canvasScale*a.uiScale,pa=reader.pages[a.pageIndex]?.layoutBox,pb=reader.pages[b.pageIndex]?.layoutBox;
    // Native scroll offsets round to device pixels. A one-pixel landing error
    // must not become a different history entry at an 8% overview (where .002
    // of a page can be less than a tenth of a pixel), or erase Forward.
    const vertical=pa&&pb?Math.abs(pa.top+a.y*pa.height-pb.top-b.y*pb.height)*unit<2:
      a.pageIndex===b.pageIndex&&Math.abs(a.y-b.y)<.002;
    return vertical&&Math.abs(a.x-b.x)*workspace.notesLayer.offsetWidth*unit<2;
  }
  function append(session,position) {
    if(!session || !position)return;
    const h=history(session);
    delete h.interrupted;
    if(equal(h.entries[h.index],position))return;
    h.entries.splice(h.index+1);h.entries.push(position);
    if(h.entries.length>limit)h.entries.splice(0,h.entries.length-limit);
    h.index=h.entries.length-1;
  }
  function flush() {
    clearTimeout(timer);timer=0;
    const g=gesture;gesture=null;
    if(!g || pending || g.session!==getSession() || isBlocked() || viewport.dataset.noteNavigation)return;
    if(Math.abs(viewport.scrollLeft-g.left)<1 && Math.abs(viewport.scrollTop-g.top)<1 &&
      g.start.canvasScale===workspace.canvasScale && g.start.uiScale===workspace.uiScale)return;
    append(g.session,g.start);append(g.session,capture());
  }
  function record() {if(!pending&&!isBlocked()){flush();append(getSession(),capture());}}
  // A manual layout change is one history step. Its internal zoom/observer
  // callbacks must not record a second, partially prepared view.
  function changeLayout(change) {
    if(pending||isBlocked())return false;
    flush();const session=getSession(),before=capture();
    if(!session||!before)return false;
    pending=true;
    try {
      if(change()===false)return false;
      if(getSession()===session){append(session,before);append(session,capture());}
      return true;
    } finally {pending=false;}
  }
  function releaseButton() {if(held)clearTimeout(held.timer);held=null;}
  function resetGesture() {releaseButton();clearTimeout(timer);timer=0;gesture=null;generation++;pending=false;flight=null;}
  function layoutChanged() {
    // A zoom also changes layout asynchronously through ResizeObserver. Keep
    // its original anchor until that same interaction has settled.
    if(pending)return;
    if(gesture?.zooming){if(!gesture.holding)finishLater();return;}
    resetGesture();
  }
  function activate() {resetGesture();const session=getSession();if(session && !history(session).entries.length)append(session,capture());}
  function target(position) {
    const page=reader.getPageClientRect(position.pageIndex),box=readingBounds(viewport);
    if(!page?.height)return null;
    const result={left:position.x*workspace.notesLayer.offsetWidth*workspace.canvasScale,
      top:viewport.scrollTop+(page.top-box.top+position.y*page.height)/workspace.ratio()};
    if(!reader.cleanGrid)workspace.reserveScrollTarget?.(result.top);
    return result;
  }
  function nextIndex(h, from, direction) {
    let i=from+direction;
    while(i>=0 && i<h.entries.length && !canRestore(h.entries[i]))i+=direction;
    return i>=0 && i<h.entries.length ? i : -1;
  }
  function move(direction, onArrival) {
    const session=getSession();if(!session||isBlocked())return false;
    const h=history(session);
    let index;
    if(flight){
      index=nextIndex(h,flight.index,direction);
      if(flight.session!==session || index<0 || !flight.complete?.())return false;
    }else{
      if(pending||viewport.dataset.noteNavigation)return false;
      flush();
      const current=capture();if(!current)return false;
      if(!equal(h.interrupted,current))append(session,current);
      index=nextIndex(h,h.index,direction);
      if(index<0)return false;
    }
    if(beforeNavigate()===false)return false;
    const position=h.entries[index],token=++generation;
    pending=true;
    const currentFlight=flight={session,index,complete:null};
    const valid=()=>generation===token && getSession()===session && !isBlocked();
    currentFlight.complete=navigate(null,{valid,view:{canvasScale:position.canvasScale,uiScale:position.uiScale,
      rotation:position.rotation??0,pageIndex:position.pageIndex,readingMode:position.readingMode,coverSingle:position.coverSingle,
      cleanReading:position.cleanReading,cleanColumns:position.cleanColumns,cleanTight:position.cleanTight,cleanReturnView:position.cleanReturnView,resolve:()=>target(position)},
      done:()=>{
        if(generation!==token)return;
        pending=false;flight=null;
        if(!valid())return;
        h.index=index;delete h.interrupted;
        onArrival?.();
      },
      cancelled:()=>{if(generation===token){pending=false;flight=null;releaseButton();if(getSession()===session)h.interrupted=capture();}}});
    return flight===currentFlight || h.index===index;
  }
  function pressButton(event) {
    event.preventDefault();event.stopImmediatePropagation();
    releaseButton();
    const direction=event.button===3?-1:1;
    const press=held={button:event.button,session:getSession(),timer:0};
    function pauseAfterArrival(){
      if(held===press)press.timer=setTimeout(step,SIDE_BUTTON_PAUSE_MS);
    }
    function step(){
      if(held!==press)return;
      if(getSession()!==press.session||!move(direction,pauseAfterArrival))releaseButton();
    }
    step();
  }
  function scrollbar(event) {
    if(event.button!==0 || event.target!==viewport)return false;
    const rect=readingBounds(viewport),ratio=workspace.ratio();
    const left=rect.left+viewport.clientLeft*ratio,top=rect.top+viewport.clientTop*ratio;
    const right=left+viewport.clientWidth*ratio,bottom=top+viewport.clientHeight*ratio;
    return (readingPointer(event).clientX>=right && readingPointer(event).clientX<rect.right && readingPointer(event).clientY>=top && readingPointer(event).clientY<rect.bottom) ||
      (readingPointer(event).clientY>=bottom && readingPointer(event).clientY<rect.bottom && readingPointer(event).clientX>=left && readingPointer(event).clientX<rect.right);
  }
  function down(event) {
    if(event.button===3 || event.button===4) {
      pressButton(event);return;
    }
    if(pending || isBlocked() || !scrollbar(event))return;
    flush();
    const session=getSession(),start=capture();if(!session || !start)return;
    gesture={kind:'scrollbar',session,start,left:viewport.scrollLeft,top:viewport.scrollTop,released:false};
  }
  function finishLater(delay=idleDelay) {
    clearTimeout(timer);timer=setTimeout(flush,delay);
  }
  function interaction(type) {
    if(type==='pan-end'){
      if(gesture?.kind==='browse'){gesture.holding=false;finishLater();}return;
    }
    if(pending || isBlocked() || viewport.dataset.noteNavigation)return;
    if(type==='zoom-end'){if(gesture?.kind==='browse')finishLater();return;}
    const session=getSession();if(!session)return;
    if(gesture?.kind==='scrollbar')flush();
    if(gesture?.session!==session){
      clearTimeout(timer);timer=0;
      const start=capture();if(!start){gesture=null;return;}
      gesture={kind:'browse',session,start,left:viewport.scrollLeft,top:viewport.scrollTop,holding:false};
      // Also clear no-op input at scroll limits or inside nested scroll areas.
      finishLater();
    }
    if(type==='pan-start'){clearTimeout(timer);timer=0;gesture.holding=true;}
    if(type==='zoom-start')gesture.zooming=true;
  }
  function up(event) {
    if(event.button===3 || event.button===4){if(held?.button===event.button)releaseButton();event.preventDefault();event.stopImmediatePropagation();return;}
    if(gesture?.kind==='scrollbar' && event.button===0){gesture.released=true;finishLater(160);}
  }
  function scroll(){
    if(pending || viewport.dataset.noteNavigation || isBlocked())return;
    if(gesture?.kind==='browse'&&!gesture.holding)finishLater();
    else if(gesture?.kind==='scrollbar'&&gesture.released)finishLater(160);
  }
  function aux(event){if(event.button===3 || event.button===4){event.preventDefault();event.stopImmediatePropagation();}}
  function mouseChord(event){
    const mask=event.button===3?8:event.button===4?16:0;
    // A mouse only emits pointerdown for its first held button.
    if(mask && (event.buttons&~mask) && held?.button!==event.button)pressButton(event);
  }
  function mouseRelease(event){if(held?.button===event.button)releaseButton();}
  function pointerCancel(){releaseButton();if(gesture?.kind==='scrollbar'){gesture.released=true;finishLater(160);}}
  function blur(){releaseButton();if(gesture){gesture.holding=false;gesture.released=true;finishLater(gesture.kind==='scrollbar'?160:idleDelay);}}
  const hidden=()=>{if(globalThis.document?.hidden)releaseButton();};
  globalThis.document?.addEventListener?.('visibilitychange',hidden);
  window.addEventListener('mousedown',mouseChord,true);window.addEventListener('mouseup',mouseRelease,true);
  window.addEventListener('pointerdown',down,true);window.addEventListener('pointerup',up,true);
  window.addEventListener('pointercancel',pointerCancel,true);window.addEventListener('auxclick',aux,true);window.addEventListener('blur',blur);
  viewport.addEventListener('scroll',scroll,{passive:true});
  function destroy(){resetGesture();window.removeEventListener('mousedown',mouseChord,true);window.removeEventListener('mouseup',mouseRelease,true);globalThis.document?.removeEventListener?.('visibilitychange',hidden);window.removeEventListener('pointerdown',down,true);window.removeEventListener('pointerup',up,true);window.removeEventListener('pointercancel',pointerCancel,true);window.removeEventListener('auxclick',aux,true);window.removeEventListener('blur',blur);viewport.removeEventListener('scroll',scroll);}
  return {activate,resetGesture,layoutChanged,record,changeLayout,flush,interaction,capture,target,back:()=>move(-1),forward:()=>move(1),destroy};
}
