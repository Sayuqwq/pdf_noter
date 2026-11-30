// Chromium can round a fractional CSS-zoom scroll maximum differently between
// the compositor and scroll chaining. Let native scrolling run first; only hand
// off a wheel that moved neither an inner scroller nor the shared viewport.
export function installCardWheelFallback(viewport,{uiScale=()=>1,blocked=()=>false}={}) {
  let pending=null,frame=0;
  viewport.addEventListener('wheel',event=>{
    if(event.defaultPrevented||event.ctrlKey||event.metaKey||event.shiftKey||Math.abs(event.deltaX)>Math.abs(event.deltaY)||!event.deltaY||blocked())return;
    const scroller=event.target.closest?.('.card-scroll,.editor-body-viewport>.rich-editor');if(!scroller)return;
    const direction=Math.sign(event.deltaY),positions=[];
    for(let node=event.target;node&&node!==viewport;node=node.parentElement){
      if(!(node instanceof HTMLElement))continue;
      const css=getComputedStyle(node);
      if(!['auto','scroll'].includes(css.overflowY))continue;
      const room=direction>0?node.scrollHeight-node.clientHeight-node.scrollTop:node.scrollTop;
      if(room>2)return;
      positions.push([node,node.scrollTop]);
    }
    const unit=event.deltaMode===1?16:event.deltaMode===2?viewport.clientHeight*uiScale():1;
    const delta=event.deltaY*unit/uiScale();
    if(pending&&pending.scroller===scroller&&pending.direction===direction)pending.delta+=delta;
    else pending={scroller,direction,positions,delta,x:viewport.scrollLeft,y:viewport.scrollTop};
    if(frame)return;
    frame=requestAnimationFrame(()=>{frame=requestAnimationFrame(()=>{
      frame=0;const p=pending;pending=null;
       if(!p||!p.scroller.isConnected||blocked()||viewport.scrollLeft!==p.x||viewport.scrollTop!==p.y||p.positions.some(([node,top])=>node.scrollTop!==top))return;
      viewport.scrollTop+=p.delta;
    });});
  },{passive:true});
}
