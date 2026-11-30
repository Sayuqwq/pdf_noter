// Reveal only a truncated excerpt. The actual metadata and its controls stay in the card.
export function createCardMetadata({viewport,uiScale=()=>1}) {
  let active=null,timer,press=null,previous=null,last=null;
  const owner=node=>node.closest?.('.card-meta-float,.note-card');
  function moved(event){
    if(press?.id===event.pointerId&&Math.hypot(event.clientX-press.x,event.clientY-press.y)>4)press.moved=true;
  }
  window.addEventListener('pointerdown',event=>{
    if(event.button!==0)return;
    const host=owner(event.target);
    press=host?{host,x:event.clientX,y:event.clientY,id:event.pointerId,moved:false}:null;
    if(!press)previous=last=null;
  },true);
  window.addEventListener('pointermove',moved,true);
  function release(event){
    if(press?.id!==event.pointerId)return;
    moved(event);previous=last;last=event.type==='pointercancel'?null:press;press=null;
    if(active)deferClose();
  }
  window.addEventListener('pointerup',release,true);
  window.addEventListener('pointercancel',release,true);
  window.addEventListener('blur',()=>{press=previous=last=null;close();});
  function stationary(event){
    return previous&&last&&!previous.moved&&!last.moved&&previous.host===last.host&&last.host===owner(event.target)&&
      Math.hypot(previous.x-last.x,previous.y-last.y)<=4;
  }
  function close() {
    clearTimeout(timer);
    active?.host.remove();active=null;
  }
  function deferClose(){
    clearTimeout(timer);
    timer=setTimeout(()=>{if(active&&press?.host!==active.host&&!active.quote.matches(':hover')&&!active.host.matches(':hover'))close();},60);
  }
  function open(quote,onEdit) {
    if(active&&press?.host===active.host)return;
    if(active?.quote===quote){clearTimeout(timer);return;}
    close();
    if(quote.hidden||!quote.isConnected||!quote.clientWidth||quote.scrollWidth<=quote.clientWidth+1)return;
    const box=quote.getBoundingClientRect(),view=viewport.getBoundingClientRect(),ui=uiScale();
    const unit=box.width/quote.offsetWidth;if(!(unit>0))return;
    const available=Math.max(0,Math.min(innerWidth,view.right)-Math.max(0,view.left)-4);
    const width=Math.min(available,(quote.scrollWidth+10)*unit);
    const left=Math.max(view.left+2,Math.min(box.left,view.right-width-2));
    // Near the right edge, expand above or below the row so the page button stays reachable.
    const height=box.height+5*unit;
    const top=left>=box.left-1?box.top:box.top-height>=view.top?box.top-height:box.bottom;
    const host=document.createElement('div');host.className='card-meta-float';
    host.style.cssText=`left:${left/ui}px;top:${Math.max(view.top,top)/ui}px;width:${width/unit}px;transform:scale(${unit/ui});--mark:${getComputedStyle(quote).getPropertyValue('--mark')}`;
    const row=document.createElement('div');row.className='card-meta';row.append(quote.cloneNode(true));host.append(row);
    document.body.append(host);active={quote,host,x:viewport.scrollLeft,y:viewport.scrollTop};
    host.addEventListener('pointerenter',()=>clearTimeout(timer));host.addEventListener('pointerleave',deferClose);
    host.addEventListener('dblclick',event=>{if(stationary(event)){event.preventDefault();close();onEdit?.();}});
  }
  function attach(card,onEdit) {
    const slot=card.querySelector('.card-meta-slot'),quote=slot.querySelector('.card-quote');
    quote.addEventListener('pointerenter',event=>{if(event.pointerType==='mouse'||event.pointerType==='pen')open(quote,onEdit);});
    quote.addEventListener('pointerleave',deferClose);
    slot.querySelector('.card-meta').addEventListener('dblclick',event=>{
      if(event.target.closest('button')||!stationary(event))return;
      event.preventDefault();event.stopPropagation();close();onEdit?.();
    });
  }
  window.addEventListener('scroll',event=>{
    if(!active||press?.host===active.host)return;
    // Ignore an already queued scroll event from positioning before the hover.
    if(viewport.scrollLeft!==active.x||viewport.scrollTop!==active.y||event.target.closest?.('.card-scroll'))close();
  },{capture:true,passive:true});window.addEventListener('resize',close);
  window.addEventListener('pointerdown',event=>{if(active&&!active.host.contains(event.target)&&!active.quote.contains(event.target))close();},true);
  window.addEventListener('keydown',event=>{if(event.key==='Escape')close();});
  return {attach,close,stationary};
}
