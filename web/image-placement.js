import {readingClient} from './view-rotation.js';
/** Accept one stationary click on the original page or either notes lane. */
export function bindImagePlacement({viewport, sheet, activeSession, targetAt, choose, onError}) {
  let press=null,lastPoint=null;
  function target(event) {
    if(!event.target||!sheet.contains(event.target)||event.target.closest('#annotation-composer,button,a,input,select,textarea,[contenteditable="true"]'))return null;
    return targetAt(event);
  }
  function reset(){lastPoint=press=null;sheet.removeAttribute('data-image-cursor');}
  viewport.addEventListener('pointerdown',event=>{
    press=null;
    const session=activeSession();
    if(!session||event.button!==0||event.buttons!==1||!event.isPrimary)return;
    const point=target(event);
    if(!point)return;
    press={session,pointer:event.pointerId,x:event.clientX,y:event.clientY,point};
    event.preventDefault();event.stopImmediatePropagation();
  },true);
  viewport.addEventListener('pointermove',event=>{
    lastPoint={clientX:event.clientX,clientY:event.clientY};
    if(!activeSession()){
      if(sheet.hasAttribute('data-image-cursor'))sheet.removeAttribute('data-image-cursor');
      return;
    }
    sheet.toggleAttribute('data-image-cursor',!!target(event));
    if(press&&(event.buttons!==1||Math.hypot(event.clientX-press.x,event.clientY-press.y)>3))press=null;
  },true);
  viewport.addEventListener('click',event=>{
    const start=press;press=null;
    if(event.button!==0||!activeSession()||!target(event))return;
    event.preventDefault();event.stopImmediatePropagation();
    if(!start||start.session!==activeSession()||event.pointerId!==start.pointer||
        Math.hypot(event.clientX-start.x,event.clientY-start.y)>3)return;
    try{choose(start.point);}catch(error){onError(error);}
  },true);
  viewport.addEventListener('pointercancel',reset);
  viewport.addEventListener('pointerleave',reset);
  window.addEventListener('blur',reset);
  return function toolChanged(){
    press=null;
    const point=activeSession()&&lastPoint;
    sheet.toggleAttribute('data-image-cursor',!!point&&!!target({...readingClient(point),target:document.elementFromPoint(point.clientX,point.clientY)}));
  };
}
