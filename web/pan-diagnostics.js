// Count accepted right-drag input separately from actual scroll events and
// animation frame opportunities. All three use the document's monotonic clock.
export function createPanDiagnostics(record, context) {
  let active=null, sequence=0, frame=0;
  const interval=()=>({moves:0,inputTravel:0,demand:0,travel:0,scrolls:0,frames:0,inputLag:0,inputGap:0,frameGap:0});
  function scrolled() {
    const s=active;
    if(!s)return;
    const x=s.viewport.scrollLeft,y=s.viewport.scrollTop;
    s.part.travel+=Math.hypot(x-s.x,y-s.y);
    s.x=x;s.y=y;s.part.scrolls++;
  }
  function tick(now) {
    if(!active)return;
    active.part.frames++;
    active.part.frameGap=Math.max(active.part.frameGap,now-active.frameAt);
    active.frameAt=now;
    frame=requestAnimationFrame(tick);
  }
  function emit(now,phase,reason) {
    const s=active,p=s.part;
    record('pan',{...context(),g:s.id,phase,...(reason?{reason}:{}),ms:now-s.start,...p,
      frameGap:Math.max(p.frameGap,now-s.frameAt),inputAge:now-s.inputAt});
    s.start=now;s.part=interval();s.reported=true;
  }
  return {
    get tracking(){return active!==null;},
    start(viewport,x,y,event) {
      const now=performance.now();
      active={viewport,x,y,id:++sequence,start:now,frameAt:now,inputAt:now,part:interval()};
      active.part.inputLag=Math.max(0,now-event.timeStamp);
      viewport.addEventListener('scroll',scrolled,{passive:true});
      frame=requestAnimationFrame(tick);
    },
    move(event,dx,dy,requestedX,requestedY) {
      if(!active)return;
      const now=performance.now(),p=active.part;
      p.moves++;p.inputTravel+=Math.hypot(dx,dy);p.demand+=Math.hypot(requestedX,requestedY);
      p.inputGap=Math.max(p.inputGap,now-active.inputAt);
      p.inputLag=Math.max(p.inputLag,now-event.timeStamp);
      active.inputAt=now;
    },
    sample(now) {
      if(active && now-active.start>=1000)emit(now,'held');
    },
    end(phase,reason) {
      if(!active)return;
      const s=active,now=performance.now();
      s.viewport.removeEventListener('scroll',scrolled);
      cancelAnimationFrame(frame);
      // A quick release can precede the browser's pending scroll event.
      s.part.travel+=Math.hypot(s.viewport.scrollLeft-s.x,s.viewport.scrollTop-s.y);
      if(s.part.moves || now-s.start>=250 || s.reported || phase==='cancel')emit(now,phase,reason);
      active=null;
    }
  };
}
