import {readingBounds,viewTurns} from './view-rotation.js';
// Reveal only a truncated excerpt. The actual metadata and its controls stay in the card.
const HOVER_EXIT_RADIUS = 32; // Client pixels from the nearest edge of the popup.
const HOVER_EXIT_DELAY = 1200;

export function createCardMetadata({viewport,extent,ratio}) {
  // Stay in the viewport's native wheel chain. The zero-size sticky origin
  // keeps the selectable excerpt stationary without enlarging the document.
  const layer=document.createElement('div');layer.className='card-meta-layer';extent.append(layer);
  let active=null,pendingClose=null,press=null,previous=null,last=null;
  const owner=node=>node.closest?.('.card-meta-float,.note-card');
  function moved(event){
    if(press?.id===event.pointerId&&Math.hypot(event.clientX-press.x,event.clientY-press.y)>4)press.moved=true;
    if(pendingClose)checkExit(event,event.target);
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
    if(active)checkExit(event,document.elementFromPoint(event.clientX,event.clientY));
  }
  window.addEventListener('pointerup',release,true);
  window.addEventListener('pointercancel',release,true);
  window.addEventListener('blur',()=>{press=previous=last=null;close();});
  function stationary(event){
    return previous&&last&&!previous.moved&&!last.moved&&previous.host===last.host&&last.host===owner(event.target)&&
      Math.hypot(previous.x-last.x,previous.y-last.y)<=4;
  }
  function close() {
    cancelClose();
    active?.host.remove();active=null;
  }
  function cancelClose() {
    if(pendingClose)clearTimeout(pendingClose.timer);
    pendingClose=null;
  }
  function checkExit(event,target) {
    if(!active||press?.host===active.host)return;
    if(target instanceof Node && (active.host.contains(target)||active.quote.contains(target))){
      cancelClose();
      return;
    }
    const bounds=pendingClose?.bounds ?? active.host.getBoundingClientRect();
    const dx=Math.max(bounds.left-event.clientX,0,event.clientX-bounds.right);
    const dy=Math.max(bounds.top-event.clientY,0,event.clientY-bounds.bottom);
    if(Math.hypot(dx,dy)>HOVER_EXIT_RADIUS)close();
    else if(!pendingClose)pendingClose={bounds,timer:setTimeout(close,HOVER_EXIT_DELAY)};
  }
  function leave(event) {
    if(event.currentTarget===active?.host||event.currentTarget===active?.quote)
      checkExit(event,event.relatedTarget);
  }
  function open(quote,onEdit) {
    if(active&&press?.host===active.host)return;
    if(active?.quote===quote){cancelClose();return;}
    close();
    if(quote.hidden||!quote.isConnected||!quote.clientWidth||quote.scrollWidth<=quote.clientWidth+1)return;
    const box=quote.getBoundingClientRect(),view=viewport.getBoundingClientRect(),scale=ratio();
    const logical=readingBounds(quote),unit=logical.width/quote.offsetWidth;if(!(unit>0))return;
    const origin=layer.getBoundingClientRect();
    const viewLeft=view.left+viewport.clientLeft*scale,viewTop=view.top+viewport.clientTop*scale;
    const viewRight=Math.min(innerWidth,viewTurns()?view.right:viewLeft+viewport.clientWidth*scale);
    const viewBottom=Math.min(innerHeight,viewTurns()?view.bottom:viewTop+viewport.clientHeight*scale);
    const available=Math.max(0,viewRight-viewLeft-4);
    const width=Math.min(available,(quote.scrollWidth+10)*unit);
    const left=Math.max(viewLeft+2,Math.min(box.left,viewRight-width-2));
    // Near the right edge, expand above or below the row so the page button stays reachable.
    const height=logical.height+5*unit;
    const preferredTop=left>=box.left-1?box.top:box.top-height>=viewTop?box.top-height:box.bottom;
    const top=Math.max(viewTop,Math.min(preferredTop,viewBottom-height));
    const host=document.createElement('div');host.className='card-meta-float';
    host.style.cssText=`left:${(left-origin.left)/scale}px;top:${(top-origin.top)/scale}px;width:${width/unit}px;transform:scale(${unit/scale});--mark:${getComputedStyle(quote).getPropertyValue('--mark')}`;
    const row=document.createElement('div');row.className='card-meta';row.append(quote.cloneNode(true));host.append(row);
    layer.append(host);active={quote,host,x:viewport.scrollLeft,y:viewport.scrollTop};
    host.addEventListener('pointerenter',cancelClose);host.addEventListener('pointerleave',leave);
    host.addEventListener('dblclick',event=>{if(stationary(event)){event.preventDefault();close();onEdit?.();}});
  }
  function attach(card,onEdit) {
    const slot=card.querySelector('.card-meta-slot'),quote=slot.querySelector('.card-quote');
    quote.addEventListener('pointerenter',event=>{if(event.pointerType==='mouse'||event.pointerType==='pen')open(quote,onEdit);});
    quote.addEventListener('pointerleave',leave);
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
