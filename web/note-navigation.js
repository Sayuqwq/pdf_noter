const NAVIGATION_DURATION_MS = 300;

/** A bounded camera flight; it never changes document contents. */
export function createNoteNavigation(workspace,{prepare=()=>{},moving=()=>{},refresh=()=>{}}={}) {
  const viewport=workspace.viewport;
  const shield=document.createElement('div');
  shield.className='navigation-surface';shield.hidden=true;shield.setAttribute('aria-hidden','true');viewport.parentElement.append(shield);
  let active=null;
  function finish(completed=false) {
    const run=active;if(!run)return;
    active=null;cancelAnimationFrame(run.frame);
    let failure;
    try{run.camera?.finish(completed);}catch(error){failure=error;}
    finally{
      shield.hidden=true;
      delete viewport.dataset.noteNavigation;
      delete viewport.dataset.cameraPreparing;
      delete viewport.dataset.cameraLayout;
      for(const type of ['wheel','touchmove','pointerdown','pointerup','click','contextmenu','keydown'])window.removeEventListener(type,block,true);
      window.removeEventListener('blur',cancel);window.removeEventListener('resize',cancel);
      document.removeEventListener('visibilitychange',hidden);
      moving(false);refresh();
    }
    if(completed&&!failure&&run.valid())run.done();else run.cancelled();
    if(failure)throw failure;
  }
  function cancel(){finish(false);}
  function hidden(){if(document.hidden)cancel();}
  function block(event) {
    if(event.type==='keydown'&&document.body.classList.contains('sync-readonly')&&['ArrowUp','ArrowDown'].includes(event.key))return;
    if(!active)return;
    const command=event.target.closest?.('#pdf-search-panel :is(.search-previous,.search-next,.search-result), #outline-tree .outline-title, #sync-conflicts');
    if(command && ['pointerdown','pointerup','click'].includes(event.type))return;
    if(command && event.type==='keydown' && ['Enter',' ','Spacebar'].includes(event.key))return;
    if(event.type==='keydown') {
      if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();return;}
      const zoom=(event.ctrlKey||event.metaKey)&&['+','=','-','0'].includes(event.key);
      if(!zoom&&!['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','PageUp','PageDown','Home','End','Tab',' ','Spacebar'].includes(event.key))return;
    } else if(!['wheel','touchmove'].includes(event.type)&&event.target!==shield&&!viewport.contains(event.target)) {
      if(event.type==='pointerdown')cancel();return;
    }
    event.preventDefault();event.stopImmediatePropagation();
  }
  function start(target,{valid=()=>true,done=()=>{},cancelled=()=>{},view,preserveFocus=false}={}) {
    cancel();workspace.cancelPan();workspace.cancelZoom();
    if(!valid()){cancelled();return;}
    const run={frame:0,valid,done,cancelled};active=run;viewport.dataset.noteNavigation='true';
    if(view?.layout)viewport.dataset.cameraLayout='true';
    moving(true);
    try{run.camera=workspace.beginCamera({canvas:view?.canvasScale,ui:view?.uiScale,resolve:view?.resolve||(()=>target),prepare,viewLayout:view?.layout});}
    catch(error){cancel();throw error;}
    if(!run.camera){cancel();return;}
    // A leaf covers native scrollbar hit areas without changing overflow or
    // relaying out the document. Outside controls can still cancel the flight.
    // The shield is a sibling of the DPI-compensated viewport, so its CSS
    // coordinates use the parent's zoom, including the user's software zoom.
    const box=viewport.getBoundingClientRect(),parent=viewport.parentElement.getBoundingClientRect(),unit=viewport.parentElement.currentCSSZoom||1;
    Object.assign(shield.style,{left:`${(box.left-parent.left)/unit}px`,top:`${(box.top-parent.top)/unit}px`,width:`${box.width/unit}px`,height:`${box.height/unit}px`});
    shield.hidden=false;if(!preserveFocus)viewport.focus({preventScroll:true});
    for(const type of ['wheel','touchmove','pointerdown','pointerup','click','contextmenu','keydown'])window.addEventListener(type,block,{capture:true,passive:false});
    window.addEventListener('blur',cancel);window.addEventListener('resize',cancel);
    document.addEventListener('visibilitychange',hidden);
    let lastRefresh=-Infinity,warmup=run.camera.needsWarmup?1:0,lastTick=performance.now(),hasMoved=false,deferredStart=false;
    run.start=warmup||run.camera.zooming?null:performance.now();
    if(warmup)viewport.dataset.cameraPreparing='true';
    function tick(now) {
      if(active!==run)return;
      if(!valid()){cancel();return;}
      const observed=performance.now(),gap=observed-lastTick;lastTick=observed;
      // First present the preserved starting rectangle after any endpoint UI
      // layout. GPU preparation must not consume half the animation's clock
      // and make its first visible movement jump straight to the middle.
      if(warmup){warmup--;run.frame=requestAnimationFrame(tick);return;}
      // Begin the clock on the first moving frame, not on the last warmup
      // callback: raster preparation between those callbacks can be expensive.
      // A GPU raster flush may finish after the nominal warmup. Until actual
      // movement starts, leave that wait outside the animation clock.
      if(run.start===null)run.start=now;
      else if(!hasMoved&&gap>50&&!deferredStart){run.start=now;deferredStart=true;}
      delete viewport.dataset.cameraPreparing;
      const t=Math.max(0,Math.min(1,(now-run.start)/NAVIGATION_DURATION_MS)),eased=t*t*(3-2*t);
      if(t>0)hasMoved=true;
      run.camera.update(eased);
      // Camera frames only move the shared surface. Bound tile planning, text work and
      // connector clipping independently of the display's refresh rate.
      if(now-lastRefresh>=80){lastRefresh=now;refresh();}
      if(t<1)run.frame=requestAnimationFrame(tick);else finish(true);
    }
    run.frame=requestAnimationFrame(tick);
    return run.complete=()=>{
      if(active!==run||!valid())return false;
      run.camera.update(1);finish(true);return true;
    };
  }
  return {start,cancel,complete:()=>active?.complete?.()||false,get active(){return !!active;}};
}
