/** Widths are in interface pixels, independent of PDF and software zoom. */
export function bindOutlineWidth({area, panel, beginLayout, save}) {
  const handle=panel.querySelector('#outline-resizer');
  const defaultWidth=260;
  let preferred=defaultWidth, drag=null, frame=0;
  const maxWidth=()=>Math.min(8192,Math.floor(area.clientWidth*.4));
  function clamp(width) {
    return Math.min(maxWidth(),Math.max(160,Math.round(width)));
  }
  function syncRange() {
    const max=maxWidth();
    handle.setAttribute('aria-valuemin',Math.min(160,max));
    handle.setAttribute('aria-valuemax',max);
    handle.setAttribute('aria-valuenow',clamp(drag?.width??preferred));
  }
  function show(width) {
    area.style.setProperty('--outline-width',width+'px');
    syncRange();
  }
  function preview() {
    frame=0;
    if(!drag || drag.applied===drag.width)return;
    if(!drag.started){drag.finish=beginLayout();drag.started=true;}
    drag.applied=drag.width;
    show(drag.width);
  }
  function end(commit) {
    if(!drag)return;
    cancelAnimationFrame(frame);frame=0;
    if(commit)preview();
    const current=drag;
    drag=null;
    const changed=commit&&current.applied!==current.startWidth;
    if(changed)preferred=current.applied;
    show(preferred);
    delete handle.dataset.dragging;
    if(handle.hasPointerCapture(current.id))handle.releasePointerCapture(current.id);
    current.finish?.();
    if(changed)save(preferred);
  }
  function track(event) {
    if(!drag||event.pointerId!==drag.id)return;
    drag.width=clamp(drag.startWidth+(event.clientX-drag.startX)/drag.zoom);
    if(!frame)frame=requestAnimationFrame(preview);
  }
  handle.addEventListener('pointerdown',event=>{
    if(drag||event.button!==0||!event.isPrimary||maxWidth()<=160)return;
    const width=clamp(preferred);
    drag={id:event.pointerId,startX:event.clientX,startWidth:width,width,applied:width,
      zoom:area.getBoundingClientRect().width/area.offsetWidth};
    handle.setPointerCapture(event.pointerId);
    handle.dataset.dragging='';
    handle.focus({preventScroll:true});
    event.preventDefault();
  });
  handle.addEventListener('pointermove',track);
  handle.addEventListener('pointerup',event=>{
    if(drag?.id!==event.pointerId)return;
    track(event);end(true);
  });
  for(const type of ['pointercancel','lostpointercapture']){
    handle.addEventListener(type,event=>{if(drag?.id===event.pointerId)end(false);});
  }
  window.addEventListener('blur',()=>end(false));
  window.addEventListener('resize',()=>end(false));
  window.addEventListener('keydown',event=>{
    if(!drag)return;
    end(false);
    if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();}
  },true);
  function commitWidth(width) {
    if(width===preferred)return;
    const finish=clamp(width)!==clamp(preferred)?beginLayout():null;
    preferred=width;show(width);finish?.();save(width);
  }
  handle.addEventListener('dblclick',event=>{
    if(event.button!==0)return;
    event.preventDefault();
    commitWidth(defaultWidth);
  });
  handle.addEventListener('keydown',event=>{
    const current=clamp(preferred);
    const next={ArrowLeft:current-16,ArrowRight:current+16,Home:160,End:maxWidth()}[event.key];
    if(next===undefined||event.altKey||event.ctrlKey||event.metaKey)return;
    event.preventDefault();event.stopPropagation();
    const width=clamp(next);
    if(width===current)return;
    commitWidth(width);
  });
  new ResizeObserver(syncRange).observe(area);
  syncRange();
  return {
    cancel:()=>end(false),
    set(value){if(Number.isInteger(value)&&value>=160&&value<=8192){end(false);preferred=value;show(preferred);}}
  };
}
