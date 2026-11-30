/** Reorder without activating the dragged tab or moving focus out of an editor. */
export function enableTabReordering(bar,onMove) {
  let drag=null,frame=0,suppressClick=false;
  function update() {
    if(!drag?.moving)return;
    const {source,x}=drag,box=bar.getBoundingClientRect();
    const edge=28,speed=x<box.left+edge?-12:x>box.right-edge?12:0;
    if(speed)bar.scrollLeft+=speed;
    const tabs=[...bar.querySelectorAll('.pdf-tab')].filter(tab=>tab!==source);
    const before=tabs.find(tab=>{const r=tab.getBoundingClientRect();return x<(r.left+r.right)/2;});
    const marker=before||tabs.at(-1);
    drag.marker?.removeAttribute('data-drop-edge');
    if(marker)marker.dataset.dropEdge=before?'before':'after';
    drag.marker=marker;drag.before=before?.dataset.id??null;
    if(speed&&!frame)frame=requestAnimationFrame(()=>{frame=0;update();});
  }
  function end(commit=false) {
    if(!drag)return;
    const {source,marker,id,moving,before}=drag;
    drag=null;cancelAnimationFrame(frame);frame=0;
    marker?.removeAttribute('data-drop-edge');delete bar.dataset.reordering;
    if(bar.hasPointerCapture(id))bar.releasePointerCapture(id);
    if(!moving)return;
    suppressClick=true;
    if(commit && source.isConnected)onMove(source.dataset.id,before);
  }
  bar.addEventListener('pointerdown',event=>{
    suppressClick=false;
    const button=event.target.closest('.pdf-tab .document-tab');
    if(!button||event.button!==0||!event.isPrimary)return;
    event.preventDefault();
    drag={source:button.parentElement,id:event.pointerId,start:event.clientX,x:event.clientX,moving:false};
  });
  window.addEventListener('pointermove',event=>{
    if(!drag||drag.id!==event.pointerId)return;
    if(!drag.moving && Math.abs(event.clientX-drag.start)<5)return;
    if(!drag.moving){drag.moving=true;bar.dataset.reordering='';bar.setPointerCapture(drag.id);}
    drag.x=event.clientX;update();
  });
  window.addEventListener('pointerup',event=>{
    if(drag?.id!==event.pointerId)return;
    const box=bar.getBoundingClientRect();
    end(event.clientY>=box.top && event.clientY<=box.bottom && event.clientX>=box.left && event.clientX<=box.right);
  });
  for(const type of ['pointercancel','lostpointercapture'])bar.addEventListener(type,()=>end());
  window.addEventListener('blur',()=>end());
  window.addEventListener('keydown',event=>{if(drag&&event.key==='Escape'){end();event.preventDefault();event.stopPropagation();}},true);
  bar.addEventListener('click',event=>{
    if(!suppressClick || !event.detail)return;
    suppressClick=false;event.preventDefault();event.stopImmediatePropagation();
  },true);
}
