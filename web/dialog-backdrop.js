// Chromium may dispatch a click to the dialog when press and release have
// different descendants. Only a complete click on the backdrop dismisses it.
export function dismissOnBackdrop(dialog, dismiss=()=>dialog.close()) {
  let press=null;
  function outside(event) {
    if(event.target!==dialog)return false;
    const box=dialog.getBoundingClientRect();
    return event.clientX<box.left || event.clientX>box.right || event.clientY<box.top || event.clientY>box.bottom;
  }
  function reset(){press=null;}
  dialog.addEventListener('pointerdown',event=>{
    reset();
    if(event.isPrimary && event.button===0 && outside(event))
      press={id:event.pointerId,x:event.clientX,y:event.clientY,released:false};
  },true);
  function moved(event){
    return Math.hypot(event.clientX-press.x,event.clientY-press.y)>=4;
  }
  dialog.addEventListener('pointermove',event=>{
    if(press?.id===event.pointerId && (moved(event)||!outside(event)))reset();
  },true);
  dialog.addEventListener('pointerup',event=>{
    if(press?.id===event.pointerId && event.button===0 && outside(event)&&!moved(event))press.released=true;
    else reset();
  },true);
  dialog.addEventListener('click',event=>{
    const valid=press?.released && press.id===event.pointerId && outside(event);
    reset();if(valid)dismiss();
  });
  dialog.addEventListener('pointercancel',reset);
  dialog.addEventListener('close',reset);
  window.addEventListener('blur',reset);
}
